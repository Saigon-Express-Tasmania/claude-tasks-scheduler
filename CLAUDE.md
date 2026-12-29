# Claude Scheduler

Schedules prompts and supervises Claude Code on the owner's computers. Static React page (Netlify) → Supabase Free ← polling Python worker. Read docs/ARCHITECTURE.md before changing scheduling, claiming or recovery.

## Commands

- Web (`apps/web`): `npm run typecheck`, `npm test`, `npm run e2e`, `npm run build`
- Android app (`apps/web`): `npm run android`, with `-- --install` for a connected phone. See docs/ANDROID_APP.md.
- Worker and database (`worker`): `.venv/bin/python -m pytest -n 6`, or one file such as `tests/test_database.py`
- Database tests need `npm ci` in `tests/local-stack` once
- `REAL_CLAUDE_SMOKE_TEST=1` uses the owner's Claude subscription. Never set it without being asked.

## Rules

- No Supabase Realtime, Edge Functions, Cron, Storage or queues. No Netlify Functions, other servers, open ports or paid services. All synchronisation is HTTP polling.
- Never put a secret or `service_role` key into the page, the worker, tests or examples.
- Scheduling rules belong in SQL. If a rule can block a task, add it to `private.task_wait_reasons`, which both the claim and the dashboard use.
- Every new table needs RLS and explicit grants. Every `security definer` function needs `set search_path = ''`, a check of the caller, and its execute grant in the final block of the migration.
- Claims stay a single atomic function. An expired lease never makes a task run again.
- By default, one running task per project directory: queues of one project take turns, queues of different projects run side by side.
- Applied migrations are not edited. Add a new file with a later timestamp.
- Subprocesses get argument lists, never shell strings. Prompts go through standard input.
- The worker never pushes, resets, cleans or discards, and it refuses to run as root.
- What the cloud asks for (directory, test command, trusted profile) must also be allowed in the local `config.toml`, by an entry or by `full_access`, which only the machine's owner turns on.
- The dashboard says what is known, for example "Not delivered yet". It never presents a request as done.
- Redact before uploading or notifying. Tests must not reach the internet.

## Where things are

- `worker/src/claude_scheduler_worker/claude_cli.py`: everything that depends on Claude Code's flags and output, and the format in which Claude asks questions
- `worker/tests/fake_claude.py`: the simulated CLI. `FAKE: <scenario>` in a prompt selects what it does.
- `apps/web/src/lib/query.ts`: all reads, polling and error handling
- `apps/web/src/components/task-list.tsx`: the one list of tasks for all pages. Running and attention first, see `lib/task-groups.ts`.
- `apps/web/src/components/questions.tsx`: the one popup for answering Claude. `useAnswer()` opens it from any page.
- `apps/web/src/components/settings-fields.tsx`: the suggested models. Update `MODELS` when new ones are released.
- `apps/web/src/lib/android.ts`: everything that only the Android app does. `__IN_APP__` is true in its build.
- `apps/web/scripts/`: build of the Android app and its icon. `apps/web/android/` is the native project.
- `apps/web/src/index.css`: colours. Colour means state, so do not use it as decoration.
