# Claude Scheduler

Prepare prompts, queue and schedule them, and supervise Claude Code on your own Ubuntu computers and Macs from a phone.

```
Phone or browser ──HTTPS──▶ Netlify (static page)
       │
       └──HTTPS──▶ Supabase Free (Postgres, Auth, REST) ◀──HTTPS polling── worker on your computer
                                                                           └─ Claude Code, projects, full logs
```

Your computers make outgoing connections only. There is no server to run, no open port, no VPN, and nothing beyond the free plans of Supabase and Netlify. Claude Code uses the login that is already on your computer.

## What it does

- Queues that run prompts one after another, now, at a set time, or in a nightly window
- Several projects at once: each queue is a lane of its own, and queues of one project take turns
- Recurring prompts, quiet hours, dependencies, and retries that continue the same Claude session
- Waiting and resuming by itself when your Claude usage limit is reached
- Pause, resume, stop, retry and skip from anywhere, with an honest display of what the computer has confirmed
- Questions from Claude that you answer with a tap or in your own words, after which the task continues in the same session
- Live logs, results, test outcomes and Git changes for every attempt
- Recovery after lost connections, crashes and reboots without running a task twice

## Set it up

You need a [Supabase](https://supabase.com) account, a [Netlify](https://www.netlify.com) account, and a computer with Ubuntu 24.04 or later, or a Mac, on which [Claude Code](https://code.claude.com/docs/en/setup) is installed and logged in.

1. [Create the Supabase project](docs/SUPABASE_SETUP.md): database, owner account, one account per computer
2. [Deploy the dashboard](docs/NETLIFY_DEPLOYMENT.md) to Netlify
3. [Install the worker](docs/WORKER_SETUP.md) on each computer
4. Optional: [build the Android app](docs/ANDROID_APP.md) and install it on your phone
5. [Run your first queue](docs/USER_GUIDE.md) with the three prompts in [examples/sample-queue](examples/sample-queue)

## Documentation

| | |
| --- | --- |
| [User guide](docs/USER_GUIDE.md) | Prompts, queues, schedules, statuses |
| [Prompt template](docs/PROMPT_TEMPLATE.md) | For other projects: write prompts that can be imported and run unattended |
| [Android app](docs/ANDROID_APP.md) | Build, install and update it |
| [Security](docs/SECURITY.md) | Who can do what, permission profiles, what is stored where |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | Symptoms and fixes |
| [Architecture](docs/ARCHITECTURE.md) | How the parts work together, and why |

## Development

```
apps/web/             React dashboard (Vite, Tailwind, PWA)
apps/web/android/     Android app around the dashboard (Capacitor)
worker/               Python worker: asyncio, httpx, SQLite
supabase/migrations/  tables, access rules and all scheduling logic
scripts/, systemd/    installation on Ubuntu and macOS
tests/local-stack/    real PostgreSQL with a small Supabase stand-in, for tests only
```

You need Node.js 24 or later and Python 3.12 or later. Set up once:

```bash
npm ci --prefix tests/local-stack && npm ci --prefix apps/web
```

```bash
python3 -m venv worker/.venv && worker/.venv/bin/pip install -e 'worker[test]'
```

Run the tests. None of them contacts Claude, Supabase or Netlify.

```bash
(cd worker && .venv/bin/python -m pytest -n 6)
```

```bash
(cd apps/web && npm test && npm run e2e)
```

The browser tests use an installed Google Chrome, or Chromium after `npx playwright install chromium`.

One test runs the real Claude Code with a tiny prompt. It **uses your Claude subscription** and is therefore skipped unless you ask for it:

```bash
(cd worker && REAL_CLAUDE_SMOKE_TEST=1 .venv/bin/python -m pytest tests/test_real_claude.py -s)
```
