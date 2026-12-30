-- A usage limit belongs to a Claude account, not to the computer. When the
-- worker sees that another account is logged in, waiting for the old account's
-- reset makes no sense. The worker only says that the account changed, never which
-- account it is. Pauses for any other reason stay as they are.
create or replace function public.report_claude_account_changed() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers := private.require_worker();
  v_queue uuid;
  v_tasks integer;
  v_queues integer := 0;
begin
  update public.tasks t set next_attempt_at = null
  from public.projects p
  where p.id = t.project_id and p.worker_id = w.id and t.status = 'retry_wait' and t.failure_class = 'rate_limited';
  get diagnostics v_tasks = row_count;
  update public.workers set usage_limited_until = null where id = w.id;
  for v_queue in
    update public.queues q set status = 'active', pause_reason = null, resume_at = null
    from public.projects p
    where p.id = q.project_id and p.worker_id = w.id and q.status = 'paused' and q.pause_reason = 'usage_limit'
    returning q.id
  loop
    v_queues := v_queues + 1;
    perform private.settle_queue(v_queue);
  end loop;
  perform private.audit(w.owner_id, 'worker', 'claude_account_changed', 'worker', w.id,
    jsonb_build_object('name', w.name, 'tasks', v_tasks, 'queues', v_queues));
  return jsonb_build_object('tasks', v_tasks, 'queues', v_queues);
end $$;

revoke all on function public.report_claude_account_changed() from public, anon, authenticated;
grant execute on function public.report_claude_account_changed() to authenticated;
