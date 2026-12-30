"""The real daemon against the real database, with a simulated Claude CLI."""

from __future__ import annotations

import json
import os
import subprocess
from datetime import UTC, datetime, timedelta
from itertools import pairwise

import httpx
from claude_scheduler_worker.notify import Notifier
from claude_scheduler_worker.redact import Redactor


def alive(pid: int) -> bool:
    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], stdout=subprocess.PIPE, text=True).stdout.strip()
    return bool(state) and not state.startswith("Z")


async def test_five_prompt_queue_runs_unattended(machine):
    prompts = ["Build {{project_name}} in {{project_path}}"] + [f"Step {i}. Before: {{{{previous_task_result}}}}" for i in range(2, 6)]
    queue, tasks = machine.queue(*prompts)
    machine.start()
    await machine.until(lambda: machine.owner.row("queues", queue)["status"] == "completed", message="queue completion")
    assert [machine.owner.status(t) for t in tasks] == ["completed"] * 5
    calls = machine.calls()
    assert len(calls) == 5 and all(c["cwd"] == str(machine.dir) for c in calls)
    assert calls[0]["prompt"].startswith(f"Build game-") and str(machine.dir) in calls[0]["prompt"]
    assert "Before: Done: Build game-" in calls[1]["prompt"]
    assert "Standing instructions" in calls[0]["prompt"] and "TASK_STATUS: COMPLETED" in calls[0]["prompt"]
    row = machine.owner.row("tasks", tasks[0])
    assert row["claude_session_id"] and row["result_summary"].startswith("Done: Build") and "TASK_STATUS" not in row["result_summary"]
    await machine.until(lambda: "Task completed" in machine.cloud_log(tasks[4]), message="log upload")
    assert "▸ Bash: npm test" in machine.cloud_log(tasks[0])
    attempt = machine.owner.api.get("task_attempts", task_id=f"eq.{tasks[0]}", select="status,num_turns,exit_code,model")[0]
    assert attempt == {"status": "completed", "num_turns": 3, "exit_code": 0, "model": "fake-model"}
    info = machine.owner.row("workers", machine.worker_id)
    assert info["claude_version"].startswith("9.9.9") and info["ram_percent"] > 0 and info["disk_free_gb"] > 0


async def test_queues_of_different_projects_run_side_by_side(machine):
    steps = {"tanks": 10, "ships": 11, "banners": 12}
    lanes = {name: machine.queue(f"{name} one\nFAKE: stream {count}", f"{name} two", project=machine.add_project(name))
             for name, count in steps.items()}
    machine.start()
    await machine.until(lambda: len(machine.daemon.runs) == 3, message="three tasks at once")
    await machine.until(lambda: len(machine.calls()) == 3, message="Claude to start three times")
    first = {name: tasks[0] for name, (_, tasks) in lanes.items()}
    assert {machine.owner.status(task) for task in first.values()} == {"running"}
    machine.owner.api.rpc("cancel_task", p_task_id=first["ships"])
    await machine.until_status(first["ships"], "cancelled")
    for name in ("tanks", "banners"):  # the others go on as if nothing had happened
        queue, (one, two) = lanes[name]
        await machine.until(lambda: machine.owner.row("queues", queue)["status"] == "completed", message=f"{name} to finish")
        assert machine.owner.row("tasks", one)["result_summary"] == f"Finished {steps[name]} steps."
        assert machine.owner.row("tasks", two)["result_summary"] == f"Done: {name} two"
        assert machine.owner.row("tasks", one)["attempt_count"] == 1
        await machine.until(lambda: "Task completed" in machine.cloud_log(one), message="log upload")
        assert machine.cloud_log(one).count(f" of {steps[name]}") == steps[name]  # every step, and no other task's
    assert machine.owner.status(lanes["ships"][1][1]) == "queued"
    assert len(machine.calls()) == 5
    assert all(call["prompt"].startswith(os.path.basename(call["cwd"])) for call in machine.calls())


