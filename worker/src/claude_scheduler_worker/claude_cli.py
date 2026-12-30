"""Everything that knows about the Claude Code command line: detecting what the
installed version supports, building arguments, reading stream-json events and
deciding what the outcome means."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .config import Config

# Supported by some versions without being listed in --help.
UNLISTED_FLAGS = ("--max-turns",)

# Never handed to Claude: the worker's own secrets, and markers that would make
# Claude Code believe it runs inside another session.
HIDDEN_ENV = re.compile(r"^(SUPABASE_|VITE_SUPABASE_|WORKER_|TELEGRAM_|NOTIFY_SOCKET$|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$|CLAUDE_CODE_SSE_PORT$)")


class ClaudeMissing(Exception):
    pass


class ProfileUnavailable(Exception):
    pass


def child_environment() -> dict[str, str]:
    return {k: v for k, v in os.environ.items() if not HIDDEN_ENV.match(k)}


class ClaudeCli:
    def __init__(self, command: str):
        self.command = command
        self.version = ""
        self.help = ""
        self.unlisted: set[str] = set()

    async def _run(self, *args: str, timeout: float = 30) -> tuple[int, str]:
        try:
            process = await asyncio.create_subprocess_exec(
                self.command, *args, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT, env=child_environment())
        except OSError as error:
            raise ClaudeMissing(f"Cannot start {self.command}: {error.strerror}") from error
        try:
            out, _ = await asyncio.wait_for(process.communicate(), timeout)
        except TimeoutError:
            process.kill()
            await process.wait()
            return -1, ""
        return process.returncode or 0, out.decode(errors="replace")

    async def detect(self) -> str:
        """Read the version, and the supported flags whenever the version changed.
        None of these calls contacts a model."""
        if shutil.which(self.command) is None:
            raise ClaudeMissing(f"Claude Code was not found ({self.command}). Set worker.claude_command in config.toml.")
        code, out = await self._run("--version")
        version = out.strip().splitlines()[0][:64] if code == 0 and out.strip() else ""
        if not version:
            raise ClaudeMissing(f"`{self.command} --version` failed")
        if version != self.version:
            _, listed = await self._run("--help")
            unlisted = set()
            for flag in UNLISTED_FLAGS:
                if flag not in listed:
                    # Without its value a known flag complains about the argument.
                    _, message = await self._run(flag)
                    if "argument missing" in message:
                        unlisted.add(flag)
            # In one step: another task may be building its arguments right now.
            self.version, self.help, self.unlisted = version, listed, unlisted
        return version

    def supports(self, flag: str) -> bool:
        return flag in self.unlisted or re.search(rf"(?<![\w-]){re.escape(flag)}(?![\w-])", self.help) is not None

    def supports_mode(self, mode: str) -> bool:
        section = re.search(r"--permission-mode(.*?)(?:\n\s+-|\Z)", self.help, re.S)
        return bool(section and re.search(rf"\b{mode}\b", section.group(1)))

    async def logged_in(self) -> bool | None:
        """None when this version cannot tell."""
        return (await self.login())[0]

    async def login(self) -> tuple[bool | None, str | None]:
        """Whether Claude Code is logged in, and a fingerprint of the account.
        Either is None when this version cannot tell."""
        code, out = await self._run("auth", "status")
        try:
            status = json.loads(out)
        except ValueError:
            status = None
        if not isinstance(status, dict):
            status = {}
        if code == 0:
            # One person can have several organizations, each with its own limit.
            identity = [status.get("email"), status.get("orgId")]
            return True, hashlib.sha256(json.dumps(identity).encode()).hexdigest() if any(identity) else None
        return False if status.get("loggedIn") is False or status.get("authMethod") == "none" else None, None

    def arguments(self, job: dict, config: Config, resume: str | None) -> tuple[list[str], list[str]]:
        """The argument list (never a shell string) and notices about ignored settings.
        The prompt itself is always passed through stdin."""
        args = [self.command, "-p", "--output-format", "stream-json", "--verbose"]
        notices = []
        for value, flag in ((job.get("model"), "--model"), (job.get("effort"), "--effort"), (job.get("max_turns"), "--max-turns")):
            if value and self.supports(flag):
                args += [flag, str(value)]
            elif value:
                notices.append(f"This Claude Code version does not support {flag}; the setting was ignored.")
        if resume:
            args += ["--resume", resume]

        profile = job["permission_profile"]
        if profile == "trusted":
            if not self.supports("--dangerously-skip-permissions"):
                raise ProfileUnavailable("This Claude Code version does not support --dangerously-skip-permissions")
            args.append("--dangerously-skip-permissions")
        else:
            if profile == "automatic":
                if not self.supports_mode("auto"):
                    raise ProfileUnavailable("This Claude Code version has no automatic permission mode")
                args += ["--permission-mode", "auto"]
            elif self.supports_mode("dontAsk"):
                args += ["--permission-mode", "dontAsk"]
            if self.supports("--permission-prompts"):
                args += ["--permission-prompts", "none"]
            if profile == "restricted" and config.restricted_tools:
                args += ["--allowedTools", *config.restricted_tools]
        # Deny rules hold in every permission mode. They keep Claude's file tools
        # away from the worker's credentials; they are not a sandbox for Bash.
        private = [f"{tool}(/{path.resolve()}/**)" for path in (config.config_dir, config.state_dir) for tool in ("Read", "Edit")]
        args += ["--disallowedTools", *private]
        return args, notices


# --- Prompt --------------------------------------------------------------------

VARIABLE = re.compile(r"\{\{\s*(project_name|project_path|task_title|previous_task_result|current_date)\s*\}\}")
STATUS_LINE = re.compile(r"^[\s*_`>#-]*TASK_STATUS\s*:\s*[*_`]*\s*(COMPLETED|BLOCKED|FAILED)\b[*_`]*[\s:—–-]*(.*?)[*_`]*\s*$", re.I | re.M)

# Claude Code's own AskUserQuestion tool is missing in runs without a person at
# the terminal, so questions travel in the final message, in that tool's format.
STATUS_INSTRUCTIONS = """End your final message with exactly one of these lines:
TASK_STATUS: COMPLETED
TASK_STATUS: BLOCKED - <what only the owner can decide or authorize>
TASK_STATUS: FAILED - <what does not work>
Report COMPLETED only when the work is done and verified.

