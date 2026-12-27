-- Queues are parallel lanes. Queues of different projects run side by side, and
-- queues that share a project take turns, because only one task at a time may
-- change the files of a project.

-- A machine used to run one task at a time, whatever the queue. A limit that you
-- changed yourself is kept.
alter table public.workers alter column max_concurrency set default 16;
update public.workers set max_concurrency = 16 where max_concurrency = 1;

-- As before, except that 'project_busy' names the running task and looks at the
-- directory instead of the project alone.
create or replace function private.task_wait_reasons(t public.tasks) returns jsonb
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

  -- Two tasks must not change the same files at once, so projects whose
  -- directories overlap on one machine count as one project.
  select e.id, e.title, count(*) over () as running into x
  from public.tasks e join public.projects o on o.id = e.project_id
  where e.owner_id = t.owner_id and e.status = 'running' and o.worker_id = p.worker_id
    and (starts_with(o.local_path || '/', p.local_path || '/') or starts_with(p.local_path || '/', o.local_path || '/'))
  order by e.started_at limit 1;
  if x.running >= p.max_concurrency then
    r := r || jsonb_build_object('code', 'project_busy', 'task_id', x.id, 'title', x.title);
  end if;
  return r;
end $$;

-- As before, except for the order: queues now take turns.
create or replace function public.claim_next_task(p_claim_id uuid, p_lease_seconds integer default 600) returns jsonb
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
             -- Taking turns: the queue whose last start is longest ago comes first.
             -- Tasks without a queue share one place per project.
             (select max(x.started_at) from public.tasks x
              where x.project_id = c.project_id and x.queue_id is not distinct from c.queue_id) nulls first,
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
