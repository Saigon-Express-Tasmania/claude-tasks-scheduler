import fs from 'node:fs'
import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { type Plugin, loadEnv } from 'vite'
import { defineConfig } from 'vitest/config'
import { pagePolicy } from './scripts/page-policy.ts'
import { findProblem } from './src/lib/configuration.ts'

const here = import.meta.dirname
const netlifyToml = () => fs.readFileSync(path.resolve(here, '../../netlify.toml'), 'utf8')

/** Repeats the rules of netlify.toml inside dist, so that a folder uploaded by hand gets them too. */
function netlifyFiles(): Plugin {
  return {
    name: 'netlify-files', apply: 'build',
    generateBundle() {
      const toml = netlifyToml()
      const headers = toml.split('[[headers]]').slice(1).map((block) => {
        const values = [...block.matchAll(/^\s*([A-Z][A-Za-z-]+) = "(.*)"$/gm)].map(([, name, value]) => `  ${name}: ${value}`)
        return [/for = "(.+)"/.exec(block)![1], ...values].join('\n')
      })
      const redirects = [...toml.matchAll(/from = "(.+)"\s+to = "(.+)"\s+status = (\d+)/g)].map(([, from, to, status]) => `${from} ${to} ${status}`)
      this.emitFile({ type: 'asset', fileName: '_headers', source: `${headers.join('\n')}\n` })
      this.emitFile({ type: 'asset', fileName: '_redirects', source: `${redirects.join('\n')}\n` })
    },
  }
}

/** The Android app has no web server that could send headers, and an app without its two values would be useless. */
function androidPage(env: Record<string, string>): Plugin {
  const problem = findProblem(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_PUBLISHABLE_KEY ?? env.VITE_SUPABASE_ANON_KEY)
  if (problem) throw new Error(`${problem} See docs/ANDROID_APP.md.`)
  return {
    name: 'android-page', apply: 'build',
    transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: pagePolicy(netlifyToml(), env.VITE_SUPABASE_URL) }, injectTo: 'head-prepend' }],
  }
}

export default defineConfig(({ mode }) => {
  const android = mode === 'android'
  // Only here: tests and the website must never pick up the real project from the root by accident.
  const envDir = android && !fs.existsSync(path.join(here, '.env.local')) ? path.resolve(here, '../..') : here
  return {
    envDir,
    plugins: [react(), tailwindcss(), android ? androidPage(loadEnv(mode, envDir)) : netlifyFiles()],
    define: { __IN_APP__: String(android) }, // a constant, so that the website contains nothing of the app
    resolve: { alias: { '@': path.resolve(here, 'src') } },
    build: { target: 'es2022', chunkSizeWarningLimit: 850, ...(android && { outDir: 'dist-android' }) }, // about 240 kB compressed, cached after the first visit
    test: { environment: 'jsdom', include: ['src/**/*.test.{ts,tsx}'], globals: false },
  }
})
