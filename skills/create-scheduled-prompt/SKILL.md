---
name: create-scheduled-prompt
description: Write prompts as Markdown files that Claude Scheduler can import and run unattended, each deciding for itself and pushing to its own branch. Use whenever the user wants a prompt, task or queue for the Claude scheduler, wants work prepared to run overnight, later or while they are away, or wants a plan or the current discussion turned into scheduled or importable prompts. It writes the prompts and does not do the work itself.
argument-hint: "[what the tasks should do]"
---

# Create scheduled prompts

Request: $ARGUMENTS

If the request is empty, use what the conversation is about. If that is unclear too, ask what the tasks should do.

Read [PROMPT_TEMPLATE.md](PROMPT_TEMPLATE.md) next to this file completely before you write anything. It has the template, the file format, the rules for series and repeating tasks, and an example. This file only describes how to work with it.

The task will run later, in a new session, with nobody to answer. So everything open has to be found and settled now, while the user is here. Write only the prompt files: do not start on the work that they describe.

## 1. Look at the project

Find the facts, so that the prompts contain no guesses:

- `CLAUDE.md`, and the files that the work will touch
- The exact build, lint and test commands, from the project's own configuration
- `git remote -v`, the default branch, and existing branches. Choose a branch name that is not taken here or on the remote, because a task continues on a branch that already exists. If an existing branch looks like the same work, inspect it and mention it to the user.
- Whether the parts of the request already exist, completely or partly, and whether something that it takes for granted is missing

If there is no remote called `origin`, tell the user and adapt the **Git** section: use the remote's real name, or commit without pushing.

## 2. Split the work

One task has one result that can be checked, and fits well within the time limit. Use a series on one branch if the parts build on each other, and separate branches if they do not. Do not split small work that one task can do, even if the request names an order: the order goes under **Work**.

## 3. Ask once

Imagine running each prompt and note where you would have to stop or guess. Answer from the code what the code can answer. Choose sensible defaults for small things, and write them under **Decisions**.

Ask the user only about what is left: choices that change the result, and facts that only they have. Ask everything together, with your recommendation first. If nothing is left, do not ask. If nobody can answer, take your recommendation, write it into the prompt and name it in your summary.

## 4. Write the files

- Save them where the user says, otherwise in `scheduler-prompts/<short-name>/` in the project, as `1-<name>.md`, `2-<name>.md` and so on. Do not overwrite files of another set. Do not commit them unless asked.
- Fill in the template. Keep the standard text of **Decisions**, **Git** and **Report**, because it is what lets a task finish alone. Adapt only names and commands in it.
- Each file must be complete by itself: no "see above", no mention of this conversation or of the user's answers as answers.
- Never write a secret into a prompt.

## 5. Check and hand over

Read each file again as someone who knows only the repository, and go through **Before you import** in the template. Check the settings at the top closely: a small mistake there makes them part of the prompt, or makes the import fail.

Then tell the user briefly:

- The files in their order, each with its title and branch
- The decisions you made for them, so that they can object now. Start with anything that the request took for granted but the project does not have.
- How to go on: in the dashboard, choose **Import**, select the files, then **Start now** or **Schedule**. Nothing runs before that. If they named a time, repeat it here, because the files cannot contain it. For a repeating task, paste the prompt into **Templates** instead.
- If they have not used unattended pushes in this project before: the section **For the owner: once per project** in the template
