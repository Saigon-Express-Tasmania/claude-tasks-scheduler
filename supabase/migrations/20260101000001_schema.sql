-- Claude Code Remote Scheduler: tables, constraints, indexes and triggers.
-- Plain PostgreSQL only. No extensions, no Realtime, no Cron, no Storage.

-- Helpers that must never be reachable through the REST API live here.
create schema if not exists private;
revoke all on schema private from public;

-- ---------------------------------------------------------------------------
-- Identities and settings
-- ---------------------------------------------------------------------------

-- A Supabase Auth user without a row here has no access to anything.
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  role text not null check (role in ('owner', 'worker')),
  display_name text not null default '' check (char_length(display_name) <= 200),
  created_at timestamptz not null default now()
);

create table public.user_settings (
  owner_id uuid primary key references public.profiles (id) on delete cascade,
  timezone text not null default 'UTC' check (char_length(timezone) <= 64),
  theme text not null default 'dark' check (theme in ('dark', 'light', 'system')),
  global_instructions text not null default '' check (char_length(global_instructions) <= 20000),
  quiet_hours_enabled boolean not null default false,
  quiet_hours_start time not null default '22:00',
  quiet_hours_end time not null default '07:00',
  log_retention_days integer not null default 14 check (log_retention_days between 1 and 365),
  max_cloud_log_kb integer not null default 512 check (max_cloud_log_kb between 16 and 10240),
  -- Used only when Claude does not report a reliable reset time.
  usage_limit_retry_minutes integer[] not null default '{15,30,60,120,300}'
    check (cardinality(usage_limit_retry_minutes) between 1 and 12 and 1 <= all (usage_limit_retry_minutes)),
  -- Dashboard polling intervals in seconds. Missing keys fall back to defaults.
  polling jsonb not null default '{}'::jsonb check (jsonb_typeof(polling) = 'object'),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Machines and projects
-- ---------------------------------------------------------------------------

create table public.workers (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  auth_user_id uuid not null unique references public.profiles (id) on delete restrict,
  name text not null check (char_length(name) between 1 and 100),
  status text not null default 'active' check (status in ('active', 'paused', 'disabled', 'revoked')),
  status_reason text,
  max_concurrency integer not null default 1 check (max_concurrency between 1 and 16),
  usage_limited_until timestamptz,
  hostname text,
  os text,
  worker_version text,
  claude_version text,
  last_heartbeat_at timestamptz,
  cpu_percent real,
  ram_percent real,
  ram_total_mb integer,
  disk_free_gb real,
  disk_total_gb real,
  allowed_paths text[] not null default '{}',
  created_at timestamptz not null default now(),
  unique (owner_id, name)
);

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  worker_id uuid not null references public.workers (id) on delete restrict,
  name text not null check (char_length(name) between 1 and 200),
  description text not null default '' check (char_length(description) <= 5000),
  status text not null default 'active' check (status in ('active', 'archived')),
  -- The worker re-validates this against its own local allowlist.
  local_path text not null check (
    local_path like '/%' and char_length(local_path) between 2 and 1000
    and local_path !~ '(^|/)\.\.(/|$)' and local_path !~ '[[:cntrl:]]'
  ),
  git_url text check (git_url is null or char_length(git_url) <= 1000),
  default_model text check (default_model is null or default_model ~ '^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,127}$'),
  default_effort text check (default_effort is null or default_effort in ('low', 'medium', 'high', 'xhigh', 'max')),
  default_permission_profile text not null default 'restricted'
    check (default_permission_profile in ('restricted', 'automatic', 'trusted')),
  instructions text not null default '' check (char_length(instructions) <= 20000),
  default_timeout_minutes integer not null default 120 check (default_timeout_minutes between 1 and 1440),
  default_max_attempts integer not null default 3 check (default_max_attempts between 1 and 20),
  retry_backoff_seconds integer not null default 60 check (retry_backoff_seconds between 5 and 86400),
  test_command text check (test_command is null or (char_length(test_command) between 1 and 1000 and test_command !~ '[[:cntrl:]]')),
  run_tests boolean not null default true,
  -- off: nothing; record: snapshot only; branch: work on a per-task branch.
  git_checkpoint text not null default 'record' check (git_checkpoint in ('off', 'record', 'branch')),
  git_commit boolean not null default false,
  -- Opt-in: resume the same Claude session after an interruption instead of
  -- stopping for inspection.
  auto_resume_interrupted boolean not null default false,
  max_concurrency integer not null default 1 check (max_concurrency between 1 and 16),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, name)
);
create index projects_worker_idx on public.projects (worker_id);