async def test_queues_of_one_project_take_turns(machine):
    a, b = machine.queue("A1", "A2")[1], machine.queue("B1", "B2")[1]
    machine.start()
    for task in (a[1], b[1]):
        await machine.until_status(task, "completed")
    runs = machine.owner.api.get("task_attempts", select="task_id,started_at,finished_at", order="started_at.asc")
    assert [run["task_id"] for run in runs] == [a[0], b[0], a[1], b[1]]
    for earlier, later in pairwise(runs):
        assert datetime.fromisoformat(later["started_at"]) >= datetime.fromisoformat(earlier["finished_at"])


async def test_settings_become_arguments(machine):
    task = machine.run_task("Hi", model="opus", effort="high", max_turns=7, permission_profile="automatic")
    machine.start()
    await machine.until_status(task, "completed")
    call = machine.calls()[0]
    options = call["options"]
    assert (options["--model"], options["--effort"], options["--max-turns"]) == ("opus", "high", "7")
    assert options["--permission-mode"] == "auto" and "--dangerously-skip-permissions" not in options
    assert any(str(machine.config.config_dir) in rule for rule in options["--disallowedTools"])
    assert not [name for name in call["env"] if name.startswith(("SUPABASE", "TELEGRAM"))]
    assert "Hi" not in call["args"]  # the prompt travels through stdin


async def test_scheduled_queue_starts_on_time(machine):
    queue, (task,) = machine.queue("Later", start=False)
    machine.start()
    due = datetime.now(UTC) + timedelta(seconds=2)
    machine.owner.api.rpc("start_queue", p_queue_id=queue, p_scheduled_at=due.isoformat())
    await machine.until_status(task, "completed")
    started = datetime.fromisoformat(machine.owner.row("tasks", task)["started_at"])
    assert due <= started < due + timedelta(seconds=3)


async def test_tests_decide_over_claims_of_success(machine):
    machine.owner.api.patch("projects", machine.project, test_command="false")
    queue, (first, second) = machine.queue("One", "Two")
    machine.start()
    await machine.until_status(first, "failed")
    row = machine.owner.row("tasks", first)
    assert row["failure_class"] == "validation_failed" and "exit code 1" in row["failure_reason"]
    assert machine.owner.row("queues", queue)["status"] == "stopped" and machine.owner.status(second) == "queued"
    machine.owner.api.patch("projects", machine.project, test_command="true")
    machine.owner.api.rpc("retry_task", p_task_id=first)
    await machine.until_status(second, "completed")
    result = machine.owner.api.get("task_attempts", task_id=f"eq.{first}", select="test_result", order="attempt_number.desc")[0]
    assert result["test_result"]["passed"] is True


async def test_blocked_and_failed_reports_are_respected(machine):
    blocked, failed = machine.run_task("FAKE: blocked"), machine.run_task("FAKE: failed")
    machine.start()
    await machine.until_status(blocked, "blocked")
    await machine.until_status(failed, "failed")
    assert machine.owner.row("tasks", blocked)["failure_reason"] == "Which store account should be used?"
    assert machine.owner.row("tasks", failed)["failure_reason"] == "The build is broken"


def questions(machine, task) -> list[dict]:
    return machine.owner.api.get("question_overview", task_id=f"eq.{task}", order="attempt_number,position")


async def test_a_question_is_answered_and_the_same_session_continues(machine):
    queue, (task, following) = machine.queue("Release the game\nFAKE: ask", "Celebrate")
    machine.start()
    await machine.until_status(task, "blocked")
    row = machine.owner.row("tasks", task)
    assert (row["failure_reason"], row["result_summary"]) == ("The release needs three decisions", "The release package is built and tested.")
    account, languages, address = questions(machine, task)
    assert account["header"] == "Store account" and [o["label"] for o in account["options"]] == ["Studio", "Personal"]
    assert languages["multi_select"] and address["options"] == [] and machine.owner.row("queues", queue)["status"] == "paused"
    for question, choices, text in [(account, ["Studio"], ""), (languages, ["English", "German"], "French later"), (address, [], "help@example.test")]:
        assert len(machine.calls()) == 1  # nothing runs before the last answer
        machine.owner.api.rpc("answer_question", p_question_id=question["id"], p_choices=choices, p_answer=text)
    await machine.until_status(following, "completed")
    first, second, _ = machine.calls()
    assert second["options"]["--resume"] == row["claude_session_id"] and "--resume" not in first["options"]
    assert second["prompt"].startswith("You stopped this task to ask the owner something")
    result = machine.owner.row("tasks", task)["result_summary"]
    assert "Which store account should the game be published with?\nAnswer: Studio" in result
    assert "Answer: English; German\nThe owner added: French later" in result and "Answer: help@example.test" in result
    assert "Question for the owner: What is the support address" in machine.cloud_log(task)
    assert all(q["continued_at"] for q in questions(machine, task))


