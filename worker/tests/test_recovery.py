"""Outages, lost responses, crashes, restarts and revocation."""

from __future__ import annotations

import asyncio
import os
import signal
import sys

import pytest
from claude_scheduler_worker import cli
from claude_scheduler_worker.config import add_project, save_credentials
from claude_scheduler_worker.daemon import AlreadyRunning, Daemon
from test_worker import alive


async def test_outage_during_a_task(machine):
    _, (first, second) = machine.queue("FAKE: stream 6", "Second")
    machine.start()
    await machine.until_status(first, "running")
    machine.owner.stack.fault("down")
    await machine.until(lambda: machine.daemon.store.pending_results(), message="the local result")
    assert not machine.daemon.connected and len(machine.calls()) == 1  # finished offline, nothing new started
    assert machine.owner.status(first) == "running"
    machine.owner.stack.fault(None)
    await machine.until_status(second, "completed")
    await machine.until(lambda: "Step 6 of 6" in machine.cloud_log(first), message="late logs")
    assert len(machine.calls()) == 2 and machine.owner.row("tasks", first)["attempt_count"] == 1


async def test_server_errors_are_treated_as_an_outage(machine):
    machine.owner.stack.fault("error")
    task = machine.run_task("Hi")
    machine.start()
    await asyncio.sleep(0.6)
    assert machine.calls() == []
    machine.owner.stack.fault(None)
    await machine.until_status(task, "completed")


@pytest.mark.parametrize("lost", ["claim_next_task", "complete_task", "upload_task_logs"])
async def test_lost_response_does_not_duplicate_work(machine, lost):
    tasks = [machine.run_task(f"Task {i}") for i in range(3)]
    machine.owner.stack.fault("lose_response", match=lost, count=2)
    machine.start()
    for task in tasks:
        await machine.until_status(task, "completed")
    assert len(machine.calls()) == 3
    assert {machine.owner.row("tasks", t)["attempt_count"] for t in tasks} == {1}
    await machine.until(lambda: all("Task completed" in machine.cloud_log(t) for t in tasks), message="logs")
    assert machine.cloud_log(tasks[0]).count("Task completed") == 1


async def start_process(machine) -> asyncio.subprocess.Process:
    """The worker as systemd would run it: a separate process with files on disk."""
    config = machine.config.config_dir
    if not (config / "credentials.env").exists():
        save_credentials(config, machine.credentials)
        (config / "config.toml").write_text(f"""
[worker]
state_dir = "{machine.config.state_dir}"
claude_command = "{machine.config.claude_command}"
[polling]
idle_seconds = 0.2
running_seconds = 0.1
heartbeat_seconds = 0.3
[logs]
log_upload_seconds = 0.2
[execution]
cancel_grace_seconds = 1
""")
        for allowed in machine.config.projects:
            add_project(config, allowed.path, False, [])
    source = os.path.join(os.path.dirname(__file__), "..", "src")
    return await asyncio.create_subprocess_exec(sys.executable, "-m", "claude_scheduler_worker", "--config-dir", str(config), "run",
                                                env={**os.environ, "PYTHONPATH": source}, stderr=asyncio.subprocess.DEVNULL)


async def test_crash_never_repeats_a_started_task(machine):
    queue, (task, following) = machine.queue("FAKE: once sleep 60", "Next")
    _, (parallel,) = machine.queue("FAKE: sleep 60", project=machine.add_project("ships"))
    worker = await start_process(machine)
    await machine.until(lambda: len(list(machine.dir.parent.glob("*/.fake-claude-child"))) == 2, message="Claude to start twice")
    await machine.until(lambda: machine.owner.row("tasks", task)["claude_session_id"], message="session upload")
    claude_pids = [call["pid"] for call in machine.calls()]
    worker.kill()  # SIGKILL: no chance to clean up
    await worker.wait()
    assert len(claude_pids) == 2 and all(alive(pid) for pid in claude_pids)  # orphans are still working in both projects

    worker = await start_process(machine)
    try:
        for started in (task, parallel):
            await machine.until_status(started, "interrupted")
        assert not any(alive(pid) for pid in claude_pids)
        await asyncio.sleep(0.8)
        assert len(machine.calls()) == 2  # held for inspection, not repeated
        assert machine.owner.row("queues", queue)["pause_reason"] == "recovery" and machine.owner.status(following) == "queued"
        session = machine.owner.row("tasks", task)["claude_session_id"]
        machine.owner.api.rpc("retry_task", p_task_id=task)
        await machine.until_status(following, "completed")
        assert machine.calls()[2]["options"]["--resume"] == session
    finally:
        worker.send_signal(signal.SIGTERM)
        assert await asyncio.wait_for(worker.wait(), 20) == 0