Nobody can answer while you work, but the owner can afterwards. If you cannot go on without a decision or information that only the owner has, first finish everything that does not depend on it. Then end with BLOCKED and put your questions directly above that line, in this form:

```questions
[{"question": "Which store account should the game be published with?", "header": "Store account", "multiSelect": false,
  "options": [{"label": "Studio", "description": "Holds the other games"}, {"label": "Personal", "description": "Needs no review"}]}]
```

- Ask at most 4 questions. The owner reads them on a phone, so each one must be clear without your report.
- Offer 2 to 4 options with the one you recommend first, or [] if there is nothing to choose from. The owner can also answer in their own words.
- You will continue in this session with the answers.
- An answer cannot unlock a tool that was denied. In that case name the tool and what it is for in the BLOCKED line, so that the owner can change the task's permissions."""


def render_variables(text: str, job: dict, project_path: str) -> str:
    """Single pass, so text inside a previous result is never expanded again."""
    try:
        zone = ZoneInfo(job.get("timezone") or "UTC")
    except (ZoneInfoNotFoundError, ValueError):
        zone = ZoneInfo("UTC")
    values = {
        "project_name": job["project_name"], "project_path": project_path, "task_title": job["title"],
        "previous_task_result": job.get("previous_task_result") or "(no previous result)",
        "current_date": datetime.now(zone).date().isoformat(),
    }
    return VARIABLE.sub(lambda match: values[match.group(1)], text)


def render_answer(item: dict) -> str:
    chosen, own_words = "; ".join(item["choices"]), item["answer"]
    text = f"Question: {item['question']}\nAnswer: {chosen or own_words}"
    return f"{text}\nThe owner added: {own_words}" if chosen and own_words else text


