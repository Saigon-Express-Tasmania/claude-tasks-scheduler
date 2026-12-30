-- "Ignore limit and retry": the owner knows better than the last reset estimate,
-- for example after buying more usage. The limit is stored per machine, so it is
-- lifted there. If it still applies, Claude reports it again and the task waits again.
create or replace function public.ignore_usage_limit(p_task_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := private.require_owner();
  v_worker uuid;
  t public.tasks;
begin
  -- The machine first, in the same order as when it reports a result.
  select w.id into v_worker from public.workers w
  join public.projects p on p.worker_id = w.id
  join public.tasks x on x.project_id = p.id
  where x.id = p_task_id and x.owner_id = v_owner for update of w;
  t := private.own_task(p_task_id);
  if t.status not in ('queued', 'retry_wait') or (t.status = 'retry_wait' and t.failure_class is distinct from 'rate_limited') then
    raise exception 'This task is not waiting for a usage limit' using errcode = '23514';
  end if;
  update public.workers set usage_limited_until = null where id = v_worker;
  if t.status = 'retry_wait' then
    t := private.enqueue(t.id, null, t.run_now);
  end if;
  -- Only the pause for the limit ends, not one that needs a decision.
  update public.queues set status = 'active', pause_reason = null, resume_at = null
  where id = t.queue_id and status = 'paused' and pause_reason = 'usage_limit';
  perform private.audit(t.owner_id, 'owner', 'usage_limit_ignored', 'task', t.id, jsonb_build_object('title', t.title));
  return t.status;
end $$;

revoke all on function public.ignore_usage_limit(uuid) from public, anon, authenticated;
grant execute on function public.ignore_usage_limit(uuid) to authenticated;
