"""Pure logic: no database and no processes, except for CLI detection."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
from datetime import UTC, datetime
from pathlib import Path

import pytest
from claude_scheduler_worker import cli
from claude_scheduler_worker.claude_cli import ClaudeCli, ClaudeMissing, ProfileUnavailable, StreamParser, compose_prompt, judge, reset_time
from claude_scheduler_worker.config import ConfigError, Credentials, add_project, load_config, load_credentials, save_credentials, set_full_access
from claude_scheduler_worker.metrics import Metrics, process_start_time
from claude_scheduler_worker.paths import PathNotAllowed, resolve_project
from claude_scheduler_worker.redact import MASK, Redactor
from claude_scheduler_worker.store import Store
from conftest import FAKE_CLAUDE, fast_config

NOW = datetime(2026, 7, 1, 12, 0, tzinfo=UTC)


def parsed(*events: dict) -> StreamParser:
    parser = StreamParser()
    for event in events:
        parser.feed(json.dumps(event))
    return parser


def result(text="", subtype="success", **extra) -> dict:
    return {"type": "result", "subtype": subtype, "result": text, "is_error": False, "session_id": "s", **extra}


INIT = {"type": "system", "subtype": "init", "session_id": "s", "model": "m"}


@pytest.mark.parametrize("events, code, stderr, expected", [
    ([INIT, result("All good")], 0, "", None),
    ([INIT, result("Done\nTASK_STATUS: COMPLETED")], 0, "", None),
    # A successful run may talk about limits and logins without having hit one.
    ([INIT, result("I fixed the 'usage limit reached' banner and the Invalid API key message")], 0, "", None),
    ([INIT, result("x\nTASK_STATUS: BLOCKED - need key")], 0, "", "permission_required"),
    ([INIT, result("x\n**TASK_STATUS: FAILED** - broken")], 0, "", "permanent"),
    # Failed API calls also end with subtype "success" and possibly exit code 0.
    ([INIT, result("API Error", is_error=True, api_error_status=529)], 0, "", "transient"),
    ([INIT, result("API Error", is_error=True, api_error_status=429)], 1, "", "rate_limited"),
    ([INIT, result("Claude AI usage limit reached|1782921600", is_error=True)], 1, "", "rate_limited"),
    ([INIT, result("Not logged in · Please run /login", is_error=True)], 1, "", "authentication_required"),
    ([INIT, {"type": "assistant", "error": "billing_error", "message": {"content": []}}, result("no", is_error=True)], 1, "", "authentication_required"),
    ([INIT, result("fetch failed", is_error=True)], 1, "", "transient"),
    ([INIT, result("", "error_max_turns", is_error=True, num_turns=9)], 1, "", "permanent"),
    ([INIT, result("", "error_during_execution", is_error=True, errors=["odd"])], 1, "", "permanent"),
    ([INIT], 137, "", "interrupted"),
    ([], 1, "error: unknown option '--effort'", "permanent"),
    ([], 1, "", "permanent"),
])
def test_judge(events, code, stderr, expected):
    assert judge(parsed(*events), code, stderr).failure_class == expected


ASKED = """The build is ready.

```questions
[{"question": "Which account?", "header": "Account", "multiSelect": true,
  "options": [{"label": "Studio", "description": "Holds the
other games"}, {"label": "Personal"}, {"label": "Studio"}]},
 {"question": "What is the game called?", "options": []}]
```

