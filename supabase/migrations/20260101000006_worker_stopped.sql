-- A worker that is stopped on purpose says so, and its machine is shown as
-- offline at once instead of after three minutes of silence.
-- No heartbeat means "not running". The next heartbeat brings the machine back.
create function public.report_worker_stopped() returns void
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers := private.require_worker();
begin
  update public.workers set last_heartbeat_at = null where id = w.id;
end $$;

revoke all on function public.report_worker_stopped() from public, anon, authenticated;
grant execute on function public.report_worker_stopped() to authenticated;
