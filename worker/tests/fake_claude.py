#!/usr/bin/env python3
"""Simulated Claude Code CLI for tests. It never contacts any service.

A line `FAKE: <scenario> [argument]` in the prompt selects the behaviour, and
`FAKE: once <scenario>` applies it only to the first run in a directory.
"""

import json
import os
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

VALUE_OPTIONS = {"--output-format", "--model", "--effort", "--max-turns", "--resume", "--permission-mode", "--permission-prompts"}
LIST_OPTIONS = {"--allowedTools", "--disallowedTools"}
FLAGS = {"-p", "--verbose", "--dangerously-skip-permissions"}
HELP = """Usage: claude [options]
  --allowedTools <tools...>       Tools to allow
  --dangerously-skip-permissions  Bypass all permission checks
  --disallowedTools <tools...>    Tools to deny
  --effort <level>                Effort level (low, medium, high, xhigh, max)
  --model <model>                 Model for the current session
  --output-format <format>        Output format
  --permission-mode <mode>        Permission mode to use for the session
                                  (choices: "acceptEdits", "auto",
                                  "bypassPermissions", "dontAsk", "plan")
  --permission-prompts <target>   Who answers permission prompts
  -r, --resume [value]            Resume a conversation by session ID
  --verbose                       Verbose output
"""


QUESTIONS = """[{"question": "Which store account should the game be published with?", "header": "Store account", "multiSelect": false,
  "options": [{"label": "Studio", "description": "Holds the other games. Its review takes about two days."},
              {"label": "Personal", "description": "Online at once, but separate from the other games."}]},
 {"question": "Which languages should the store page have?", "header": "Languages", "multiSelect": true,
  "options": [{"label": "English"}, {"label": "German"}, {"label": "Vietnamese"}]},
 {"question": "What is the support address for players?", "options": []}]"""


def parse(args):
    options, i = {}, 0
    while i < len(args):
        arg = args[i]
        if arg in FLAGS:
            options[arg] = True
        elif arg in VALUE_OPTIONS:
            if i + 1 >= len(args):
                sys.exit(f"error: option '{arg} <value>' argument missing")
            i += 1
            options[arg] = args[i]
        elif arg in LIST_OPTIONS:
            options[arg] = []
            while i + 1 < len(args) and not args[i + 1].startswith("--"):
                i += 1
                options[arg].append(args[i])
        else:
            sys.exit(f"error: unknown option '{arg}'")
        i += 1
    return options


