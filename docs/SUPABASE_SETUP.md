# Supabase setup

You do this once, in a browser. The free plan is enough. No Edge Functions, Realtime, Cron, Storage, queues or extra extensions are used.

## 1. Create the project

1. On [supabase.com/dashboard](https://supabase.com/dashboard), create an organisation on the **Free** plan and a **New project**.
2. Choose a region near you, and store the generated database password in your password manager. This system never asks for it.
3. Leave the **Data API** enabled. The dashboard and the workers use it.

## 2. Create the database

Open **SQL Editor**. Paste and run these eleven files, one at a time, in this order. Each must finish without an error before you run the next.

1. [`20260101000001_schema.sql`](../supabase/migrations/20260101000001_schema.sql): tables and rules
2. [`20260101000002_security.sql`](../supabase/migrations/20260101000002_security.sql): who may read and change what
3. [`20260101000003_worker_functions.sql`](../supabase/migrations/20260101000003_worker_functions.sql): used by your computers
4. [`20260101000004_owner_functions.sql`](../supabase/migrations/20260101000004_owner_functions.sql): used by the dashboard
5. [`20260101000005_queue_start_date.sql`](../supabase/migrations/20260101000005_queue_start_date.sql): lets you set a queue's earliest start
6. [`20260101000006_worker_stopped.sql`](../supabase/migrations/20260101000006_worker_stopped.sql): shows a stopped worker as offline at once
7. [`20260101000007_parallel_queues.sql`](../supabase/migrations/20260101000007_parallel_queues.sql): runs queues of different projects side by side
8. [`20260101000008_archive_tasks.sql`](../supabase/migrations/20260101000008_archive_tasks.sql): lets you archive finished tasks
9. [`20260101000009_questions.sql`](../supabase/migrations/20260101000009_questions.sql): lets Claude ask you questions
10. [`20260101000010_account_change.sql`](../supabase/migrations/20260101000010_account_change.sql): ends a usage limit when you log in to another Claude account
11. [`20260101000011_ignore_usage_limit.sql`](../supabase/migrations/20260101000011_ignore_usage_limit.sql): lets you ignore a usage limit and retry

When you update later, run only the files that are new since your last update, before you deploy the new dashboard.

<details>
<summary>Alternative: the Supabase command line</summary>

According to the Supabase documentation, these commands apply the same files. This project has not tested them.

```bash
npx supabase login
```

```bash
npx supabase init
```

```bash
npx supabase link
```

```bash
npx supabase db push
```

Use either this way or the SQL Editor, not both.
</details>

## 3. Configure sign-in

Under **Authentication**:

1. **Sign In / Providers**: turn **Allow new users to sign up** off. Keep the **Email** provider on. Even if somebody did get an account, it would have no access.
2. **URL Configuration**, after the dashboard is deployed:
   - **Site URL**: `https://YOUR-SITE.netlify.app`
   - **Redirect URLs**: add `https://YOUR-SITE.netlify.app/reset-password`

## 4. Create your owner account

1. **Authentication > Users > Add user > Create new user**. Enter your email and a strong password, and keep automatic confirmation switched on, because an unconfirmed account cannot log in.
2. In the **SQL Editor**, make it the owner with your own address:

```sql
select private.make_owner('you@example.com');
```

This can only be run here, never through the public API.

> Supabase's built-in email service only sends a few messages per hour, and only to members of your Supabase organisation. If your owner address is one of them, "Forgot your password?" works as is. Otherwise configure your own SMTP server under **Authentication**.

## 5. Create one account per computer

Repeat **Add user > Create new user** for each computer, with

- an address that is only used for this, such as `worker-studio@example.com` (it does not need a mailbox)
- its own long random password

Do **not** run `make_owner` for it. It gets its limited access when you register the machine in the dashboard under **Machines > Register machine**.

## 6. Note two public values

Under **Settings > API Keys**, and on the project's **Connect** page:

| Value | Looks like | Used by |
| --- | --- | --- |
| Project URL | `https://abcdefgh.supabase.co` | Netlify, workers |
| Publishable key | `sb_publishable_...` | Netlify, workers |

An older project may only have a legacy `anon` key, which works too. **Never** use a secret key (`sb_secret_...`) or the `service_role` key anywhere in this system. The dashboard and the worker refuse to start with one.

## Good to know about the free plan

- A project is **paused after a week without activity**. A running worker contacts the database every minute, which should count as activity, but Supabase does not promise it. If the project is paused, restore it in the Supabase dashboard. Workers reconnect by themselves, and nothing is lost.
- There are **no automatic backups**. Export prompts you care about as Markdown.
- The database is limited to 500 MB and traffic to 5 GB a month. Cloud logs are capped per task and deleted after 14 days by default (**Settings > Cloud logs**). The computer keeps complete logs.

## Optional sample queue

After you have registered a machine and created a project in the dashboard, run [`seed.sql`](../supabase/seed.sql) in the SQL Editor. It adds a queue with three drafts. Importing the files in [examples/sample-queue](../examples/sample-queue) does the same without SQL.

Next: [deploy the dashboard](NETLIFY_DEPLOYMENT.md)
