# Netlify deployment

The dashboard is a static page. It uses no Netlify Functions, no scheduled functions and no server-side rendering. [`netlify.toml`](../netlify.toml) contains the build command, the publish directory, the rule for direct links, and the security headers.

You need the project URL and the publishable key from the [Supabase setup](SUPABASE_SETUP.md#6-note-two-public-values).

## Option A: deploy from Git (recommended)

1. Push this repository to GitHub, GitLab or Bitbucket. A private repository is fine.
2. In Netlify, open **Add new project > Import an existing project** and choose the repository. Leave the build settings as they are, because `netlify.toml` sets them.
3. Add two environment variables, either on that page or later under **Project configuration > Environment variables**:

   | Key | Value |
   | --- | --- |
   | `VITE_SUPABASE_URL` | `https://YOUR-PROJECT-REF.supabase.co` |
   | `VITE_SUPABASE_PUBLISHABLE_KEY` | `sb_publishable_...` |

   A project with only a legacy key uses `VITE_SUPABASE_ANON_KEY` instead.
4. Deploy. If you changed a variable afterwards, start a new deploy, because the values are built into the page.

**Updating:** every push to the production branch deploys again.

## Option B: build locally and upload

```bash
cp .env.example apps/web/.env.local
```

Enter your two values in `apps/web/.env.local`, then:

```bash
npm ci --prefix apps/web && npm run build --prefix apps/web
```

Log in to Netlify, open [app.netlify.com/drop](https://app.netlify.com/drop) and drag the folder `apps/web/dist` onto the page. The build puts the same rules as in `netlify.toml` into that folder.

**Updating:** build again and drag the new `dist` folder onto the **Deploys** page of the same project.

## After the first deploy

1. Enter the site's address in Supabase under [**URL Configuration**](SUPABASE_SETUP.md#3-configure-sign-in).
2. Open the site on your phone, log in, and install it: **Share > Add to Home Screen** in Safari, or **Install app** in Chrome. For Android there is also [an app](ANDROID_APP.md).
3. Open a direct link such as `https://YOUR-SITE.netlify.app/queues`. It must show the queues, not a "not found" page.

## Custom domains

- **Your own domain for the dashboard:** add it in Netlify, then update both addresses in Supabase.
- **Your own domain for Supabase:** the content security policy only allows `https://*.supabase.co`. Add your domain to `connect-src` in `netlify.toml`.

Next: [install the worker](WORKER_SETUP.md)