async def test_only_claude_asks_questions(machine):
    machine.owner.api.patch("projects", machine.project, test_command="rm -rf /tmp/x")
    refused = machine.run_task("Hi")  # by this machine, and no answer could change that
    blocked = machine.owner.task(machine.add_project("other"), prompt="FAKE: blocked")
    machine.owner.api.rpc("queue_task", p_task_id=blocked)
    machine.start()
    for task in (refused, blocked):
        await machine.until_status(task, "blocked")
    assert questions(machine, refused) == []
    question, = questions(machine, blocked)
    assert (question["question"], question["options"]) == ("Which store account should be used?", [])


async def test_secrets_in_questions_are_masked(machine):
    (machine.dir / ".env").write_text("STORE_PASSWORD=local-value-93847\n")
    secrets = ("sk-ant-api03-abcdefghijklmnopqrstuvwxyz", "local-value-93847")
    task = machine.run_task('FAKE: ask [{"question": "Use %s?", "header": "%s", "options": [{"label": "%s", "description": "%s"}]}]'
                            % (secrets[0], secrets[1], secrets[0], secrets[1]))
    machine.start()
    await machine.until_status(task, "blocked")
    question, = questions(machine, task)
    assert (question["question"], question["header"]) == ("Use [REDACTED]?", "[REDACTED]")
    assert question["options"] == [{"label": "[REDACTED]", "description": "[REDACTED]"}]


async def test_unusual_characters_in_a_question_do_not_hold_up_the_report(machine):
    task = machine.run_task(r'FAKE: ask [{"question": "Keep \u0000 and \ud83d?", "options": ["\u0000", "Yes"]}]')
    machine.start()
    await machine.until_status(task, "blocked")
    question, = questions(machine, task)
    assert (question["question"], [o["label"] for o in question["options"]]) == ("Keep  and ??", ["Yes"])


async def test_usage_limit_waits_and_resumes_the_same_session(machine):
    resets = int((datetime.now(UTC) + timedelta(hours=3)).timestamp())
    queue, (task,) = machine.queue(f"FAKE: once usage_limit {resets}")
    machine.start()
    await machine.until_status(task, "retry_wait")
    row, held = machine.owner.row("tasks", task), machine.owner.row("queues", queue)
    waiting = datetime.fromisoformat(row["next_attempt_at"]).timestamp()
    assert abs(waiting - resets - 60) < 2 and held["pause_reason"] == "usage_limit"
    machine.owner.api.rpc("resume_queue", p_queue_id=queue)  # "try again now"
    await machine.until_status(task, "completed")
    first, second = machine.calls()
    assert second["options"]["--resume"] == row["claude_session_id"] and "Continue it" in second["prompt"]
    assert "--resume" not in first["options"]