async def test_crash_before_launch_is_retried_safely(machine):
    task = machine.run_task("Hi")
    daemon = Daemon(machine.config, machine.credentials)
    reply = await daemon.client.rpc("claim_next_task", p_claim_id=daemon.store.claim_id())
    daemon.store.record_claim(reply["task"])  # and then the machine loses power
    await daemon.client.close()
    daemon.store.close()
    machine.start()
    await machine.until_status(task, "retry_wait", "completed")
    await machine.until_status(task, "completed", timeout=12)
    assert len(machine.calls()) == 1


async def test_result_survives_a_restart_while_offline(machine):
    task = machine.run_task("FAKE: stream 3")
    machine.start()
    await machine.until_status(task, "running")
    machine.owner.stack.fault("down")
    await machine.until(lambda: machine.daemon.store.pending_results(), message="the local result")
    await machine.stop()
    machine.owner.stack.fault(None)
    machine.start()
    await machine.until_status(task, "completed")
    assert len(machine.calls()) == 1


async def test_graceful_stop_reports_the_interruption(machine):
    tasks = [machine.run_task("FAKE: sleep 60"), *machine.queue("FAKE: sleep 60", project=machine.add_project("ships"))[1]]
    machine.start()
    await machine.until(lambda: len(list(machine.dir.parent.glob("*/.fake-claude-child"))) == 2, message="Claude to start twice")
    await machine.stop()
    for row in (machine.owner.row("tasks", task) for task in tasks):
        assert (row["status"], row["failure_class"]) == ("interrupted", "interrupted") and "worker was stopped" in row["failure_reason"]


async def test_claude_crash_needs_inspection(machine):
    task = machine.run_task("FAKE: crash")
    machine.start()
    await machine.until_status(task, "interrupted")
    assert "stopped unexpectedly" in machine.owner.row("tasks", task)["failure_reason"]


async def test_automatic_resume_is_opt_in(machine):
    machine.owner.api.patch("projects", machine.project, auto_resume_interrupted=True)
    task = machine.run_task("FAKE: once crash")
    machine.start()
    await machine.until_status(task, "completed", timeout=14)
    assert machine.calls()[1]["options"]["--resume"]


async def test_revocation_stops_the_running_task(machine):
    task = machine.run_task("FAKE: sleep 60")
    machine.start()
    await machine.until((machine.dir / ".fake-claude-child").exists, message="Claude to start")
    pid = machine.calls()[0]["pid"]
    machine.owner.api.rpc("set_worker_status", p_worker_id=machine.worker_id, p_action="revoke")
    await machine.until(lambda: not alive(pid), message="Claude to stop")
    await machine.until(lambda: not machine.daemon.runs)
    assert machine.owner.status(task) == "interrupted" and machine.daemon.store.pending_results() == []


async def test_stale_execution_is_stopped_and_cannot_overwrite(machine):
    task = machine.run_task("FAKE: once sleep 60")
    machine.start()
    await machine.until((machine.dir / ".fake-claude-child").exists, message="Claude to start")
    pid = machine.calls()[0]["pid"]
    machine.owner.stack.fault("down")
    machine.owner.stack.sql("update task_attempts set lease_expires_at = now() - interval '1 minute' where task_id = $1", task)
    # The database is reachable for the owner's side of the test only through SQL while the API is down.
    machine.owner.stack.sql("""with a as (select x from task_attempts x where task_id = $1 and status = 'running')
        select private.fail_attempt((a).x, '{"failure_class": "interrupted", "failure_reason": "owner"}', 'owner') from a""", task)
    machine.owner.stack.fault(None)
    await machine.until(lambda: not alive(pid), message="Claude to stop")
    assert machine.owner.row("tasks", task)["failure_reason"] == "owner"


async def test_second_worker_refuses_to_start(machine):
    machine.start()
    await asyncio.sleep(0.2)
    second = Daemon(machine.config, machine.credentials)
    with pytest.raises(AlreadyRunning):
        await second.run()


async def test_token_is_refreshed(machine):
    machine.start()
    await machine.until(lambda: machine.daemon.connected)
    machine.daemon.client._access_token = "e30.e30.invalid"
    task = machine.run_task("Hi")
    await machine.until_status(task, "completed")


async def test_stopping_shows_the_machine_as_offline_at_once(machine, capsys):
    heartbeat = lambda: machine.owner.row("workers", machine.worker_id)["last_heartbeat_at"]  # noqa: E731
    machine.start()
    await machine.until(heartbeat, message="heartbeat")
    assert await cli._run_checks(machine.config, machine.credentials) in (0, 1)
    assert heartbeat()  # a check beside a running worker leaves it online
    await machine.stop()
    assert heartbeat() is None
    await cli._run_checks(machine.config, machine.credentials)
    assert "Heartbeat accepted" in capsys.readouterr().out and heartbeat() is None
    machine.start()
    await machine.until(heartbeat, message="heartbeat after a restart")
