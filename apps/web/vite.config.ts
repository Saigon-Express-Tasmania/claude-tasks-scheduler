import fs from 'node:fs'
import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
import { defineConfig } from 'vitest/config'

/** Repeats the rules of netlify.toml inside dist, so that a folder uploaded by hand gets them too. */
function netlifyFiles(): Plugin {
  return {
    name: 'netlify-files', apply: 'build',
    generateBundle() {
      const toml = fs.readFileSync(path.resolve(import.meta.dirname, '../../netlify.toml'), 'utf8')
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

export default defineConfig({
  plugins: [react(), tailwindcss(), netlifyFiles()],
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  build: { target: 'es2022', chunkSizeWarningLimit: 850 }, // about 240 kB compressed, cached after the first visit
  test: { environment: 'jsdom', include: ['src/**/*.test.{ts,tsx}'], globals: false },
})