async def test_another_claude_account_ends_the_usage_limit(machine, monkeypatch):
    resets = int((datetime.now(UTC) + timedelta(hours=3)).timestamp())
    queue, (task,) = machine.queue(f"FAKE: once usage_limit {resets}")
    machine.start()
    await machine.until_status(task, "retry_wait")
    await machine.stop()
    machine.start()  # the worker remembers the account across a restart
    beat = machine.owner.row("workers", machine.worker_id)["last_heartbeat_at"]
    for _ in range(3):  # the same account keeps waiting
        beat = await machine.until(lambda: (b := machine.owner.row("workers", machine.worker_id)["last_heartbeat_at"]) != beat and b,
                                   message="a heartbeat")
    assert machine.owner.status(task) == "retry_wait" and len(machine.calls()) == 1
    session = machine.owner.row("tasks", task)["claude_session_id"]
    monkeypatch.setenv("FAKE_CLAUDE_ACCOUNT", "second@example.com")
    await machine.until_status(task, "completed")
    first, second = machine.calls()
    assert second["options"]["--resume"] == session
    assert machine.owner.row("workers", machine.worker_id)["usage_limited_until"] is None
    assert machine.daemon.store.limited_account() is None


async def test_transient_error_retries_automatically(machine):
    task = machine.run_task("FAKE: once overloaded")
    machine.start()
    await machine.until_status(task, "retry_wait")
    assert machine.owner.row("tasks", task)["failure_class"] == "transient"
    await machine.until_status(task, "completed", timeout=12)  # 5 seconds of backoff
    assert len(machine.calls()) == 2


async def test_expired_login_is_not_retried(machine, monkeypatch):
    monkeypatch.setenv("FAKE_CLAUDE_LOGGED_OUT", "1")
    first, second = machine.run_task("A"), machine.run_task("B")
    machine.start()
    await machine.until_status(first, "blocked")
    await machine.until(lambda: machine.daemon.status == "paused", message="machine pause")
    assert machine.calls() == [] and machine.owner.status(second) == "queued"
    assert machine.owner.row("workers", machine.worker_id)["status_reason"] == "authentication_required"


async def test_cancel_stops_the_whole_process_group(machine):
    queue, (task, following) = machine.queue("FAKE: stubborn 60", "Next")
    machine.start()
    child_file = machine.dir / ".fake-claude-child"
    await machine.until(child_file.exists, message="Claude to start")
    pids = [machine.calls()[0]["pid"], int(await machine.until(child_file.read_text))]
    machine.owner.api.rpc("cancel_task", p_task_id=task)
    await machine.until_status(task, "cancelled")
    assert not any(alive(pid) for pid in pids)
    command = machine.owner.api.get("worker_commands", task_id=f"eq.{task}")[0]
    assert command["status"] == "acknowledged" and command["delivered_at"]
    assert machine.owner.row("queues", queue)["pause_reason"] == "task_cancelled" and machine.owner.status(following) == "queued"


async def test_cancel_during_tests_is_not_reported_as_success(machine):
    machine.owner.api.patch("projects", machine.project, test_command="sleep 30")
    task = machine.run_task("Quick")
    machine.start()
    await machine.until(lambda: "Running tests" in machine.cloud_log(task), message="tests to start")
    machine.owner.api.rpc("cancel_task", p_task_id=task)
    await machine.until_status(task, "cancelled")


async def test_paused_queue_finishes_the_current_task_only(machine):
    queue, (first, second) = machine.queue("FAKE: stream 6", "Second")
    machine.start()
    await machine.until_status(first, "running")
    machine.owner.api.rpc("pause_queue", p_queue_id=queue)
    await machine.until_status(first, "completed")
    await machine.until(lambda: not machine.daemon.runs)
    assert machine.owner.status(second) == "queued"
    machine.owner.api.rpc("resume_queue", p_queue_id=queue)
    await machine.until_status(second, "completed")