**TASK_STATUS: BLOCKED** - The release needs two decisions"""
QUESTIONS = [
    {"question": "Which account?", "header": "Account", "multi_select": True,
     "options": [{"label": "Studio", "description": "Holds the\nother games"}, {"label": "Personal", "description": ""}]},
    {"question": "What is the game called?", "header": "", "multi_select": False, "options": []},
]


def verdict(text: str):
    return judge(parsed(INIT, result(text)), 0, "")


def in_own_words(text: str) -> list[dict]:
    return [{"question": text, "header": "", "multi_select": False, "options": []}]


def test_questions_are_read_from_the_final_message():
    found = verdict(ASKED)
    assert (found.failure_class, found.reason) == ("permission_required", "The release needs two decisions")
    assert found.questions == QUESTIONS and found.summary == "The build is ready."


@pytest.mark.parametrize("text", [
    ASKED.replace("```questions", "```json"),
    ASKED.replace("```questions", "~~~~ Questions").replace("```", "~~~~"),
    ASKED.replace('[{"question": "Which', '{"questions": [{"question": "Which').replace("[]}]", "[]}]}"),
    ASKED.replace("```\n\n**", "**"),  # the block was never closed
    ASKED.replace("The build is ready.", "Setup:\n\n```sh\nnpm ci\n```"),
])
def test_questions_are_read_despite_small_deviations(text):
    found = verdict(text)
    assert found.questions == QUESTIONS and "question" not in found.summary


def test_a_question_block_counts_without_the_status_line():
    found = verdict(ASKED.partition("**TASK_STATUS")[0])
    assert (found.failure_class, found.reason, found.questions) == ("permission_required", "Which account?", QUESTIONS)


@pytest.mark.parametrize("text, reason", [
    ("Done so far.\n\nTASK_STATUS: BLOCKED - Which account?", "Which account?"),
    ("```questions\n[{'question': 'Not JSON'}]\n```\nTASK_STATUS: BLOCKED - Which account?", "Which account?"),
    ('```questions\n[{"text": "x"}, 5, null, {"question": " "}]\n```\nTASK_STATUS: BLOCKED - Which account?', "Which account?"),
    ("```questions\n" + "[" * 100_000 + "\n```\nTASK_STATUS: BLOCKED - Which account?", "Which account?"),
    ("TASK_STATUS: BLOCKED", "Claude reported that it needs a decision from you."),
    ("```questions\nWhich account?\n```", "Claude reported that it needs a decision from you."),
])
def test_without_a_readable_block_the_reason_is_the_question(text, reason):
    found = verdict(text)
    assert (found.failure_class, found.reason, found.questions) == ("permission_required", reason, in_own_words(reason))


def test_only_a_blocked_task_asks():
    quiz = '```json\n[{"question": "What is the capital of France?", "options": ["Paris", "Rome"]}]\n```'
    for text in (quiz, f"{quiz}\nTASK_STATUS: COMPLETED", ASKED.replace("BLOCKED", "COMPLETED"), ASKED.replace("BLOCKED", "FAILED")):
        assert verdict(text).questions == []
    assert verdict(f"{quiz}\nIt is in the game now.\n\nTASK_STATUS: BLOCKED - Which account?").questions == in_own_words("Which account?")


@pytest.mark.parametrize("epoch, text, expected", [
    (1782921600, "", "2026-07-01T16:01"),
    (1782921600000, "", "2026-07-01T16:01"),  # milliseconds
    (None, "Claude AI usage limit reached|1782921600", "2026-07-01T16:01"),
    (None, "You've hit your limit · resets 3pm (UTC)", "2026-07-01T15:01"),
    (None, "limit reached ∙ resets 8:30pm (Asia/Ho_Chi_Minh)", "2026-07-01T13:31"),
    (None, "resets 3am (UTC)", "2026-07-02T03:01"),  # already past today
    (None, "weekly limit · resets Jul 4 at 5pm (UTC)", "2026-07-04T17:01"),
    (None, "limit reached", None),
    (None, "resets 3pm (Nowhere/Place)", None),
    (1.0, "", None),  # implausible values are ignored
    (4102444800, "", None),
])
def test_reset_time(epoch, text, expected):
    found = reset_time(epoch, text, NOW)
    assert (found.strftime("%Y-%m-%dT%H:%M") if found else None) == expected


def test_parser_survives_unfamiliar_events():
    parser = StreamParser()
    for line in ["not json", "[]", "{}", '{"type": "assistant"}', '{"type": "assistant", "message": {"content": "text"}}',
                 '{"type": "user", "message": {"content": null}}', '{"type": "future_event", "x": 1}', '{"type": "rate_limit_event"}']:
        parser.feed(line)
    assert parser.result is None


def job(**values) -> dict:
    return {"prompt": "Do {{task_title}}", "title": "T", "project_name": "P", "timezone": "UTC", "permission_profile": "restricted", **values}


def test_prompt_variables_are_expanded_once():
    text = compose_prompt(job(prompt="A {{ previous_task_result }} B {{unknown}}", previous_task_result="{{project_path}}"), "/srv/p", False)
    assert text.startswith("A {{project_path}} B {{unknown}}")


def test_retry_prompt_mentions_the_earlier_failure():
    failed = job(previous_failure={"class": "transient", "reason": "Overloaded"})
    assert compose_prompt(failed, "/p", True).startswith("Your previous attempt at this task ended early: Overloaded")
    assert "may have left partial changes" in compose_prompt(failed, "/p", False)


def test_prompt_carries_the_answers():
    answers = [{"question": "Which account?", "choices": ["Studio"], "answer": "", "attempt_number": 1},
               {"question": "Which languages?", "choices": ["English", "German"], "answer": "French {{task_title}} later", "attempt_number": 2},
               {"question": "What is it called?", "choices": [], "answer": "Sky Hopper", "attempt_number": 2}]
    asked = job(attempt_number=3, answers=answers, previous_failure={"class": "permission_required", "reason": "It needs decisions"})
    listed = ("Question: Which account?\nAnswer: Studio\n\n"
              "Question: Which languages?\nAnswer: English; German\nThe owner added: French {{task_title}} later\n\n"
              "Question: What is it called?\nAnswer: Sky Hopper\n\n# Final status")
    resumed, fresh = compose_prompt(asked, "/p", True), compose_prompt(asked, "/p", False)
    assert resumed.startswith("You stopped this task to ask the owner something") and "ended early" not in resumed
    assert fresh.startswith("An earlier attempt at this task did not finish (It needs decisions)")
    assert listed in resumed and listed in fresh
    # A later interruption is announced as such, and the answers still come along.
    interrupted = compose_prompt(asked | {"attempt_number": 4}, "/p", True)
    assert interrupted.startswith("Your previous attempt at this task ended early") and listed in interrupted
    assert "# Answers from the owner" not in compose_prompt(job(attempt_number=2, answers=[]), "/p", True)


@pytest.mark.parametrize("secret", [
    "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA", "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "AKIAABCDEFGHIJKLMNOP", "sb_secret_abcdefghijkl",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghijklmnop", "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "xoxb-1234567890-abcdef",
])
def test_known_secret_formats_are_masked(secret):
    assert secret not in Redactor()(f"value={secret} end")


def test_redaction_by_context():
    redact = Redactor(["my-exact-password"])
    assert redact("x my-exact-password y") == f"x {MASK} y"
    assert "hunter22" not in redact('{"db_password": "hunter22"}')
    assert redact("postgres://user:s3cretpw@db/x") == f"postgres://user:{MASK}@db/x"
    assert "abcdef0123456789abcd" not in redact("Authorization: Bearer abcdef0123456789abcd")
    key = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\ndef\n-----END OPENSSH PRIVATE KEY-----"
    assert redact(f"a\n{key}\nb") == f"a\n{MASK}\nb"
    assert redact("Tests: 12 passed, tokens used: 5") == "Tests: 12 passed, tokens used: 5"
    assert redact("a\x00b\ud800") == "ab?"


def test_paths(tmp_path):
    project = tmp_path / "game"
    (project / "sub").mkdir(parents=True)
    (tmp_path / "game-other").mkdir()
    config = fast_config(tmp_path, project)
    config.state_dir.mkdir()
    assert resolve_project(config, str(project / "sub"))[0] == project / "sub"
    for bad in ("game", str(project / ".." / "game"), str(tmp_path / "game-other"), str(tmp_path), "/", str(config.state_dir), str(project) + "\x00"):
        with pytest.raises(PathNotAllowed):
            resolve_project(config, bad)
    config.projects.append(type(config.projects[0])(tmp_path))  # an entry that covers the credentials
    with pytest.raises(PathNotAllowed, match="credentials"):
        resolve_project(config, str(tmp_path))


def test_full_access(tmp_path):
    project = tmp_path / "anything"
    project.mkdir()
    config = fast_config(tmp_path, [])
    with pytest.raises(PathNotAllowed):
        resolve_project(config, str(project))
    config.full_access = True
    path, entry = resolve_project(config, str(project))
    assert path == project and entry.allow_trusted and entry.allows_test("make check")
    for bad in ("/", str(tmp_path), str(config.config_dir), str(tmp_path / "missing")):
        with pytest.raises(PathNotAllowed):
            resolve_project(config, bad)
    config.config_dir.mkdir(exist_ok=True)
    shouted = config.config_dir.with_name(config.config_dir.name.upper())  # the same directory on macOS, none on Linux
    with pytest.raises(PathNotAllowed):
        resolve_project(config, str(shouted))


def test_metrics_and_process_identity():
    metrics = Metrics()
    child = subprocess.Popen(["sleep", "30"])
    try:
        started = process_start_time(child.pid)
        assert started and process_start_time(child.pid) == started
    finally:
        child.kill()
        child.wait()
    assert process_start_time(child.pid) is None
    info = metrics.read(Path("/"))
    assert info["ram_total_mb"] > 0 and 0 < info["ram_percent"] < 100 and info["os"]


@pytest.mark.parametrize("text", ["", "# mine\n[worker]\nclaude_command = \"x\"\n", "[worker]\nfull_access = false # no\n",
                                  "[[projects]]\npath = \"/a\"\n", "[polling]\nidle_seconds = 5"])
def test_full_access_switch_keeps_other_settings(tmp_path, text):
    (tmp_path / "config.toml").write_text(text)
    before = load_config(tmp_path)
    assert not before.full_access
    set_full_access(tmp_path, True)
    assert load_config(tmp_path).full_access
    set_full_access(tmp_path, False)
    assert load_config(tmp_path) == before


def test_full_access_must_be_a_boolean(tmp_path):
    (tmp_path / "config.toml").write_text('[worker]\nfull_access = "false"\n')
    with pytest.raises(ConfigError, match="true or false"):
        load_config(tmp_path)


def test_config_round_trip_and_validation(tmp_path):
    add_project(tmp_path, tmp_path / 'odd "name"', True, ["npm test"])
    project = load_config(tmp_path).projects[0]
    assert (project.path, project.allow_trusted, project.test_commands) == (tmp_path / 'odd "name"', True, ("npm test",))
    for text in ("[worker]\ntypo = 1\n", "[typo]\n", "[polling]\nidle_seconds = 0\n", "[polling]\nidle_seconds = 'x'\n", "[[projects]]\npath = 'a'\n", "x"):
        (tmp_path / "config.toml").write_text(text)
        with pytest.raises(ConfigError):
            load_config(tmp_path)


def test_credentials_must_be_private_and_never_secret_keys(tmp_path):
    good = Credentials("https://x.supabase.co", "sb_publishable_x", "w@example.test", "pw")
    path = save_credentials(tmp_path, good)
    assert load_credentials(tmp_path) == good and oct(path.stat().st_mode)[-3:] == "600"
    os.chmod(path, 0o644)
    with pytest.raises(ConfigError, match="private"):
        load_credentials(tmp_path)
    os.chmod(path, 0o600)
    legacy_secret = "e30.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.x"
    refused = [(good.url, "sb_secret_x"), (good.url, legacy_secret), ("http://x.supabase.co", good.key),
               ("http://localhost.evil.test", good.key), ("http://127.0.0.1.evil.test", good.key), ("x.supabase.co", good.key)]
    for url, key in refused:
        with pytest.raises(ConfigError, match="secret key|https"):
            save_credentials(tmp_path, Credentials(url, key, good.email, good.password))
        assert load_credentials(tmp_path) == good  # a mistake does not destroy the working setup
    for old, new in ((good.key, "sb_secret_x"), (good.key, legacy_secret), ("https://", "http://")):
        text = path.read_text()
        path.write_text(text.replace(old, new))
        with pytest.raises(ConfigError, match="secret key|https"):
            load_credentials(tmp_path)
        path.write_text(text)


def test_store_keeps_the_claim_id_until_a_claim_is_recorded(tmp_path):
    store = Store(tmp_path / "state" / "s.db")
    first = store.claim_id()
    store.close()
    store = Store(tmp_path / "state" / "s.db")
    assert store.claim_id() == first
    store.record_claim({"attempt_id": "a", "task_id": "t", "lease_token": "l"})
    assert store.claim_id() != first and [r["state"] for r in store.unfinished()] == ["claimed"]
    store.finish("a", "complete", {"x": 1})
    store.finish("a", "fail", {"x": 2})  # the first outcome wins
    assert [r["kind"] for r in store.pending_results()] == ["complete"] and store.unfinished() == []


def test_store_bounds_waiting_logs(tmp_path):
    store = Store(tmp_path / "state" / "s.db")
    store.record_claim({"attempt_id": "a", "task_id": "t", "lease_token": "l"})
    store.add_log("a", "important", "start")
    for _ in range(9):
        store.add_log("a", "output", "x" * 1_000_000)
    seqs = []
    while batch := store.pending_logs():
        seqs += [c["seq"] for c in batch[2]]
        store.logs_uploaded("a", [c["seq"] for c in batch[2]])
    assert seqs == [0, 6, 7, 8, 9]
    store.add_log("a", "output", "later")
    assert store.pending_logs()[2][0]["seq"] == 10


async def test_cli_detection(tmp_path, monkeypatch):
    claude = ClaudeCli(str(FAKE_CLAUDE))
    assert (await claude.detect()).startswith("9.9.9")
    assert claude.supports("--effort") and claude.supports("--max-turns") and not claude.supports("--max-budget-usd")
    assert claude.supports_mode("auto") and not claude.supports_mode("manual")
    assert await claude.logged_in() is True
    config = fast_config(tmp_path)
    args, notices = claude.arguments(job(model="opus", max_turns=3), config, "session-1")
    assert args[1:5] == ["-p", "--output-format", "stream-json", "--verbose"] and notices == []
    assert args[args.index("--permission-mode") + 1] == "dontAsk" and "Read" in args[args.index("--allowedTools"):]
    claude.unlisted.clear()
    claude.help = "--permission-mode <mode> (choices: \"plan\")"
    args, notices = claude.arguments(job(model="opus", max_turns=3), config, None)
    assert "--max-turns" not in args and len(notices) == 2
    with pytest.raises(ProfileUnavailable):
        claude.arguments(job(permission_profile="automatic"), config, None)
    with pytest.raises(ClaudeMissing):
        await ClaudeCli("no-such-claude").detect()


async def test_parallel_starts_never_see_a_half_finished_detection():
    claude, run = ClaudeCli(str(FAKE_CLAUDE)), ClaudeCli._run

    async def slow(*args, **options):
        await asyncio.sleep(0.05 if args == ("--version",) else 0.02)
        return await run(claude, *args, **options)

    async def start(delay: float) -> bool:
        await asyncio.sleep(delay)
        await claude.detect()
        return claude.supports("--max-turns")

    claude._run = slow
    assert await asyncio.gather(*(start(i * 0.06) for i in range(5))) == [True] * 5


def test_command_line(tmp_path, monkeypatch, capsys):
    project = tmp_path / "game"
    project.mkdir()
    base = ["--config-dir", str(tmp_path / "config")]
    assert cli.main([*base, "add-project", str(project), "--trusted", "--test-command", "npm test"]) == 0
    assert cli.main([*base, "projects"]) == 0
    assert "trusted profile: allowed" in capsys.readouterr().out
    assert cli.main([*base, "add-project", str(tmp_path)]) == 1  # would expose the credentials
    assert cli.main([*base, "check"]) == 1  # no credentials yet
    monkeypatch.setattr(os, "geteuid", lambda: 0)
    assert cli.main([*base, "projects"]) == 1 and "must not run as root" in capsys.readouterr().err
