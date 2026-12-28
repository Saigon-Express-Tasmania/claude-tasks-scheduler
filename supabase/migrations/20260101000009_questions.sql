-- Claude can stop a task to ask its owner something. The dashboard lists the
-- questions, and the task continues with the answers once all are given.
--
-- A question is 'open' while its task waits for it, 'answered', or 'closed' when
-- the task was retried, skipped or cancelled without an answer.
create table if not exists public.task_questions (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  task_id uuid not null references public.tasks (id) on delete cascade,
  attempt_id uuid not null references public.task_attempts (id) on delete cascade,
  attempt_number integer not null,
  position integer not null,
  header text not null default '' check (char_length(header) <= 60),
  question text not null check (char_length(question) between 1 and 2000),
  -- [{label, description}], empty when there is nothing to choose from.
  options jsonb not null default '[]'::jsonb check (jsonb_typeof(options) = 'array'),
  multi_select boolean not null default false,
  status text not null default 'open' check (status in ('open', 'answered', 'closed')),
  choices text[] not null default '{}',
  answer text not null default '' check (char_length(answer) <= 10000),
  created_at timestamptz not null default now(),
  answered_at timestamptz,
  unique (attempt_id, position),
  check (status <> 'answered' or (answered_at is not null and (cardinality(choices) > 0 or answer <> '')))
);
create index if not exists task_questions_task_idx on public.task_questions (task_id, attempt_number, position);
create index if not exists task_questions_owner_idx on public.task_questions (owner_id, status, created_at desc);

-- Read by the owner, written only by functions. A machine receives the answers
-- with the task it claims.
alter table public.task_questions enable row level security;
revoke all on public.task_questions from public, anon, authenticated;
grant select on public.task_questions to authenticated;
drop policy if exists owner_select on public.task_questions;
create policy owner_select on public.task_questions for select to authenticated
  using (owner_id = (select auth.uid()) and (select private.is_owner())
         -- Archived tasks are hidden, and so are their questions.
         and exists (select 1 from public.tasks t where t.id = task_questions.task_id));

-- However a waiting task moves on, its unanswered questions go with that. A task
-- that its queue skipped (failure policy 'skip') still waits for the answer.
create or replace function private.close_questions() returns trigger
language plpgsql set search_path = '' as $$
begin
  update public.task_questions set status = 'closed' where task_id = new.id and status = 'open';
  return null;
end $$;
create or replace trigger close_questions after update of status on public.tasks for each row
  when (old.status in ('blocked', 'skipped') and new.status <> old.status)
  execute function private.close_questions();

