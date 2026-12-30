"""Schema, authorization and scheduling rules, tested over HTTP on real PostgreSQL."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from conftest import Owner, RpcError

TABLES = ["profiles", "user_settings", "workers", "projects", "queues", "prompt_templates", "tasks", "task_dependencies",
          "task_attempts", "task_logs", "execution_sessions", "worker_commands", "audit_logs", "queue_overview",
          "task_questions", "question_overview"]


def claim(worker, claim_id=None) -> dict:
    return worker.rpc("claim_next_task", p_claim_id=claim_id or str(uuid.uuid4()))


def lease(job: dict) -> dict:
    return {"p_attempt_id": job["attempt_id"], "p_lease_token": job["lease_token"]}


def complete(worker, job, **result) -> dict:
    return worker.rpc("complete_task", **lease(job), p_result={"result_summary": "done", **result})


def fail(worker, job, failure_class="permanent", **values) -> dict:
    return worker.rpc("fail_task", **lease(job), p_failure={"failure_class": failure_class, "failure_reason": "boom", **values})


@pytest.fixture
def setup(owner):
    worker_id, worker = owner.worker()
    return owner, worker_id, worker, owner.project(worker_id)


# --- Authentication and isolation ---------------------------------------------


def test_login_requires_correct_password(stack):
    _, email, _ = stack.user("someone")
    with pytest.raises(RpcError):
        stack.login(email, "wrong")


def test_anonymous_has_no_access(stack):
    anonymous = stack.anonymous()
    for table in TABLES:
        with pytest.raises(RpcError) as error:
            anonymous.get(table)
        assert error.value.code == "42501", table
    open_to_anon = stack.sql("""
        select p.oid::regprocedure::text as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public', 'private') and has_function_privilege('anon', p.oid, 'execute')""")
    assert open_to_anon == []


def test_every_table_has_row_level_security(stack):
    assert stack.sql("""select relname from pg_class where relnamespace = 'public'::regnamespace
                        and relkind = 'r' and not relrowsecurity""") == []


def test_authenticated_cannot_run_private_functions(stack):
    allowed = stack.sql("""select p.proname from pg_proc p where p.pronamespace = 'private'::regnamespace
                           and has_function_privilege('authenticated', p.oid, 'execute') order by 1""")
    assert [r["proname"] for r in allowed] == ["current_worker_id", "is_archived_task", "is_owner"]


def test_definer_functions_pin_the_search_path(stack):
    assert stack.sql("""select proname from pg_proc where pronamespace in ('public'::regnamespace, 'private'::regnamespace)
                        and prosecdef and not coalesce(proconfig @> array['search_path=""'], false)""") == []


def test_user_without_profile_sees_nothing(stack, setup):
    _, email, password = stack.user("stranger")
    stranger = stack.login(email, password)
    assert all(stranger.get(table) == [] for table in TABLES if table != "task_attempts")
    for call in (lambda: claim(stranger), lambda: stranger.rpc("register_worker", p_name="x", p_email=email)):
        with pytest.raises(RpcError) as error:
            call()
        assert error.value.code == "42501"


def test_owners_are_isolated(stack, setup):
    owner, worker_id, _, project = setup
    task = owner.task(project)
    other = Owner(stack)
    assert other.api.get("tasks") == [] and other.api.get("workers") == [] and other.api.get("projects") == []
    assert other.api.patch("tasks", task, title="stolen") == []
    assert other.api.delete("tasks", task) == []
    with pytest.raises(RpcError):
        other.api.rpc("queue_task", p_task_id=task)
    with pytest.raises(RpcError):
        other.task(project)  # someone else's project
    with pytest.raises(RpcError):
        other.project(worker_id)  # someone else's machine
    with pytest.raises(RpcError):
        other.api.insert("queues", owner_id=owner.id, project_id=project, name="forged owner")


def test_workers_see_only_their_own_records(setup):
    owner, worker_id, worker, project = setup
    other_id, other = owner.worker()
    owner.api.rpc("queue_task", p_task_id=owner.task(project))
    assert [w["id"] for w in worker.get("workers", select="id")] == [worker_id]
    assert [p["id"] for p in worker.get("projects", select="id")] == [project]
    assert other.get("projects", select="id") == []
    for table in ("tasks", "queues", "audit_logs", "user_settings", "task_logs", "worker_commands", "task_questions"):
        assert worker.get(table, select="owner_id") == [], table

    assert claim(other)["task"] is None  # not this machine's project
    job = claim(worker)["task"]
    for call in ("complete_task", "fail_task"):
        key = "p_result" if call == "complete_task" else "p_failure"
        with pytest.raises(RpcError) as error:
            other.rpc(call, **lease(job), **{key: {}})
        assert error.value.message == "stale_lease"


def test_workers_cannot_act_as_owner(setup):
    owner, worker_id, worker, project = setup
    task = owner.task(project)
    for name, args in [("queue_task", {"p_task_id": task}), ("set_worker_status", {"p_worker_id": worker_id, "p_action": "resume"}),
                       ("register_worker", {"p_name": "x", "p_email": "x"})]:
        with pytest.raises(RpcError) as error:
            worker.rpc(name, **args)
        assert error.value.code == "42501"
    with pytest.raises(RpcError):
        worker.insert("tasks", owner_id=owner.id, project_id=project, title="x")
    assert worker.patch("projects", project, local_path="/etc") == []


def test_protected_columns_cannot_be_written_or_read(setup):
    owner, _, _, project = setup
    task = owner.task(project)
    for values in ({"status": "completed"}, {"claude_session_id": "x"}, {"attempt_count": 5}, {"position": 3}):
        with pytest.raises(RpcError) as error:
            owner.api.patch("tasks", task, **values)
        assert error.value.code == "42501"
    with pytest.raises(RpcError):
        owner.task(project, status="queued")
    with pytest.raises(RpcError):
        owner.api.get("task_attempts", select="lease_token")


def test_project_path_is_validated(setup):
    owner, worker_id, _, _ = setup
    for path in ("relative/path", "/srv/../etc", "/srv/game/..", "/", "/srv/a\nb"):
        with pytest.raises(RpcError):
            owner.project(worker_id, local_path=path)


# --- Drafts, queues and order ----------------------------------------------------


def test_new_prompts_stay_drafts(setup):
    owner, _, worker, project = setup
    task = owner.task(project)
    assert owner.status(task) == "draft"
    assert claim(worker) | {"server_time": 0} == {"task": None, "reason": "idle", "server_time": 0, "next_due_at": None, "recurring_due": False}
    with pytest.raises(RpcError, match="empty"):
        owner.api.rpc("queue_task", p_task_id=owner.task(project, prompt="  \n"))


