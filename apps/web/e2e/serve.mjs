// Starts the local test stack, builds the dashboard against it and serves the
// result with the redirects and headers from netlify.toml, like Netlify would.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const web = path.resolve(import.meta.dirname, '..')
const root = path.resolve(web, '..', '..')
const dist = path.join(web, 'test-results', 'site')

const stack = spawn('node', ['server.mjs', '--port', process.env.STACK_PORT, '--exit-with-stdin', 'yes'],
  { cwd: path.join(root, 'tests', 'local-stack'), stdio: ['pipe', 'pipe', 'inherit'] })
const { url, key } = JSON.parse(await new Promise((resolve) => stack.stdout.once('data', (data) => resolve(String(data)))))

const build = spawnSync('npx', ['vite', 'build', '--outDir', dist, '--emptyOutDir', '--logLevel', 'warn'],
  { cwd: web, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, VITE_SUPABASE_URL: url, VITE_SUPABASE_PUBLISHABLE_KEY: key } })
if (build.status !== 0) process.exit(1)

// The rules that the build derived from netlify.toml.
const rules = []
for (const line of fs.readFileSync(path.join(dist, '_headers'), 'utf8').split('\n')) {
  if (line.startsWith('/')) rules.push({ prefix: line.replace(/\*$/, ''), values: [] })
  else if (line.trim()) rules.at(-1).values.push([line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 2).replace('https://*.supabase.co', url)])
}
if (fs.readFileSync(path.join(dist, '_redirects'), 'utf8') !== '/* /index.html 200\n') throw new Error('The single-page app rule is missing')
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' }

http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost')
  let file = path.join(dist, path.normalize(pathname))
  if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html')
  for (const { prefix, values } of rules) if (pathname.startsWith(prefix)) for (const [name, value] of values) res.setHeader(name, value)
  res.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream')
  fs.createReadStream(file).pipe(res)
}).listen(Number(process.env.SITE_PORT), '127.0.0.1')

const stop = () => { stack.stdin.end(); stack.once('exit', () => process.exit(0)) }
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
