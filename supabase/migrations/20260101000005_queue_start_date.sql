-- Lets the owner set a queue's earliest start as a setting, without starting it.
-- private.task_wait_reasons already holds every task back until this time.
grant insert (scheduled_at), update (scheduled_at) on public.queues to authenticated;
