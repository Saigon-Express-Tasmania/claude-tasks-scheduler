import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type Page, test as base, expect } from '@playwright/test'

const STACK = process.env.STACK_URL!
const KEY = 'sb_publishable_local_test_key'
const root = path.resolve(import.meta.dirname, '..', '..', '..')
const python = path.join(root, 'worker', '.venv', 'bin', 'python')
const workerArgs = (dir: string) => ['-m', 'claude_scheduler_worker', '--config-dir', path.join(dir, 'config')]
const workerEnv = { ...process.env, PYTHONPATH: path.join(root, 'worker', 'src') }

async function post(route: string, body: unknown, headers = {}) {
  const response = await fetch(STACK + route, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-client': '1', ...headers }, body: JSON.stringify(body) })
  const text = await response.text()
  if (!response.ok) throw new Error(`${route}: ${text}`)
  return text ? JSON.parse(text) : null
}
/** Direct database access, for what a person would do in the Supabase dashboard and for moving time forward. */
export const sql = (text: string, ...params: unknown[]): Promise<Record<string, any>[]> => post('/__test/sql', { sql: text, params })

export interface Account { id: string; email: string; password: string }
export async function createUser(prefix: string): Promise<Account> {
  const account = { email: `${prefix}-${randomUUID().slice(0, 8)}@example.test`, password: randomUUID() }
  return { ...account, id: (await post('/__test/user', account)).id }
}
export async function createOwner(): Promise<Account> {
  const owner = await createUser('owner')
  await sql('select private.make_owner($1)', owner.email)
  await sql(`update public.user_settings set timezone = 'Europe/Berlin', polling = '{"overview":2,"lists":2,"task":2,"logs":2}' where owner_id = $1`, owner.id)
  return owner
}
export async function api(account: Account) {
  const { access_token } = await post('/auth/v1/token?grant_type=password', account, { apikey: KEY })
  return <T = any>(name: string, args = {}): Promise<T> => post(`/rest/v1/rpc/${name}`, args, { apikey: KEY, authorization: `Bearer ${access_token}` })
}

export async function login(page: Page, account: Account, to = '/') {
  await page.goto(to)
  await page.getByLabel('Email').fill(account.email)
  await page.getByLabel('Password').fill(account.password)
  await page.getByRole('button', { name: 'Log in' }).click()
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('Log in')
}

/** The real worker process with a simulated Claude, behind a connection that can be cut. */
export class Machine {
  // The real path, as the worker reports it: on macOS, the temporary directory is behind a link.
  readonly dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'scheduler-e2e-')))
  readonly game = path.join(this.dir, 'space-miner')
  private process: ChildProcess | null = null
  private proxy: net.Server | null = null
  private sockets = new Set<net.Socket>()
  private port = 0
  output = ''

  constructor(readonly account: Account) {
    mkdirSync(this.game)
    writeFileSync(path.join(this.game, 'README.md'), '# Space Miner\n')
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { cwd: this.game, stdio: 'ignore' })
    git('init', '-b', 'main'); git('add', '.'); git('commit', '-m', 'Start')
  }
  private cli(...args: string[]) { return execFileSync(python, [...workerArgs(this.dir), ...args], { encoding: 'utf8', env: workerEnv }) }

  async start({ fullAccess = false } = {}) {
    if (!this.port) {
      await this.connect()
      const config = path.join(this.dir, 'config')
      mkdirSync(config, { mode: 0o700 })
      writeFileSync(path.join(config, 'config.toml'), `[worker]\nstate_dir = "${path.join(this.dir, 'state')}"\nclaude_command = "${path.join(root, 'worker/tests/fake_claude.py')}"\n
[polling]\nidle_seconds = 0.5\nnear_seconds = 0.3\nrunning_seconds = 0.3\nheartbeat_seconds = 1\nbackoff_max_seconds = 1\n[logs]\nlog_upload_seconds = 0.5\n[execution]\ncancel_grace_seconds = 1\nexit_grace_seconds = 1\n`)
      writeFileSync(path.join(config, 'credentials.env'), `SUPABASE_URL=http://127.0.0.1:${this.port}\nSUPABASE_PUBLISHABLE_KEY=${KEY}\nWORKER_EMAIL=${this.account.email}\nWORKER_PASSWORD=${this.account.password}\n`)
      chmodSync(path.join(config, 'credentials.env'), 0o600)
      this.cli('add-project', this.game, '--test-command', 'true')
      if (fullAccess) this.cli('full-access', 'on')
    }
    this.process = spawn(python, [...workerArgs(this.dir), 'run'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...workerEnv, FAKE_CLAUDE_RECORD: this.record } })
    for (const stream of [this.process.stdout!, this.process.stderr!]) stream.on('data', (data) => { this.output += data })
  }
  private get record() { return path.join(this.dir, 'claude-calls.jsonl') }
  calls(): { prompt: string; cwd: string; options: Record<string, unknown> }[] {
    return existsSync(this.record) ? readFileSync(this.record, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []
  }

  connect() {
    this.proxy = net.createServer((client) => {
      const upstream = net.connect(Number(new URL(STACK).port), '127.0.0.1')
      for (const [from, to] of [[client, upstream], [upstream, client]]) {
        this.sockets.add(from)
        from.on('error', () => {}).on('close', () => { this.sockets.delete(from); to.destroy() }).pipe(to)
      }
    })
    return new Promise<void>((resolve) => this.proxy!.listen(this.port, '127.0.0.1', () => { this.port = (this.proxy!.address() as net.AddressInfo).port; resolve() }))
  }
  disconnect() {
    this.sockets.forEach((socket) => socket.destroy())
    return new Promise<void>((resolve) => this.proxy!.close(() => resolve()))
  }
  /** Like a power cut for the worker process. */
  async crash() {
    const exited = new Promise((resolve) => this.process!.once('exit', resolve))
    this.process!.kill('SIGKILL')
    await exited
  }
  async stop() {
    if (this.process && this.process.exitCode === null && this.process.signalCode === null) {
      const exited = new Promise((resolve) => this.process!.once('exit', resolve))
      this.process.kill('SIGTERM')
      await exited
    }
    if (this.proxy?.listening) await this.disconnect()
  }
  remove() { rmSync(this.dir, { recursive: true, force: true }) }
}

