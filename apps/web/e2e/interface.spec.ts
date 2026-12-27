import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { type Page, devices } from '@playwright/test'
import { type Account, type Machine, addTask, expect, login, setUpProject, sql, test } from './helpers'

const prompt = (page: Page) => page.getByRole('textbox', { name: 'Prompt' })
const stored = async (id: string) => (await sql('select prompt from public.tasks where id = $1', id))[0].prompt

test('typing is kept locally, synced after a pause and never claimed to be synced offline', async ({ page, context, owner, machine }) => {
  const { project } = await setUpProject(owner, machine)
  const task = await addTask(owner, project, 'Touch controls', 'First version')
  await login(page, owner, `/tasks/${task}/edit`)
  await prompt(page).fill('Second version')
  await expect(page.getByText(/Only on this device/)).toBeVisible()
  expect(await stored(task)).toBe('First version')
  await expect(page.getByText(/^Synced/).last()).toBeVisible()
  await expect.poll(() => stored(task)).toBe('Second version')

  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload() // now under the control of the service worker
  await expect(prompt(page)).toHaveValue('Second version')
  await context.setOffline(true)
  await prompt(page).fill('Written on the plane')
  await expect(page.getByText(/^Offline\. Data from/).filter({ visible: true })).toBeVisible()
  await page.waitForTimeout(6000) // longer than the automatic save
  await expect(page.getByText(/Only on this device/)).toBeVisible()
  await page.reload()
  await expect(page.getByText('The server cannot be reached')).toBeVisible()
  await context.setOffline(false)
  await expect(page.getByText('Restored unsaved changes from this device')).toBeVisible()
  await expect(prompt(page)).toHaveValue('Written on the plane')
  expect(await stored(task)).toBe('Second version') // nothing is sent without your decision
  await page.getByRole('button', { name: 'Keep them' }).click()
  await expect.poll(() => stored(task)).toBe('Written on the plane')

  const cached = await page.evaluate(async () => {
    const urls: string[] = []
    for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) urls.push(request.url)
    return urls
  })
  expect(cached.length).toBeGreaterThan(1)
  expect(cached.filter((url) => !/^http:\/\/localhost:\d+\/($|assets\/|icons\/)/.test(url))).toEqual([])
})

test('an edit made elsewhere is not overwritten silently', async ({ page, owner, machine, browser, baseURL }) => {
  const { project } = await setUpProject(owner, machine)
  const task = await addTask(owner, project, 'Balance', 'Original')
  await login(page, owner, `/tasks/${task}/edit`)
  const other = await (await browser.newContext({ baseURL })).newPage()
  await login(other, owner, `/tasks/${task}/edit`)
  await prompt(other).fill('From the laptop')
  await other.getByRole('button', { name: 'Save draft' }).click()
  await expect.poll(() => stored(task)).toBe('From the laptop')
  await prompt(page).fill('From the phone')
  await page.getByRole('button', { name: 'Save draft' }).click()
  await expect(page.getByText('This task was changed somewhere else', { exact: true })).toBeVisible()
  expect(await stored(task)).toBe('From the laptop')
  await page.getByRole('button', { name: 'Overwrite it with mine' }).click()
  await expect.poll(() => stored(task)).toBe('From the phone')
  await other.context().close()
})