def compose_prompt(job: dict, project_path: str, resuming_own_attempt: bool) -> str:
    prompt = render_variables(job["prompt"], job, project_path)
    failure, answers = job.get("previous_failure"), job.get("answers") or []
    parts = []
    if resuming_own_attempt and answers and answers[-1]["attempt_number"] == job["attempt_number"] - 1:
        parts.append("You stopped this task to ask the owner something. The answers are below. Continue the task with them. "
                     "First inspect the current state of the project, because it may have changed since then. "
                     "Do not repeat finished steps.\n\nThe task, for reference:")
    elif resuming_own_attempt:
        parts.append("Your previous attempt at this task ended early"
                     + (f": {failure['reason']}" if failure and failure.get("reason") else ".")
                     + "\nContinue it. First inspect the current state of the project, because some of the work may already be done. "
                       "Do not repeat finished steps.\n\nThe task, for reference:")
    elif failure:
        parts.append(f"An earlier attempt at this task did not finish ({failure.get('reason') or failure.get('class')}). "
                     "It may have left partial changes. Inspect the project before you start.")
    parts.append(prompt)
    if answers:
        parts.append("# Answers from the owner\n\nThese questions came up in earlier attempts at this task.\n\n"
                     + "\n\n".join(render_answer(item) for item in answers))
    if job.get("global_instructions", "").strip():
        parts.append("# Standing instructions\n\n" + render_variables(job["global_instructions"], job, project_path).strip())
    if job.get("project_instructions", "").strip():
        parts.append("# Project instructions\n\n" + render_variables(job["project_instructions"], job, project_path).strip())
    parts.append("# Final status\n\n" + STATUS_INSTRUCTIONS)
    return "\n\n".join(parts)


# --- Output stream --------------------------------------------------------------

IMPORTANT, OUTPUT = "important", "output"


@dataclass
class StreamParser:
    """Turns stream-json lines into readable log lines and collects the facts
    needed to judge the outcome."""

    tool_output_chars: int = 600
    session_id: str | None = None
    model: str | None = None
    result: dict | None = None
    progress: str = ""
    errors: list[str] = field(default_factory=list)
    limit_rejected: bool = False
    limit_resets_at: float | None = None
    denials: int = 0
    events: int = 0

    def feed(self, line: str) -> list[tuple[str, str]]:
        try:
            event = json.loads(line)
        except ValueError:
            return [(OUTPUT, line.rstrip())] if line.strip() else []
        if not isinstance(event, dict):
            return []
        self.events += 1
        if isinstance(event.get("session_id"), str) and not event.get("parent_tool_use_id"):
            self.session_id = event["session_id"]
        handler = getattr(self, f"_on_{event.get('type')}", None)
        try:
            return handler(event) if handler else []
        except (AttributeError, KeyError, TypeError, ValueError):
            return []  # an unfamiliar shape must not stop the task; the raw line is in the local log

    def _on_system(self, event: dict) -> list[tuple[str, str]]:
        subtype = event.get("subtype")
        if subtype == "init":
            self.model = event.get("model")
            return [(IMPORTANT, f"Claude Code {event.get('claude_code_version', '')} started. Model {self.model}, "
                                f"permission mode {event.get('permissionMode')}, session {self.session_id}")]
        if subtype == "api_retry":
            limit = event.get("usage_limit") or {}
            if limit.get("resets_at"):
                self.limit_resets_at = float(limit["resets_at"])
            self.progress = f"Waiting for the API ({event.get('error')})"
            return [(OUTPUT, f"API retry {event.get('attempt')}/{event.get('max_retries')}: {event.get('error')}")]
        if subtype == "permission_denied":
            self.denials += 1
            return [(IMPORTANT, f"Permission denied: {event.get('tool_name') or event.get('message') or 'a tool call'}")]
        return []

    def _on_assistant(self, event: dict) -> list[tuple[str, str]]:
        if event.get("error"):
            self.errors.append(str(event["error"]))
        lines = []
        nested = "  " if event.get("parent_tool_use_id") else ""
        for block in event["message"].get("content", []):
            if block.get("type") == "text" and block["text"].strip():
                lines.append((OUTPUT, nested + block["text"].strip()))
                if not nested:
                    self.progress = block["text"].strip().splitlines()[0][:200]
            elif block.get("type") == "tool_use":
                detail = block.get("input") or {}
                summary = next((str(detail[k]) for k in ("command", "file_path", "pattern", "description", "url", "query", "prompt") if detail.get(k)), "")
                text = f"{block.get('name')}: {summary}".strip().replace("\n", " ⏎ ")[:300]
                lines.append((OUTPUT, f"{nested}▸ {text}"))
                self.progress = text[:200]
        return lines

    def _on_user(self, event: dict) -> list[tuple[str, str]]:
        content = event["message"].get("content")
        lines = []
        for block in content if isinstance(content, list) else []:
            if block.get("type") != "tool_result":
                continue
            body = block.get("content")
            text = body if isinstance(body, str) else "\n".join(b.get("text", "") for b in body or [] if b.get("type") == "text")
            text = text.strip()
            if len(text) > self.tool_output_chars:
                half = self.tool_output_chars // 2
                text = f"{text[:half]}\n… {len(text) - 2 * half} characters omitted …\n{text[-half:]}"
            if text:
                lines.append((OUTPUT, ("  ✗ " if block.get("is_error") else "  ") + text.replace("\n", "\n  ")))
        return lines

    def _on_rate_limit_event(self, event: dict) -> list[tuple[str, str]]:
        info = event.get("rate_limit_info") or {}
        if info.get("status") != "rejected":
            return []
        self.limit_rejected = True
        if info.get("resetsAt"):
            self.limit_resets_at = float(info["resetsAt"])
        return [(IMPORTANT, "Claude usage limit reached")]

    def _on_result(self, event: dict) -> list[tuple[str, str]]:
        self.result = event
        self.denials = max(self.denials, len(event.get("permission_denials") or []))
        return [(IMPORTANT, f"Claude finished: {event.get('subtype')}, {event.get('num_turns')} turns, "
                            f"{round((event.get('duration_ms') or 0) / 1000)} s")]


