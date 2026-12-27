-- Finished tasks can be archived. An archived task is kept, with its result and
-- attempts, but the dashboard no longer sees it: Row Level Security hides it, so
-- it is missing from every list, count and history without any filter there.
-- To bring tasks back, set archived_at to null in the SQL editor.
alter table public.tasks add column if not exists archived_at timestamptz
  check (archived_at is null or status in ('completed', 'cancelled', 'skipped'));

-- Policies run with the caller's rights, and the caller cannot see archived tasks.
create or replace function private.is_archived_task(p_task_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.tasks
                 where id = p_task_id and owner_id = (select auth.uid()) and archived_at is not null)
$$;

alter policy owner_select on public.tasks
  using (owner_id = (select auth.uid()) and (select private.is_owner()) and archived_at is null);
-- The policy above applies to the subquery as well.
alter policy owner_select on public.task_attempts
  using (owner_id = (select auth.uid()) and (select private.is_owner())
         and exists (select 1 from public.tasks t where t.id = task_attempts.task_id));
alter policy owner_select on public.audit_logs
  using (owner_id = (select auth.uid()) and (select private.is_owner())
         and (entity_type <> 'task' or entity_id is null or not private.is_archived_task(entity_id)));

-- As before, except that an archived task counts as not found. A page that was
-- open before the task was archived therefore cannot retry it.
create or replace function private.own_task(p_task_id uuid) returns public.tasks
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := private.require_owner();
  t public.tasks;
begin
  select * into t from public.tasks where id = p_task_id and owner_id = v_owner and archived_at is null for update;
  if not found then
    raise exception 'Task not found' using errcode = 'P0002';
  end if;
  return t;
end $$;

-- Archives those of the given tasks that are finished and returns how many. A
-- cancelled task that still holds back an unfinished one stays visible, because
-- otherwise nothing would show what that task is waiting for.
create or replace function public.archive_tasks(p_task_ids uuid[]) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := private.require_owner();
  v_count integer;
begin
  update public.tasks t set archived_at = now()
  where t.id = any (p_task_ids) and t.owner_id = v_owner and t.archived_at is null
    and t.status in ('completed', 'cancelled', 'skipped')
    and not (t.status = 'cancelled' and exists (
      select 1 from public.task_dependencies td join public.tasks d on d.id = td.task_id
      where td.depends_on_task_id = t.id and d.status not in ('completed', 'cancelled', 'skipped')));
  get diagnostics v_count = row_count;
  if v_count > 0 then
    perform private.audit(v_owner, 'owner', 'tasks_archived', 'task', null, jsonb_build_object('count', v_count));
  end if;
  return v_count;
end $$;

revoke all on function private.is_archived_task(uuid), public.archive_tasks(uuid[]) from public, anon, authenticated;
grant execute on function private.is_archived_task(uuid), public.archive_tasks(uuid[]) to authenticated;