async def test_local_allowlist_overrules_the_cloud(machine, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (machine.dir / "link").symlink_to(outside)
    cases = {str(outside): "allowlist", str(machine.dir / "link"): "allowlist", str(machine.config.config_dir): "credentials",
             str(machine.dir / "nope"): "does not exist"}
    tasks = {}
    for path, reason in cases.items():
        project = machine.owner.project(machine.worker_id, local_path=path)
        task = machine.owner.task(project)
        machine.owner.api.rpc("queue_task", p_task_id=task)
        tasks[task] = reason
    trusted = machine.run_task("Hi", permission_profile="trusted")
    machine.owner.api.patch("projects", machine.project, test_command="rm -rf /tmp/x")
    remote_command = machine.run_task("Hi")
    tasks |= {trusted: "trusted profile is not enabled", remote_command: "test command"}
    machine.start()
    for task, reason in tasks.items():
        await machine.until_status(task, "blocked")
        assert reason in machine.owner.row("tasks", task)["failure_reason"]
    assert machine.calls() == []  # Claude was never started


async def test_trusted_profile_when_enabled_locally(machine):
    from claude_scheduler_worker.config import AllowedProject

    machine.config.projects[:] = [AllowedProject(machine.dir, allow_trusted=True)]
    task = machine.run_task("Hi", permission_profile="trusted")
    machine.start()
    await machine.until_status(task, "completed")
    assert "--dangerously-skip-permissions" in machine.calls()[0]["args"]


async def test_secrets_never_reach_the_cloud(machine):
    env_secret, api_key = "local-value-93847", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz"
    (machine.dir / ".env").write_text(f"DB_PASSWORD={env_secret}\nPORT=3000\n")
    password = machine.credentials.password
    task = machine.run_task(f"FAKE: leak {env_secret} {api_key} {password}")
    machine.start()
    await machine.until_status(task, "completed")
    await machine.until(lambda: "Task completed" in machine.cloud_log(task))
    everything = machine.cloud_log(task) + machine.owner.row("tasks", task)["result_summary"]
    assert "[REDACTED]" in everything
    assert not any(secret in everything for secret in (env_secret, api_key, password))
    local = next((machine.config.state_dir / "logs" / task).glob("*.jsonl"))
    assert api_key in local.read_text() and oct(local.stat().st_mode)[-3:] == "600"


async def test_logs_are_batched_and_long_output_is_shortened(machine):
    long_task, chatty = machine.run_task("FAKE: huge 3000000"), machine.run_task("FAKE: stream 12")
    machine.start()
    await machine.until_status(chatty, "completed")
    await machine.until(lambda: "Task completed" in machine.cloud_log(chatty))
    assert machine.owner.status(long_task) == "completed"
    assert "characters omitted" in machine.cloud_log(long_task) and len(machine.cloud_log(long_task)) < 3000
    rows = machine.owner.api.get("task_logs", task_id=f"eq.{chatty}", select="seq,kind")
    assert all(f"Step {i} of 12" in machine.cloud_log(chatty) for i in range(1, 13))
    assert len([r for r in rows if r["kind"] == "output"]) < 25 and len({r["seq"] for r in rows}) == len(rows)


async def test_git_branch_and_commit_keep_existing_changes(machine):
    def git(*args):
        return subprocess.run(["git", "-C", str(machine.dir), "-c", "user.name=t", "-c", "user.email=t@example.test", *args],
                              check=True, capture_output=True, text=True).stdout.strip()

    git("init", "-b", "main")
    for key, value in (("user.name", "Test"), ("user.email", "test@example.test")):
        git("config", key, value)
    (machine.dir / "a.txt").write_text("one\n")
    git("add", "-A")
    git("commit", "-m", "start")
    (machine.dir / "a.txt").write_text("unfinished work of the owner\n")
    machine.owner.api.patch("projects", machine.project, git_checkpoint="branch", git_commit=True)
    task = machine.run_task("FAKE: write new.txt", title="Add New File!")
    machine.start()
    await machine.until_status(task, "completed")
    info = machine.owner.api.get("task_attempts", task_id=f"eq.{task}", select="git_info")[0]["git_info"]
    assert info["before"]["branch"] == "main" and info["before"]["dirty_files"] == 1
    assert info["changed_files"] == ["new.txt"] and info["after"]["branch"] == f"scheduler/add-new-file-{task[:8]}"
    assert git("log", "--format=%s").splitlines() == ["Add New File!", "Checkpoint: changes present before the scheduled task", "start"]
    assert git("show", "main:a.txt") == "one" and (machine.dir / "a.txt").read_text() == "unfinished work of the owner\n"

    # Without a task branch, a dirty tree is recorded but never committed.
    machine.owner.api.patch("projects", machine.project, git_checkpoint="record")
    (machine.dir / "a.txt").write_text("more\n")
    second = machine.run_task("FAKE: write other.txt")
    await machine.until_status(second, "completed")
    info = machine.owner.api.get("task_attempts", task_id=f"eq.{second}", select="git_info")[0]["git_info"]
    assert "commit_skipped" in info and "task_commit" not in info
    assert (machine.dir / "a.txt").read_text() == "more\n"


async def test_continue_previous_session_in_queue(machine):
    queue, (first, second) = machine.queue("One", "Two", start=False)
    machine.owner.api.patch("tasks", second, session_mode="continue_previous")
    machine.owner.api.rpc("start_queue", p_queue_id=queue)
    machine.start()
    await machine.until_status(second, "completed")
    assert machine.calls()[1]["options"]["--resume"] == machine.owner.row("tasks", first)["claude_session_id"]


async def test_missing_session(machine):
    chosen = machine.run_task("Hi", session_mode="resume", resume_session_id="missing-session")
    machine.start()
    await machine.until_status(chosen, "failed")
    assert "does not exist" in machine.owner.row("tasks", chosen)["failure_reason"]


async def test_recurring_template_becomes_a_task(machine):
    template = machine.owner.api.insert("prompt_templates", owner_id=machine.owner.id, name="Hourly", prompt="Check", project_id=machine.project,
                                        recurrence_enabled=True, recurrence_kind="interval", recurrence_interval_hours=1)["id"]
    machine.owner.stack.sql("update prompt_templates set next_run_at = now() where id = $1", template)
    machine.start()
    await machine.until(lambda: machine.owner.api.get("tasks", template_id=f"eq.{template}", status="eq.completed", select="id"))
    assert len(machine.calls()) == 1


async def test_questions_are_announced(machine):
    sent = []

    def telegram(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.read())["text"])
        return httpx.Response(200)

    machine.credentials.telegram_token, machine.credentials.telegram_chat_id = "123:abc", "42"
    machine.queue("FAKE: ask", name="Release")
    machine.start(notifier=Notifier(machine.credentials, Redactor(), transport=httpx.MockTransport(telegram)))
    await machine.until(lambda: len(sent) == 2, message="notifications")
    asked = next(text for text in sent if "question" in text)
    assert "• Which store account should the game be published with?\n   – Studio\n   – Personal\n• Which languages" in asked
    assert "Answer under Questions in the dashboard" in asked and any("Queue is waiting for you: Release" in text for text in sent)