# --- Questions ----------------------------------------------------------------------

FENCED = re.compile(r"^[ \t]*(`{3,}|~{3,})[ \t]*([\w-]*)[^\n]*\n(.*?)(?:^[ \t]*\1[ \t]*$|\Z)", re.S | re.M)
LENIENT_JSON = json.JSONDecoder(strict=False)  # accepts line breaks inside strings


def _text(value: object, limit: int) -> str:
    return value.strip()[:limit] if isinstance(value, str) else ""


def read_questions(block: str) -> list[dict]:
    """The questions in one JSON block, in the shape and size the database keeps."""
    start = re.search(r"[\[{]", block)
    try:
        data = LENIENT_JSON.raw_decode(block, start.start())[0] if start else []
    except (ValueError, RecursionError):
        return []
    if isinstance(data, dict):
        data = data.get("questions", [data])
    found = []
    for item in data if isinstance(data, list) else []:
        if not isinstance(item, dict) or not (question := _text(item.get("question"), 2000)):
            continue
        options: dict[str, str] = {}
        for option in item["options"] if isinstance(item.get("options"), list) else []:
            option = option if isinstance(option, dict) else {"label": option}
            if label := _text(option.get("label"), 200):
                options.setdefault(label, _text(option.get("description"), 500))
        found.append({"question": question, "header": _text(item.get("header"), 60),
                      "multi_select": True in (item.get("multiSelect"), item.get("multi_select")),
                      "options": [{"label": label, "description": text} for label, text in list(options.items())[:12]]})
    return found[:10]


def find_questions(text: str) -> tuple[list[dict], str]:
    """What Claude asks in its final message, and the message without that block.
    Other JSON in a report, such as quiz data of a game, is not a question."""
    for block in reversed(list(FENCED.finditer(text))):
        asked = block.group(2).lower() == "questions" or STATUS_LINE.match(text[block.end():].lstrip())
        if asked and (questions := read_questions(block.group(3))):
            return questions, text[:block.start()] + text[block.end():]
    return [], text


# --- Outcome ----------------------------------------------------------------------

@dataclass
class Verdict:
    failure_class: str | None  # None means success
    reason: str = ""
    summary: str = ""
    retry_at: datetime | None = None
    questions: list[dict] = field(default_factory=list)  # only what Claude itself asks


USAGE_LIMIT = re.compile(r"(usage|session|weekly|5-hour|five-hour|opus|sonnet|fable|haiku|rate)[ -]limit (reached|exceeded)|"
                         r"(hit|reached|exceeded) your [\w -]*limit|limit reached|out of (extra )?usage|rate_limit_error", re.I)
AUTHENTICATION = re.compile(r"invalid api key|please run /login|not logged in|oauth token (has )?(expired|been revoked)|"
                            r"authentication_error|failed to authenticate|invalid authentication credentials|credit balance is too low", re.I)
TRANSIENT = re.compile(r"overloaded|connection error|connection (was )?(reset|closed|refused)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|"
                       r"EAI_AGAIN|fetch failed|socket hang up|request timed out|internal server error|service unavailable|bad gateway", re.I)
BAD_OPTION = re.compile(r"unknown option|argument missing|option .* argument .* is invalid|unknown command", re.I)
NO_SESSION = re.compile(r"no conversation found|session .* (not found|does not exist)", re.I)

AUTH_ERRORS = {"authentication_failed", "oauth_org_not_allowed", "account_on_hold", "billing_error", "cloud_credential_error"}
TRANSIENT_ERRORS = {"overloaded", "server_error"}