-- ---------------------------------------------------------------------------
-- Templates, queues and tasks
-- ---------------------------------------------------------------------------

create table public.queues (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  project_id uuid not null references public.projects (id) on delete restrict,
  name text not null check (char_length(name) between 1 and 200),
  description text not null default '' check (char_length(description) <= 5000),
  status text not null default 'draft'
    check (status in ('draft', 'active', 'paused', 'stopped', 'completed', 'archived')),
  pause_reason text check (pause_reason is null or pause_reason in
    ('manual', 'task_failed', 'review', 'recovery', 'usage_limit', 'authentication_required',
     'permission_required', 'task_cancelled')),
  resume_at timestamptz,
  scheduled_at timestamptz,
  failure_policy text not null default 'stop'
    check (failure_policy in ('stop', 'retry', 'skip', 'continue', 'pause')),
  max_concurrency integer not null default 1 check (max_concurrency between 1 and 16),
  -- Optional daily execution window in the owner's timezone. May wrap midnight.
  window_start time,
  window_end time,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((window_start is null) = (window_end is null))
);
create index queues_owner_idx on public.queues (owner_id, status);
create index queues_project_idx on public.queues (project_id);

create table public.prompt_templates (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 200),
  description text not null default '' check (char_length(description) <= 5000),
  prompt text not null default '' check (char_length(prompt) <= 500000),
  category text not null default '' check (char_length(category) <= 100),
  tags text[] not null default '{}' check (cardinality(tags) <= 20),
  model text check (model is null or model ~ '^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,127}$'),
  effort text check (effort is null or effort in ('low', 'medium', 'high', 'xhigh', 'max')),
  permission_profile text check (permission_profile is null or permission_profile in ('restricted', 'automatic', 'trusted')),
  -- Recurrence. The local worker turns due templates into tasks, idempotently.
  recurrence_enabled boolean not null default false,
  recurrence_kind text check (recurrence_kind is null or recurrence_kind in ('interval', 'daily', 'weekly')),
  recurrence_interval_hours integer check (recurrence_interval_hours is null or recurrence_interval_hours between 1 and 8760),
  recurrence_time time,
  recurrence_weekdays integer[] check (recurrence_weekdays is null or
    (cardinality(recurrence_weekdays) between 1 and 7 and recurrence_weekdays <@ '{1,2,3,4,5,6,7}'::integer[])),
  project_id uuid references public.projects (id) on delete cascade,
  queue_id uuid references public.queues (id) on delete set null,
  next_run_at timestamptz,
  last_generated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (not recurrence_enabled or (
    project_id is not null and recurrence_kind is not null and
    case recurrence_kind
      when 'interval' then recurrence_interval_hours is not null
      when 'daily' then recurrence_time is not null
      when 'weekly' then recurrence_time is not null and recurrence_weekdays is not null
    end))
);
create index prompt_templates_owner_idx on public.prompt_templates (owner_id, name);
create index prompt_templates_due_idx on public.prompt_templates (next_run_at) where recurrence_enabled;

