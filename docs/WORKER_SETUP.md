# Worker setup

The worker runs on each computer that has your projects. It is a systemd user service, or a LaunchAgent on macOS: it runs as you, never as root, and opens no network port.

This page describes Ubuntu. On a Mac, read [macOS](#macos) first: the installer is the same, but the service commands differ.

## Before you start

- Ubuntu 24.04 or later, or macOS, with Python 3.12 or later and Git
- [Claude Code](https://code.claude.com/docs/en/setup), logged in on this computer. Check it with:

```bash
claude auth status
```

- The project URL, the publishable key, and this computer's [own Supabase account](SUPABASE_SETUP.md#5-create-one-account-per-computer)
- The computer registered in the dashboard under **Machines > Register machine**, with that account's email

Consider a separate Linux user for unattended work. See [Security](SECURITY.md#permission-profiles).

## Install

Ubuntu does not include Python's `venv` module by default:

```bash
sudo apt install python3-venv git
```

In your checkout of this repository, and **without** `sudo`:

```bash
./scripts/install-worker.sh --project ~/games/space-miner
```

The script checks the requirements, installs the worker into `~/.local/share/claude-scheduler`, asks for the credentials, allows the project directory, starts the service, and verifies the connection. Repeat `--project` for more directories. You can run it again at any time to repair an installation.

It ends with lines like these. Anything marked `PROBLEM` says what to do.

```
ok      Claude Code 2.1.358 (Claude Code)
ok      Claude Code is logged in
ok      Heartbeat accepted. Machine "Studio PC" is active
ok      1 allowlisted project directories
Everything is ready.
```

## macOS

Python and Git come from [Homebrew](https://brew.sh) (`brew install python git`) or from python.org and `xcode-select --install`. Then run the same installer in Terminal, while logged in on the Mac's own screen:

```bash
./scripts/install-worker.sh --project ~/games/space-miner
```

This puts **Start Claude worker** and **Stop Claude worker** on your desktop. They are links to two small apps in `~/Applications`. Stopping asks first if a task is running.

```bash
./scripts/worker-control.sh icons
```

Wherever this documentation uses `systemctl` or `journalctl`, use these commands instead:

| | |
| --- | --- |
| Start, stop, restart | `./scripts/worker-control.sh start` (or `stop`, `restart`) |
| Status | `claude-scheduler-worker status` |
| Logs | `tail -f ~/.local/state/claude-scheduler/worker.log` |

What is different on a Mac:

- **The worker starts when you log in**, not at boot. After a restart, somebody has to log in. A worker that you stopped also starts again at the next login.
- **Folder access.** macOS asks once whether Python may open Documents, Desktop, Downloads or an external disk. The worker opens the allowed directories when it starts, so that the question appears while you are there. Choose **Allow**. After an update of Python, macOS may ask again.
- **Sleep.** Turn on **System Settings > Energy > Prevent automatic sleeping when the display is off**, or run `sudo pmset -c sleep 0`. A closed MacBook still sleeps.
- There is no equivalent of `NoNewPrivileges`. See [Security](SECURITY.md#permission-profiles).

## Allow projects

A project created in the dashboard only works if its directory is allowed **on the computer**. This cannot be changed from the cloud.

```bash
claude-scheduler-worker add-project ~/games/space-miner --test-command "npm test"
```

- A test command from the dashboard only runs if exactly that command is allowed here. It runs without a shell, so `&&` and `|` do not work. Put combinations into a script.
- `--trusted` also allows the trusted permission profile in this directory. [Read this first](SECURITY.md#permission-profiles).

To stop listing directories, give the worker full access. It then accepts every directory your user can write to, every test command and the trusted profile. [Read what this exposes](SECURITY.md#full-access).

```bash
claude-scheduler-worker full-access on
```

```bash
systemctl --user restart claude-scheduler
```

`full-access off` returns to the list, which is kept.

Apply the change with a restart, and list what is allowed:

```bash
systemctl --user restart claude-scheduler
```

```bash
claude-scheduler-worker projects
```

## Keep the computer awake

A sleeping computer runs nothing. Queued work starts when it wakes up. Before you travel:

On a desktop, disable automatic suspend:

```bash
gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-ac-type 'nothing'
```

Or block suspend completely, for all users (`unmask` reverts it):

```bash
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
```

Also consider:

- **Laptops:** set `HandleLidSwitch=ignore` in `/etc/systemd/logind.conf` and restart.
- **Power cuts:** many BIOS setups have an option to switch on after power returns.
- **Encrypted disks** ask for a passphrase at startup, so the worker cannot start after an unattended reboot.
- **Test it:** reboot, do not log in, and see whether the machine comes online in the dashboard.

## Everyday commands

| | |
| --- | --- |
| Status | `systemctl --user status claude-scheduler` |
| Is a task running? | `claude-scheduler-worker status` |
| Logs | `journalctl --user -u claude-scheduler -f` |
| Start, stop, restart | `systemctl --user start claude-scheduler` (or `stop`, `restart`) |
| Check everything | `claude-scheduler-worker check` |

Stopping or restarting during a task interrupts it. The task is then marked **Interrupted** and waits for you.

**Update** to the version in your checkout. The script refuses while a task is running, unless you add `--force`.

```bash
git pull && ./scripts/update-worker.sh
```

**Uninstall.** Settings and logs stay unless you add `--purge`. Afterwards, revoke the machine in the dashboard and delete its Supabase user.

```bash
./scripts/uninstall-worker.sh
```

### Start and stop icons

This puts **Start Claude worker** and **Stop Claude worker** on your desktop. Stopping asks first if a task is running.

```bash
./scripts/worker-control.sh icons
```

### Rotate credentials

1. In the dashboard, open the machine and choose **Revoke**. It loses access at once.
2. In Supabase, delete the old user and [create a new one](SUPABASE_SETUP.md#5-create-one-account-per-computer).
3. On the machine's page, choose **Give new identity** and enter the new email. Projects and history are kept.
4. On the computer, enter the new credentials and restart:

```bash
claude-scheduler-worker configure && systemctl --user restart claude-scheduler
```

If you replace the publishable key, update it here in the same way, and in Netlify.

## Telegram notifications (optional)

1. In Telegram, message **@BotFather**, send `/newbot`, and copy the token.
2. Send any message to your new bot. Then open `https://api.telegram.org/botTOKEN/getUpdates` in a browser and copy the number at `"chat":{"id":...}`.
3. Enter both with `claude-scheduler-worker configure`, restart the service, and test:

```bash
claude-scheduler-worker test-notification
```

The token stays on this computer. A failed notification never affects a task.

## Files

| | |
| --- | --- |
| `~/.config/claude-scheduler/config.toml` | Settings and allowed directories ([common options](../worker/config.example.toml)) |
| `~/.config/claude-scheduler/credentials.env` | Credentials, readable only by you |
| `~/.local/state/claude-scheduler/logs/` | Complete logs, kept for 90 days |
| `~/.local/state/claude-scheduler/state.db` | What prevents a task from running twice. Do not delete it while a task is unfinished. |

Next: [run your first queue](USER_GUIDE.md)