-- As before, except that Claude's questions are stored with the failed attempt:
-- p_failure.questions = [{question, header, multi_select, options: [{label, description}]}].
-- Whatever is malformed is left out, because an error here would keep the
-- machine from ever reporting its result.
create or replace function public.fail_task(p_attempt_id uuid, p_lease_token uuid, p_failure jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  w public.workers := private.require_worker();
  a public.task_attempts := private.require_attempt(w.id, p_attempt_id, p_lease_token);
  r jsonb;
  v_count integer;
begin
  if a.status in ('failed', 'cancelled', 'interrupted') then
    return jsonb_build_object('already', true, 'task_status', (select status from public.tasks where id = a.task_id));
  elsif a.status <> 'running' then
    raise exception 'stale_lease' using errcode = 'PT409', detail = 'This attempt is already ' || a.status || '.';
  end if;
  r := private.fail_attempt(a, p_failure, 'worker');

  if p_failure ->> 'failure_class' = 'permission_required' and r ->> 'task_status' in ('blocked', 'skipped') then
    insert into public.task_questions (owner_id, task_id, attempt_id, attempt_number, position,
                                       header, question, multi_select, options)
    select a.owner_id, a.task_id, a.id, a.attempt_number, row_number() over (order by x.n),
      left(coalesce(x.q ->> 'header', ''), 60), left(x.q ->> 'question', 2000),
      coalesce(x.q ->> 'multi_select', '') = 'true',
      (select coalesce(jsonb_agg(jsonb_build_object('label', left(o.v ->> 'label', 200),
                'description', left(coalesce(o.v ->> 'description', ''), 500)) order by o.n), '[]'::jsonb)
       from jsonb_array_elements(case when jsonb_typeof(x.q -> 'options') = 'array' then x.q -> 'options' else '[]'::jsonb end)
            with ordinality as o (v, n)
       where o.n <= 12 and btrim(o.v ->> 'label', E' \t\r\n') <> '')
    from jsonb_array_elements(case when jsonb_typeof(p_failure -> 'questions') = 'array' then p_failure -> 'questions' else '[]'::jsonb end)
         with ordinality as x (q, n)
    where x.n <= 10 and btrim(x.q ->> 'question', E' \t\r\n') <> '';
    get diagnostics v_count = row_count;
    r := r || jsonb_build_object('questions', v_count);
  end if;
  return r;
end $$;

-- Saves the answer to one question: chosen labels, own words, or both. The last
-- answer puts the task back in line. Until the machine picks the task up, an
-- answer can still be changed. Returns the questions of the task that remain.
create or replace function public.answer_question(p_question_id uuid, p_choices text[] default '{}', p_answer text default '')
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := private.require_owner();
  q public.task_questions;
  t public.tasks;
  v_choices text[] := array_remove(coalesce(p_choices, '{}'), null);
  v_answer text := btrim(coalesce(p_answer, ''), E' \t\r\n');
begin
  select * into q from public.task_questions where id = p_question_id and owner_id = v_owner;
  if not found then
    raise exception 'Question not found' using errcode = 'P0002';
  end if;
  -- Locks the task, so neither a claim nor another answer can come in between.
  t := private.own_task(q.task_id);
  select * into q from public.task_questions where id = p_question_id;
  if q.status = 'closed' then
    raise exception 'This question is closed, because the task went on without an answer' using errcode = '23514';
  elsif t.attempt_count > q.attempt_number then
    raise exception 'The task has already continued with your earlier answer' using errcode = '23514';
  elsif cardinality(v_choices) = 0 and v_answer = '' then
    raise exception 'Choose an option or write an answer' using errcode = '22023';
  elsif char_length(v_answer) > 10000 then
    raise exception 'The answer is longer than 10,000 characters' using errcode = '22023';
  elsif cardinality(v_choices) > 1 and not q.multi_select then
    raise exception 'Only one option can be chosen here' using errcode = '22023';
  elsif not v_choices <@ array(select o ->> 'label' from jsonb_array_elements(q.options) o) then
    raise exception 'This is not one of the options' using errcode = '22023';
  end if;

  update public.task_questions set status = 'answered', choices = v_choices, answer = v_answer, answered_at = now()
  where id = q.id;
  perform private.audit(v_owner, 'owner', 'question_answered', 'task', t.id, jsonb_build_object('title', t.title));

  if t.status in ('blocked', 'skipped')
      and not exists (select 1 from public.task_questions x where x.task_id = t.id and x.status = 'open') then
    t := private.enqueue(t.id, null, t.run_now);
    perform private.release_queue(t.queue_id);
  end if;
  return jsonb_build_object('task_status', t.status, 'open', (
    select coalesce(jsonb_agg(to_jsonb(v) order by v.position), '[]'::jsonb)
    from public.question_overview v where v.task_id = t.id and v.status = 'open'));
end $$;

-- As before, except for 'answers': everything the owner has answered for this
-- task. All of it every time, because a new session does not know the old one.
create or replace function private.attempt_payload(p_attempt_id uuid) returns jsonb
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
    'answers', (select coalesce(jsonb_agg(jsonb_build_object('question', x.question, 'choices', x.choices,
        'answer', x.answer, 'attempt_number', x.attempt_number) order by x.attempt_number, x.position), '[]'::jsonb)
      from public.task_questions x where x.task_id = t.id and x.status = 'answered'),
    'previous_task_title', prev.title, 'previous_task_result', prev.result_summary,
    'timezone', coalesce(s.timezone, 'UTC')
  );
end $$;

-- total: how many questions Claude asked at once. continued_at: when a machine
-- next picked the task up, and with it the answer.
create or replace view public.question_overview with (security_invoker = true) as
select q.id, q.task_id, q.attempt_number, q.position, q.header, q.question, q.options, q.multi_select,
  q.status, q.choices, q.answer, q.created_at, q.answered_at,
  t.title as task_title, t.status as task_status, p.name as project_name, t.queue_id, u.name as queue_name,
  (select count(*)::integer from public.task_questions x where x.attempt_id = q.attempt_id) as total,
  (select min(x.started_at) from public.task_attempts x
   where x.task_id = q.task_id and x.attempt_number > q.attempt_number) as continued_at
from public.task_questions q
join public.tasks t on t.id = q.task_id
join public.projects p on p.id = t.project_id
left join public.queues u on u.id = t.queue_id;

revoke all on public.question_overview from public, anon, authenticated;
grant select on public.question_overview to authenticated;
revoke all on function private.close_questions(), private.attempt_payload(uuid), public.fail_task(uuid, uuid, jsonb),
  public.answer_question(uuid, text[], text) from public, anon, authenticated;
grant execute on function public.fail_task(uuid, uuid, jsonb), public.answer_question(uuid, text[], text) to authenticated;