create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  project_id uuid not null references public.projects (id) on delete restrict,
  queue_id uuid references public.queues (id) on delete restrict,
  position integer not null default 0,
  title text not null check (char_length(title) between 1 and 300),
  prompt text not null default '' check (char_length(prompt) <= 500000),
  category text not null default '' check (char_length(category) <= 100),
  tags text[] not null default '{}' check (cardinality(tags) <= 20),
  priority integer not null default 0 check (priority between -100 and 100),
  status text not null default 'draft' check (status in
    ('draft', 'scheduled', 'queued', 'running', 'retry_wait', 'blocked', 'completed',
     'failed', 'cancelled', 'interrupted', 'skipped')),
  scheduled_at timestamptz,
  -- Set by "Run now": ignore the queue's state, order, schedule and quiet hours.
  -- Explicit dependencies and concurrency limits still apply.
  run_now boolean not null default false,

  -- Execution settings. NULL means "use the project default".
  model text check (model is null or model ~ '^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,127}$'),
  effort text check (effort is null or effort in ('low', 'medium', 'high', 'xhigh', 'max')),
  permission_profile text check (permission_profile is null or permission_profile in ('restricted', 'automatic', 'trusted')),
  timeout_minutes integer check (timeout_minutes is null or timeout_minutes between 1 and 1440),
  max_turns integer check (max_turns is null or max_turns between 1 and 10000),
  max_attempts integer check (max_attempts is null or max_attempts between 1 and 20),
  retry_backoff_seconds integer check (retry_backoff_seconds is null or retry_backoff_seconds between 5 and 86400),
  run_tests boolean,
  git_checkpoint text check (git_checkpoint is null or git_checkpoint in ('off', 'record', 'branch')),
  session_mode text not null default 'fresh' check (session_mode in ('fresh', 'continue_previous', 'resume')),
  resume_session_id text check (resume_session_id is null or resume_session_id ~ '^[A-Za-z0-9_-]{8,128}$'),

  -- Execution state. Written only by database functions.
  attempt_count integer not null default 0,
  retry_count integer not null default 0,
  usage_limit_count integer not null default 0,
  next_attempt_at timestamptz,
  current_attempt_id uuid,
  cancel_requested_at timestamptz,
  claude_session_id text,
  result_summary text,
  failure_class text check (failure_class is null or failure_class in
    ('transient', 'rate_limited', 'authentication_required', 'permission_required',
     'validation_failed', 'permanent', 'interrupted')),
  failure_reason text,
  progress text,
  keep_logs boolean not null default false,
  template_id uuid references public.prompt_templates (id) on delete set null,
  recurrence_key text unique,
  queued_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (session_mode <> 'resume' or resume_session_id is not null),
  check (session_mode <> 'continue_previous' or queue_id is not null)
);
create index tasks_queue_idx on public.tasks (queue_id, position, id);
create index tasks_owner_status_idx on public.tasks (owner_id, status, updated_at desc);
create index tasks_owner_created_idx on public.tasks (owner_id, created_at desc);
create index tasks_owner_finished_idx on public.tasks (owner_id, finished_at desc) where finished_at is not null;
create index tasks_pending_idx on public.tasks (project_id, scheduled_at)
  where status in ('queued', 'scheduled', 'retry_wait', 'running');

create table public.task_dependencies (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  task_id uuid not null references public.tasks (id) on delete cascade,
  depends_on_task_id uuid not null references public.tasks (id) on delete restrict,
  created_at timestamptz not null default now(),
  unique (task_id, depends_on_task_id),
  check (task_id <> depends_on_task_id)
);
create index task_dependencies_reverse_idx on public.task_dependencies (depends_on_task_id);

-- ---------------------------------------------------------------------------
-- Execution records
-- ---------------------------------------------------------------------------

create table public.task_attempts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  task_id uuid not null references public.tasks (id) on delete cascade,
  worker_id uuid not null references public.workers (id) on delete restrict,
  attempt_number integer not null,
  -- Chosen by the worker before it asks for work, so that a claim whose
  -- response was lost can be repeated without claiming a second task.
  claim_id uuid not null,
  lease_token uuid not null default gen_random_uuid(),
  lease_expires_at timestamptz not null,
  status text not null default 'running'
    check (status in ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
  model text,
  effort text,
  permission_profile text,
  claude_session_id text,
  exit_code integer,
  duration_ms bigint,
  num_turns integer,
  cost_usd numeric(12, 4),
  result_summary text,
  failure_class text,
  failure_reason text,
  git_info jsonb,
  test_result jsonb,
  cloud_log_bytes bigint not null default 0,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (task_id, attempt_number),
  unique (worker_id, claim_id)
);
-- A task can never have two live executions, whatever the claiming code does.
create unique index task_attempts_one_running_idx on public.task_attempts (task_id) where status = 'running';
create index task_attempts_worker_running_idx on public.task_attempts (worker_id) where status = 'running';
create index task_attempts_worker_history_idx on public.task_attempts (worker_id, started_at desc);
create index task_attempts_owner_idx on public.task_attempts (owner_id, started_at desc);

alter table public.tasks add constraint tasks_current_attempt_fk
  foreign key (current_attempt_id) references public.task_attempts (id) on delete set null;

create table public.task_logs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  task_id uuid not null references public.tasks (id) on delete cascade,
  attempt_id uuid not null references public.task_attempts (id) on delete cascade,
  seq integer not null check (seq >= 0),
  kind text not null default 'output' check (kind in ('output', 'important')),
  content text not null check (octet_length(content) <= 65536),
  created_at timestamptz not null default now(),
  unique (attempt_id, seq)
);
create index task_logs_task_idx on public.task_logs (task_id);

create table public.execution_sessions (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  project_id uuid not null references public.projects (id) on delete cascade,
  worker_id uuid not null references public.workers (id) on delete cascade,
  claude_session_id text not null,
  last_task_id uuid references public.tasks (id) on delete set null,
  model text,
  run_count integer not null default 1,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  unique (project_id, claude_session_id)
);

