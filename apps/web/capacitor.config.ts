import type { CapacitorConfig } from '@capacitor/cli'

/** The Android app: this dashboard inside a WebView. Build it with `npm run android`, see docs/ANDROID_APP.md. */
const config: CapacitorConfig = {
  appId: 'app.claudescheduler.dashboard',
  appName: 'Scheduler',
  webDir: 'dist-android',
  backgroundColor: '#151a24', // --background of the dark theme, so that the start does not flash
  plugins: { SystemBars: { insetsHandling: 'native', initialViewportFitValueHint: 'cover' } },
}

export default config
