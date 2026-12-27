-- Functions called by the local worker. Every one of them identifies the
-- machine from the caller's JWT, never from a parameter.
--
-- Error contract used by the worker:
--   42501 / worker_not_registered, worker_revoked   -> stop working
--   PT409 / stale_lease                             -> this execution lost its authority

create function private.require_worker() returns public.workers
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers;
begin
  -- Locking the worker row serialises everything one machine does, which makes
  -- the per-worker and per-project concurrency checks race-free.
  select * into w from public.workers where auth_user_id = (select auth.uid()) for update;
  if not found then
    raise exception 'worker_not_registered' using errcode = '42501',
      hint = 'Register this account as a machine in the dashboard.';
  end if;
  if w.status = 'revoked' then
    raise exception 'worker_revoked' using errcode = '42501';
  end if;
  return w;
end $$;

create function private.require_attempt(p_worker uuid, p_attempt_id uuid, p_lease_token uuid)
returns public.task_attempts
language plpgsql security definer set search_path = '' as $$
declare
  a public.task_attempts;
begin
  select * into a from public.task_attempts
  where id = p_attempt_id and worker_id = p_worker and lease_token = p_lease_token for update;
  if not found then
    raise exception 'stale_lease' using errcode = 'PT409', detail = 'Unknown attempt or lease token.';
  end if;
  return a;
end $$;

-- True when the owner's local time is inside [start, end), wrapping midnight.
create function private.in_time_window(p_start time, p_end time, p_tz text) returns boolean
language sql stable set search_path = '' as $$
  select case
    when p_start = p_end then true
    when p_start < p_end then x.t >= p_start and x.t < p_end
    else x.t >= p_start or x.t < p_end
  end from (select (now() at time zone coalesce(p_tz, 'UTC'))::time as t) x
$$;

-- Why a pending task may not start yet. Empty means it is eligible. The claim
-- function and the dashboard share this, so what you see is what is enforced.
create function private.task_wait_reasons(t public.tasks) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  r jsonb := '[]'::jsonb;
  p public.projects;
  q public.queues;
  s public.user_settings;
  x record;
begin
  select * into p from public.projects where id = t.project_id;
  select * into s from public.user_settings where owner_id = t.owner_id;

  if p.status <> 'active' then
    r := r || jsonb_build_object('code', 'project_archived');
  end if;
  if t.scheduled_at > now() then
    r := r || jsonb_build_object('code', 'scheduled', 'until', t.scheduled_at);
  end if;
  if t.next_attempt_at > now() then
    r := r || jsonb_build_object('code', 'retry_wait', 'until', t.next_attempt_at);
  end if;
  for x in
    select d.id, d.title, d.status from public.task_dependencies td
    join public.tasks d on d.id = td.depends_on_task_id
    where td.task_id = t.id and d.status not in ('completed', 'skipped')
  loop
    r := r || jsonb_build_object('code', 'dependency', 'task_id', x.id, 'title', x.title, 'status', x.status);
  end loop;

  if not t.run_now then
    if t.queue_id is not null then
      select * into q from public.queues where id = t.queue_id;
      if q.status <> 'active' then
        r := r || jsonb_build_object('code', 'queue_not_active', 'status', q.status,
                                     'reason', q.pause_reason, 'until', q.resume_at);
      end if;
      if q.scheduled_at > now() then
        r := r || jsonb_build_object('code', 'queue_scheduled', 'until', q.scheduled_at);
      end if;
      if q.window_start is not null and not private.in_time_window(q.window_start, q.window_end, s.timezone) then
        r := r || jsonb_build_object('code', 'queue_window', 'start', q.window_start, 'end', q.window_end);
      end if;
      if q.failure_policy <> 'continue' then
        select e.id, e.title, e.status into x from public.tasks e
        where e.queue_id = t.queue_id and (e.position, e.id) < (t.position, t.id)
          and (e.status in ('failed', 'blocked', 'interrupted')
               or (q.max_concurrency = 1 and e.status in ('queued', 'scheduled', 'running', 'retry_wait')))
        order by e.position, e.id limit 1;
        if found then
          r := r || jsonb_build_object('code', 'earlier_task', 'task_id', x.id, 'title', x.title, 'status', x.status);
        end if;
      end if;
      if (select count(*) from public.tasks e where e.queue_id = t.queue_id and e.status = 'running') >= q.max_concurrency then
        r := r || jsonb_build_object('code', 'queue_busy');
      end if;
    end if;
    if s.quiet_hours_enabled and private.in_time_window(s.quiet_hours_start, s.quiet_hours_end, s.timezone) then
      r := r || jsonb_build_object('code', 'quiet_hours', 'start', s.quiet_hours_start, 'end', s.quiet_hours_end);
    end if;
  end if;

  if (select count(*) from public.tasks e where e.project_id = t.project_id and e.status = 'running') >= p.max_concurrency then
    r := r || jsonb_build_object('code', 'project_busy');
  end if;
  return r;