create table public.worker_commands (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  worker_id uuid not null references public.workers (id) on delete cascade,
  command text not null check (command in ('cancel_task', 'pause_worker', 'resume_worker', 'disable_worker')),
  task_id uuid references public.tasks (id) on delete cascade,
  attempt_id uuid references public.task_attempts (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'acknowledged', 'failed')),
  result_message text,
  delivery_count integer not null default 0,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  acknowledged_at timestamptz,
  check ((command = 'cancel_task') = (task_id is not null))
);
create index worker_commands_open_idx on public.worker_commands (worker_id, created_at)
  where status in ('pending', 'delivered');
create unique index worker_commands_one_open_cancel_idx on public.worker_commands (attempt_id)
  where command = 'cancel_task' and status in ('pending', 'delivered');
create index worker_commands_task_idx on public.worker_commands (task_id);

create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  actor_id uuid,
  actor_type text not null check (actor_type in ('owner', 'worker', 'system')),
  action text not null,
  entity_type text not null,
  entity_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index audit_logs_owner_idx on public.audit_logs (owner_id, created_at desc);
create index audit_logs_entity_idx on public.audit_logs (entity_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Triggers: integrity that a REST client must not be able to bypass
-- ---------------------------------------------------------------------------

create function private.touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;

create trigger touch before update on public.user_settings for each row execute function private.touch_updated_at();
create trigger touch before update on public.projects for each row execute function private.touch_updated_at();
create trigger touch before update on public.queues for each row execute function private.touch_updated_at();
create trigger touch before update on public.prompt_templates for each row execute function private.touch_updated_at();
create trigger touch before update on public.tasks for each row execute function private.touch_updated_at();

create function private.valid_task_transition(p_from text, p_to text) returns boolean
language sql immutable set search_path = '' as $$
  select p_from = p_to or p_to = any (case p_from
    when 'draft'       then array['queued', 'scheduled', 'cancelled', 'skipped']
    when 'scheduled'   then array['queued', 'draft', 'running', 'blocked', 'cancelled', 'skipped']
    when 'queued'      then array['scheduled', 'draft', 'running', 'blocked', 'cancelled', 'skipped']
    when 'running'     then array['completed', 'failed', 'retry_wait', 'blocked', 'cancelled', 'interrupted', 'skipped', 'queued']
    when 'retry_wait'  then array['queued', 'scheduled', 'draft', 'running', 'cancelled', 'skipped']
    when 'blocked'     then array['queued', 'scheduled', 'draft', 'cancelled', 'skipped']
    when 'failed'      then array['queued', 'scheduled', 'draft', 'cancelled', 'skipped']
    when 'interrupted' then array['queued', 'scheduled', 'draft', 'cancelled', 'skipped']
    when 'cancelled'   then array['queued', 'scheduled', 'draft']
    when 'skipped'     then array['queued', 'scheduled', 'draft']
    else array[]::text[]  -- completed is final; duplicate the task to run it again
  end)
$$;

create function private.check_task() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_project public.projects;
  v_queue public.queues;
begin
  if tg_op = 'UPDATE' then
    if new.owner_id <> old.owner_id then
      raise exception 'A task cannot change owner' using errcode = '42501';
    end if;
    if not private.valid_task_transition(old.status, new.status) then
      raise exception 'Task cannot change from % to %', old.status, new.status using errcode = '23514';
    end if;
    if old.status in ('running', 'completed') and (
      new.prompt, new.title, new.project_id, new.queue_id, new.model, new.effort, new.permission_profile,
      new.timeout_minutes, new.max_turns, new.session_mode, new.resume_session_id
    ) is distinct from (
      old.prompt, old.title, old.project_id, old.queue_id, old.model, old.effort, old.permission_profile,
      old.timeout_minutes, old.max_turns, old.session_mode, old.resume_session_id
    ) then
      raise exception 'A % task cannot be edited', old.status using errcode = '23514';
    end if;
  end if;

  if tg_op = 'INSERT' or new.project_id <> old.project_id or new.queue_id is distinct from old.queue_id then
    select * into v_project from public.projects where id = new.project_id;
    if v_project.owner_id is distinct from new.owner_id then
      raise exception 'Project not found' using errcode = '42501';
    end if;
    if new.queue_id is not null then
      -- Lock the queue so that concurrent inserts receive distinct positions.
      select * into v_queue from public.queues where id = new.queue_id for update;
      if v_queue.owner_id is distinct from new.owner_id then
        raise exception 'Queue not found' using errcode = '42501';
      end if;
      if v_queue.project_id <> new.project_id then
        raise exception 'A task must belong to the same project as its queue' using errcode = '23514';
      end if;
      if new.position = 0 or tg_op = 'UPDATE' then
        select coalesce(max(position), 0) + 1 into new.position
        from public.tasks where queue_id = new.queue_id and id <> new.id;
      end if;
    end if;
  end if;
  return new;
end $$;
create trigger check_task before insert or update on public.tasks
  for each row execute function private.check_task();

create function private.check_project() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.workers w where w.id = new.worker_id and w.owner_id = new.owner_id) then
    raise exception 'Machine not found' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' then
    if new.owner_id <> old.owner_id then
      raise exception 'A project cannot change owner' using errcode = '42501';
    end if;
    if (new.worker_id, new.local_path) is distinct from (old.worker_id, old.local_path)
       and exists (select 1 from public.tasks t where t.project_id = new.id and t.status = 'running') then
      raise exception 'Machine and directory cannot change while a task is running' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