def main():
    args = sys.argv[1:]
    if args == ["--version"]:
        return print(os.environ.get("FAKE_CLAUDE_VERSION", "9.9.9") + " (Fake Claude Code)")
    if args == ["--help"]:
        return print(HELP)
    if args == ["auth", "status"]:
        out = bool(os.environ.get("FAKE_CLAUDE_LOGGED_OUT"))
        print(json.dumps({"loggedIn": not out, "authMethod": "none" if out else "claude.ai",
                          **({} if out else {"email": os.environ.get("FAKE_CLAUDE_ACCOUNT", "first@example.com"), "orgId": "org-1"})}))
        sys.exit(1 if out else 0)

    options = parse(args)
    prompt = sys.stdin.read()
    if record := os.environ.get("FAKE_CLAUDE_RECORD"):
        with open(record, "a") as file:
            file.write(json.dumps({"args": args, "options": options, "prompt": prompt, "cwd": os.getcwd(), "pid": os.getpid(),
                                   "env": sorted(os.environ)}) + "\n")

    directive = next((line[5:].strip() for line in prompt.splitlines() if line.startswith("FAKE:")), "success")
    name, _, argument = directive.partition(" ")
    if name == "once":
        marker = Path(".fake-claude-ran")
        name, _, argument = ("success", "", "") if marker.exists() else argument.partition(" ")
        marker.touch()

    resume = options.get("--resume")
    if resume and resume.startswith("missing"):
        sys.exit(f"No conversation found with session ID: {resume}")
    session = resume or str(uuid.uuid4())

    def emit(**event):
        print(json.dumps({**event, "session_id": session, "uuid": str(uuid.uuid4())}), flush=True)

    def say(text, **extra):
        emit(type="assistant", message={"role": "assistant", "content": [{"type": "text", "text": text}]}, **extra)

    def tool(command, output, error=False):
        emit(type="assistant", message={"content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": command}}]})
        emit(type="user", message={"content": [{"type": "tool_result", "tool_use_id": "t1", "content": output, "is_error": error}]})

    def finish(text, code=0, subtype="success", **extra):
        emit(type="result", subtype=subtype, result=text, duration_ms=1200, num_turns=3, total_cost_usd=0.01,
             permission_denials=[], **{"is_error": False, **extra})
        sys.exit(code)

    if name == "bad_option":
        sys.exit("error: unknown option '--output-format'")
    mode = "bypassPermissions" if "--dangerously-skip-permissions" in options else options.get("--permission-mode", "default")
    emit(type="system", subtype="init", model=options.get("--model", "fake-model"), permissionMode=mode, cwd=os.getcwd(),
         claude_code_version="9.9.9", tools=[])
    say("Looking at the project.")

    if name == "write":
        Path(argument).write_text("written by fake claude\n")
        tool(f"write {argument}", "ok")
        finish(f"Wrote {argument}.\n\nTASK_STATUS: COMPLETED")
    elif name == "usage_limit":
        if argument:
            emit(type="rate_limit_event", rate_limit_info={"status": "rejected", "resetsAt": int(argument)})
        say("You've hit your limit", error="rate_limit")
        finish("You've hit your session limit", 1, is_error=True, api_error_status=429)
    elif name == "auth":
        say("Invalid API key · Please run /login", error="authentication_failed")
        finish("Invalid API key · Please run /login", 1, is_error=True, api_error_status=401)
    elif name == "overloaded":
        finish("API Error: Overloaded", 1, is_error=True, api_error_status=529)
    elif name == "blocked":
        finish("I prepared everything.\n\nTASK_STATUS: BLOCKED - Which store account should be used?")
    elif name == "ask":
        _, answered, answers = prompt.partition("# Answers from the owner\n")
        if answered:
            finish(f"Continued with the answers.\n{answers.partition(chr(10) + '# ')[0]}\n\nTASK_STATUS: COMPLETED")
        finish(f"The release package is built and tested.\n\n```questions\n{argument or QUESTIONS}\n```\n\n"
               "TASK_STATUS: BLOCKED - The release needs three decisions")
    elif name == "failed":
        finish("It does not build.\n\n**TASK_STATUS: FAILED - The build is broken**")
    elif name == "max_turns":
        emit(type="result", subtype="error_max_turns", is_error=True, num_turns=5, errors=["Reached maximum number of turns"])
        sys.exit(1)
    elif name == "crash":
        tool("make", "building")
        os.kill(os.getpid(), signal.SIGKILL)
    elif name in ("sleep", "stubborn"):
        if name == "stubborn":
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
        child = subprocess.Popen(["sleep", argument or "60"])
        Path(".fake-claude-child").write_text(str(child.pid))
        tool("sleep", "sleeping")
        time.sleep(float(argument or 60))
        finish("Slept.\n\nTASK_STATUS: COMPLETED")
    elif name == "linger":
        emit(type="result", subtype="success", is_error=False, result="Done early.\n\nTASK_STATUS: COMPLETED", num_turns=1)
        time.sleep(60)
    elif name == "stream":
        for i in range(int(argument)):
            say(f"Step {i + 1} of {argument}")
            time.sleep(0.25)
        finish(f"Finished {argument} steps.\n\nTASK_STATUS: COMPLETED")
    elif name == "huge":
        tool("cat big", "x" * int(argument))
        finish("Read a big file.\n\nTASK_STATUS: COMPLETED")
    elif name == "leak":
        tool("env", argument)
        finish(f"The value is {argument}\n\nTASK_STATUS: COMPLETED")
    else:
        tool("npm test", "ok 1 - works")
        title = next((line for line in prompt.splitlines() if line.strip()), "")[:80]
        finish(f"Done: {title}\n\nTASK_STATUS: COMPLETED")


if __name__ == "__main__":
    main()