async def test_failing_notifications_do_not_disturb_tasks(machine):
    sent = []

    def telegram(request: httpx.Request) -> httpx.Response:
        sent.append(request.read().decode())
        raise httpx.ConnectError("no network")

    machine.credentials.telegram_token, machine.credentials.telegram_chat_id = "123:abc", "42"
    notifier = Notifier(machine.credentials, Redactor(), transport=httpx.MockTransport(telegram))
    queue, (task,) = machine.queue("Hi")
    machine.start(notifier=notifier)
    await machine.until_status(task, "completed")
    await machine.until(lambda: len(sent) == 2, message="notifications")
    assert any("Queue completed" in s for s in sent)


async def test_lingering_process_is_ended_after_its_result(machine):
    task = machine.run_task("FAKE: linger")
    machine.start()
    await machine.until_status(task, "completed", timeout=10)
    assert machine.owner.row("tasks", task)["result_summary"] == "Done early."
    assert not alive(machine.calls()[0]["pid"])


def test_no_open_ports():
    """The worker must never listen. Checked on the source, since a socket would need one of these."""
    import claude_scheduler_worker

    source = os.path.dirname(claude_scheduler_worker.__file__)
    text = "".join(open(os.path.join(source, f)).read() for f in os.listdir(source) if f.endswith(".py"))
    assert not any(word in text for word in ("start_server", ".listen(", ".bind(", "http.server", "socketserver"))