end $$;

-- Everything the worker needs to run one attempt.
create function private.attempt_payload(p_attempt_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  a public.task_attempts;
  t public.tasks;
  p public.projects;
  q public.queues;
  s public.user_settings;
  prev record;
  last_failed record;
  v_resume text;
begin
  select * into a from public.task_attempts where id = p_attempt_id;
  select * into t from public.tasks where id = a.task_id;
  select * into p from public.projects where id = t.project_id;
  select * into q from public.queues where id = t.queue_id;
  select * into s from public.user_settings where owner_id = t.owner_id;

  if t.queue_id is not null then
    select e.id, e.title, e.result_summary, e.claude_session_id into prev from public.tasks e
    where e.queue_id = t.queue_id and (e.position, e.id) < (t.position, t.id) and e.status = 'completed'
    order by e.position desc, e.id desc limit 1;
  else
    select e.id, e.title, e.result_summary, e.claude_session_id into prev from public.task_dependencies td
    join public.tasks e on e.id = td.depends_on_task_id
    where td.task_id = t.id and e.status = 'completed'
    order by e.finished_at desc limit 1;
  end if;

  select x.failure_class, x.failure_reason into last_failed from public.task_attempts x
  where x.task_id = t.id and x.attempt_number < a.attempt_number
  order by x.attempt_number desc limit 1;

  v_resume := case t.session_mode
    when 'resume' then t.resume_session_id
    when 'continue_previous' then prev.claude_session_id
  end;

  return jsonb_build_object(
    'attempt_id', a.id, 'lease_token', a.lease_token, 'lease_expires_at', a.lease_expires_at,
    'attempt_number', a.attempt_number, 'claim_id', a.claim_id,
    'task_id', t.id, 'title', t.title, 'prompt', t.prompt,
    'queue_id', t.queue_id, 'queue_name', q.name,
    'project_id', p.id, 'project_name', p.name, 'project_path', p.local_path,
    'project_instructions', p.instructions, 'global_instructions', coalesce(s.global_instructions, ''),
    'model', coalesce(t.model, p.default_model),
    'effort', coalesce(t.effort, p.default_effort),
    'permission_profile', coalesce(t.permission_profile, p.default_permission_profile),
    'timeout_minutes', coalesce(t.timeout_minutes, p.default_timeout_minutes),
    'max_turns', t.max_turns,
    'test_command', case when coalesce(t.run_tests, p.run_tests) then p.test_command end,
    'git_checkpoint', coalesce(t.git_checkpoint, p.git_checkpoint),
    'git_commit', p.git_commit,
    'session_mode', t.session_mode,
    'resume_session_id', v_resume,
    -- Session of this task's own previous attempt, if there was one.
    'retry_session_id', case when a.attempt_number > 1 then t.claude_session_id end,
    'previous_failure', case when last_failed.failure_class is not null
      then jsonb_build_object('class', last_failed.failure_class, 'reason', last_failed.failure_reason) end,
    'previous_task_title', prev.title, 'previous_task_result', prev.result_summary,
    'timezone', coalesce(s.timezone, 'UTC')
  );
end $$;

-- Earliest future moment at which anything could become eligible.
create function private.next_due_at(p_worker uuid) returns timestamptz
language sql stable security definer set search_path = '' as $$
  select min(x.due) from (
    select greatest(t.scheduled_at, t.next_attempt_at, case when not t.run_now then q.scheduled_at end) as due
    from public.tasks t
    join public.projects p on p.id = t.project_id
    left join public.queues q on q.id = t.queue_id
    where p.worker_id = p_worker and p.status = 'active' and t.status in ('queued', 'scheduled', 'retry_wait')
      and (q.id is null or q.status = 'active' or t.run_now)
    union all
    select q.resume_at from public.queues q join public.projects p on p.id = q.project_id
    where p.worker_id = p_worker and q.status = 'paused' and q.pause_reason = 'usage_limit'
    union all
    select pt.next_run_at from public.prompt_templates pt join public.projects p on p.id = pt.project_id
    where p.worker_id = p_worker and p.status = 'active' and pt.recurrence_enabled
  ) x where x.due > now()
$$;

create function public.claim_next_task(p_claim_id uuid, p_lease_seconds integer default 600) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers;
  a public.task_attempts;
  t public.tasks;
  v_lease interval := make_interval(secs => least(greatest(coalesce(p_lease_seconds, 600), 60), 3600));
  v_reason text;
  v_recurring boolean;
begin
  if p_claim_id is null then
    raise exception 'p_claim_id is required' using errcode = '22023';
  end if;
  w := private.require_worker();

  -- The response to an earlier identical request may have been lost.
  select * into a from public.task_attempts where worker_id = w.id and claim_id = p_claim_id;
  if found then
    if a.status <> 'running' then
      raise exception 'stale_lease' using errcode = 'PT409', detail = 'This claim has already finished.';
    end if;
    return jsonb_build_object('task', private.attempt_payload(a.id), 'reason', 'claimed', 'repeated', true);
  end if;

  update public.queues q set status = 'active', pause_reason = null, resume_at = null
  from public.projects p
  where p.id = q.project_id and p.worker_id = w.id and q.status = 'paused'
    and q.pause_reason = 'usage_limit' and q.resume_at <= now();

  if w.status <> 'active' then
    v_reason := w.status;
  elsif w.usage_limited_until > now() then
    v_reason := 'usage_limited';
  elsif (select count(*) from public.task_attempts x where x.worker_id = w.id and x.status = 'running') >= w.max_concurrency then
    v_reason := 'at_capacity';
  else
    select c.* into t from public.tasks c
    join public.projects p on p.id = c.project_id
    left join public.queues q on q.id = c.queue_id
    where p.worker_id = w.id and p.status = 'active'
      and c.status in ('queued', 'scheduled', 'retry_wait')
      and private.task_wait_reasons(c) = '[]'::jsonb
    order by c.run_now desc, c.priority desc,
             coalesce(c.scheduled_at, q.scheduled_at, c.queued_at, c.created_at), c.position, c.id
    limit 1
    for update of c skip locked;
    if not found then
      v_reason := 'idle';
    end if;
  end if;

  if v_reason is not null then
    select exists (
      select 1 from public.prompt_templates pt join public.projects p on p.id = pt.project_id
      where p.worker_id = w.id and p.status = 'active' and pt.recurrence_enabled and pt.next_run_at <= now()
    ) into v_recurring;
    return jsonb_build_object('task', null, 'reason', v_reason, 'server_time', now(),
      'next_due_at', private.next_due_at(w.id), 'recurring_due', v_recurring);
  end if;

  insert into public.task_attempts (owner_id, task_id, worker_id, attempt_number, claim_id, lease_expires_at,
                                    model, effort, permission_profile)
  select t.owner_id, t.id, w.id, t.attempt_count + 1, p_claim_id, now() + v_lease,
         coalesce(t.model, p.default_model), coalesce(t.effort, p.default_effort),
         coalesce(t.permission_profile, p.default_permission_profile)
  from public.projects p where p.id = t.project_id
  returning * into a;

  update public.tasks set status = 'running', attempt_count = attempt_count + 1, current_attempt_id = a.id,
    next_attempt_at = null, cancel_requested_at = null, progress = null, result_summary = null,
    failure_class = null, failure_reason = null, started_at = now(), finished_at = null
  where id = t.id;
  update public.queues set started_at = coalesce(started_at, now()) where id = t.queue_id;
  perform private.audit(t.owner_id, 'worker', 'task_started', 'task', t.id,
    jsonb_build_object('title', t.title, 'worker', w.name, 'attempt', a.attempt_number));
  return jsonb_build_object('task', private.attempt_payload(a.id), 'reason', 'claimed', 'repeated', false);
end $$;

create function public.renew_task_lease(
  p_attempt_id uuid, p_lease_token uuid, p_lease_seconds integer default 600,
  p_session_id text default null, p_progress text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers := private.require_worker();
  a public.task_attempts := private.require_attempt(w.id, p_attempt_id, p_lease_token);
  v_cancel timestamptz;
begin
  if a.status <> 'running' then
    raise exception 'stale_lease' using errcode = 'PT409', detail = 'This attempt is already ' || a.status || '.';
  end if;
  update public.task_attempts set
    lease_expires_at = now() + make_interval(secs => least(greatest(coalesce(p_lease_seconds, 600), 60), 3600)),
    claude_session_id = coalesce(left(p_session_id, 128), claude_session_id)
  where id = a.id returning * into a;
  update public.tasks set
    claude_session_id = coalesce(left(p_session_id, 128), claude_session_id),
    progress = coalesce(left(p_progress, 500), progress)
  where id = a.task_id returning cancel_requested_at into v_cancel;
  return jsonb_build_object('lease_expires_at', a.lease_expires_at, 'cancel_requested', v_cancel is not null);
end $$;

-- Shared bookkeeping for the end of an attempt.
create function private.close_attempt(a public.task_attempts, p_status text, p jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_session text := coalesce(left(p ->> 'claude_session_id', 128), a.claude_session_id);
  t public.tasks;
begin
  update public.task_attempts set
    status = p_status, finished_at = now(), lease_expires_at = now(), claude_session_id = v_session,
    exit_code = (p ->> 'exit_code')::integer, duration_ms = (p ->> 'duration_ms')::bigint,
    num_turns = (p ->> 'num_turns')::integer, cost_usd = (p ->> 'cost_usd')::numeric,
    model = coalesce(left(p ->> 'model', 128), model),
    result_summary = left(p ->> 'result_summary', 20000),
    failure_class = p ->> 'failure_class', failure_reason = left(p ->> 'failure_reason', 4000),
    git_info = nullif(p -> 'git_info', 'null'::jsonb), test_result = nullif(p -> 'test_result', 'null'::jsonb)
  where id = a.id;

  select * into t from public.tasks where id = a.task_id;
  if v_session is not null then
    insert into public.execution_sessions (owner_id, project_id, worker_id, claude_session_id, last_task_id, model)
    values (a.owner_id, t.project_id, a.worker_id, v_session, t.id, coalesce(p ->> 'model', a.model))
    on conflict (project_id, claude_session_id) do update set
      last_task_id = excluded.last_task_id, last_used_at = now(),
      run_count = execution_sessions.run_count + 1, model = coalesce(excluded.model, execution_sessions.model);
  end if;
  -- A cancellation that arrives after the end has nothing left to do.
  update public.worker_commands set status = 'acknowledged', acknowledged_at = now(),
    result_message = 'Task ended: ' || p_status
  where attempt_id = a.id and status in ('pending', 'delivered');
end $$;

-- Decide whether an active queue has finished or can make no more progress.
create function private.settle_queue(p_queue_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  q public.queues;
begin
  select * into q from public.queues where id = p_queue_id for update;
  if not found or q.status <> 'active' then
    return q.status;
  end if;
  if exists (
    select 1 from public.tasks t
    where t.queue_id = q.id and t.status in ('queued', 'scheduled', 'retry_wait', 'running')
      and not exists (
        with recursive upstream (id) as (
          select d.depends_on_task_id from public.task_dependencies d where d.task_id = t.id
          union
          select d.depends_on_task_id from public.task_dependencies d join upstream u on d.task_id = u.id
        )
        select 1 from upstream u join public.tasks x on x.id = u.id
        where x.status in ('failed', 'blocked', 'interrupted', 'cancelled')
      )
  ) then
    return 'active';
  end if;
  if exists (select 1 from public.tasks t where t.queue_id = q.id
             and t.status in ('queued', 'scheduled', 'retry_wait', 'failed', 'blocked', 'interrupted')) then
    update public.queues set status = 'stopped', pause_reason = 'task_failed' where id = q.id;
    return 'stopped';
  end if;
  update public.queues set status = 'completed', completed_at = now(), scheduled_at = null where id = q.id;
  perform private.audit(q.owner_id, 'system', 'queue_completed', 'queue', q.id, jsonb_build_object('name', q.name));
  return 'completed';
end $$;

create function private.halt_queue(p_queue_id uuid, p_status text, p_reason text, p_resume_at timestamptz default null)
returns void
language plpgsql security definer set search_path = '' as $$
declare
  q public.queues;
begin
  -- A queue the owner already paused keeps its own reason.
  update public.queues set status = p_status, pause_reason = p_reason, resume_at = p_resume_at
  where id = p_queue_id and status = 'active' returning * into q;
  if found then
    perform private.audit(q.owner_id, 'system', 'queue_' || p_status, 'queue', q.id,
      jsonb_build_object('name', q.name, 'reason', p_reason, 'resume_at', p_resume_at));
  end if;
end $$;

create function public.complete_task(p_attempt_id uuid, p_lease_token uuid, p_result jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers := private.require_worker();
  a public.task_attempts := private.require_attempt(w.id, p_attempt_id, p_lease_token);
  t public.tasks;
  v_queue text;
begin
  if a.status = 'completed' then
    return jsonb_build_object('task_status', 'completed', 'already', true);
  elsif a.status <> 'running' then
    raise exception 'stale_lease' using errcode = 'PT409', detail = 'This attempt is already ' || a.status || '.';
  end if;
  perform private.close_attempt(a, 'completed', coalesce(p_result, '{}'::jsonb));
  update public.tasks set status = 'completed', finished_at = now(), progress = null, run_now = false,
    claude_session_id = coalesce(left(p_result ->> 'claude_session_id', 128), claude_session_id),
    result_summary = left(p_result ->> 'result_summary', 20000), failure_class = null, failure_reason = null
  where id = a.task_id returning * into t;
  perform private.audit(t.owner_id, 'worker', 'task_completed', 'task', t.id,
    jsonb_build_object('title', t.title, 'worker', w.name));
  if t.queue_id is not null then
    v_queue := private.settle_queue(t.queue_id);
  end if;
  return jsonb_build_object('task_status', 'completed', 'already', false, 'queue_status', v_queue);
end $$;

-- p_failure: failure_class, failure_reason, cancelled, retry_at, plus the same
-- result fields as complete_task.
create function private.fail_attempt(a public.task_attempts, p_failure jsonb, p_actor text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  t public.tasks;
  p public.projects;
  q public.queues;
  s public.user_settings;
  f jsonb := coalesce(p_failure, '{}'::jsonb);
  v_class text := coalesce(f ->> 'failure_class', 'permanent');
  v_attempt_status text := 'failed';
  v_status text := 'failed';
  v_next timestamptz;
  v_max integer;
  v_policy text;
  v_retry boolean;
  v_queue text;
begin
  select * into t from public.tasks where id = a.task_id for update;
  select * into p from public.projects where id = t.project_id;
  select * into q from public.queues where id = t.queue_id;
  select * into s from public.user_settings where owner_id = t.owner_id;
  v_policy := coalesce(q.failure_policy, 'stop');
  v_max := coalesce(t.max_attempts, p.default_max_attempts);
  v_next := now() + make_interval(secs =>
    least(coalesce(t.retry_backoff_seconds, p.retry_backoff_seconds) * power(2, least(t.retry_count, 16)), 21600));

  if coalesce((f ->> 'cancelled')::boolean, false) and t.cancel_requested_at is not null then
    v_status := 'cancelled';
    v_attempt_status := 'cancelled';
    v_class := null;
    f := f - 'failure_class';
  elsif v_class = 'rate_limited' then
    v_status := 'retry_wait';
    v_next := coalesce((f ->> 'retry_at')::timestamptz,
      now() + make_interval(mins => s.usage_limit_retry_minutes[
        least(t.usage_limit_count + 1, cardinality(s.usage_limit_retry_minutes))]));
    v_next := least(greatest(v_next, now() + interval '1 minute'), now() + interval '8 days');
    update public.workers set usage_limited_until = v_next where id = a.worker_id;
  elsif v_class = 'authentication_required' then
    v_status := 'blocked';
    -- Every other task would fail the same way, so stop the machine.
    update public.workers set status = 'paused', status_reason = 'authentication_required'
    where id = a.worker_id and status = 'active';
  elsif v_class = 'permission_required' then
    v_status := case when v_policy = 'skip' then 'skipped' else 'blocked' end;
  elsif v_class = 'interrupted' then
    v_attempt_status := 'interrupted';
    v_status := case when p.auto_resume_interrupted and t.retry_count + 1 < v_max
      and coalesce(f ->> 'claude_session_id', a.claude_session_id) is not null
      then 'retry_wait' else 'interrupted' end;
  else
    v_retry := t.retry_count + 1 < v_max and (v_class = 'transient' or v_policy = 'retry');
    v_status := case when v_retry then 'retry_wait' when v_policy = 'skip' then 'skipped' else 'failed' end;
  end if;

  perform private.close_attempt(a, v_attempt_status, f);
  update public.tasks set status = v_status, failure_class = v_class,
    failure_reason = left(f ->> 'failure_reason', 4000), result_summary = left(f ->> 'result_summary', 20000),
    claude_session_id = coalesce(left(f ->> 'claude_session_id', 128), claude_session_id),
    next_attempt_at = case when v_status = 'retry_wait' then v_next end,
    retry_count = retry_count + case when v_status = 'retry_wait' and v_class <> 'rate_limited' then 1 else 0 end,
    usage_limit_count = case when v_class = 'rate_limited' then usage_limit_count + 1 else 0 end,
    finished_at = case when v_status = 'retry_wait' then null else now() end, progress = null
  where id = t.id;
  perform private.audit(t.owner_id, p_actor, 'task_' || v_status, 'task', t.id,
    jsonb_build_object('title', t.title, 'class', v_class, 'reason', left(f ->> 'failure_reason', 300)));

  if t.queue_id is not null then
    if v_status = 'retry_wait' and v_class = 'rate_limited' then
      perform private.halt_queue(t.queue_id, 'paused', 'usage_limit', v_next);
    elsif v_status = 'cancelled' then
      perform private.halt_queue(t.queue_id, 'paused', 'task_cancelled');
    elsif v_class = 'authentication_required' then
      perform private.halt_queue(t.queue_id, 'paused', 'authentication_required');
    elsif v_status = 'blocked' and v_policy <> 'continue' then
      perform private.halt_queue(t.queue_id, 'paused', 'permission_required');
    elsif v_status = 'interrupted' and v_policy <> 'continue' then
      perform private.halt_queue(t.queue_id, 'paused', 'recovery');
    elsif v_status = 'failed' and v_policy = 'pause' then
      perform private.halt_queue(t.queue_id, 'paused', 'review');
    elsif v_status = 'failed' and v_policy <> 'continue' then
      perform private.halt_queue(t.queue_id, 'stopped', 'task_failed');
    end if;
    v_queue := private.settle_queue(t.queue_id);
  end if;
  return jsonb_build_object('task_status', v_status, 'already', false, 'queue_status', v_queue,
    'next_attempt_at', case when v_status = 'retry_wait' then v_next end);
end $$;

create function public.fail_task(p_attempt_id uuid, p_lease_token uuid, p_failure jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers := private.require_worker();
  a public.task_attempts := private.require_attempt(w.id, p_attempt_id, p_lease_token);
begin
  if a.status in ('failed', 'cancelled', 'interrupted') then
    return jsonb_build_object('already', true, 'task_status', (select status from public.tasks where id = a.task_id));
  elsif a.status <> 'running' then
    raise exception 'stale_lease' using errcode = 'PT409', detail = 'This attempt is already ' || a.status || '.';
  end if;
  return private.fail_attempt(a, p_failure, 'worker');
end $$;

-- p_info: hostname, os, versions, metrics, allowed_paths, active_attempt_ids, pending_claim_id.
create function public.report_worker_heartbeat(p_info jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers := private.require_worker();
  a public.task_attempts;
  v_lost integer := 0;
begin
  update public.workers set
    last_heartbeat_at = now(),
    hostname = coalesce(left(p_info ->> 'hostname', 255), hostname),
    os = coalesce(left(p_info ->> 'os', 255), os),
    worker_version = coalesce(left(p_info ->> 'worker_version', 64), worker_version),
    claude_version = coalesce(left(p_info ->> 'claude_version', 64), claude_version),
    cpu_percent = (p_info ->> 'cpu_percent')::real,
    ram_percent = (p_info ->> 'ram_percent')::real,
    ram_total_mb = (p_info ->> 'ram_total_mb')::integer,
    disk_free_gb = (p_info ->> 'disk_free_gb')::real,
    disk_total_gb = (p_info ->> 'disk_total_gb')::real,
    allowed_paths = case when jsonb_typeof(p_info -> 'allowed_paths') = 'array'
      then array(select left(x, 1000) from jsonb_array_elements_text(p_info -> 'allowed_paths') x limit 200)
      else allowed_paths end
  where id = w.id returning * into w;

  -- The worker says it is alive but no longer knows this execution, and its
  -- lease ran out. It is marked for inspection, never silently repeated.
  if jsonb_typeof(p_info -> 'active_attempt_ids') = 'array' then
    for a in
      select * from public.task_attempts x
      where x.worker_id = w.id and x.status = 'running' and x.lease_expires_at < now()
        and x.id::text not in (select jsonb_array_elements_text(p_info -> 'active_attempt_ids'))
        and x.claim_id::text is distinct from p_info ->> 'pending_claim_id'
      for update
    loop
      perform private.fail_attempt(a, jsonb_build_object('failure_class', 'interrupted',
        'failure_reason', 'The worker restarted without a record of this execution. Inspect the project before retrying.'), 'system');
      v_lost := v_lost + 1;
    end loop;
  end if;

  return (select jsonb_build_object('server_time', now(), 'worker_id', w.id, 'name', w.name, 'status', w.status,
      'max_concurrency', w.max_concurrency, 'usage_limited_until', w.usage_limited_until, 'lost_attempts', v_lost,
      'log_retention_days', s.log_retention_days, 'max_cloud_log_kb', s.max_cloud_log_kb)
    from (select 1) one left join public.user_settings s on s.owner_id = w.owner_id);
end $$;

create function public.claim_worker_commands() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers := private.require_worker();
  v_commands jsonb;
begin
  with due as (
    select c.id from public.worker_commands c
    where c.worker_id = w.id and (c.status = 'pending'
      -- Delivered but never acknowledged: deliver again. Handling is idempotent.
      or (c.status = 'delivered' and c.delivered_at < now() - interval '60 seconds'))
    order by c.created_at limit 20 for update skip locked
  ), delivered as (
    update public.worker_commands c set status = 'delivered', delivered_at = now(), delivery_count = c.delivery_count + 1
    from due where c.id = due.id returning c.*
  )
  select jsonb_agg(jsonb_build_object('id', d.id, 'command', d.command, 'task_id', d.task_id,
    'attempt_id', d.attempt_id, 'created_at', d.created_at) order by d.created_at)
  into v_commands from delivered d;
  return coalesce(v_commands, '[]'::jsonb);
end $$;

create function public.acknowledge_worker_command(
  p_command_id uuid, p_success boolean default true, p_message text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers := private.require_worker();
  c public.worker_commands;
begin
  select * into c from public.worker_commands where id = p_command_id and worker_id = w.id for update;
  if not found then
    raise exception 'Command not found' using errcode = '42501';
  end if;
  if c.status in ('acknowledged', 'failed') then
    return jsonb_build_object('status', c.status, 'already', true);
  end if;
  update public.worker_commands set status = case when p_success then 'acknowledged' else 'failed' end,
    acknowledged_at = now(), result_message = left(p_message, 1000)
  where id = c.id returning * into c;
  perform private.audit(c.owner_id, 'worker', 'command_' || c.status, 'worker', w.id,
    jsonb_build_object('command', c.command, 'message', c.result_message));
  return jsonb_build_object('status', c.status, 'already', false);
end $$;

-- p_chunks: [{seq, kind, content}]. Safe to repeat.
create function public.upload_task_logs(p_attempt_id uuid, p_lease_token uuid, p_chunks jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers := private.require_worker();
  a public.task_attempts := private.require_attempt(w.id, p_attempt_id, p_lease_token);
  v_limit bigint;
  v_added bigint;
begin
  if jsonb_typeof(p_chunks) <> 'array' or jsonb_array_length(p_chunks) > 100 then
    raise exception 'p_chunks must be an array of at most 100 chunks' using errcode = '22023';
  end if;
  with added as (
    insert into public.task_logs (owner_id, task_id, attempt_id, seq, kind, content)
    select a.owner_id, a.task_id, a.id, x.seq, coalesce(x.kind, 'output'), x.content
    from jsonb_to_recordset(p_chunks) as x (seq integer, kind text, content text)
    on conflict (attempt_id, seq) do nothing returning octet_length(content) as bytes
  ) select coalesce(sum(bytes), 0) into v_added from added;
  update public.task_attempts set cloud_log_bytes = cloud_log_bytes + v_added where id = a.id;

  -- Keep only the most recent part in the cloud. The full log stays on the machine.
  select max_cloud_log_kb * 1024::bigint into v_limit from public.user_settings where owner_id = a.owner_id;
  delete from public.task_logs where id in (
    select id from (
      select l.id, sum(octet_length(l.content)) over (partition by l.kind order by l.created_at desc, l.seq desc) as total
      from public.task_logs l where l.task_id = a.task_id
    ) sized where total > coalesce(v_limit, 524288)
  );
  return jsonb_build_object('stored_bytes', v_added);
end $$;

-- Deletes only verbose log chunks. Tasks, attempts and summaries are kept.
create function public.cleanup_task_logs() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers := private.require_worker();
  v_deleted integer;
begin
  delete from public.task_logs l using public.tasks t, public.projects p, public.user_settings s
  where l.task_id = t.id and p.id = t.project_id and p.worker_id = w.id and s.owner_id = t.owner_id
    and t.status <> 'running' and not t.keep_logs
    and l.created_at < now() - make_interval(days => s.log_retention_days);
  get diagnostics v_deleted = row_count;
  if v_deleted > 0 then
    perform private.audit(w.owner_id, 'worker', 'logs_cleaned', 'worker', w.id, jsonb_build_object('chunks', v_deleted));
  end if;
  return jsonb_build_object('deleted_chunks', v_deleted);
end $$;

-- Turns due recurring templates into tasks. The unique recurrence_key makes a
-- repeated call for the same occurrence harmless.
create function public.generate_recurring_tasks() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers := private.require_worker();
  pt public.prompt_templates;
  v_task uuid;
  v_created integer := 0;
begin
  for pt in
    select x.* from public.prompt_templates x join public.projects p on p.id = x.project_id
    where p.worker_id = w.id and p.status = 'active' and x.recurrence_enabled and x.next_run_at <= now()
    order by x.next_run_at limit 50 for update of x skip locked
  loop
    -- Missed occurrences collapse into one, and nothing piles up behind an
    -- occurrence that has not finished yet.
    if not exists (select 1 from public.tasks t where t.template_id = pt.id and t.recurrence_key is not null
                   and t.status in ('queued', 'scheduled', 'running', 'retry_wait')) then
      insert into public.tasks (owner_id, project_id, queue_id, title, prompt, category, tags, model, effort,
        permission_profile, template_id, recurrence_key, status, queued_at)
      values (pt.owner_id, pt.project_id, pt.queue_id, pt.name, pt.prompt, pt.category, pt.tags, pt.model, pt.effort,
        pt.permission_profile, pt.id, pt.id::text || ':' || to_char(pt.next_run_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS'),
        'queued', now())
      on conflict (recurrence_key) do nothing returning id into v_task;
      if v_task is not null then
        v_created := v_created + 1;
        update public.queues set status = 'active', completed_at = null, pause_reason = null
        where id = pt.queue_id and status in ('draft', 'completed');
        perform private.audit(pt.owner_id, 'worker', 'task_generated', 'task', v_task, jsonb_build_object('title', pt.name));
      end if;
    end if;
    update public.prompt_templates set next_run_at = private.next_recurrence(pt, now()), last_generated_at = now()
    where id = pt.id;
  end loop;
  return jsonb_build_object('created', v_created);
end $$;
