# Architecture

## Parts

| Part | Responsibility |
| --- | --- |
| **Dashboard** (`apps/web`) | Edits data and asks for actions. Holds no scheduling logic. The [Android app](ANDROID_APP.md) is the same page inside a WebView. |
| **Database** (`supabase/migrations`) | Decides everything: who may do what, which task may run, what happens after a failure |
| **Worker** (`worker`) | Runs one Claude Code process per task and reports facts. Decides locally which directories and commands are allowed. |

All synchronisation is HTTP polling, started by the browser or the worker. Rules live in PostgreSQL functions because they are the only place that both sides share and that can change several rows at once. The dashboard's explanation for a waiting task comes from the same function (`private.task_wait_reasons`) that the claim uses, so it cannot be wrong about the reason.

## Running a task

```
draft ─▶ queued / scheduled ─▶ running ─▶ completed
                 ▲                │
                 │                ├─▶ retry_wait ─▶ (due) ─▶ running
                 └ retry, answer ─┴─▶ failed · blocked · interrupted ─▶ skipped
```

1. **Claim.** `claim_next_task` picks the next eligible task and marks it as running in one transaction. By default, a project directory has one running task, a queue belongs to one project, and a machine runs up to 16 tasks. So queues of different projects run side by side. Queues of one project take turns: after **Run now** and priority, the queue whose last start is longest ago comes first. It locks the worker row and uses `FOR UPDATE SKIP LOCKED`, and a unique index allows only one running attempt per task. The worker chooses a `claim_id` and stores it first. If the response is lost, asking again returns the same task instead of a second one.
2. **Lease.** The attempt carries a secret token and an expiry of 10 minutes, renewed while the task runs. Results are accepted only with the current token.
3. **Launch.** Before Claude Code starts, the worker notes this in SQLite. From here on the task may have changed files.
4. **Execute.** `claude -p` runs in its own process group, with an argument list and the prompt on standard input. Its event stream becomes the log and the session ID.
5. **Judge.** Success needs a clean exit, no error in the result event, a final line `TASK_STATUS: COMPLETED`, and passing tests if configured.
6. **Report.** The outcome is written to a local outbox and sent until the database has accepted it.

## Questions

Claude Code does not offer its own question tool in unattended runs, and a process that waits for an answer would not survive a reboot. So a question ends the attempt, and the answer starts the next one:

1. The worker tells Claude to end with `TASK_STATUS: BLOCKED` and to put its questions above that line, in the JSON format of Claude Code's tool. If there is no readable block, the reason in the status line becomes the question.
2. `fail_task` stores the questions (`task_questions`) in the transaction that blocks the task.
3. `answer_question` saves one answer. The last one also puts the task back in line and releases its queue.
4. The next claim carries all answers of the task. The worker resumes the session and adds them to the prompt, so a new session would know them too.

If a task goes on without an answer, a trigger closes its open questions.

## When things go wrong

| Event | Result |
| --- | --- |
| Connection lost | The task continues. Outcome and logs wait in SQLite. Nothing new starts. |
| Lease expired | Shown as "no contact". **The task is not given to anyone else**, because it may have changed files. The worker can still renew and finish it. |
| Worker or computer restarted before the launch | Nothing was changed, so the task is tried again after a short wait |
| Restarted after the launch | The attempt is `interrupted` and waits for inspection. A project can opt in to resuming the same session automatically. |
| Local state lost | The next heartbeat lists no running attempts, so the database marks them as interrupted |
| Marked interrupted, revoked or cancelled in the dashboard | The token is no longer valid. The worker stops Claude Code at its next request. |

Failures fall into seven classes. Only `transient` and `rate_limited` are retried automatically, or any class with the queue policy "retry". `authentication_required` pauses the whole machine, because every further task would fail too. A usage limit pauses the queue until the reset time that Claude Code reported. Only if there is none, the configured waiting times apply. The worker keeps a fingerprint of the account that reached the limit, only on its own computer. When `claude auth status` names another account, it calls `report_claude_account_changed`, which lifts the wait for that machine.

## Polling

| | Default |
| --- | --- |
| Worker: idle / something due soon / task running | 30 / 12 / 10 s |
| Worker: heartbeat, log upload | 60 s, 15 s |
| Dashboard: overview / lists / open task / live log | 20 / 30 / 8 / 5 s |

The dashboard does not poll while it is in the background. Both sides back off to at most five minutes when requests fail. Lists load only the columns they show. The open questions are one request at the interval of the overview, on every page, because the navigation shows their number. **All** in Tasks asks for running tasks and those that need attention in a request of its own, so that they come first on every page without a rule in the database. Logs load only new parts, and cloud logs are shortened and capped, because traffic is the scarcest part of the free plan.

Recurring tasks and log cleanup have no scheduler of their own. Worker requests trigger them, which is enough, since nothing could run without a worker.

## Decisions

- **A systemd user service**, or a LaunchAgent on macOS, instead of a system service: no root anywhere, and Claude Code finds its login and tools. On a Mac, that login is in the keychain, which only the session of the logged-in user can read.
- **One Supabase user per computer** instead of a shared key: access can be limited and revoked individually.
- **Local allowlists** for directories, test commands and the trusted profile: the cloud cannot extend its own reach. The computer's owner can switch them off locally with `full-access on`.
- **Times are stored in UTC.** The owner's timezone is applied in the database for windows, quiet hours and recurrence, including clock changes.
- **A hand-written service worker** of about 50 lines caches only the page itself, never data.

## Tests

`tests/local-stack` starts a real PostgreSQL and applies the real migrations. A small gateway imitates the parts of Supabase Auth and PostgREST that are used, and can simulate outages and lost responses. The worker tests run the real daemon with a simulated Claude Code. The browser tests add the production build of the dashboard with the headers from `netlify.toml`. The gateway is not PostgREST itself, so a first run against a real Supabase project remains part of the setup.
