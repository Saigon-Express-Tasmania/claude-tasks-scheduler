"""Shared fixtures. The database tests run against real PostgreSQL, started by
tests/local-stack/server.mjs on a random local port."""

from __future__ import annotations

import json
import subprocess
import uuid
from pathlib import Path
from typing import Any

import httpx
import pytest

REPO = Path(__file__).resolve().parents[2]
STACK = REPO / "tests" / "local-stack"


class RpcError(Exception):
    def __init__(self, status: int, body: dict):
        super().__init__(f"{status} {body.get('code')}: {body.get('message')}")
        self.status, self.code, self.message = status, body.get("code"), body.get("message") or ""


class Session:
    """One signed-in (or anonymous) REST client."""

    def __init__(self, stack: "Stack", token: str | None, user_id: str | None = None, email: str = "", password: str = ""):
        self.stack, self.user_id, self.email, self.password = stack, user_id, email, password
        headers = {"apikey": stack.key, "x-test-client": "1"}  # exempt from injected faults
        if token:
            headers["Authorization"] = f"Bearer {token}"
        self.http = httpx.Client(base_url=stack.url, headers=headers, timeout=20)

    def _check(self, response: httpx.Response) -> Any:
        if response.status_code >= 400:
            raise RpcError(response.status_code, response.json())
        return response.json() if response.content else None

    def rpc(self, name: str, **args) -> Any:
        return self._check(self.http.post(f"/rest/v1/rpc/{name}", json=args))

    def get(self, table: str, **params) -> list[dict]:
        return self._check(self.http.get(f"/rest/v1/{table}", params=params))

    def insert(self, table: str, **values) -> dict:
        response = self.http.post(f"/rest/v1/{table}", json=values, params={"select": "id"},
                                  headers={"Prefer": "return=representation"})
        return self._check(response)[0]

    def patch(self, table: str, row_id: str, **values) -> list[dict]:
        response = self.http.patch(f"/rest/v1/{table}", json=values, params={"id": f"eq.{row_id}", "select": "id"},
                                   headers={"Prefer": "return=representation"})
        return self._check(response)

    def delete(self, table: str, row_id: str) -> list[dict]:
        response = self.http.delete(f"/rest/v1/{table}", params={"id": f"eq.{row_id}", "select": "id"},
                                    headers={"Prefer": "return=representation"})
        return self._check(response)


class Stack:
    def __init__(self, url: str, key: str):
        self.url, self.key = url, key
        self.admin = httpx.Client(base_url=url, timeout=20)

    def sql(self, sql: str, *params) -> list[dict]:
        response = self.admin.post("/__test/sql", json={"sql": sql, "params": list(params)})
        if response.status_code >= 400:
            raise RpcError(response.status_code, response.json())
        return response.json()

    def fault(self, mode: str | None = None, match: str = "", count: int = 10**9) -> None:
        self.admin.post("/__test/fault", json={"mode": mode, "match": match, "count": count})

    def user(self, prefix: str) -> tuple[str, str, str]:
        email, password = f"{prefix}-{uuid.uuid4().hex[:10]}@example.test", uuid.uuid4().hex
        user_id = self.admin.post("/__test/user", json={"email": email, "password": password}).json()["id"]
        return user_id, email, password

    def login(self, email: str, password: str) -> Session:
        response = httpx.post(f"{self.url}/auth/v1/token?grant_type=password", headers={"apikey": self.key},
                              json={"email": email, "password": password}, timeout=20)
        if response.status_code >= 400:
            raise RpcError(response.status_code, response.json())
        body = response.json()
        return Session(self, body["access_token"], body["user"]["id"], email, password)

    def anonymous(self) -> Session:
        return Session(self, None)


class Owner:
    """An owner with helpers to build test data through the public API."""

    def __init__(self, stack: Stack):
        self.stack = stack
        user_id, email, password = stack.user("owner")
        stack.sql("select private.make_owner($1)", email)
        self.id, self.api = user_id, stack.login(email, password)

    def worker(self, name: str | None = None) -> tuple[str, Session]:
        _, email, password = self.stack.user("worker")
        worker_id = self.api.rpc("register_worker", p_name=name or f"pc-{uuid.uuid4().hex[:6]}", p_email=email)
        return worker_id, self.stack.login(email, password)

    def project(self, worker_id: str, **values) -> str:
        values = {"name": f"game-{uuid.uuid4().hex[:6]}", "local_path": "/srv/game", **values}
        return self.api.insert("projects", owner_id=self.id, worker_id=worker_id, **values)["id"]

    def queue(self, project_id: str, **values) -> str:
        return self.api.insert("queues", owner_id=self.id, project_id=project_id, **{"name": "Queue", **values})["id"]

    def task(self, project_id: str, queue_id: str | None = None, **values) -> str:
        values = {"title": "Task", "prompt": "Do it", **values}
        return self.api.insert("tasks", owner_id=self.id, project_id=project_id, queue_id=queue_id, **values)["id"]

    def tasks(self, project_id: str, queue_id: str | None, count: int, **values) -> list[str]:
        return [self.task(project_id, queue_id, title=f"Task {i + 1}", **values) for i in range(count)]

    def status(self, task_id: str) -> str:
        return self.api.get("tasks", id=f"eq.{task_id}", select="status")[0]["status"]

    def row(self, table: str, row_id: str, select: str = "*") -> dict:
        return self.api.get(table, id=f"eq.{row_id}", select=select)[0]


