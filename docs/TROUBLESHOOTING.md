# Troubleshooting

Start on the computer. This checks the login, Claude Code, the connection and every project:

```bash
claude-scheduler-worker check
```

```bash
journalctl --user -u claude-scheduler -n 100
```

On a Mac, the log is in `~/.local/state/claude-scheduler/worker.log`, and [other commands](WORKER_SETUP.md#macos) replace `systemctl`.

A task that does not start says why at the top of its page.

## Installation

| Symptom | Fix |
| --- | --- |
| "Python cannot create virtual environments" | Run the `sudo apt install` command that the script prints |
| "Your systemd user session is not available" | Log in to that account directly or with SSH, not with `su` or `sudo` |
| "This account is not registered as a machine" | Register the machine in the dashboard with exactly the email in `credentials.env` |
| "Invalid login credentials" | Run `claude-scheduler-worker configure`. Check in Supabase that the user exists and is confirmed. |
| `claude-scheduler-worker: command not found` | Open a new terminal, or use `~/.local/bin/claude-scheduler-worker` |

## Machine offline

A machine counts as offline as soon as its worker is stopped, or three minutes after its last heartbeat if the connection or the computer fails.

| Check | |
| --- | --- |
| Service | `systemctl --user status claude-scheduler` |
| It stops when you log out | `loginctl enable-linger`. On a Mac, the worker only runs while you are logged in. |
| The computer sleeps | [Keep the computer awake](WORKER_SETUP.md#keep-the-computer-awake) |
| All machines are offline, and the dashboard cannot load | The free Supabase project may be paused. Restore it in the Supabase dashboard. |

## Tasks

| Symptom | Fix |
| --- | --- |
| Blocked: "Claude Code needs a new login" | On the computer: `claude auth login`. Then **Resume** the machine and **Retry** the task. |
| Blocked: "Needs your permission or answer" | The reason names what was missing. If it is a question, choose **Answer**. If a tool was denied, an answer does not unlock it: extend `restricted_tools` or choose another profile, then **Retry**. |
| Claude asks something, but there is no **Answer** button | The task stopped before the worker was [updated](WORKER_SETUP.md#everyday-commands). Update it, then **Retry**. |
| Blocked: the directory is not in the allowlist | `claude-scheduler-worker add-project PATH`, restart the service, then **Retry** |
| Blocked: the test command is not in the allowlist | Add exactly the same command to `test_commands` of that project in `config.toml`, restart the service, then **Retry** |
| Failed: "Tests failed", although Claude reported success | Working as intended. The output is under **Changes and tests**. |
| Interrupted | The computer or worker stopped during the task. Look at the project, then **Retry**, which continues the session, or **Skip**. |
| Running, but **No contact with the machine** | It may still be working. Wait for it to reconnect. |
| Waiting although nothing else runs | Quiet hours, a queue window, a pause, a usage limit or a dependency. The task page and the queue page name it. |
| Two queues do not run at the same time | Queues of one project take turns. If the projects differ, open the machine and look at **Tasks at once**: with 1, it runs only one task in total. |
| Tests or servers fail only while another project is running | Both may use the same network port or another shared resource. Give each project its own port, or lower **Tasks at once** on the machine's page. |
| Works in a terminal, but not here | Tools may be missing from the service's `PATH`. Run `./scripts/install-worker.sh` again from a terminal in which they work. |
| On a Mac: "Operation not permitted", or a task hangs at its start | Allow Python under **System Settings > Privacy & Security > Files & Folders**, then restart the worker |
| A tool needs `sudo` | Not possible in the service, on purpose. Install the tool yourself first. |

## Dashboard

| Symptom | Fix |
| --- | --- |
| "Configuration needed" | The two `VITE_` variables were missing during the build. Add them in Netlify and deploy again. |
| "No dashboard access" | Run `select private.make_owner('you@example.com');` in the Supabase SQL Editor, then reload |
| "The server cannot be reached", but the internet works | The Supabase project is paused, or its address is blocked by the content security policy (custom domain) |
| The password reset email never arrives | Supabase only sends to members of your Supabase organisation, and only a few per hour. Configure your own SMTP server. |
| The reset link opens the wrong address | Set **Site URL** and **Redirect URLs** in Supabase |
| Direct links show "not found" | Your host does not apply the rule in `netlify.toml` or `_redirects` |
| An old version is shown | Close all tabs of the dashboard and open it again |

## Recovering the local state

The worker keeps results until Supabase has accepted them, so restarting it is always safe for finished work. Only delete `state.db` if the worker reports that it is damaged, and only after you have looked at any task that is still shown as running.
