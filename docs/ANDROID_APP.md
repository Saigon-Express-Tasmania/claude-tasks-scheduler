# Android app

The dashboard as an app for Android 8 and later. It is the same page as on Netlify, packed into an APK together with [Capacitor](https://capacitorjs.com), and it talks to Supabase directly. You build it yourself, so there is no Play Store account and no download server.

## Build

You need a Mac or a Linux computer with Node.js 24 or later and [Android Studio](https://developer.android.com/studio), opened once so that it installs the Android SDK.

1. Put your two public Supabase values into `.env.local` at the top of the repository, or in `apps/web`. [`.env.example`](../.env.example) shows the format. They are the same values as [for Netlify](NETLIFY_DEPLOYMENT.md).
2. Build:

   ```bash
   cd apps/web && npm ci && npm run android
   ```

The first build downloads Gradle, a Java 21 and the Android libraries. The result is `apps/web/android/claude-scheduler.apk`.

## Install

**With a cable:** on the phone, turn on **USB debugging** in the developer options, connect it, allow the computer, and run:

```bash
npm run android -- --install
```

**Without a cable:** send the APK to the phone, for example with Quick Share or Google Drive, and open it there. Android asks once whether the app you open it with may install unknown apps. Play Protect may warn that it does not know the developer, which is you.

Then log in with your owner account.

## Update

The app does not update itself. After you changed or pulled the dashboard, build and install again. You stay logged in. If a database migration came with the change, run it first.

## The signing key

The first build creates a key in `~/.config/claude-scheduler-android`. Android accepts an update only if it has the same key, so **back this folder up** and keep it private. It is never part of the repository. Without it, uninstall the app and install the new one. Only unsaved text on the phone is lost.

## What is different from the website

- The back button closes an open dialog or menu first.
- **Export Markdown** and **Download log** open the share sheet, where you can save or send the file.
- The link in a password reset email opens the website. Without one, change the password in the Supabase dashboard.
- There are no push notifications. [Telegram](WORKER_SETUP.md#telegram-notifications-optional) messages work as before.

## Problems

| Symptom | Fix |
| --- | --- |
| "VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY are not set" | See step 1 under [Build](#build) |
| "Java 21 or later was not found" | Install Android Studio, or set `JAVA_HOME` |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | The installed app has another signing key. Uninstall it first. |
| "no devices/emulators found" | Unlock the phone and allow the computer. Some cables only charge. |

## Development

- The icon is generated from `apps/web/public/icons/icon.svg` with every build, including the variant for themed icons.
- `npm run android -- --debug` builds a second app, **Scheduler debug**. You can inspect it at `chrome://inspect`, and it may use `http://localhost`, so it works with `tests/local-stack` after `adb reverse`.
- `apps/web/android` is a normal Gradle project. `cap sync` rewrites `capacitor.settings.gradle` and `app/capacitor.build.gradle`. Everything else in it is maintained by hand.
