# User guide

## Your first queue

1. **Machines > Register machine**, then [install the worker](WORKER_SETUP.md). Wait until the machine is **Online**.
2. **Projects > New project**: choose the machine and one of its allowed directories. Keep **Restricted** permissions for now.
3. **Queues > New queue**: give it a name. Tasks run one after another, and the queue stops if one fails.
4. In the queue, choose **Import** and select the three files in [examples/sample-queue](../examples/sample-queue). They become drafts in file name order.
5. **Start now**, or **Schedule** and pick a time such as **Tomorrow 02:00**.

The machine starts the first task at its next check, usually within 30 seconds. Open the running task to follow its log.

## Writing prompts

- **Say what done looks like and how to verify it.** Nobody is there to answer questions.
- Everything you type is kept on the device at once. A cloud draft also syncs a few seconds after you stop typing. The line above the prompt always says which of the two has happened. Changes to a task that is already queued are only saved when you press **Save changes**.
- If the same task was changed on another device, nothing is overwritten. You choose which version to keep.
- These placeholders are filled in when the task starts: `{{project_name}}`, `{{project_path}}`, `{{task_title}}`, `{{previous_task_result}}`, `{{current_date}}`.
- Your general instructions (**Settings**) and the project's instructions are added to every prompt.

**Import** accepts several Markdown files at once. A file may start with settings, and a comment line splits one file into several tasks:

```markdown
---
title: Add touch controls
tags: input, mobile
model: opus
---
Add touch controls to {{project_name}} ...

<!-- task: Write release notes -->
Write release notes ...
```

**Templates** hold prompts you reuse. With **Create a task on a schedule**, a template adds a new task every day, on chosen weekdays or every few hours. If the computer was off, missed times become one task, and no new one is added while the previous one is unfinished.

## Queues

A queue belongs to one project and runs its tasks one after another. Several queues work like parallel lanes:

- **Queues of different projects run side by side.** Each project has one running task at a time, so five projects can have five.
- **Queues of the same project take turns**, one task each, because two tasks at once would change the same files. A waiting queue names the task it waits for and continues when that one ends. A task with a higher **Priority** goes first.
- Projects count as one here if they use the same directory, or if one directory is inside the other.
- Running tasks share your Claude limit, the computer's memory and its network ports. To allow fewer at once, open the machine and lower **Tasks at once**. The highest value is 16.

| If a task fails | |
| --- | --- |
| Stop the queue | Later tasks wait until you retry or skip it (default) |
| Retry the task | Tries again up to the attempt limit, then stops |
| Skip the task | Continues with the next one |
| Continue independent tasks | Only tasks that explicitly depend on it stay blocked |
| Pause for review | Waits for you to look at the result |

- **Pause** lets the current task finish and starts nothing new. **Stop task** on the task itself ends it.
- **Earliest start:** in the queue's **Settings**, choose the earliest date and time for the queue. The queue still has to be started. Then it waits for that time by itself, and pausing or resuming keeps the date. To begin sooner, choose **Start now, ignore the date** in the queue's menu.
- You can add, edit and reorder tasks that have not started while the queue is running. Drag the handle, or focus it and use Space and the arrow keys.
- Tasks added to a started queue are drafts until you press **Start drafts** or **Queue task**.
- **Tasks at once** above 1 in a queue gives up its strict order. It has an effect only if you raise it in the project too, and then tasks edit the same files at the same time.
- **Run now** on one task ignores the queue's order, its schedule and quiet hours. It still respects explicit dependencies and waits while the project has a running task.

## Which Claude session?

| | |
| --- | --- |
| Start a new session | A clean start (default). Use `{{previous_task_result}}` to pass on a summary. |
| Continue the previous task's session | Claude remembers the whole previous task of this queue. Long queues use more of your limit. |
| Resume a specific session | Enter a session ID from a task page or from Claude Code in the same directory |

Retries continue the task's own session. **Retry in a new session** starts over. The worker never resumes "the latest" session.

## Statuses

| Status | Meaning | What to do |
| --- | --- | --- |
| Draft | Not released to run | Queue it or start its queue |
| Queued, Scheduled | Waiting. The task page says for what. | |
| Running | The computer has started Claude Code | |
| Waiting to retry | A temporary error or a usage limit. The time of the next attempt is shown. | |
| Completed | Claude reported success, and the tests passed if there are any | |
| Failed | Claude or the tests reported a failure | Read the result, then retry, edit or skip |
| Blocked | Something only you can do: a login, a permission, an answer | Resolve it, then retry |
| Interrupted | The computer or worker stopped during the task | Look at the project, then retry or skip |
| Cancelled, Skipped | Your decision. Tasks after a skipped one continue. | |

An exit without errors is not enough for **Completed**. Claude must end with an explicit report that the task is done.

**Archive finished tasks:** in **Tasks**, tick completed, cancelled or skipped tasks and choose **Archive**, or choose **Archive all finished** while nothing is ticked. With a search or a project chosen, "all" means all matches, on every page. Archived tasks disappear from every list, count and history. A failed, blocked or interrupted task has to be skipped first. A cancelled task stays in the list while an unfinished task depends on it.

The records stay in the database, but the dashboard cannot bring them back. To restore them, run this in the Supabase SQL Editor with your own times:

```sql
update public.tasks set archived_at = null where archived_at > '2026-01-31 18:00+00';
```

**Usage limits:** the task waits until the time that Claude Code names, or for the times set in **Settings**. It then continues the same session.

## Several items at once

Tick items in any list, or use **Select all**, and choose what to do under **Actions**. This works for tasks, queues, projects, templates and machines, and on **Overview**, **Schedule** and **History**.

- The menu shows how many of the selected items each action fits. The others are left as they are.
- **Select all** ticks the page on screen. In **Tasks** and **History** the selection is kept when you go to another page.
- Items are changed one after another. If the server refuses one, the rest still go through, and the refused one stays ticked. If the connection breaks, nothing more is sent, and a message says which item is uncertain.
- Revoking a machine's access is only possible on its own page.

## Schedules and time

All times use the timezone in **Settings**, wherever you are. Change it there if you want to work in the local time of your trip. A task never starts early. If the computer is off at the scheduled time, the work starts when it is back.

- **Quiet hours** (**Settings**) stop new tasks from starting anywhere.
- **Daily window** (queue settings) limits one queue, for example to 22:00-07:00.

Neither interrupts a task that is already running.

## While you are away

- The header shows when data was last synchronised. **Offline** or **Reconnecting** means that what you see may be old.
- A command such as **Stop task** first shows **Not delivered yet**, and changes only when the computer has confirmed it. Commands are never stored on the phone and sent later.
- If the computer loses its connection, a running task continues. Its log and result arrive when the connection is back. No new task starts in the meantime.
- **No contact with the machine** on a running task means that its last confirmation has expired. The task may still be running. **Mark as interrupted** gives up on it. Use it only if the computer will not come back.

## Before a holiday

1. `claude-scheduler-worker check` on the computer reports that everything is ready.
2. The computer [does not suspend](WORKER_SETUP.md#keep-the-computer-awake), and it comes back online after a reboot.
3. One short queue has run from start to finish while you only used your phone.
4. The project's work is committed. With **Separate task branch**, each task works on its own Git branch.
5. The dashboard is installed on your phone, and your password is in its password manager.