test('a cancellation is shown as delivered only when it was', async ({ page, owner, machine }) => {
  const { rpc, project } = await setUpProject(owner, machine)
  await machine.start()
  const task = await addTask(owner, project, 'Endless loop', 'FAKE: sleep 60')
  await rpc('run_task_now', { p_task_id: task })
  await login(page, owner, `/tasks/${task}`)
  await expect(page.getByText('Running').first()).toBeVisible()
  await expect.poll(() => machine.calls().length).toBe(1)
  await machine.disconnect()
  await page.getByRole('button', { name: 'Stop task' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Stop task' }).click()
  await expect(page.getByText(/Not delivered yet/)).toBeVisible()
  await expect(page.getByText('Cancelling')).toBeVisible()
  await machine.connect()
  await expect(page.getByText('Cancelled').first()).toBeVisible()
  await expect(page.getByText(/Not delivered yet/)).toBeHidden()
})

test('a crashed worker leaves the task for inspection', async ({ page, owner, machine }) => {
  const { rpc, project } = await setUpProject(owner, machine)
  await machine.start()
  const task = await addTask(owner, project, 'Refactor physics', 'FAKE: once sleep 60')
  await rpc('run_task_now', { p_task_id: task })
  await expect.poll(() => machine.calls().length).toBe(1)
  await machine.crash()
  await machine.start()
  await login(page, owner, `/tasks/${task}`)
  await expect(page.getByText('Interrupted', { exact: true }).first()).toBeVisible()
  await expect(page.getByText(/Files may have been partly changed/)).toBeVisible()
  expect(machine.calls()).toHaveLength(1) // never repeated by itself
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(page.getByText('Completed').first()).toBeVisible()
  expect(machine.calls()[1].options['--resume']).toBeTruthy()
})

test('projects run side by side, and queues of one project take turns', async ({ page, owner, machine }) => {
  const { rpc, project, worker } = await setUpProject(owner, machine)
  const folder = path.join(machine.dir, 'mars-rover')
  mkdirSync(folder)
  const [{ id: rover }] = await sql(`insert into public.projects (owner_id, worker_id, name, local_path) values ($1, $2, 'Mars Rover', $3) returning id`, owner.id, worker, folder)
  const start = async (project: string, name: string, title: string, text: string) => {
    const [{ id }] = await sql('insert into public.queues (owner_id, project_id, name) values ($1, $2, $3) returning id', owner.id, project, name)
    const task = await addTask(owner, project, title, text, { queue_id: id })
    await rpc('start_queue', { p_queue_id: id })
    return { id, task }
  }
  await machine.start({ fullAccess: true })
  await start(project, 'Levels', 'Draw the first level', 'FAKE: sleep 60')
  await start(rover, 'Driving', 'Tune the wheels', 'FAKE: sleep 60')
  await expect.poll(() => machine.calls().map((call) => path.basename(call.cwd)).sort()).toEqual(['mars-rover', 'space-miner'])
  const held = await start(project, 'Sounds', 'Record the engine', 'Record it.')

  const runningNow = page.locator('section', { has: page.getByRole('heading', { name: 'Running now' }) })
  await login(page, owner, `/machines/${worker}`)
  await expect(runningNow.getByRole('link', { name: /Draw the first level/ })).toBeVisible()
  await expect(runningNow.getByRole('link', { name: /Tune the wheels/ })).toBeVisible()
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/parallel-machine.png`, fullPage: true })
  await page.goto('/')
  await expect(page.getByText(/^2 running, CPU/)).toBeVisible()
  await expect(page.getByRole('link', { name: /Sounds.*Waiting/ })).toBeVisible()
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/parallel-overview.png`, fullPage: true })

  await page.goto(`/queues/${held.id}`)
  await expect(page.getByText('Next: “Record the engine”')).toBeVisible()
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/parallel-held.png`, fullPage: true })
  await page.getByRole('link', { name: 'Waiting for “Draw the first level”, which is running in the same project folder' }).click()
  await page.getByRole('button', { name: 'Stop task' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Stop task' }).click()
  await page.goto(`/tasks/${held.task}`)
  await expect(page.getByText('Completed').first()).toBeVisible() // it had only waited for its turn
  expect(machine.calls()).toHaveLength(3)
  await page.goto(`/machines/${worker}`)
  await expect(runningNow.getByRole('link')).toHaveText(/Tune the wheels/) // and the other project was left alone
})

test('login, deep links, settings, templates and logout', async ({ page, owner, machine }) => {
  await setUpProject(owner, machine)
  await page.goto('/settings')
  await page.getByLabel('Email').fill(owner.email)
  await page.getByLabel('Password').fill('wrong')
  await page.getByRole('button', { name: 'Log in' }).click()
  await expect(page.getByRole('alert')).toHaveText('The email or password is not correct.')
  await login(page, owner, '/settings')
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()

  await page.getByLabel('Timezone').selectOption('Asia/Tokyo')
  await page.getByLabel('Theme').selectOption('light')
  await page.getByLabel('Quiet hours').click()
  await page.getByRole('button', { name: 'Save settings' }).click()
  await expect(page.getByText('Settings saved')).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
  const [settings] = await sql('select timezone, quiet_hours_enabled from public.user_settings where owner_id = $1', owner.id)
  expect(settings).toEqual({ timezone: 'Asia/Tokyo', quiet_hours_enabled: true })

  await page.getByRole('link', { name: 'Templates' }).click()
  await page.getByRole('link', { name: 'New template' }).first().click()
  await page.getByLabel('Name', { exact: true }).fill('Nightly check')
  await prompt(page).fill('Check **dependencies**.')
  await page.getByRole('tab', { name: 'Preview' }).click()
  await expect(page.locator('strong', { hasText: 'dependencies' })).toBeVisible()
  await page.getByLabel('Create a task on a schedule').click()
  await page.getByRole('button', { name: 'Save template' }).click()
  await expect(page.getByText(/Every day at 02:00, next (Today|Tomorrow) 02:00/)).toBeVisible()
  const [{ local }] = await sql(`select to_char(next_run_at at time zone 'Asia/Tokyo', 'HH24:MI') as local from public.prompt_templates where owner_id = $1`, owner.id)
  expect(local).toBe('02:00')

  await page.getByRole('link', { name: 'Use' }).click()
  await expect(prompt(page)).toHaveValue('Check **dependencies**.')
  await expect(page.getByText(/Only on this device/)).toBeHidden()
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Log in' })).toBeVisible()
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual(['scheduler:theme'])
})

async function seed(owner: Account, machine: Machine) {
  const { rpc, project, worker } = await setUpProject(owner, machine, { description: 'A small arcade game', default_model: 'opus', default_effort: 'high', git_checkpoint: 'branch' })
  await machine.start()
  const make = async (name: string, values = {}) => {
    const row: Record<string, unknown> = { owner_id: owner.id, project_id: project, name, ...values }
    return (await sql(`insert into public.queues (${Object.keys(row)}) values (${Object.keys(row).map((_, i) => `$${i + 1}`)}) returning id`, ...Object.values(row)))[0].id as string
  }
  const sprint = await make('Holiday sprint with a rather long name that has to be shortened', { failure_policy: 'stop' })
  await addTask(owner, project, 'Add touch controls', 'Add **touch controls**.\n\n- [ ] Virtual stick\n- [x] Fire button\n\n```gdscript\nfunc _input(event):\n    pass\n```', { queue_id: sprint, tags: '{input,mobile}' })
  const failed = await addTask(owner, project, 'Rebalance enemy waves so that the difficulty rises more slowly in the first ten levels', 'FAKE: failed', { queue_id: sprint })
  await addTask(owner, project, 'Write release notes', 'Write notes.', { queue_id: sprint })
  await rpc('start_queue', { p_queue_id: sprint })
  await expect.poll(async () => (await sql('select status from public.tasks where id = $1', failed))[0].status, { timeout: 20_000 }).toBe('failed')
  const night = await make('Night run', { window_start: '22:00', window_end: '07:00' })
  for (const title of ['Optimise textures', 'Translate menus', 'Tidy scenes']) await addTask(owner, project, title, title, { queue_id: night })
  await rpc('start_queue', { p_queue_id: night, p_scheduled_at: new Date(Date.now() + 20 * 3600_000).toISOString() })
  const live = await addTask(owner, project, 'Generate level previews', 'FAKE: stream 200')
  await rpc('run_task_now', { p_task_id: live })
  await expect.poll(async () => (await sql('select status from public.tasks where id = $1', live))[0].status).toBe('running')
  await sql(`insert into public.prompt_templates (owner_id, name, prompt, project_id, recurrence_enabled, recurrence_kind, recurrence_time, recurrence_weekdays)
    values ($1, 'Weekly review', 'Review the week.', $2, true, 'weekly', '08:00', '{1,5}')`, owner.id, project)
  return { project, worker, sprint, failed, live }
}

test('every page fits a phone and a desktop', async ({ page, owner, machine, browser, baseURL }) => {
  test.setTimeout(120_000)
  const ids = await seed(owner, machine)
  const paths = ['/', '/projects', `/projects/${ids.project}`, '/queues', `/queues/${ids.sprint}`, '/tasks', `/tasks/${ids.failed}`, `/tasks/${ids.live}`,
    '/tasks/new', '/schedule', '/machines', `/machines/${ids.worker}`, '/templates', '/templates/new', '/history', '/history?view=activity', '/settings']
  const phone = await (await browser.newContext({ ...devices['Pixel 7'], defaultBrowserType: undefined, baseURL, locale: 'en-GB', timezoneId: 'Europe/Berlin' } as object)).newPage()
  const wide: string[] = []
  await Promise.all([['phone', phone], ['desktop', page]].map(async ([name, target]) => {
    const view = target as Page
    await login(view, owner)
    for (const path of paths) {
      await view.goto(path)
      await expect(view.getByRole('heading', { level: 1 })).toBeVisible()
      await expect(view.getByText('Loading', { exact: true })).toHaveCount(0)
      await view.waitForTimeout(250)
      // clientWidth, because a phone zooms out and enlarges innerWidth when something is too wide.
      wide.push(...(await view.evaluate(() => [document.documentElement, ...document.querySelectorAll('main *')]
        .filter((el) => el.scrollWidth > el.clientWidth + 1 && (el === document.documentElement || (el.clientWidth > 0 && getComputedStyle(el).overflowX === 'visible' && getComputedStyle(el).display !== 'inline')))
        .map((el) => `${el.tagName} ${el.textContent?.slice(0, 50)} by ${el.scrollWidth - el.clientWidth}px`))).map((found) => `${name} ${path}: ${found}`))
      const unnamed = await view.evaluate(() => [...document.querySelectorAll('button, a, input, select, textarea')].filter((el) =>
        !(el.textContent?.trim() || el.getAttribute('aria-label') || (el as HTMLInputElement).labels?.length)).map((el) => el.outerHTML.slice(0, 120)))
      expect(unnamed, path).toEqual([])
      if (process.env.SCREENSHOTS) await view.screenshot({ path: `${process.env.SCREENSHOTS}/${name}${path.replaceAll(/[^a-z]+/g, '-').slice(0, 24)}-${paths.indexOf(path)}.png`, fullPage: true })
    }
  }))
  expect(wide).toEqual([])
  await phone.context().close()
})

test('full access is shown and works in a directory that is not listed', async ({ page, owner, machine }) => {
  const { worker } = await setUpProject(owner, machine)
  const directory = path.join(machine.dir, 'unlisted')
  mkdirSync(directory)
  await machine.start({ fullAccess: true })
  await expect.poll(async () => (await sql('select allowed_paths from public.workers where id = $1', worker))[0].allowed_paths).toEqual(['/'])
  await login(page, owner, `/machines/${worker}`)
  await expect(page.getByText('Full access', { exact: true })).toBeVisible()
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/full-access-machine.png`, fullPage: true })

  await page.goto('/projects/new')
  await page.getByLabel('Name', { exact: true }).fill('Anywhere')
  await page.getByLabel('Directory on the machine').fill(directory)
  await expect(page.getByText('This machine has full access')).toBeVisible()
  await expect(page.getByText('Not in this machine’s allowlist')).toBeHidden()
  await page.getByLabel('Permissions').selectOption('trusted')
  await expect(page.getByText('it takes effect with the next task')).toBeVisible()
  await page.getByRole('button', { name: 'Use trusted profile' }).click()
  await expect(page.getByText('This machine allows it everywhere')).toBeVisible()
  await page.getByLabel('Test command').fill('test -d .')
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/full-access-project.png`, fullPage: true })
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page.getByRole('link', { name: /Anywhere/ })).toBeVisible()

  const [project] = await sql("select id from public.projects where name = 'Anywhere' and owner_id = $1", owner.id)
  const task = await addTask(owner, project.id, 'Try it', 'Do something', { status: 'queued' })
  await expect.poll(async () => (await sql('select status from public.tasks where id = $1', task))[0].status, { timeout: 20_000 }).toBe('completed')
  expect(machine.calls()[0].cwd).toBe(directory)
})

test('a queue keeps its earliest start when it is started, paused and resumed', async ({ page, owner, machine }) => {
  const { project } = await setUpProject(owner, machine)
  await machine.start()
  await login(page, owner, '/queues')
  await page.getByRole('button', { name: 'New queue' }).first().click()
  await page.getByLabel('Name', { exact: true }).fill('Holiday sprint')
  await page.getByRole('switch', { name: 'Set an earliest start' }).click()
  await page.getByLabel('Not before').fill('2020-01-01T09:00')
  await expect(page.getByText('Choose a time in the future.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Create queue' })).toBeDisabled()
  await page.getByLabel('Not before').fill('2031-05-04T09:00')
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/start-form.png` })
  await page.getByRole('button', { name: 'Create queue' }).click()
  await expect(page.getByText('Start the queue so that it can begin at that time.')).toBeVisible()

  const queue = page.url().split('/').at(-1)!
  const row = async () => (await sql('select status, scheduled_at from public.queues where id = $1', queue))[0]
  const date = (await row()).scheduled_at
  expect(date).toContain('2031-05-04')
  const task = await addTask(owner, project, 'First', 'Do something', { queue_id: queue })
  await page.reload()
  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await expect(page.getByText('begins by itself at that time')).toBeVisible()
  await page.getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(page.getByText('Resume the queue so that it can begin at that time.')).toBeVisible()
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/start-paused.png` })
  await page.getByRole('button', { name: 'Resume', exact: true }).click()
  await expect(page.getByText('begins by itself at that time')).toBeVisible()
  expect(await row()).toEqual({ status: 'active', scheduled_at: date })
  expect(machine.calls()).toHaveLength(0)

  await page.getByRole('button', { name: 'Queue actions' }).click()
  await page.getByRole('menuitem', { name: 'Start now, ignore the date' }).click()
  await expect.poll(async () => (await sql('select status from public.tasks where id = $1', task))[0].status, { timeout: 20_000 }).toBe('completed')
})

test('every queue can be chosen for a new task, whatever draft was left behind', async ({ page, owner, machine }) => {
  const { worker, project } = await setUpProject(owner, machine)
  const insert = async (text: string, ...values: unknown[]) => (await sql(text, ...values))[0].id as string
  const other = await insert("insert into public.projects (owner_id, worker_id, name, local_path) values ($1, $2, 'Zebra Racer', '/srv/zebra') returning id", owner.id, worker)
  const queue = await insert("insert into public.queues (owner_id, project_id, name) values ($1, $2, 'Track design') returning id", owner.id, other)
  const [projectBox, queueBox] = [page.getByLabel('Project', { exact: true }), page.getByLabel('Queue', { exact: true })]

  // A queue of another project is offered and brings its project along.
  await login(page, owner, '/tasks/new')
  await expect(projectBox).toHaveValue(project)
  await queueBox.selectOption({ label: 'Track design' })
  await expect(projectBox).toHaveValue(other)
  await projectBox.selectOption(project)
  await expect(queueBox).toHaveValue('')

  // Text left behind for one project follows "Add task" into the queue of another.
  await prompt(page).fill('Draw a track')
  await expect(page.getByText(/Only on this device/)).toBeVisible()
  await page.goto(`/queues/${queue}`)
  await page.getByRole('link', { name: 'Add task' }).click()
  await expect(prompt(page)).toHaveValue('Draw a track')
  await expect(projectBox).toHaveValue(other)
  await expect(queueBox).toHaveValue(queue)
  await page.getByLabel('Title').fill('Track')
  await page.getByRole('button', { name: 'Save draft' }).click()
  await expect(page).toHaveURL(/\/tasks\/.+\/edit/)
  expect((await sql("select queue_id, project_id from public.tasks where title = 'Track' and owner_id = $1", owner.id))[0]).toEqual({ queue_id: queue, project_id: other })

  // A draft of a project that no longer exists falls back to one that does.
  await page.goto('/tasks/new')
  await prompt(page).fill('Orphan')
  await expect(page.getByText(/Only on this device/)).toBeVisible()
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.endsWith(':new'))!
    const draft = JSON.parse(localStorage.getItem(key)!)
    draft.values.project_id = '00000000-0000-4000-8000-000000000000'
    localStorage.setItem(key, JSON.stringify(draft))
  })
  await page.reload()
  await expect(prompt(page)).toHaveValue('Orphan')
  await expect(projectBox).toHaveValue(project)
})

test('a stopped worker is shown as offline without waiting', async ({ page, owner, machine }) => {
  const { worker } = await setUpProject(owner, machine)
  await machine.start()
  await login(page, owner, `/machines/${worker}`)
  await expect(page.getByText('Online', { exact: true })).toBeVisible()
  await machine.stop()
  await page.reload()
  await expect(page.getByText('Offline', { exact: true })).toBeVisible()
  await expect(page.getByText('The worker is not running')).toBeVisible()
})
