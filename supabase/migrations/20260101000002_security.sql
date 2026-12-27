-- Authorization: who the caller is, what they can read, and which columns the
-- dashboard may write directly. Everything else goes through functions.

create function private.is_owner() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and role = 'owner')
$$;

-- NULL for owners, unknown users and revoked machines.
create function private.current_worker_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select id from public.workers where auth_user_id = (select auth.uid()) and status <> 'revoked'
$$;

create function private.audit(
  p_owner uuid, p_actor_type text, p_action text, p_entity_type text, p_entity_id uuid,
  p_details jsonb default '{}'::jsonb
) returns void
language sql security definer set search_path = '' as $$
  insert into public.audit_logs (owner_id, actor_id, actor_type, action, entity_type, entity_id, details)
  values (p_owner, (select auth.uid()), p_actor_type, p_action, p_entity_type, p_entity_id, coalesce(p_details, '{}'::jsonb))
$$;

-- Run once from the SQL editor to turn an existing Auth user into the owner:
--   select private.make_owner('you@example.com');
create function private.make_owner(p_email text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid;
begin
  select id into v_user from auth.users where lower(email) = lower(trim(p_email));
  if v_user is null then
    raise exception 'No Supabase Auth user has the email %. Create it under Authentication > Users first.', p_email;
  end if;
  if exists (select 1 from public.profiles where id = v_user and role = 'worker') then
    raise exception 'This user is already a worker identity. Use a separate account for the owner.';
  end if;
  insert into public.profiles (id, role, display_name) values (v_user, 'owner', p_email)
  on conflict (id) do nothing;
  insert into public.user_settings (owner_id, global_instructions)
  values (v_user, private.default_instructions())
  on conflict (owner_id) do nothing;
  return v_user;
end $$;

create function private.default_instructions() returns text
language sql immutable set search_path = '' as $$
  select 'The user is unavailable and expects autonomous development.

- Do not ask unnecessary clarification questions.
- Make reasonable technical decisions independently.
- Prefer maintainable and reliable implementations.
- Document important assumptions.
- Implement rather than merely propose.
- Investigate ordinary errors independently.
- Install permitted development dependencies.
- Run tests.
- Fix discovered problems.
- Verify completed functionality.
- Preserve existing user data.
- Avoid unrelated modifications.
- Prefer reversible changes.
- Do not falsely report successful execution.
- Do not deploy to production unless explicitly authorized.

If an indispensable decision cannot safely be inferred, report the blocker and finish any independent work. Do not wait indefinitely for user input.'
$$;

-- ---------------------------------------------------------------------------
-- Row Level Security: default deny, then owner-scoped and worker-scoped reads
-- ---------------------------------------------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array[
    'profiles', 'user_settings', 'workers', 'projects', 'queues', 'prompt_templates', 'tasks',
    'task_dependencies', 'task_attempts', 'task_logs', 'execution_sessions', 'worker_commands', 'audit_logs'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    -- Projects created before Supabase's opt-in change grant everything by
    -- default, so start from nothing either way.
    execute format('revoke all on public.%I from public, anon, authenticated', t);
  end loop;

  foreach t in array array[
    'user_settings', 'workers', 'projects', 'queues', 'prompt_templates', 'tasks',
    'task_dependencies', 'task_attempts', 'task_logs', 'execution_sessions', 'worker_commands', 'audit_logs'
  ] loop
    execute format(
      'create policy owner_select on public.%I for select to authenticated
         using (owner_id = (select auth.uid()) and (select private.is_owner()))', t);
  end loop;

  foreach t in array array['projects', 'queues', 'prompt_templates', 'tasks', 'task_dependencies'] loop
    execute format(
      'create policy owner_insert on public.%I for insert to authenticated
         with check (owner_id = (select auth.uid()) and (select private.is_owner()))', t);
  end loop;

  foreach t in array array['user_settings', 'workers', 'projects', 'queues', 'prompt_templates', 'tasks'] loop
    execute format(
      'create policy owner_update on public.%I for update to authenticated
         using (owner_id = (select auth.uid()) and (select private.is_owner()))
         with check (owner_id = (select auth.uid()) and (select private.is_owner()))', t);
  end loop;

  foreach t in array array['prompt_templates', 'task_dependencies'] loop
    execute format(
      'create policy owner_delete on public.%I for delete to authenticated
         using (owner_id = (select auth.uid()) and (select private.is_owner()))', t);
  end loop;
end $$;

create policy own_profile on public.profiles for select to authenticated
  using (id = (select auth.uid()));

-- Only drafts and tasks that never ran can be deleted, so history is preserved.
create policy owner_delete on public.tasks for delete to authenticated
  using (owner_id = (select auth.uid()) and (select private.is_owner())
         and attempt_count = 0 and status in ('draft', 'cancelled', 'skipped'));
create policy owner_delete on public.queues for delete to authenticated
  using (owner_id = (select auth.uid()) and (select private.is_owner()));
create policy owner_delete on public.projects for delete to authenticated
  using (owner_id = (select auth.uid()) and (select private.is_owner()));

-- Workers read their own record and assigned projects. Tasks, logs, results
-- and commands are available to them only through the lease-checked functions.
create policy worker_select_self on public.workers for select to authenticated
  using (id = (select private.current_worker_id()));
create policy worker_select_projects on public.projects for select to authenticated
  using (worker_id = (select private.current_worker_id()));

-- ---------------------------------------------------------------------------
-- Grants. Status, lease and result columns are deliberately missing from the
-- insert/update lists: only database functions may change them.
-- ---------------------------------------------------------------------------

grant usage on schema public to authenticated;
grant usage on schema private to authenticated;

grant select on public.profiles, public.user_settings, public.workers, public.projects, public.queues,
  public.prompt_templates, public.tasks, public.task_dependencies, public.task_logs,
  public.execution_sessions, public.worker_commands, public.audit_logs to authenticated;

-- lease_token and claim_id stay hidden.
grant select (id, owner_id, task_id, worker_id, attempt_number, lease_expires_at, status, model, effort,
  permission_profile, claude_session_id, exit_code, duration_ms, num_turns, cost_usd, result_summary,
  failure_class, failure_reason, git_info, test_result, cloud_log_bytes, started_at, finished_at)
  on public.task_attempts to authenticated;

grant update (timezone, theme, global_instructions, quiet_hours_enabled, quiet_hours_start, quiet_hours_end,
  log_retention_days, max_cloud_log_kb, usage_limit_retry_minutes, polling)
  on public.user_settings to authenticated;

grant update (name, max_concurrency) on public.workers to authenticated;

grant insert (id, owner_id, worker_id, name, description, status, local_path, git_url, default_model, default_effort,
  default_permission_profile, instructions, default_timeout_minutes, default_max_attempts, retry_backoff_seconds,
  test_command, run_tests, git_checkpoint, git_commit, auto_resume_interrupted, max_concurrency)
  on public.projects to authenticated;
grant update (worker_id, name, description, status, local_path, git_url, default_model, default_effort,
  default_permission_profile, instructions, default_timeout_minutes, default_max_attempts, retry_backoff_seconds,
  test_command, run_tests, git_checkpoint, git_commit, auto_resume_interrupted, max_concurrency)
  on public.projects to authenticated;
grant delete on public.projects to authenticated;

grant insert (id, owner_id, project_id, name, description, failure_policy, max_concurrency, window_start, window_end)
  on public.queues to authenticated;
grant update (project_id, name, description, failure_policy, max_concurrency, window_start, window_end)
  on public.queues to authenticated;
grant delete on public.queues to authenticated;

grant insert (id, owner_id, name, description, prompt, category, tags, model, effort, permission_profile,
  recurrence_enabled, recurrence_kind, recurrence_interval_hours, recurrence_time, recurrence_weekdays,
  project_id, queue_id) on public.prompt_templates to authenticated;
grant update (name, description, prompt, category, tags, model, effort, permission_profile,
  recurrence_enabled, recurrence_kind, recurrence_interval_hours, recurrence_time, recurrence_weekdays,
  project_id, queue_id) on public.prompt_templates to authenticated;
grant delete on public.prompt_templates to authenticated;

grant insert (id, owner_id, project_id, queue_id, title, prompt, category, tags, priority, model, effort,
  permission_profile, timeout_minutes, max_turns, max_attempts, retry_backoff_seconds, run_tests, git_checkpoint,
  session_mode, resume_session_id, keep_logs, template_id) on public.tasks to authenticated;
grant update (project_id, queue_id, title, prompt, category, tags, priority, model, effort,
  permission_profile, timeout_minutes, max_turns, max_attempts, retry_backoff_seconds, run_tests, git_checkpoint,
  session_mode, resume_session_id, keep_logs) on public.tasks to authenticated;
grant delete on public.tasks to authenticated;

grant insert (id, owner_id, task_id, depends_on_task_id) on public.task_dependencies to authenticated;
grant delete on public.task_dependencies to authenticated;
