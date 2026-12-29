# Security

## In short

Anyone who can log in to your dashboard can have Claude Code change files in the directories you allowed, on your computer. Use a strong, unique password.

What the cloud can **not** do, even if your Supabase project were taken over: open other directories, enable the trusted profile, or run a test command, unless you allowed it in a file on the computer. [Full access](#full-access) allows all three. There is no command for running arbitrary shell input. The worker only accepts "run this prompt in this allowed directory", "stop", and "pause".

## Identities and keys

| | May | May not |
| --- | --- | --- |
| **Owner** (you) | Manage projects, prompts, queues and machines | Set results, statuses or leases directly |
| **Worker** (one account per computer) | Claim and report tasks of its own projects | See other machines, see any task before it has claimed it, or change a prompt |
| **Any other account** | Nothing | |

- PostgreSQL enforces this with Row Level Security, column grants and functions that check the caller. The page only hides what would be refused anyway.
- The page contains only the publishable key, which is public by design. Secret keys are refused by the dashboard, the worker and its installer.
- **Revoke** on a machine's page takes effect with its next request, even if its login is still valid.

## Permission profiles

| Profile | Claude Code may | Use it for |
| --- | --- | --- |
| **Restricted** (default) | Edit files, and run the tools listed under `restricted_tools` in `config.toml` | Most work |
| **Automatic** | Do what Claude Code's automatic mode classifies as safe | Work that needs more tools |
| **Trusted** | Everything your user can, without asking (`--dangerously-skip-permissions`) | A dedicated or isolated machine only. It must be enabled per directory with `--trusted`, or with full access. |

**None of these is a sandbox.** Even Restricted allows `npm run` and similar commands, and those execute whatever the project defines. Code, dependencies and web pages that Claude reads can contain instructions meant to mislead it. For unattended work, use:

- a separate user without `sudo` and without your personal SSH keys, browser profiles and cloud logins
- or a separate machine or virtual machine
- Git, with work you care about pushed somewhere the task cannot reach

On Ubuntu, the service runs with `NoNewPrivileges`, so nothing it starts can gain rights through `sudo`. macOS has no such setting: there, `sudo` is only stopped by its password prompt, so do not configure `sudo` without a password on that Mac. Claude's file tools are denied access to the worker's own configuration and logs, but a shell command in the trusted profile could still read them.

A task that needs a permission it does not have is marked **Blocked**, and Claude Code ends. You can answer its question later, but an answer is only text in the next prompt. It never grants a permission.

## Full access

`claude-scheduler-worker full-access on` removes the local list of directories, test commands and trusted directories. It is off by default and can only be changed on the computer.

With it on, **anyone who gets into your dashboard or Supabase project can run any command as your user**, by sending a prompt with the trusted profile. That includes reading SSH keys, browser profiles and other projects. Only the directories that contain the worker's own credentials and state, such as your home directory itself, are still refused as a project.

Each project keeps its permission profile. New projects start with Restricted, so choose Trusted in the project if tasks should never be stopped by a missing permission.

## Your files and Git

- Directories are resolved to their real location before each task, so `..` and symbolic links cannot lead outside the allowed directories.
- The worker never pushes, discards, resets, stashes or cleans anything. Commits happen only if you turn them on in the project. Claude itself can use Git as far as its permission profile allows.

## What is stored where

| Where | What |
| --- | --- |
| Supabase | Prompts, instructions, Claude's questions and your answers, shortened logs, result summaries, names of changed files, the end of the test output, hostname, directory paths, load of the computer |
| Your computer | Complete logs, the worker's credentials (readable only by you), Claude's login, your source code |
| Your phone or browser | Your session, unsaved prompts and answers, the page itself. No tasks or logs are cached for offline use. Logging out deletes unsaved text. The Android app also keeps the last exported file until it is started again, and Android does not back up any of this. |
| Telegram, if enabled | Task titles, questions and short results |

Before anything leaves the computer, the worker replaces its own credentials and common forms of tokens, keys and passwords with `[REDACTED]`. This is a safety net, not a guarantee. Do not put secrets into prompts or answers, even if Claude asks for one, and set `tool_output_chars = 0` in `config.toml` if tool output should stay local.

## If something is wrong

| | |
| --- | --- |
| A computer was lost or misused | **Machines > Revoke**, delete its Supabase user, and end its Claude session in your Claude account |
| Your password may be known | Change it under **Settings > Account**, then check **History > Activity** |
| Stop everything now | **Disable** each machine and **Stop** the running task, or pause the project in Supabase |
