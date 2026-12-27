-- Functions called by the dashboard. Each one checks that the caller is an
-- owner and that the record belongs to them.

create function private.require_owner() returns uuid
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_owner() then
    raise exception 'Owner access required' using errcode = '42501';
  end if;
  return (select auth.uid());
end $$;

create function private.own_task(p_task_id uuid) returns public.tasks
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := private.require_owner();
  t public.tasks;
begin
  select * into t from public.tasks where id = p_task_id and owner_id = v_owner for update;
  if not found then
    raise exception 'Task not found' using errcode = 'P0002';
  end if;
  return t;
end $$;

create function private.own_queue(p_queue_id uuid) returns public.queues
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := private.require_owner();
  q public.queues;
begin
  select * into q from public.queues where id = p_queue_id and owner_id = v_owner for update;
  if not found then
    raise exception 'Queue not found' using errcode = 'P0002';
  end if;
  return q;
end $$;

-- ---------------------------------------------------------------------------
-- Machines
-- ---------------------------------------------------------------------------

-- Links an existing Supabase Auth user to a machine. With p_worker_id it gives
-- an existing (for example revoked) machine a new identity.
create function public.register_worker(p_name text, p_email text, p_worker_id uuid default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := private.require_owner();
  v_user uuid;
  v_id uuid;
begin
  select id into v_user from auth.users where lower(email) = lower(trim(p_email));
  if v_user is null then
    raise exception 'No Supabase Auth user has this email. Create it under Authentication > Users first.' using errcode = 'P0002';
  end if;
  if exists (select 1 from public.profiles where id = v_user and role = 'owner') then
    raise exception 'An owner account cannot be used as a machine identity' using errcode = '23514';
  end if;
  if exists (select 1 from public.workers where auth_user_id = v_user) then
    raise exception 'This account already belongs to a machine' using errcode = '23505';
  end if;
  insert into public.profiles (id, role, display_name) values (v_user, 'worker', trim(p_name))
  on conflict (id) do nothing;
  if p_worker_id is null then
    insert into public.workers (owner_id, auth_user_id, name) values (v_owner, v_user, trim(p_name)) returning id into v_id;
  else
    update public.workers set auth_user_id = v_user, status = 'active', status_reason = null, name = trim(p_name)
    where id = p_worker_id and owner_id = v_owner returning id into v_id;
    if v_id is null then
      raise exception 'Machine not found' using errcode = 'P0002';
    end if;
  end if;
  perform private.audit(v_owner, 'owner', 'worker_registered', 'worker', v_id, jsonb_build_object('name', p_name));
  return v_id;
end $$;

-- The new status is enforced here at once. The command only tells the machine.
create function public.set_worker_status(p_worker_id uuid, p_action text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := private.require_owner();
  w public.workers;
  a public.task_attempts;
  v_status text;
begin
  v_status := case p_action when 'resume' then 'active' when 'pause' then 'paused'
    when 'disable' then 'disabled' when 'revoke' then 'revoked' end;
  if v_status is null then
    raise exception 'Unknown action: %', p_action using errcode = '22023';
  end if;
  select * into w from public.workers where id = p_worker_id and owner_id = v_owner for update;
  if not found then
    raise exception 'Machine not found' using errcode = 'P0002';
  end if;
  if w.status = 'revoked' then
    raise exception 'This machine is revoked. Give it a new identity to use it again.' using errcode = '23514';
  end if;
  update public.workers set status = v_status, status_reason = case when v_status <> 'active' then 'manual' end,
    usage_limited_until = case when v_status = 'active' then null else usage_limited_until end
  where id = w.id;
  -- Older undelivered state changes are superseded.
  update public.worker_commands set status = 'failed', acknowledged_at = now(), result_message = 'Superseded'
  where worker_id = w.id and status in ('pending', 'delivered') and (command <> 'cancel_task' or v_status = 'revoked');
  if v_status = 'revoked' then
    for a in select * from public.task_attempts where worker_id = w.id and status = 'running' for update loop
      perform private.fail_attempt(a, jsonb_build_object('failure_class', 'interrupted',
        'failure_reason', 'Machine access was revoked while this task was running.'), 'owner');
    end loop;
  else
    insert into public.worker_commands (owner_id, worker_id, command, created_by)
    values (v_owner, w.id, p_action || '_worker', v_owner);
  end if;
  perform private.audit(v_owner, 'owner', 'worker_' || v_status, 'worker', w.id, jsonb_build_object('name', w.name));
  return v_status;
end $$;

-- ---------------------------------------------------------------------------
-- Tasks
-- ---------------------------------------------------------------------------

create function private.enqueue(p_task_id uuid, p_at timestamptz, p_run_now boolean, p_fresh boolean default false)
returns public.tasks
language plpgsql security definer set search_path = '' as $$
declare
  t public.tasks;
begin
  select * into t from public.tasks where id = p_task_id for update;
  if btrim(t.prompt, E' \t\r\n') = '' then
    raise exception 'The prompt of "%" is empty', t.title using errcode = '23514';
  end if;
  update public.tasks set
    status = case when p_at > now() then 'scheduled' else 'queued' end,
    scheduled_at = case when p_at > now() then p_at end,
    run_now = p_run_now, queued_at = now(), next_attempt_at = null, retry_count = 0, usage_limit_count = 0,
    failure_class = null, failure_reason = null, finished_at = null, cancel_requested_at = null, progress = null,
    claude_session_id = case when p_fresh then null else claude_session_id end
  where id = p_task_id returning * into t;
  -- A finished queue starts again when it receives new work.
  update public.queues set status = 'active', completed_at = null, pause_reason = null
  where id = t.queue_id and status = 'completed';
  return t;
end $$;

create function public.queue_task(p_task_id uuid, p_scheduled_at timestamptz default null) returns text
language plpgsql security definer set search_path = '' as $$
declare
  t public.tasks := private.own_task(p_task_id);
begin
  if t.status not in ('draft', 'scheduled', 'queued', 'cancelled', 'skipped') then
    raise exception 'A % task cannot be scheduled. Use retry instead.', t.status using errcode = '23514';
  end if;
  t := private.enqueue(t.id, p_scheduled_at, false);
  perform private.audit(t.owner_id, 'owner', 'task_' || t.status, 'task', t.id,
    jsonb_build_object('title', t.title, 'scheduled_at', t.scheduled_at));
  return t.status;
end $$;

create function public.run_task_now(p_task_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  t public.tasks := private.own_task(p_task_id);
begin
  t := private.enqueue(t.id, null, true);
  perform private.audit(t.owner_id, 'owner', 'task_run_now', 'task', t.id, jsonb_build_object('title', t.title));
  return t.status;
end $$;

create function public.unqueue_task(p_task_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  t public.tasks := private.own_task(p_task_id);
begin
  update public.tasks set status = 'draft', scheduled_at = null, run_now = false, next_attempt_at = null where id = t.id;
  perform private.audit(t.owner_id, 'owner', 'task_draft', 'task', t.id, jsonb_build_object('title', t.title));
  return 'draft';
end $$;

create function public.cancel_task(p_task_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  t public.tasks := private.own_task(p_task_id);
  a public.task_attempts;
begin
  if t.status = 'running' then
    select * into a from public.task_attempts where id = t.current_attempt_id;
    update public.tasks set cancel_requested_at = coalesce(cancel_requested_at, now()) where id = t.id;
    insert into public.worker_commands (owner_id, worker_id, command, task_id, attempt_id, created_by)
    values (t.owner_id, a.worker_id, 'cancel_task', t.id, a.id, t.owner_id)
    on conflict (attempt_id) where command = 'cancel_task' and status in ('pending', 'delivered') do nothing;
    perform private.audit(t.owner_id, 'owner', 'task_cancel_requested', 'task', t.id, jsonb_build_object('title', t.title));
    return 'cancel_requested';
  end if;
  if t.status in ('completed', 'cancelled') then
    raise exception 'This task is already %', t.status using errcode = '23514';
  end if;
  update public.tasks set status = 'cancelled', finished_at = now(), run_now = false, next_attempt_at = null where id = t.id;
  perform private.audit(t.owner_id, 'owner', 'task_cancelled', 'task', t.id, jsonb_build_object('title', t.title));
  perform private.settle_queue(t.queue_id);
  return 'cancelled';
end $$;

-- Retrying or skipping the task that halted a queue lets the queue continue.
create function private.release_queue(p_queue_id uuid) returns void
language sql security definer set search_path = '' as $$
  update public.queues set status = 'active', pause_reason = null, resume_at = null, completed_at = null
  where id = p_queue_id and (status in ('stopped', 'completed') or (status = 'paused' and pause_reason in
    ('review', 'recovery', 'permission_required', 'authentication_required', 'task_cancelled', 'usage_limit')))
$$;

create function public.retry_task(p_task_id uuid, p_fresh boolean default false) returns text
language plpgsql security definer set search_path = '' as $$
declare
  t public.tasks := private.own_task(p_task_id);
begin
  if t.status not in ('failed', 'blocked', 'interrupted', 'cancelled', 'skipped', 'retry_wait') then
    raise exception 'A % task cannot be retried', t.status using errcode = '23514';
  end if;
  t := private.enqueue(t.id, null, t.run_now, p_fresh);
  perform private.release_queue(t.queue_id);
  perform private.audit(t.owner_id, 'owner', 'task_retried', 'task', t.id,
    jsonb_build_object('title', t.title, 'fresh_session', p_fresh));
  return t.status;
end $$;

create function public.skip_task(p_task_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  t public.tasks := private.own_task(p_task_id);
  v_halted boolean := t.status in ('failed', 'blocked', 'interrupted');
begin
  if t.status = 'running' then
    raise exception 'Cancel the running task first' using errcode = '23514';
  end if;
  update public.tasks set status = 'skipped', run_now = false, next_attempt_at = null,
    finished_at = coalesce(finished_at, now()) where id = t.id;
  if v_halted then
    perform private.release_queue(t.queue_id);
  end if;
  perform private.audit(t.owner_id, 'owner', 'task_skipped', 'task', t.id, jsonb_build_object('title', t.title));
  perform private.settle_queue(t.queue_id);
  return 'skipped';
end $$;

create function public.duplicate_task(p_task_id uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  t public.tasks := private.own_task(p_task_id);
  v_id uuid;
begin
  insert into public.tasks (owner_id, project_id, queue_id, title, prompt, category, tags, priority, model, effort,
    permission_profile, timeout_minutes, max_turns, max_attempts, retry_backoff_seconds, run_tests, git_checkpoint,
    session_mode, resume_session_id, keep_logs)
  values (t.owner_id, t.project_id, t.queue_id, left(t.title, 293) || ' (copy)', t.prompt, t.category, t.tags, t.priority,
    t.model, t.effort, t.permission_profile, t.timeout_minutes, t.max_turns, t.max_attempts, t.retry_backoff_seconds,
    t.run_tests, t.git_checkpoint, t.session_mode, t.resume_session_id, t.keep_logs)
  returning id into v_id;
  return v_id;
end $$;

-- For a machine that will not come back. Only possible once the lease expired.
create function public.mark_task_interrupted(p_task_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  t public.tasks := private.own_task(p_task_id);
  a public.task_attempts;
begin
  select * into a from public.task_attempts where id = t.current_attempt_id and status = 'running' for update;
  if t.status <> 'running' or not found then
    raise exception 'This task is not running' using errcode = '23514';
  end if;
  if a.lease_expires_at > now() then
    raise exception 'The machine still holds this task. Cancel it instead, or wait until contact has been lost for longer.'
      using errcode = '23514';
  end if;
  return private.fail_attempt(a, jsonb_build_object('failure_class', 'interrupted',
    'failure_reason', 'Marked as interrupted by the owner after contact with the machine was lost.'), 'owner') ->> 'task_status';
end $$;

-- Shown on the task page: exactly the checks that claim_next_task applies.
create function public.get_task_wait_reasons(p_task_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := private.require_owner();
  t public.tasks;
  w public.workers;
  r jsonb;
begin
  select * into t from public.tasks where id = p_task_id and owner_id = v_owner;
  if not found or t.status not in ('queued', 'scheduled', 'retry_wait') then
    return '[]'::jsonb;
  end if;
  r := private.task_wait_reasons(t);
  select x.* into w from public.workers x join public.projects p on p.worker_id = x.id where p.id = t.project_id;
  if w.status <> 'active' then
    r := r || jsonb_build_object('code', 'worker_not_active', 'status', w.status, 'reason', w.status_reason, 'title', w.name);
  elsif w.usage_limited_until > now() then
    r := r || jsonb_build_object('code', 'usage_limited', 'until', w.usage_limited_until);
  elsif (select count(*) from public.task_attempts x where x.worker_id = w.id and x.status = 'running') >= w.max_concurrency then
    r := r || jsonb_build_object('code', 'worker_busy', 'title', w.name);
  end if;
  if w.last_heartbeat_at is null or w.last_heartbeat_at < now() - interval '3 minutes' then
    r := r || jsonb_build_object('code', 'worker_offline', 'title', w.name, 'since', w.last_heartbeat_at);
  end if;
  return r;
end $$;

-- p_tasks: [{title, prompt, category, tags, model, effort, permission_profile}] in execution order.
create function public.import_tasks(p_project_id uuid, p_queue_id uuid, p_tasks jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := private.require_owner();
  x jsonb;
  v_count integer := 0;
begin
  if jsonb_typeof(p_tasks) <> 'array' or jsonb_array_length(p_tasks) not between 1 and 200 then
    raise exception 'Import between 1 and 200 prompts at a time' using errcode = '22023';
  end if;
  for x in select value from jsonb_array_elements(p_tasks) loop
    insert into public.tasks (owner_id, project_id, queue_id, title, prompt, category, tags, model, effort, permission_profile)
    values (v_owner, p_project_id, p_queue_id, left(x ->> 'title', 300), x ->> 'prompt', coalesce(x ->> 'category', ''),
      coalesce(array(select jsonb_array_elements_text(nullif(x -> 'tags', 'null'::jsonb))), '{}'),
      nullif(x ->> 'model', ''), nullif(x ->> 'effort', ''), nullif(x ->> 'permission_profile', ''));
    v_count := v_count + 1;
  end loop;
  perform private.audit(v_owner, 'owner', 'tasks_imported', 'queue', p_queue_id, jsonb_build_object('count', v_count));
  return v_count;
end $$;

-- ---------------------------------------------------------------------------
-- Queues
-- ---------------------------------------------------------------------------

-- Starts now, or at p_scheduled_at. This is the explicit action that turns the
-- queue's drafts into runnable tasks.
create function public.start_queue(p_queue_id uuid, p_scheduled_at timestamptz default null) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  q public.queues := private.own_queue(p_queue_id);
  d public.tasks;
  v_pending integer;
begin
  for d in select * from public.tasks where queue_id = q.id and status = 'draft' order by position, id loop
    perform private.enqueue(d.id, null, false);
  end loop;
  select count(*) into v_pending from public.tasks
  where queue_id = q.id and status in ('queued', 'scheduled', 'retry_wait', 'running');
  if v_pending = 0 then
    raise exception 'This queue has no tasks to run' using errcode = '23514';
  end if;
  update public.queues set status = 'active', pause_reason = null, resume_at = null, completed_at = null,
    scheduled_at = case when p_scheduled_at > now() then p_scheduled_at end where id = q.id returning * into q;
  perform private.audit(q.owner_id, 'owner', case when q.scheduled_at is null then 'queue_started' else 'queue_scheduled' end,
    'queue', q.id, jsonb_build_object('name', q.name, 'scheduled_at', q.scheduled_at));
  return v_pending;
end $$;

create function public.pause_queue(p_queue_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  q public.queues := private.own_queue(p_queue_id);
begin
  if q.status = 'archived' then
    raise exception 'This queue is archived' using errcode = '23514';
  end if;
  update public.queues set status = 'paused', pause_reason = 'manual', resume_at = null where id = q.id;
  -- A pause also holds back tasks that were told to jump the queue.
  update public.tasks set run_now = false where queue_id = q.id and run_now and status in ('queued', 'retry_wait');
  perform private.audit(q.owner_id, 'owner', 'queue_paused', 'queue', q.id, jsonb_build_object('name', q.name));
  return 'paused';
end $$;

-- Returns the resulting status. A failed task ahead still holds the queue until
-- it is retried or skipped.
create function public.resume_queue(p_queue_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  q public.queues := private.own_queue(p_queue_id);
begin
  if q.status not in ('paused', 'stopped') then
    raise exception 'A % queue cannot be resumed', q.status using errcode = '23514';
  end if;
  if q.pause_reason = 'usage_limit' then
    -- "Try again now": the owner knows better than the last reset estimate.
    update public.tasks set next_attempt_at = null where queue_id = q.id and status = 'retry_wait' and failure_class = 'rate_limited';
    update public.workers w set usage_limited_until = null from public.projects p where p.id = q.project_id and w.id = p.worker_id;
  end if;
  update public.queues set status = 'active', pause_reason = null, resume_at = null where id = q.id;
  perform private.audit(q.owner_id, 'owner', 'queue_resumed', 'queue', q.id, jsonb_build_object('name', q.name));
  return private.settle_queue(q.id);
end $$;

create function public.cancel_queue_pending(p_queue_id uuid) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  q public.queues := private.own_queue(p_queue_id);
  v_count integer;
begin
  update public.tasks set status = 'cancelled', finished_at = now(), run_now = false, next_attempt_at = null
  where queue_id = q.id and status in ('queued', 'scheduled', 'retry_wait');
  get diagnostics v_count = row_count;
  perform private.audit(q.owner_id, 'owner', 'queue_pending_cancelled', 'queue', q.id,
    jsonb_build_object('name', q.name, 'count', v_count));
  perform private.settle_queue(q.id);
  return v_count;
end $$;

create function public.archive_queue(p_queue_id uuid, p_archived boolean default true) returns text
language plpgsql security definer set search_path = '' as $$
declare
  q public.queues := private.own_queue(p_queue_id);
begin
  if p_archived and exists (select 1 from public.tasks where queue_id = q.id and status = 'running') then
    raise exception 'A task in this queue is still running' using errcode = '23514';
  end if;
  update public.queues set status = case when p_archived then 'archived' else 'paused' end,
    pause_reason = case when p_archived then null else 'manual' end, resume_at = null
  where id = q.id returning * into q;
  perform private.audit(q.owner_id, 'owner', case when p_archived then 'queue_archived' else 'queue_restored' end,
    'queue', q.id, jsonb_build_object('name', q.name));
  return q.status;
end $$;

-- p_task_ids: every task of the queue that has not started, in the new order.
create function public.reorder_queue(p_queue_id uuid, p_task_ids uuid[]) returns void
language plpgsql security definer set search_path = '' as $$
declare
  q public.queues := private.own_queue(p_queue_id);
  v_open uuid[];
  v_base integer;
begin
  perform 1 from public.tasks where queue_id = q.id for update;
  select coalesce(array_agg(id order by id), '{}') into v_open from public.tasks
  where queue_id = q.id and status in ('draft', 'queued', 'scheduled');
  if v_open is distinct from (select coalesce(array_agg(x order by x), '{}') from unnest(p_task_ids) x) then
    raise exception 'The queue changed in the meantime. Reload and try again.' using errcode = '40001';
  end if;
  select coalesce(max(position), 0) into v_base from public.tasks where queue_id = q.id and id <> all (v_open);
  update public.tasks t set position = v_base + o.n
  from unnest(p_task_ids) with ordinality as o (id, n) where t.id = o.id;
end $$;

-- ---------------------------------------------------------------------------
-- Read models. SECURITY INVOKER: Row Level Security applies as usual.
-- ---------------------------------------------------------------------------

create view public.queue_overview with (security_invoker = true) as
select q.id, q.owner_id, q.project_id, q.name, q.description, q.status, q.pause_reason, q.resume_at, q.scheduled_at,
  q.failure_policy, q.max_concurrency, q.window_start, q.window_end, q.started_at, q.completed_at, q.created_at, q.updated_at,
  p.name as project_name, w.id as worker_id, w.name as worker_name,
  c.total, c.drafts, c.pending, c.running, c.completed, c.failed, c.closed
from public.queues q
join public.projects p on p.id = q.project_id
join public.workers w on w.id = p.worker_id
cross join lateral (
  select count(*)::integer as total,
    count(*) filter (where t.status = 'draft')::integer as drafts,
    count(*) filter (where t.status in ('queued', 'scheduled', 'retry_wait'))::integer as pending,
    count(*) filter (where t.status = 'running')::integer as running,
    count(*) filter (where t.status = 'completed')::integer as completed,
    count(*) filter (where t.status in ('failed', 'blocked', 'interrupted'))::integer as failed,
    count(*) filter (where t.status in ('cancelled', 'skipped'))::integer as closed
  from public.tasks t where t.queue_id = q.id
) c;

-- One request per overview poll instead of seven.
create function public.dashboard_overview() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'server_time', now(),
    'counts', (select coalesce(jsonb_object_agg(s.status, s.n), '{}'::jsonb)
      from (select status, count(*) as n from public.tasks group by status) s),
    'completed_24h', (select count(*) from public.tasks where status = 'completed' and finished_at > now() - interval '24 hours'),
    'workers', (select coalesce(jsonb_agg(to_jsonb(x) order by x.name), '[]'::jsonb) from (
      select w.id, w.name, w.status, w.status_reason, w.last_heartbeat_at, w.usage_limited_until, w.max_concurrency,
        w.cpu_percent, w.ram_percent, w.disk_free_gb,
        (select count(*) from public.task_attempts a where a.worker_id = w.id and a.status = 'running') as running
      from public.workers w where w.status <> 'revoked') x),
    'running', (select coalesce(jsonb_agg(to_jsonb(x) order by x.started_at), '[]'::jsonb) from (
      select t.id, t.title, t.started_at, t.progress, t.cancel_requested_at, p.name as project_name, q.name as queue_name,
        w.name as worker_name, a.lease_expires_at, a.model
      from public.tasks t join public.projects p on p.id = t.project_id join public.workers w on w.id = p.worker_id
      left join public.queues q on q.id = t.queue_id left join public.task_attempts a on a.id = t.current_attempt_id
      where t.status = 'running') x),
    'attention', (select coalesce(jsonb_agg(to_jsonb(x) order by x.finished_at desc), '[]'::jsonb) from (
      select t.id, t.title, t.status, t.failure_class, t.failure_reason, t.finished_at, p.name as project_name
      from public.tasks t join public.projects p on p.id = t.project_id
      where t.status in ('failed', 'blocked', 'interrupted') order by t.finished_at desc nulls last limit 5) x),
    'upcoming', (select coalesce(jsonb_agg(to_jsonb(x) order by x.due_at), '[]'::jsonb) from (
      select t.id, t.title, 'task' as kind, greatest(t.scheduled_at, t.next_attempt_at) as due_at, p.name as project_name
      from public.tasks t join public.projects p on p.id = t.project_id
      where t.status in ('scheduled', 'retry_wait') and greatest(t.scheduled_at, t.next_attempt_at) > now()
      union all
      select q.id, q.name, 'queue', q.scheduled_at, p.name
      from public.queues q join public.projects p on p.id = q.project_id
      where q.status = 'active' and q.scheduled_at > now()
      union all
      select pt.id, pt.name, 'recurring', pt.next_run_at, p.name
      from public.prompt_templates pt join public.projects p on p.id = pt.project_id
      where pt.recurrence_enabled and pt.next_run_at is not null
      order by 4 limit 6) x),
    'queues', (select coalesce(jsonb_agg(to_jsonb(x) order by x.updated_at desc), '[]'::jsonb) from (
      select v.id, v.name, v.status, v.pause_reason, v.resume_at, v.scheduled_at, v.project_name, v.total, v.drafts,
        v.pending, v.running, v.completed, v.failed, v.closed, v.updated_at
      from public.queue_overview v where v.status in ('active', 'paused', 'stopped')
      order by v.updated_at desc limit 8) x),
    'activity', (select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at desc), '[]'::jsonb) from (
      select a.id, a.action, a.entity_type, a.entity_id, a.details, a.created_at from public.audit_logs a
      where a.action <> 'logs_cleaned' order by a.created_at desc limit 10) x)
  )
$$;

-- ---------------------------------------------------------------------------
-- Execution grants. PostgreSQL lets every role run new functions, and older
-- Supabase projects also grant them to anon, so remove both first.
-- ---------------------------------------------------------------------------

revoke all on public.queue_overview from public, anon, authenticated;
grant select on public.queue_overview to authenticated;

do $$
declare
  f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'private' or (n.nspname = 'public' and p.proname in (
      'claim_next_task', 'renew_task_lease', 'complete_task', 'fail_task', 'report_worker_heartbeat',
      'claim_worker_commands', 'acknowledge_worker_command', 'upload_task_logs', 'cleanup_task_logs',
      'generate_recurring_tasks', 'register_worker', 'set_worker_status', 'queue_task', 'run_task_now',
      'unqueue_task', 'cancel_task', 'retry_task', 'skip_task', 'duplicate_task', 'mark_task_interrupted',
      'get_task_wait_reasons', 'import_tasks', 'start_queue', 'pause_queue', 'resume_queue',
      'cancel_queue_pending', 'archive_queue', 'reorder_queue', 'dashboard_overview'))
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    if f::text like 'private.is_owner(%' or f::text like 'private.current_worker_id(%' or f::text not like 'private.%' then
      execute format('grant execute on function %s to authenticated', f);
    end if;
  end loop;
end $$;
