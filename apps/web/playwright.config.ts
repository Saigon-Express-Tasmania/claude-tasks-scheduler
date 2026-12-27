import { existsSync } from 'node:fs'
import { defineConfig } from '@playwright/test'

const SITE_PORT = 4179
const STACK_PORT = 54329
process.env.STACK_URL = `http://127.0.0.1:${STACK_PORT}`

export default defineConfig({
  testDir: 'e2e',
  outputDir: 'test-results/runs',
  fullyParallel: true,
  workers: 4,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${SITE_PORT}`,
    // Uses an installed Chrome if there is one; otherwise run `npx playwright install chromium`.
    channel: existsSync('/usr/bin/google-chrome') ? 'chrome' : undefined,
    locale: 'en-GB', timezoneId: 'Europe/Berlin', viewport: { width: 1280, height: 860 }, trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node e2e/serve.mjs', url: `http://localhost:${SITE_PORT}`, timeout: 60_000, stdout: 'ignore', stderr: 'pipe',
    env: { SITE_PORT: String(SITE_PORT), STACK_PORT: String(STACK_PORT) }, gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
  },
})