@pytest.fixture(scope="session")
def stack():
    if not (STACK / "node_modules").exists():
        pytest.skip("Run `npm install` in tests/local-stack to enable the database tests")
    process = subprocess.Popen(["node", "server.mjs", "--exit-with-stdin", "yes"], cwd=STACK, text=True,
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    line = process.stdout.readline()
    if not line:
        pytest.fail("The local test stack did not start")
    info = json.loads(line)
    yield Stack(info["url"], info["key"])
    process.stdin.close()
    process.wait(timeout=20)


@pytest.fixture
def owner(stack) -> Owner:
    stack.fault(None)
    return Owner(stack)


# --- Worker helpers -------------------------------------------------------------

FAKE_CLAUDE = Path(__file__).with_name("fake_claude.py")


def fast_config(tmp_path: Path, project: Path | None = None, **project_options):
    from claude_scheduler_worker.config import AllowedProject, Config

    config = Config(config_dir=tmp_path / "config", state_dir=tmp_path / "state", claude_command=str(FAKE_CLAUDE),
                    idle_seconds=0.2, near_seconds=0.1, running_seconds=0.1, heartbeat_seconds=0.3, backoff_max_seconds=0.3,
                    log_upload_seconds=0.2, cancel_grace_seconds=1, exit_grace_seconds=0.5)
    config.config_dir.mkdir(exist_ok=True)
    if project:
        config.projects.append(AllowedProject(project, **project_options))
    return config


class Machine:
    """A registered machine with one project directory and an in-process daemon."""

    def __init__(self, owner: Owner, tmp_path: Path, monkeypatch, **allowed):
        from claude_scheduler_worker.config import Credentials

        self.owner = owner
        self.dir = tmp_path / "game"
        self.dir.mkdir()
        self.record = tmp_path / "claude-calls.jsonl"
        monkeypatch.setenv("FAKE_CLAUDE_RECORD", str(self.record))
        self.config = fast_config(tmp_path, self.dir, **allowed)
        self.worker_id, self.session = owner.worker()
        self.credentials = Credentials(owner.stack.url, owner.stack.key, self.session.email, self.session.password)
        self.project = owner.project(self.worker_id, local_path=str(self.dir), retry_backoff_seconds=5)
        self.daemon = None
        self._task = None

    def start(self, **kwargs):
        import asyncio

        from claude_scheduler_worker.daemon import Daemon

        self.daemon = Daemon(self.config, self.credentials, **kwargs)
        self._task = asyncio.create_task(self.daemon.run())
        return self.daemon

    async def stop(self):
        import asyncio

        if self._task:
            self.daemon.stop()
            await asyncio.wait_for(self._task, 20)
            self._task = None

    def add_project(self, name: str) -> str:
        """Another project, in a directory of its own next to the first one."""
        from claude_scheduler_worker.config import AllowedProject

        path = self.dir.with_name(name)
        path.mkdir()
        self.config.projects.append(AllowedProject(path))
        return self.owner.project(self.worker_id, name=name, local_path=str(path))

    def queue(self, *prompts: str, start: bool = True, project: str | None = None, **values) -> tuple[str, list[str]]:
        project = project or self.project
        queue = self.owner.queue(project, **values)
        tasks = [self.owner.task(project, queue, title=f"Task {i + 1}", prompt=p) for i, p in enumerate(prompts)]
        if start:
            self.owner.api.rpc("start_queue", p_queue_id=queue)
        return queue, tasks

    def run_task(self, prompt: str, **values) -> str:
        task = self.owner.task(self.project, prompt=prompt, **values)
        self.owner.api.rpc("queue_task", p_task_id=task)
        return task

    def calls(self) -> list[dict]:
        return [json.loads(line) for line in self.record.read_text().splitlines()] if self.record.exists() else []

    def cloud_log(self, task: str) -> str:
        return "".join(r["content"] for r in self.owner.api.get("task_logs", task_id=f"eq.{task}", select="content", order="seq.asc"))

    async def until(self, condition, timeout: float = 15, message: str = "condition"):
        import asyncio
        import time

        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if value := condition():
                return value
            await asyncio.sleep(0.05)
        raise AssertionError(f"Timed out waiting for {message}")

    async def until_status(self, task: str, *statuses: str, timeout: float = 15) -> str:
        return await self.until(lambda: (s := self.owner.status(task)) in statuses and s, timeout,
                                f"{statuses}, is {self.owner.status(task)}")


@pytest.fixture
async def machine(owner, tmp_path, monkeypatch):
    machine = Machine(owner, tmp_path, monkeypatch, allow_trusted=False, test_commands=("true", "false", "sleep 30"))
    yield machine
    owner.stack.fault(None)
    await machine.stop()