export const test = base.extend<{ owner: Account; machine: Machine; problems: string[] }>({
  owner: async ({}, use) => use(await createOwner()),
  machine: async ({}, use, info) => {
    const machine = new Machine(await createUser('worker'))
    await use(machine)
    await machine.stop()
    if (info.status !== info.expectedStatus) console.log(machine.output.slice(-3000))
    machine.remove()
  },
  // Every page is watched for crashes and content security policy violations.
  problems: [async ({ page }, use) => {
    const problems: string[] = []
    page.on('pageerror', (error) => problems.push(String(error)))
    page.on('console', (message) => { if (message.type() === 'error' && !/Failed to load resource|ERR_|net::/.test(message.text())) problems.push(message.text()) })
    await use(problems)
    expect(problems).toEqual([])
  }, { auto: true }],
})
export { expect }

/** A registered machine with a project, created without the browser. */
export async function setUpProject(owner: Account, machine: Machine, values: Record<string, unknown> = {}) {
  const rpc = await api(owner)
  const worker = await rpc<string>('register_worker', { p_name: 'Studio PC', p_email: machine.account.email })
  const row: Record<string, unknown> = { owner_id: owner.id, worker_id: worker, name: 'Space Miner', local_path: machine.game, ...values }
  const keys = Object.keys(row)
  const [project] = await sql(`insert into public.projects (${keys}) values (${keys.map((_, i) => `$${i + 1}`)}) returning id`, ...Object.values(row))
  return { rpc, worker, project: project.id as string }
}

export async function addTask(owner: Account, project: string, title: string, prompt: string, values: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = { owner_id: owner.id, project_id: project, title, prompt, ...values }
  const keys = Object.keys(row)
  return (await sql(`insert into public.tasks (${keys}) values (${keys.map((_, i) => `$${i + 1}`)}) returning id`, ...Object.values(row)))[0].id as string
}