create trigger check_project before insert or update on public.projects
  for each row execute function private.check_project();

create function private.check_queue() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.projects p where p.id = new.project_id and p.owner_id = new.owner_id) then
    raise exception 'Project not found' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and new.project_id <> old.project_id
     and exists (select 1 from public.tasks t where t.queue_id = new.id) then
    raise exception 'A queue that has tasks cannot move to another project' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger check_queue before insert or update on public.queues
  for each row execute function private.check_queue();

create function private.check_template() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.project_id is not null
     and not exists (select 1 from public.projects p where p.id = new.project_id and p.owner_id = new.owner_id) then
    raise exception 'Project not found' using errcode = '42501';
  end if;
  if new.queue_id is not null and not exists (
    select 1 from public.queues q
    where q.id = new.queue_id and q.owner_id = new.owner_id and q.project_id = new.project_id
  ) then
    raise exception 'Queue not found in this project' using errcode = '42501';
  end if;
  if new.recurrence_enabled and (
    tg_op = 'INSERT' or new.next_run_at is null or not old.recurrence_enabled
    or (new.recurrence_kind, new.recurrence_interval_hours, new.recurrence_time, new.recurrence_weekdays)
       is distinct from (old.recurrence_kind, old.recurrence_interval_hours, old.recurrence_time, old.recurrence_weekdays)
  ) then
    new.next_run_at := private.next_recurrence(new, now());
  elsif not new.recurrence_enabled then
    new.next_run_at := null;
  end if;
  return new;
end $$;

-- Next occurrence strictly after p_after, in the owner's timezone.
create function private.next_recurrence(p_template public.prompt_templates, p_after timestamptz)
returns timestamptz
language plpgsql stable security definer set search_path = '' as $$
declare
  v_tz text;
  v_day date;
  v_candidate timestamptz;
begin
  if p_template.recurrence_kind = 'interval' then
    return p_after + make_interval(hours => p_template.recurrence_interval_hours);
  end if;
  select s.timezone into v_tz from public.user_settings s where s.owner_id = p_template.owner_id;
  v_tz := coalesce(v_tz, 'UTC');
  v_day := (p_after at time zone v_tz)::date;
  for i in 0..8 loop
    v_candidate := ((v_day + i) + p_template.recurrence_time) at time zone v_tz;
    if v_candidate > p_after and (
      p_template.recurrence_kind = 'daily'
      or extract(isodow from v_day + i)::integer = any (p_template.recurrence_weekdays)
    ) then
      return v_candidate;
    end if;
  end loop;
  return null;
end $$;
create trigger check_template before insert or update on public.prompt_templates
  for each row execute function private.check_template();

create function private.check_dependency() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (select count(*) from public.tasks t
      where t.id in (new.task_id, new.depends_on_task_id) and t.owner_id = new.owner_id) <> 2 then
    raise exception 'Task not found' using errcode = '42501';
  end if;
  -- Serialise dependency edits per owner so two inserts cannot form a cycle.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.owner_id::text, 71));
  if exists (
    with recursive upstream (id) as (
      select new.depends_on_task_id
      union
      select d.depends_on_task_id from public.task_dependencies d join upstream u on d.task_id = u.id
    )
    select 1 from upstream where id = new.task_id
  ) then
    raise exception 'This dependency would create a cycle' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger check_dependency before insert or update on public.task_dependencies
  for each row execute function private.check_dependency();

create function private.check_settings() returns trigger
language plpgsql set search_path = '' as $$
begin
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = new.timezone) then
    raise exception 'Unknown timezone: %', new.timezone using errcode = '23514';
  end if;
  return new;
end $$;
create trigger check_settings before insert or update of timezone on public.user_settings
  for each row execute function private.check_settings();