def judge(parser: StreamParser, exit_code: int | None, stderr: str) -> Verdict:
    """Exit code 0 alone proves nothing: failed API calls also end with
    subtype "success", and Claude may report that it could not do the task."""
    result = parser.result
    text = ""
    if result:
        text = str(result.get("result") or "") or "; ".join(str(e) for e in result.get("errors") or [])
    summary = STATUS_LINE.sub("", text).strip() if result else ""

    if result and result.get("subtype") == "success" and not result.get("is_error"):
        markers = STATUS_LINE.findall(text)
        status, detail = (markers[-1][0].upper(), markers[-1][1].strip()) if markers else ("COMPLETED", "")
        if status == "BLOCKED" or not markers and any(block.group(2).lower() == "questions" for block in FENCED.finditer(text)):
            questions, report = find_questions(text)
            reason = detail or (questions[0]["question"] if questions else "Claude reported that it needs a decision from you.")
            # Without a readable block the reason itself is the question.
            questions = questions or [{"question": reason[:2000], "header": "", "multi_select": False, "options": []}]
            return Verdict("permission_required", reason, STATUS_LINE.sub("", report).strip(), questions=questions)
        if status == "FAILED":
            return Verdict("permanent", detail or "Claude reported that the task failed.", summary)
        return Verdict(None, "", summary)

    evidence = "\n".join(filter(None, [text, stderr[-4000:]]))
    reason = (text or stderr.strip()[-1000:] or f"Claude Code ended without a result (exit code {exit_code})").strip()[:2000]
    http_status = (result or {}).get("api_error_status")
    errors = set(parser.errors[-3:])

    if parser.limit_rejected or http_status == 429 or "rate_limit" in errors or USAGE_LIMIT.search(evidence):
        return Verdict("rate_limited", reason, summary, reset_time(parser.limit_resets_at, evidence))
    if errors & AUTH_ERRORS or http_status == 401 or AUTHENTICATION.search(evidence):
        return Verdict("authentication_required", reason, summary)
    if errors & TRANSIENT_ERRORS or (http_status or 0) >= 500 or TRANSIENT.search(evidence):
        return Verdict("transient", reason, summary)
    if result:
        if result.get("subtype") == "error_max_turns":
            return Verdict("permanent", f"Claude reached the turn limit ({result.get('num_turns')} turns) before finishing.", summary)
        return Verdict("permanent", reason, summary)
    if BAD_OPTION.search(stderr) and parser.events == 0:
        return Verdict("permanent", f"Claude Code rejected its options: {stderr.strip()[-500:]}")
    if parser.events:
        # It had started working, so files may already have changed.
        return Verdict("interrupted", f"Claude Code stopped unexpectedly (exit code {exit_code}). {stderr.strip()[-500:]}".strip())
    return Verdict("permanent", reason)


CLOCK = re.compile(r"resets?\s+(?:at\s+|on\s+)?(?:([A-Z][a-z]{2})[a-z]*\s+(\d{1,2})(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([\w/+-]+)\))?", re.I)
MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]


def reset_time(epoch: float | None, text: str, now: datetime | None = None) -> datetime | None:
    """When the limit resets, but only if Claude said so in a form we understand.
    Otherwise None, and the configured retry schedule applies."""
    now = now or datetime.now(UTC)
    found: datetime | None = None
    if epoch is None and (match := re.search(r"limit reached\|(\d{10,13})", text)):
        epoch = float(match.group(1))
    if epoch:
        found = datetime.fromtimestamp(epoch / 1000 if epoch > 1e11 else epoch, UTC)
    elif match := CLOCK.search(text):
        month, day, hour, minute, half, zone_name = match.groups()
        try:
            local = now.astimezone(ZoneInfo(zone_name) if zone_name else None)
            found = local.replace(hour=int(hour) % 12 + (12 if half.lower() == "pm" else 0), minute=int(minute or 0), second=0, microsecond=0)
            if month:
                found = found.replace(month=MONTHS.index(month.lower()) + 1, day=int(day))
                if found < local - timedelta(days=2):
                    found = found.replace(year=found.year + 1)
            elif found <= local:
                found += timedelta(days=1)
        except (ValueError, ZoneInfoNotFoundError):
            return None
    if found is None or not now - timedelta(minutes=5) <= found <= now + timedelta(days=8):
        return None
    return found.astimezone(UTC) + timedelta(minutes=1)