def test_queue_runs_strictly_in_order(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project)
    tasks = owner.tasks(project, queue, 5)
    assert owner.api.rpc("start_queue", p_queue_id=queue) == 5
    for index, task in enumerate(tasks):
        job = claim(worker)["task"]
        assert job["task_id"] == task
        assert job["previous_task_result"] == (f"result {index - 1}" if index else None)
        assert claim(worker)["reason"] == "idle"
        outcome = complete(worker, job, result_summary=f"result {index}")
        assert outcome["queue_status"] == ("completed" if index == 4 else "active")
    assert claim(worker)["reason"] == "idle"
    overview = owner.row("queue_overview", queue)
    assert (overview["completed"], overview["total"], overview["status"]) == (5, 5, "completed")


def test_failed_task_holds_the_queue_until_retried(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project)
    first, second = owner.tasks(project, queue, 2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    assert fail(worker, claim(worker)["task"]) | {"next_attempt_at": None} == {
        "task_status": "failed", "already": False, "queue_status": "stopped", "next_attempt_at": None}
    assert claim(worker)["task"] is None
    # Resuming alone must not jump over the failed task.
    owner.api.rpc("resume_queue", p_queue_id=queue)
    assert claim(worker)["task"] is None
    reasons = owner.api.rpc("get_task_wait_reasons", p_task_id=second)
    assert {"code": "earlier_task", "task_id": first, "title": "Task 1", "status": "failed"} in reasons
    owner.api.rpc("retry_task", p_task_id=first)
    job = claim(worker)["task"]
    assert job["task_id"] == first and job["attempt_number"] == 2 and job["previous_failure"]["reason"] == "boom"
    complete(worker, job)
    assert claim(worker)["task"]["task_id"] == second


@pytest.mark.parametrize("policy, first_status, queue_status, second_runs", [
    ("stop", "failed", "stopped", False),
    ("pause", "failed", "paused", False),
    ("skip", "skipped", "active", True),
    ("continue", "failed", "active", True),
])
def test_failure_policies(setup, policy, first_status, queue_status, second_runs):
    owner, _, worker, project = setup
    queue = owner.queue(project, failure_policy=policy)
    first, second = owner.tasks(project, queue, 2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    fail(worker, claim(worker)["task"])
    assert owner.status(first) == first_status
    assert owner.row("queues", queue)["status"] == queue_status
    assert (claim(worker)["task"] is not None) == second_runs


def test_retry_policy_retries_then_stops(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project, failure_policy="retry")
    task = owner.task(project, queue, max_attempts=2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    assert fail(worker, claim(worker)["task"], "validation_failed")["task_status"] == "retry_wait"
    assert claim(worker)["task"] is None  # backoff
    owner.stack.sql("update tasks set next_attempt_at = now() where id = $1", task)
    assert fail(worker, claim(worker)["task"], "validation_failed")["task_status"] == "failed"
    assert owner.row("queues", queue)["status"] == "stopped"


def test_continue_policy_keeps_dependents_blocked(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project, failure_policy="continue")
    a, b, c = owner.tasks(project, queue, 3)
    owner.api.insert("task_dependencies", owner_id=owner.id, task_id=b, depends_on_task_id=a)
    owner.api.rpc("start_queue", p_queue_id=queue)
    fail(worker, claim(worker)["task"])
    job = claim(worker)["task"]
    assert job["task_id"] == c
    assert complete(worker, job)["queue_status"] == "stopped"  # b can never run on its own
    assert claim(worker)["task"] is None


def test_dependencies_across_queues_and_cycles(setup):
    owner, _, worker, project = setup
    a, b = owner.tasks(project, None, 2)
    owner.api.insert("task_dependencies", owner_id=owner.id, task_id=b, depends_on_task_id=a)
    with pytest.raises(RpcError, match="cycle"):
        owner.api.insert("task_dependencies", owner_id=owner.id, task_id=a, depends_on_task_id=b)
    owner.api.rpc("run_task_now", p_task_id=b)  # "Run now" still respects dependencies
    assert claim(worker)["task"] is None
    owner.api.rpc("queue_task", p_task_id=a)
    complete(worker, claim(worker)["task"], result_summary="from a")
    job = claim(worker)["task"]
    assert job["task_id"] == b and job["previous_task_result"] == "from a"


def test_pause_resume_and_adding_tasks_while_running(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project)
    owner.tasks(project, queue, 2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    job = claim(worker)["task"]
    owner.api.rpc("pause_queue", p_queue_id=queue)
    assert owner.status(job["task_id"]) == "running"  # pausing does not stop the current task
    complete(worker, job)
    assert claim(worker)["task"] is None
    late = owner.task(project, queue, title="Late")
    owner.api.rpc("queue_task", p_task_id=late)
    owner.api.rpc("resume_queue", p_queue_id=queue)
    complete(worker, claim(worker)["task"])
    assert claim(worker)["task"]["task_id"] == late


def test_reorder_only_touches_waiting_tasks(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project)
    a, b, c, d = owner.tasks(project, queue, 4)
    owner.api.rpc("start_queue", p_queue_id=queue)
    job = claim(worker)["task"]
    with pytest.raises(RpcError, match="changed"):
        owner.api.rpc("reorder_queue", p_queue_id=queue, p_task_ids=[d, a, b, c])
    owner.api.rpc("reorder_queue", p_queue_id=queue, p_task_ids=[d, c, b])
    order = [t["id"] for t in owner.api.get("tasks", queue_id=f"eq.{queue}", select="id", order="position.asc")]
    assert order == [a, d, c, b]
    complete(worker, job)
    assert claim(worker)["task"]["task_id"] == d


def test_run_now_jumps_the_queue_but_not_concurrency(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project)
    a, b, c = owner.tasks(project, queue, 3)
    owner.api.rpc("run_task_now", p_task_id=c)  # the queue itself was never started
    job = claim(worker)["task"]
    assert job["task_id"] == c
    owner.api.rpc("run_task_now", p_task_id=b)
    assert claim(worker)["task"] is None
    complete(worker, job)
    assert claim(worker)["task"]["task_id"] == b


def test_invalid_transitions_and_edits_are_rejected(setup):
    owner, _, worker, project = setup
    task = owner.task(project)
    owner.api.rpc("queue_task", p_task_id=task)
    job = claim(worker)["task"]
    with pytest.raises(RpcError, match="cannot be edited"):
        owner.api.patch("tasks", task, prompt="changed")
    complete(worker, job)
    for name in ("queue_task", "retry_task", "skip_task", "cancel_task", "run_task_now", "unqueue_task"):
        with pytest.raises(RpcError):
            owner.api.rpc(name, p_task_id=task)
    assert owner.api.delete("tasks", task) == []  # history is kept
    copy = owner.api.rpc("duplicate_task", p_task_id=task)
    assert owner.status(copy) == "draft"


def test_import_keeps_order(setup):
    owner, _, _, project = setup
    queue = owner.queue(project)
    prompts = [{"title": f"P{i}", "prompt": f"Prompt {i}", "tags": ["x"]} for i in range(5)]
    assert owner.api.rpc("import_tasks", p_project_id=project, p_queue_id=queue, p_tasks=prompts) == 5
    rows = owner.api.get("tasks", queue_id=f"eq.{queue}", select="title,status,position,tags", order="position.asc")
    assert [r["title"] for r in rows] == ["P0", "P1", "P2", "P3", "P4"]
    assert {r["status"] for r in rows} == {"draft"} and rows[0]["tags"] == ["x"]


# --- Scheduling --------------------------------------------------------------------


def test_scheduled_tasks_and_queues_wait_for_server_time(setup):
    owner, _, worker, project = setup
    task = owner.task(project)
    future = "2999-01-01T00:00:00+00:00"
    assert owner.api.rpc("queue_task", p_task_id=task, p_scheduled_at=future) == "scheduled"
    queue = owner.queue(project)
    in_queue = owner.task(project, queue)
    owner.api.rpc("start_queue", p_queue_id=queue, p_scheduled_at="2998-01-01T00:00:00+00:00")
    result = claim(worker)
    assert result["task"] is None and result["next_due_at"].startswith("2998-01-01")
    owner.stack.sql("update queues set scheduled_at = now() - interval '1 day' where id = $1", queue)
    job = claim(worker)["task"]  # the machine was offline at the due time: still runs
    assert job["task_id"] == in_queue
    complete(worker, job)
    owner.stack.sql("update tasks set scheduled_at = now() where id = $1", task)
    assert claim(worker)["task"]["task_id"] == task


def test_earliest_start_is_a_setting_that_pausing_keeps(setup):
    owner, _, worker, project = setup
    future = "2998-01-01T00:00:00+00:00"
    queue = owner.queue(project, scheduled_at=future)
    first, second = owner.tasks(project, queue, 2)
    assert owner.row("queues", queue)["status"] == "draft"  # setting a date starts nothing
    owner.api.rpc("start_queue", p_queue_id=queue, p_scheduled_at=future)
    for action in ("pause_queue", "resume_queue"):
        owner.api.rpc(action, p_queue_id=queue)
        assert claim(worker)["task"] is None
        assert owner.row("queues", queue)["scheduled_at"].startswith("2998-01-01")
    owner.api.patch("queues", queue, scheduled_at=None)
    job = claim(worker)["task"]
    assert job["task_id"] == first
    owner.api.patch("queues", queue, scheduled_at=future)  # the current task goes on, the next one waits
    complete(worker, job)
    assert claim(worker)["task"] is None
    assert "queue_scheduled" in [r["code"] for r in owner.api.rpc("get_task_wait_reasons", p_task_id=second)]
    assert worker.patch("queues", queue, scheduled_at=None) == []  # only the owner may change it


def test_time_windows_and_quiet_hours(setup):
    owner, _, worker, project = setup
    sql = owner.stack.sql
    inside = "select private.in_time_window((x.t - interval '1 hour')::time, (x.t + interval '1 hour')::time, 'Asia/Ho_Chi_Minh') as r from (select (now() at time zone 'Asia/Ho_Chi_Minh')::time as t) x"
    outside = inside.replace("- interval '1 hour'", "+ interval '1 hour'").replace("+ interval '1 hour')::time, 'Asia", "+ interval '2 hours')::time, 'Asia")
    assert sql(inside)[0]["r"] is True and sql(outside)[0]["r"] is False
    task = owner.task(project)
    sql("update user_settings set quiet_hours_enabled = true, quiet_hours_start = '00:00', quiet_hours_end = '00:00' where owner_id = $1", owner.id)
    owner.api.rpc("queue_task", p_task_id=task)
    assert claim(worker)["task"] is None
    owner.api.rpc("run_task_now", p_task_id=task)
    assert claim(worker)["task"]["task_id"] == task


def test_recurring_templates_generate_once(setup):
    owner, _, worker, project = setup
    template = owner.api.insert("prompt_templates", owner_id=owner.id, name="Nightly", prompt="Check", project_id=project,
                                recurrence_enabled=True, recurrence_kind="daily", recurrence_time="03:00")["id"]
    assert owner.row("prompt_templates", template)["next_run_at"] is not None
    assert worker.rpc("generate_recurring_tasks") == {"created": 0}
    due = "update prompt_templates set next_run_at = now() - interval '3 days' where id = $1"
    owner.stack.sql(due, template)
    assert claim(worker)["recurring_due"] is True
    with ThreadPoolExecutor(5) as pool:
        created = sum(r["created"] for r in pool.map(lambda _: worker.rpc("generate_recurring_tasks"), range(5)))
    assert created == 1
    owner.stack.sql(due, template)
    assert worker.rpc("generate_recurring_tasks") == {"created": 0}  # the previous one is still waiting
    job = claim(worker)["task"]
    assert job["title"] == "Nightly"


# --- Claiming, leases and duplicate prevention -----------------------------------------


def test_concurrent_claims_never_share_a_task(stack, owner):
    worker_id, worker = owner.worker()
    project = owner.project(worker_id, max_concurrency=16)
    owner.api.patch("workers", worker_id, max_concurrency=16)
    tasks = owner.tasks(project, None, 10)
    for task in tasks:
        owner.api.rpc("queue_task", p_task_id=task)
    with ThreadPoolExecutor(20) as pool:
        results = list(pool.map(lambda _: claim(worker), range(30)))
    claimed = [r["task"]["task_id"] for r in results if r["task"]]
    assert sorted(claimed) == sorted(tasks)


def test_concurrent_claims_respect_default_limits(setup):
    owner, _, worker, project = setup
    for task in owner.tasks(project, None, 6):
        owner.api.rpc("queue_task", p_task_id=task)
    with ThreadPoolExecutor(12) as pool:
        results = list(pool.map(lambda _: claim(worker), range(12)))
    assert sum(1 for r in results if r["task"]) == 1


def held_by(owner, task) -> list[tuple]:
    """Why a task waits, as the dashboard shows it."""
    return [(r["code"], r.get("task_id")) for r in owner.api.rpc("get_task_wait_reasons", p_task_id=task)]


def test_queues_of_different_projects_run_in_parallel(setup):
    owner, worker_id, worker, _ = setup
    lanes = []
    for name in ("tanks", "ships", "banners"):
        project = owner.project(worker_id, local_path=f"/srv/{name}")
        queue = owner.queue(project)
        lanes.append(owner.tasks(project, queue, 2))
        owner.api.rpc("start_queue", p_queue_id=queue)
    jobs = [claim(worker)["task"] for _ in lanes]
    assert [job["task_id"] for job in jobs] == [first for first, _ in lanes]
    assert claim(worker)["reason"] == "idle"  # inside a queue, the order stays strict
    complete(worker, jobs[1])
    assert claim(worker)["task"]["task_id"] == lanes[1][1]  # and no queue waits for another one
    assert claim(worker)["reason"] == "idle"


def test_queues_of_one_project_take_turns(setup):
    owner, _, worker, project = setup
    worker.rpc("report_worker_heartbeat", p_info={})
    queues = [owner.queue(project, name=name) for name in "AB"]
    a, b = (owner.tasks(project, queue, 2) for queue in queues)
    for queue in queues:
        owner.api.rpc("start_queue", p_queue_id=queue)
    for running, held in ((a[0], b[0]), (b[0], a[1]), (a[1], b[1])):
        job = claim(worker)["task"]
        assert job["task_id"] == running
        assert claim(worker)["task"] is None  # never two at once in one project
        assert held_by(owner, held) == [("project_busy", running)]
        complete(worker, job)
        assert held_by(owner, held) == []
    assert claim(worker)["task"]["task_id"] == b[1]


def test_priority_and_run_now_come_before_turns(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project)
    owner.tasks(project, queue, 2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    urgent, now, normal = owner.task(project, priority=5), owner.task(project), owner.task(project)
    for name, task in (("queue_task", normal), ("queue_task", urgent), ("run_task_now", now)):
        owner.api.rpc(name, p_task_id=task)
    order = []
    while job := claim(worker)["task"]:
        order.append(job["task_id"])
        complete(worker, job)
    assert order[:2] == [now, urgent] and order.index(normal) == 3  # after one task of the queue


def test_projects_that_share_a_directory_never_overlap(setup):
    owner, worker_id, worker, project = setup  # in /srv/game
    owner.api.rpc("queue_task", p_task_id=owner.task(project))
    running = claim(worker)["task"]
    for path in ("/srv/game", "/srv/game/levels", "/srv"):
        held = owner.task(owner.project(worker_id, local_path=path))
        owner.api.rpc("queue_task", p_task_id=held)
        assert claim(worker)["task"] is None, path
        assert ("project_busy", running["task_id"]) in held_by(owner, held)
    other_id, other = owner.worker()  # the same path on another computer is another directory
    for machine, session, path in ((worker_id, worker, "/srv/game-2"), (other_id, other, "/srv/game")):
        separate = owner.task(owner.project(machine, local_path=path))
        owner.api.rpc("queue_task", p_task_id=separate)
        assert claim(session)["task"]["task_id"] == separate


def test_machine_limit_can_be_lowered(setup):
    owner, worker_id, worker, _ = setup
    assert owner.row("workers", worker_id)["max_concurrency"] == 16
    owner.api.patch("workers", worker_id, max_concurrency=2)
    tasks = [owner.task(owner.project(worker_id, local_path=f"/srv/{i}")) for i in range(3)]
    for task in tasks:
        owner.api.rpc("queue_task", p_task_id=task)
    jobs = [claim(worker)["task"] for _ in range(2)]
    assert claim(worker)["reason"] == "at_capacity" and ("worker_busy", None) in held_by(owner, tasks[2])
    complete(worker, jobs[0])
    assert claim(worker)["task"]["task_id"] == tasks[2]


def test_usage_limit_holds_and_releases_every_queue(setup):
    owner, worker_id, worker, _ = setup
    queues = []
    for name in ("tanks", "ships"):
        project = owner.project(worker_id, local_path=f"/srv/{name}")
        queues.append(owner.queue(project))
        owner.tasks(project, queues[-1], 1)
        owner.api.rpc("start_queue", p_queue_id=queues[-1])
    for job in [claim(worker)["task"] for _ in queues]:
        assert fail(worker, job, "rate_limited")["task_status"] == "retry_wait"
    assert {owner.row("queues", q)["pause_reason"] for q in queues} == {"usage_limit"}
    assert claim(worker)["reason"] == "usage_limited"
    for table, column in (("workers", "usage_limited_until"), ("queues", "resume_at"), ("tasks", "next_attempt_at")):
        owner.stack.sql(f"update {table} set {column} = now() - interval '1 second' where owner_id = $1", owner.id)
    assert claim(worker)["task"] and claim(worker)["task"]


def test_owner_ignores_the_usage_limit_for_one_task(setup):
    owner, worker_id, worker, project = setup
    queue = owner.queue(project)
    task, following = owner.tasks(project, queue, 2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    fail(worker, claim(worker)["task"], "rate_limited", retry_at="2999-01-01T00:00:00Z", claude_session_id="session-abc")
    with pytest.raises(RpcError):
        worker.rpc("ignore_usage_limit", p_task_id=task)
    with pytest.raises(RpcError):
        Owner(owner.stack).api.rpc("ignore_usage_limit", p_task_id=task)
    assert claim(worker)["reason"] == "usage_limited"

    assert owner.api.rpc("ignore_usage_limit", p_task_id=task) == "queued"
    job = claim(worker)["task"]
    assert (job["task_id"], job["retry_session_id"]) == (task, "session-abc")
    with pytest.raises(RpcError):  # it is running
        owner.api.rpc("ignore_usage_limit", p_task_id=task)

    # The limit still applies: the task waits again. A plain retry leaves the machine waiting.
    fail(worker, job, "rate_limited", retry_at="2999-01-01T00:00:00Z")
    assert owner.row("queues", queue)["pause_reason"] == "usage_limit"
    owner.api.rpc("retry_task", p_task_id=task)
    assert claim(worker)["reason"] == "usage_limited"
    owner.api.rpc("pause_queue", p_queue_id=queue)
    assert owner.api.rpc("ignore_usage_limit", p_task_id=task) == "queued"
    assert owner.row("queues", queue)["pause_reason"] == "manual" and claim(worker)["task"] is None
    owner.api.rpc("resume_queue", p_queue_id=queue)
    fail(worker, claim(worker)["task"], "transient")
    with pytest.raises(RpcError):  # waiting for something else
        owner.api.rpc("ignore_usage_limit", p_task_id=task)


def test_another_claude_account_lifts_only_the_usage_limit(setup):
    owner, worker_id, worker, project = setup
    limited, paused = owner.queue(project), owner.queue(owner.project(worker_id, local_path="/srv/other"))
    task = owner.task(project, limited)
    owner.task(owner.row("queues", paused)["project_id"], paused)
    owner.api.rpc("start_queue", p_queue_id=limited)
    fail(worker, claim(worker)["task"], "rate_limited", retry_at="2999-01-01T00:00:00Z")
    owner.api.rpc("start_queue", p_queue_id=paused)
    owner.api.rpc("pause_queue", p_queue_id=paused)

    _, other = owner.worker()  # another computer has its own account
    assert other.rpc("report_claude_account_changed") == {"tasks": 0, "queues": 0}
    assert claim(worker)["reason"] == "usage_limited"

    assert worker.rpc("report_claude_account_changed") == {"tasks": 1, "queues": 1}
    assert owner.row("queues", limited)["status"] == "active"
    assert owner.row("queues", paused)["pause_reason"] == "manual"
    assert claim(worker)["task"]["task_id"] == task
    with pytest.raises(RpcError):
        owner.api.rpc("report_claude_account_changed")


def test_repeated_claim_returns_the_same_attempt(setup):
    owner, _, worker, project = setup
    for task in owner.tasks(project, None, 2):
        owner.api.rpc("queue_task", p_task_id=task)
    claim_id = str(uuid.uuid4())
    first, again = claim(worker, claim_id), claim(worker, claim_id)
    assert first["task"]["attempt_id"] == again["task"]["attempt_id"] and again["repeated"] is True


def test_finish_calls_are_idempotent_and_reject_stale_leases(setup):
    owner, _, worker, project = setup
    owner.api.rpc("queue_task", p_task_id=owner.task(project))
    job = claim(worker)["task"]
    forged = {**job, "lease_token": str(uuid.uuid4())}
    for call in (lambda: complete(worker, forged), lambda: worker.rpc("renew_task_lease", **lease(forged))):
        with pytest.raises(RpcError) as error:
            call()
        assert (error.value.status, error.value.message) == (409, "stale_lease")
    assert complete(worker, job)["already"] is False
    assert complete(worker, job)["already"] is True
    with pytest.raises(RpcError):
        fail(worker, job)


def test_expired_lease_is_never_repeated_automatically(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project)
    task, _ = owner.tasks(project, queue, 2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    job = claim(worker)["task"]
    with pytest.raises(RpcError, match="still holds"):
        owner.api.rpc("mark_task_interrupted", p_task_id=task)
    owner.stack.sql("update task_attempts set lease_expires_at = now() - interval '1 hour' where id = $1", job["attempt_id"])
    assert claim(worker)["task"] is None
    # The same worker reconnects and still knows the execution: it keeps it.
    worker.rpc("report_worker_heartbeat", p_info={"active_attempt_ids": [job["attempt_id"]]})
    assert worker.rpc("renew_task_lease", **lease(job))["cancel_requested"] is False
    # A worker that lost its state reports nothing: held for inspection.
    owner.stack.sql("update task_attempts set lease_expires_at = now() - interval '1 hour' where id = $1", job["attempt_id"])
    assert worker.rpc("report_worker_heartbeat", p_info={"active_attempt_ids": []})["lost_attempts"] == 1
    assert owner.status(task) == "interrupted"
    assert owner.row("queues", queue)["pause_reason"] == "recovery"
    assert claim(worker)["task"] is None
    with pytest.raises(RpcError, match="stale_lease"):
        complete(worker, job)


def test_interrupted_task_resumes_only_when_the_project_allows_it(owner):
    worker_id, worker = owner.worker()
    for allowed, session, expected in [(False, "session-1", "interrupted"), (True, None, "interrupted"), (True, "session-1", "retry_wait")]:
        project = owner.project(worker_id, auto_resume_interrupted=allowed)
        owner.api.rpc("queue_task", p_task_id=owner.task(project))
        assert fail(worker, claim(worker)["task"], "interrupted", claude_session_id=session)["task_status"] == expected


# --- Failure handling ---------------------------------------------------------------------


def test_transient_failures_back_off_and_are_bounded(setup):
    owner, _, worker, project = setup
    task = owner.task(project, max_attempts=3, retry_backoff_seconds=100)
    owner.api.rpc("queue_task", p_task_id=task)
    waits = []
    for _ in range(2):
        assert fail(worker, claim(worker)["task"], "transient", claude_session_id="session-abc")["task_status"] == "retry_wait"
        waits.append(owner.stack.sql("select extract(epoch from next_attempt_at - now()) as s from tasks where id = $1", task)[0]["s"])
        owner.stack.sql("update tasks set next_attempt_at = now() where id = $1", task)
    assert 90 < float(waits[0]) <= 100 and 190 < float(waits[1]) <= 200
    job = claim(worker)["task"]
    assert job["retry_session_id"] == "session-abc"
    assert fail(worker, job, "transient")["task_status"] == "failed"


def test_usage_limit_pauses_and_resumes_by_itself(setup):
    owner, worker_id, worker, project = setup
    queue = owner.queue(project)
    task = owner.task(project, queue, max_attempts=1)
    standalone = owner.task(project)
    owner.api.rpc("start_queue", p_queue_id=queue)
    owner.api.rpc("queue_task", p_task_id=standalone)
    job = claim(worker)["task"]
    result = fail(worker, job, "rate_limited", retry_at="2999-01-01T00:00:00Z")
    assert result["task_status"] == "retry_wait"  # never counts as a failed attempt
    row = owner.row("queues", queue)
    assert (row["status"], row["pause_reason"]) == ("paused", "usage_limit") and row["resume_at"]
    assert claim(worker)["reason"] == "usage_limited"  # affects every task on this machine
    past = "now() - interval '1 second'"
    owner.stack.sql(f"update workers set usage_limited_until = {past} where id = $1", worker_id)
    owner.stack.sql(f"update queues set resume_at = {past} where id = $1", queue)
    owner.stack.sql(f"update tasks set next_attempt_at = {past} where id = $1", job["task_id"])
    assert claim(worker)["task"] is not None
    assert owner.row("queues", queue)["status"] == "active"
    assert owner.status(task) in ("running", "retry_wait", "queued")


def test_usage_limit_without_reset_time_uses_the_configured_schedule(setup):
    owner, worker_id, worker, project = setup
    owner.stack.sql("update user_settings set usage_limit_retry_minutes = '{10,40}' where owner_id = $1", owner.id)
    task = owner.task(project)
    owner.api.rpc("queue_task", p_task_id=task)
    for minutes in (10, 40, 40):
        fail(worker, claim(worker)["task"], "rate_limited")
        wait = owner.stack.sql("select extract(epoch from next_attempt_at - now()) / 60 as m from tasks where id = $1", task)[0]["m"]
        assert minutes - 1 < float(wait) <= minutes
        owner.stack.sql("update workers set usage_limited_until = null where id = $1", worker_id)
        owner.stack.sql("update tasks set next_attempt_at = now() where id = $1", task)


def test_expired_authentication_stops_the_machine(setup):
    owner, worker_id, worker, project = setup
    a, b = owner.tasks(project, None, 2)
    for task in (a, b):
        owner.api.rpc("queue_task", p_task_id=task)
    assert fail(worker, claim(worker)["task"], "authentication_required")["task_status"] == "blocked"
    machine = owner.row("workers", worker_id)
    assert (machine["status"], machine["status_reason"]) == ("paused", "authentication_required")
    assert claim(worker)["reason"] == "paused" and owner.status(b) == "queued"


def test_permission_blocker_blocks_task_and_queue(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project)
    first, _ = owner.tasks(project, queue, 2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    assert fail(worker, claim(worker)["task"], "permission_required")["task_status"] == "blocked"
    assert owner.row("queues", queue)["pause_reason"] == "permission_required"
    owner.api.rpc("skip_task", p_task_id=first)
    assert claim(worker)["task"]["title"] == "Task 2"


# --- Remote control ---------------------------------------------------------------------------


def test_cancel_running_task(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project)
    task, _ = owner.tasks(project, queue, 2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    job = claim(worker)["task"]
    assert owner.api.rpc("cancel_task", p_task_id=task) == "cancel_requested"
    owner.api.rpc("cancel_task", p_task_id=task)  # tapping twice creates one command
    commands = worker.rpc("claim_worker_commands")
    assert [c["command"] for c in commands] == ["cancel_task"] and commands[0]["attempt_id"] == job["attempt_id"]
    assert worker.rpc("claim_worker_commands") == []
    owner.stack.sql("update worker_commands set delivered_at = now() - interval '2 minutes' where id = $1", commands[0]["id"])
    assert worker.rpc("claim_worker_commands")[0]["id"] == commands[0]["id"]  # redelivered until acknowledged
    assert worker.rpc("renew_task_lease", **lease(job))["cancel_requested"] is True
    assert fail(worker, job, cancelled=True)["task_status"] == "cancelled"
    assert worker.rpc("acknowledge_worker_command", p_command_id=commands[0]["id"])["already"] is True
    assert owner.row("queues", queue)["pause_reason"] == "task_cancelled" and claim(worker)["task"] is None


def test_worker_cannot_claim_a_cancellation_nobody_requested(setup):
    owner, _, worker, project = setup
    task = owner.task(project)
    owner.api.rpc("queue_task", p_task_id=task)
    fail(worker, claim(worker)["task"], cancelled=True)
    assert owner.status(task) == "failed"


def test_machine_controls_and_revocation(setup):
    owner, worker_id, worker, project = setup
    first, second = owner.tasks(project, None, 2)
    owner.api.rpc("queue_task", p_task_id=first)
    for action, status in (("pause", "paused"), ("disable", "disabled")):
        owner.api.rpc("set_worker_status", p_worker_id=worker_id, p_action=action)
        assert claim(worker)["reason"] == status
        assert worker.rpc("claim_worker_commands")[0]["command"] == f"{action}_worker"
    owner.api.rpc("set_worker_status", p_worker_id=worker_id, p_action="resume")
    job = claim(worker)["task"]
    owner.api.rpc("set_worker_status", p_worker_id=worker_id, p_action="revoke")
    for call in (lambda: claim(worker), lambda: complete(worker, job), lambda: worker.rpc("report_worker_heartbeat", p_info={})):
        with pytest.raises(RpcError) as error:
            call()
        assert (error.value.status, error.value.message) == (403, "worker_revoked")
    assert worker.get("projects") == [] and owner.status(first) == "interrupted"
    # The machine can return only with a new identity.
    with pytest.raises(RpcError):
        owner.api.rpc("set_worker_status", p_worker_id=worker_id, p_action="resume")
    _, email, password = owner.stack.user("worker")
    owner.api.rpc("register_worker", p_name="again", p_email=email, p_worker_id=worker_id)
    owner.api.rpc("queue_task", p_task_id=second)
    assert claim(owner.stack.login(email, password))["task"]["task_id"] == second
    with pytest.raises(RpcError, match="worker_not_registered"):
        claim(worker)


# --- Logs, read models and seed ------------------------------------------------------------------


def test_logs_are_deduplicated_trimmed_and_cleaned(setup):
    owner, _, worker, project = setup
    owner.stack.sql("update user_settings set max_cloud_log_kb = 16 where owner_id = $1", owner.id)
    task = owner.task(project)
    owner.api.rpc("queue_task", p_task_id=task)
    job = claim(worker)["task"]
    chunk = {"seq": 0, "kind": "important", "content": "started"}
    for _ in range(2):
        worker.rpc("upload_task_logs", **lease(job), p_chunks=[chunk])
    assert len(owner.api.get("task_logs", task_id=f"eq.{task}")) == 1
    for seq in range(1, 6):
        worker.rpc("upload_task_logs", **lease(job), p_chunks=[{"seq": seq, "content": "x" * 6000}])
    kept = [r["seq"] for r in owner.api.get("task_logs", task_id=f"eq.{task}", select="seq", order="seq.asc")]
    assert kept == [0, 4, 5]  # newest output within 16 KB, plus the important line
    complete(worker, job)
    assert worker.rpc("cleanup_task_logs") == {"deleted_chunks": 0}
    owner.stack.sql("update task_logs set created_at = now() - interval '60 days' where task_id = $1", task)
    owner.api.patch("tasks", task, keep_logs=True)
    assert worker.rpc("cleanup_task_logs") == {"deleted_chunks": 0}
    owner.api.patch("tasks", task, keep_logs=False)
    assert worker.rpc("cleanup_task_logs") == {"deleted_chunks": 3}
    row = owner.row("tasks", task)
    assert row["status"] == "completed" and row["result_summary"] == "done"


def test_dashboard_overview(setup):
    owner, worker_id, worker, project = setup
    queue = owner.queue(project)
    owner.tasks(project, queue, 2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    worker.rpc("report_worker_heartbeat", p_info={"hostname": "pc", "cpu_percent": 12.5, "allowed_paths": ["/srv/game"]})
    job = claim(worker)["task"]
    view = owner.api.rpc("dashboard_overview")
    assert view["workers"][0]["running"] == 1 and view["running"][0]["id"] == job["task_id"]
    assert view["counts"] == {"queued": 1, "running": 1} and view["queues"][0]["total"] == 2
    assert view["activity"][0]["action"] == "task_started"
    assert owner.row("workers", worker_id)["allowed_paths"] == ["/srv/game"]


def test_sample_queue_seed(stack):
    from conftest import REPO

    seed = (Path(REPO) / "supabase" / "seed.sql").read_text()
    stack.sql("update projects set status = 'archived'")
    owner = Owner(stack)
    worker_id, _ = owner.worker()
    owner.project(worker_id)
    stack.sql(seed)
    assert [t["status"] for t in owner.api.get("tasks", select="status")] == ["draft"] * 3


# --- Archiving finished tasks ---------------------------------------------------


def test_archived_tasks_disappear_everywhere_but_are_kept(stack, setup):
    owner, worker_id, worker, project = setup
    queue = owner.queue(project)
    a, b = owner.tasks(project, queue, 2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    complete(worker, claim(worker)["task"])
    assert owner.api.get("task_attempts", task_id=f"eq.{a}", select="id")
    assert owner.api.get("audit_logs", entity_id=f"eq.{a}")

    # The unfinished task is left alone, and repeating the request is harmless.
    assert owner.api.rpc("archive_tasks", p_task_ids=[a, b]) == 1
    assert owner.api.rpc("archive_tasks", p_task_ids=[a, b]) == 0

    assert [t["id"] for t in owner.api.get("tasks")] == [b]
    assert owner.api.get("task_attempts", task_id=f"eq.{a}", select="id") == []
    assert owner.api.get("audit_logs", entity_id=f"eq.{a}") == []
    counts = owner.row("queue_overview", queue)
    assert (counts["total"], counts["completed"], counts["pending"]) == (1, 0, 1)
    overview = owner.api.rpc("dashboard_overview")
    assert "completed" not in overview["counts"] and overview["completed_24h"] == 0
    assert a not in str(overview)
    assert [e["details"] for e in owner.api.get("audit_logs", action="eq.tasks_archived")] == [{"count": 1}]

    kept = stack.sql("select result_summary from public.tasks where id = $1 and archived_at is not null", a)
    assert kept == [{"result_summary": "done"}]
    # The queue goes on, and the next task still receives the archived result.
    job = claim(worker)["task"]
    assert job["task_id"] == b and "done" in str(job)


def test_only_finished_tasks_of_the_owner_can_be_archived(stack, setup):
    owner, worker_id, worker, project = setup
    draft, failed, skipped = owner.tasks(project, None, 3)
    owner.api.rpc("run_task_now", p_task_id=failed)
    fail(worker, claim(worker)["task"])
    owner.api.rpc("skip_task", p_task_id=skipped)
    for other in (Owner(stack).api, worker):
        try:
            assert other.rpc("archive_tasks", p_task_ids=[skipped]) == 0
        except RpcError as error:
            assert error.code == "42501"
    with pytest.raises(RpcError):
        owner.api.patch("tasks", draft, archived_at="2026-01-01T00:00:00Z")
    assert owner.api.rpc("archive_tasks", p_task_ids=[draft, failed, skipped]) == 1
    assert {t["id"] for t in owner.api.get("tasks")} == {draft, failed}


def test_an_archived_task_cannot_be_reopened(setup):
    owner, _, _, project = setup
    task = owner.task(project)
    owner.api.rpc("skip_task", p_task_id=task)
    owner.api.rpc("archive_tasks", p_task_ids=[task])
    for name in ("retry_task", "queue_task", "duplicate_task"):
        with pytest.raises(RpcError, match="Task not found"):
            owner.api.rpc(name, p_task_id=task)


def test_a_cancelled_task_that_holds_back_another_stays_visible(setup):
    owner, _, worker, project = setup
    first, second = owner.tasks(project, None, 2)
    owner.api.insert("task_dependencies", owner_id=owner.id, task_id=second, depends_on_task_id=first)
    owner.api.rpc("run_task_now", p_task_id=first)
    owner.api.rpc("cancel_task", p_task_id=first)
    owner.api.rpc("run_task_now", p_task_id=second)
    assert owner.api.rpc("archive_tasks", p_task_ids=[first]) == 0
    owner.api.rpc("skip_task", p_task_id=second)
    assert owner.api.rpc("archive_tasks", p_task_ids=[first, second]) == 2


# --- Questions ------------------------------------------------------------------

ACCOUNT = {"question": "Which store account should be used?", "header": "Account", "multi_select": False,
           "options": [{"label": "Studio", "description": "Needs two-factor login"}, {"label": "Personal", "description": ""}]}
LANGUAGES = {"question": "Which languages should the store page have?", "header": "Languages", "multi_select": True,
             "options": [{"label": "English", "description": ""}, {"label": "German", "description": ""}]}
NAME = {"question": "What is the game called?", "header": "", "multi_select": False, "options": []}


def ask(worker, job, *questions, session="session-1") -> dict:
    return fail(worker, job, "permission_required", questions=list(questions), claude_session_id=session)


def asked(owner, task) -> list[dict]:
    return owner.api.get("question_overview", task_id=f"eq.{task}", order="attempt_number,position")


def answer(owner, question, choices=(), text="") -> dict:
    return owner.api.rpc("answer_question", p_question_id=question["id"], p_choices=list(choices), p_answer=text)


@pytest.fixture
def waiting(setup):
    """A queue whose first task has just asked for the account and the languages."""
    owner, _, worker, project = setup
    queue = owner.queue(project, name="Release")
    first, second = owner.tasks(project, queue, 2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    assert ask(worker, claim(worker)["task"], ACCOUNT, LANGUAGES)["task_status"] == "blocked"
    return owner, worker, queue, first, second


def test_a_task_continues_after_its_last_question_is_answered(waiting):
    owner, worker, queue, first, _ = waiting
    account, languages = asked(owner, first)
    assert {k: account[k] for k in ACCOUNT} == ACCOUNT and {k: languages[k] for k in LANGUAGES} == LANGUAGES
    assert (account["status"], account["position"], account["total"], account["continued_at"]) == ("open", 1, 2, None)
    assert (account["task_title"], account["task_status"], account["queue_name"]) == ("Task 1", "blocked", "Release")

    assert answer(owner, languages, ["English", "German"], "  French later\n") == {"task_status": "blocked", "open": [account]}
    assert claim(worker)["task"] is None and owner.row("queues", queue)["status"] == "paused"
    assert answer(owner, account, ["Studio"]) == {"task_status": "queued", "open": []}
    assert owner.row("queues", queue)["status"] == "active"
    assert [q["continued_at"] for q in asked(owner, first)] == [None, None]

    job = claim(worker)["task"]
    assert (job["task_id"], job["retry_session_id"]) == (first, "session-1")
    assert job["answers"] == [
        {"question": ACCOUNT["question"], "choices": ["Studio"], "answer": "", "attempt_number": 1},
        {"question": LANGUAGES["question"], "choices": ["English", "German"], "answer": "French later", "attempt_number": 1}]
    assert all(q["continued_at"] and q["status"] == "answered" for q in asked(owner, first))
    assert len(owner.api.get("audit_logs", action="eq.question_answered", entity_id=f"eq.{first}")) == 2


def test_answers_are_checked(waiting):
    owner, _, _, first, _ = waiting
    account, languages = asked(owner, first)
    for question, choices, text, message in [
        (account, [], " \n ", "Choose an option or write an answer"),
        (account, ["Studio", "Personal"], "", "Only one option"),
        (account, ["Other"], "", "not one of the options"),
        (languages, ["English", "Klingon"], "", "not one of the options"),
        (account, [], "x" * 10001, "longer than 10,000"),
        ({"id": str(uuid.uuid4())}, [], "x", "Question not found"),
    ]:
        with pytest.raises(RpcError, match=message):
            answer(owner, question, choices, text)
    assert {q["status"] for q in asked(owner, first)} == {"open"} and owner.status(first) == "blocked"
    with pytest.raises(RpcError) as error:
        owner.api.patch("task_questions", account["id"], status="answered")
    assert error.value.code == "42501"


def test_an_answer_can_change_until_the_task_continues(waiting):
    owner, worker, _, first, _ = waiting
    account, languages = asked(owner, first)
    answer(owner, account, ["Studio"])
    answer(owner, account, ["Personal"])
    answer(owner, languages, ["English"])
    assert answer(owner, languages, [], "None yet") == {"task_status": "queued", "open": []}
    job = claim(worker)["task"]
    assert [(a["choices"], a["answer"]) for a in job["answers"]] == [(["Personal"], ""), ([], "None yet")]
    with pytest.raises(RpcError, match="already continued"):
        answer(owner, account, ["Studio"])


@pytest.mark.parametrize("call, status", [("retry_task", "queued"), ("skip_task", "skipped"), ("cancel_task", "cancelled"), ("unqueue_task", "draft")])
def test_open_questions_close_when_the_task_moves_on_without_them(waiting, call, status):
    owner, worker, _, first, _ = waiting
    account, languages = asked(owner, first)
    answer(owner, account, ["Studio"])
    owner.api.rpc(call, p_task_id=first)
    assert owner.status(first) == status
    assert [q["status"] for q in asked(owner, first)] == ["answered", "closed"]
    with pytest.raises(RpcError, match="closed"):
        answer(owner, languages, ["English"])
    if call == "retry_task":  # what was answered still reaches Claude
        assert [a["choices"] for a in claim(worker)["task"]["answers"]] == [["Studio"]]


def test_a_task_that_its_queue_skipped_comes_back_with_the_answer(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project, failure_policy="skip")
    first, _ = owner.tasks(project, queue, 2)
    owner.api.rpc("start_queue", p_queue_id=queue)
    assert ask(worker, claim(worker)["task"], NAME)["task_status"] == "skipped"
    complete(worker, claim(worker)["task"])
    assert owner.row("queues", queue)["status"] == "completed"
    question, = asked(owner, first)
    assert question["status"] == "open"
    assert answer(owner, question, text="Sky Hopper")["task_status"] == "queued"
    assert claim(worker)["task"]["answers"][0]["answer"] == "Sky Hopper"


def test_every_attempt_receives_all_answers_so_far(waiting):
    owner, worker, _, first, _ = waiting
    account, languages = asked(owner, first)
    answer(owner, account, ["Studio"])
    answer(owner, languages, ["German"])
    ask(worker, claim(worker)["task"], NAME)
    third = asked(owner, first)[2]
    assert (third["attempt_number"], third["total"], third["status"]) == (2, 1, "open")
    answer(owner, third, text="Sky Hopper")
    fail(worker, claim(worker)["task"])
    owner.api.rpc("retry_task", p_task_id=first, p_fresh=True)
    job = claim(worker)["task"]
    assert job["retry_session_id"] is None and [a["attempt_number"] for a in job["answers"]] == [1, 1, 2]


def test_only_the_owner_sees_and_answers_questions(stack, waiting):
    owner, worker, _, first, _ = waiting
    question = asked(owner, first)[0]
    other = Owner(stack)
    for session, message in ((other.api, "Question not found"), (worker, "Owner access required")):
        assert session.get("task_questions") == [] and session.get("question_overview") == []
        with pytest.raises(RpcError, match=message):
            session.rpc("answer_question", p_question_id=question["id"], p_answer="x")
    assert owner.status(first) == "blocked"


def test_archived_tasks_hide_their_questions(setup):
    owner, _, worker, project = setup
    queue = owner.queue(project, failure_policy="skip")
    task = owner.task(project, queue)
    owner.api.rpc("start_queue", p_queue_id=queue)
    ask(worker, claim(worker)["task"], NAME)
    question, = asked(owner, task)
    assert owner.api.rpc("archive_tasks", p_task_ids=[task]) == 1
    assert owner.api.get("task_questions") == [] and asked(owner, task) == []
    with pytest.raises(RpcError, match="Task not found"):
        answer(owner, question, text="Sky Hopper")


def test_malformed_questions_never_keep_a_result_from_being_reported(setup):
    owner, _, worker, project = setup
    long = {"question": "q" * 5000, "header": "h" * 500, "multi_select": "yes",
            "options": [1, None, "x", {"label": " "}, {"label": "l" * 500, "description": "d" * 900}, {"label": 7}]}
    for questions, expected in [
        ("text", 0), ({"question": "x"}, 0), (None, 0), ([1, None, "x", [], {}, {"question": " \n"}, {"question": None}], 0),
        ([long, {"question": "Second?", "options": "no"}], 2), ([{"question": ""}, {"question": "Left?"}], 1), ([{"question": f"{i}?"} for i in range(30)], 10),
    ]:
        task = owner.task(project)
        owner.api.rpc("run_task_now", p_task_id=task)
        job = claim(worker)["task"]
        assert fail(worker, job, "permission_required", questions=questions)["task_status"] == "blocked"
        assert fail(worker, job, "permission_required", questions=questions)["already"] is True  # sent twice, stored once
        rows = asked(owner, task)
        assert [r["position"] for r in rows] == list(range(1, expected + 1))  # without gaps
        if expected == 2:
            assert (len(rows[0]["question"]), len(rows[0]["header"]), rows[0]["multi_select"]) == (2000, 60, False)
            assert [(len(o["label"]), len(o["description"])) for o in rows[0]["options"]] == [(200, 500), (1, 0)]
            assert rows[1]["options"] == []


def test_questions_need_a_task_that_waits_for_them(setup):
    owner, _, worker, project = setup
    failed, cancelled = owner.tasks(project, None, 2)
    owner.api.rpc("run_task_now", p_task_id=failed)
    fail(worker, claim(worker)["task"], "permanent", questions=[NAME])
    owner.api.rpc("run_task_now", p_task_id=cancelled)
    job = claim(worker)["task"]
    owner.api.rpc("cancel_task", p_task_id=cancelled)
    fail(worker, job, "permission_required", cancelled=True, questions=[NAME])
    assert (owner.status(failed), owner.status(cancelled)) == ("failed", "cancelled")
    assert owner.api.get("task_questions") == []


def test_pasting_the_questions_migration_twice_keeps_the_questions(stack, waiting):
    owner, _, _, first, _ = waiting
    before = asked(owner, first)
    file = Path(__file__).resolve().parents[2] / "supabase" / "migrations" / "20260101000009_questions.sql"
    stack.sql("set role postgres; " + file.read_text() + "; reset role")
    assert len(before) == 2 and asked(owner, first) == before
