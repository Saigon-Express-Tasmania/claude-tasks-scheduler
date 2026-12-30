import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { type Locator, type Page, devices } from '@playwright/test'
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

test('a usage limit can be ignored from the task and from the list', async ({ page, owner, machine }) => {
  const { rpc, project } = await setUpProject(owner, machine)
  await machine.start()
  const reset = Math.floor(Date.now() / 1000) + 3 * 3600
  const task = await addTask(owner, project, 'Long level', `FAKE: usage_limit ${reset}`)
  await rpc('run_task_now', { p_task_id: task })
  await login(page, owner, `/tasks/${task}`)
  const ignore = page.getByRole('button', { name: 'Ignore limit and retry' })
  await ignore.click()
  await expect(page.getByText(/If it still applies, the task waits again/)).toBeVisible()
  await expect.poll(() => machine.calls().length).toBe(2)
  await expect(ignore).toBeVisible() // the limit still applied
  await sql(`update public.tasks set prompt = 'Finish it' where id = $1`, task)
  await page.goto('/tasks')
  await page.getByRole('button', { name: 'Actions for Long level' }).click()
  await page.getByRole('menuitem', { name: 'Ignore limit and retry' }).click()
  await expect.poll(async () => (await sql('select status from public.tasks where id = $1', task))[0].status).toBe('completed')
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

test('urgent tasks come first, and model and effort are changed in the list', async ({ page, owner, machine }) => {
  const { project } = await setUpProject(owner, machine, { default_model: 'opus', default_effort: 'high' })
  const main = page.getByRole('main')
  const titles = (within: Locator = main) => within.locator('a[href^="/tasks/"]:not([href="/tasks/new"])').allTextContents()
  const settings = async (id: string) => { const [{ model, effort }] = await sql('select model, effort from public.tasks where id = $1', id); return [model, effort] }
  // The urgent ones are the oldest. Without their special place they would be on the last page.
  const old = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString()
  await addTask(owner, project, 'Broken physics', 'Fix it', { status: 'failed', failure_reason: 'The build is broken', created_at: old(90), started_at: old(80), finished_at: old(79) })
  await addTask(owner, project, 'Render trailer', 'Render it', { status: 'running', created_at: old(100), started_at: old(1), progress: 'Frame 12' })
  await sql(`insert into public.tasks (owner_id, project_id, title, prompt, created_at) select $1, $2, 'Idea ' || n, 'Do it', now() - n * interval '1 minute' from generate_series(1, 34) n`, owner.id, project)
  const task = await addTask(owner, project, 'Tune jumps', 'Tune them')

  await login(page, owner, '/tasks')
  await expect(main.getByText('Running and needs attention')).toBeVisible()
  const first = await titles()
  expect(first.slice(0, 4)).toEqual(['Render trailer', 'Broken physics', 'Tune jumps', 'Idea 1'])
  expect(first).toHaveLength(30)
  await page.getByRole('button', { name: 'Older' }).click()
  await expect(main.getByRole('link', { name: 'Idea 34' })).toBeVisible()
  const second = await titles()
  expect(second).toHaveLength(7) // every task is on one page exactly once
  expect(new Set([...first, ...second]).size).toBe(37)
  await page.getByRole('button', { name: 'Newer' }).click()

  const model = page.getByRole('combobox', { name: 'Model of Tune jumps' })
  const effort = page.getByRole('combobox', { name: 'Effort of Tune jumps' })
  await expect(model).toHaveAttribute('placeholder', 'Default (opus)')
  await effort.selectOption('max')
  await expect.poll(() => settings(task)).toEqual([null, 'max'])
  await model.click()
  const suggestions = page.getByRole('listbox', { name: 'Suggestions' }).getByRole('option')
  await expect(suggestions).toHaveText([/^Default \(opus\)/, /^opus/, /^sonnet/, /^haiku/, /^fable/, /^claude-/, /^claude-/, /^claude-/, /^claude-/, /^claude-/, /^claude-/, /^claude-/])
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/model-list.png` })
  await suggestions.filter({ hasText: 'claude-sonnet-5-6' }).click()
  await expect.poll(() => settings(task)).toEqual(['claude-sonnet-5-6', 'max'])
  await expect(model).toHaveValue('claude-sonnet-5-6')

  await model.click() // any other name can be typed
  await page.keyboard.type('my-gateway/tuned')
  await expect(page.getByText('Press Enter to use “my-gateway/tuned”.')).toBeVisible()
  expect(await settings(task)).toEqual(['claude-sonnet-5-6', 'max']) // not before that
  await page.keyboard.press('Enter')
  await expect.poll(() => settings(task)).toEqual(['my-gateway/tuned', 'max'])
  await model.fill('two words')
  await expect(page.getByText('This is not a valid name.')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(model).toHaveValue('my-gateway/tuned')
  await model.click()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect.poll(() => settings(task)).toEqual([null, 'max'])
  await expect(model).toHaveValue('')

  // What runs cannot be changed, also if it started after the list was loaded.
  await expect(page.getByRole('combobox', { name: 'Model of Render trailer' })).toHaveCount(0)
  await page.route('**/rest/v1/tasks?select=*', (route) => route.request().method() === 'GET' ? route.abort() : route.continue())
  await sql(`update public.tasks set status = 'queued' where id = $1`, task)
  await sql(`update public.tasks set status = 'running' where id = $1`, task)
  await effort.selectOption('low')
  await expect(page.getByText('A running task cannot be edited')).toBeVisible()
  expect(await settings(task)).toEqual([null, 'max'])
  await page.unroute('**/rest/v1/tasks?select=*')
  await expect(effort).toHaveCount(0)
})

test('on a phone, model and effort are changed on the page of the task', async ({ page, owner, machine }) => {
  const { project } = await setUpProject(owner, machine)
  const task = await addTask(owner, project, 'Tune jumps', 'Tune them.')
  await login(page, owner, '/tasks')
  await expect(page.getByRole('combobox', { name: 'Model of Tune jumps' })).toBeVisible()
  await page.setViewportSize({ width: 360, height: 740 })
  await expect(page.getByRole('link', { name: 'Tune jumps' })).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Model of Tune jumps' })).toBeHidden()
  await expect(page.getByRole('combobox', { name: 'Effort of Tune jumps' })).toBeHidden()

  await page.getByRole('link', { name: 'Tune jumps' }).click()
  await expect(page.getByLabel('Effort', { exact: true })).toBeHidden()
  await page.getByRole('button', { name: 'Settings and details' }).click()
  await page.getByLabel('Effort', { exact: true }).selectOption('low')
  await expect.poll(async () => (await sql('select effort from public.tasks where id = $1', task))[0].effort).toBe('low')

  // On a phone the header is the only place that says so.
  await page.context().setOffline(true)
  await expect(page.getByText(/^Offline\. Data from/).filter({ visible: true })).toHaveCount(1)
})

test('a queue shows urgent tasks first and finished ones last', async ({ page, owner, machine }) => {
  const { project } = await setUpProject(owner, machine)
  const [{ id: queue }] = await sql(`insert into public.queues (owner_id, project_id, name, status) values ($1, $2, 'Levels', 'active') returning id`, owner.id, project)
  const now = new Date().toISOString()
  for (const [title, values] of Object.entries({
    Done: { status: 'completed', started_at: now, finished_at: now }, Broken: { status: 'failed', failure_reason: 'Broken', started_at: now, finished_at: now },
    Third: { status: 'queued' }, Live: { status: 'running', started_at: now }, Fourth: { status: 'draft' },
  })) await addTask(owner, project, title, title, { queue_id: queue, ...values })
  await login(page, owner, `/queues/${queue}`)
  await expect(page.getByRole('main').locator('a[href^="/tasks/"]:not([href^="/tasks/new"])')).toHaveText(['Live', 'Broken', 'Third', 'Fourth', 'Done'])
  await expect(page.getByRole('button', { name: /^Move / })).toHaveCount(2)
})

test('basic data is edited on the page of the task', async ({ page, owner, machine }) => {
  const { project } = await setUpProject(owner, machine, { default_model: 'opus' })
  const task = await addTask(owner, project, 'Jump', 'First version')
  const row = async () => (await sql('select title, prompt, model, effort, permission_profile, priority, category, tags from public.tasks where id = $1', task))[0]
  const expected: Record<string, unknown> = { title: 'Jump', prompt: 'First version', model: null, effort: null, permission_profile: null, priority: 0, category: '', tags: [] }
  const saved = (change: object) => expect.poll(row).toEqual(Object.assign(expected, change))
  await login(page, owner, `/tasks/${task}`)

  await page.getByRole('button', { name: 'Edit title' }).click()
  await page.getByLabel('Title').fill('Nothing')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { level: 1, name: 'Jump' })).toBeVisible()
  await page.getByRole('button', { name: 'Edit title' }).click()
  await page.getByLabel('Title').fill('Double jump')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Double jump' })).toBeVisible()
  await saved({ title: 'Double jump' })

  // An edit of another field that this page has not seen yet stays.
  await sql(`update public.tasks set prompt = 'From the phone' where id = $1`, task)
  await page.getByLabel('Model', { exact: true }).fill('haiku')
  await page.keyboard.press('Tab') // leaving the field saves it
  await page.getByLabel('Effort', { exact: true }).selectOption('low')
  await saved({ prompt: 'From the phone', model: 'haiku', effort: 'low' })
  await page.getByLabel('Tags').fill('input, , mobile')
  await page.getByLabel('Category').fill('Controls')
  await page.getByLabel('Priority').fill('500')
  await page.keyboard.press('Enter')
  await saved({ tags: ['input', 'mobile'], category: 'Controls', priority: 100 })
  await page.getByLabel('Category').fill('Other')
  await page.keyboard.press('Escape')
  await expect(page.getByLabel('Category')).toHaveValue('Controls')

  await page.getByLabel('Permissions').selectOption('trusted')
  await page.getByRole('dialog').getByRole('button', { name: 'Go back' }).click()
  await expect(page.getByLabel('Permissions')).toHaveValue('')
  await saved({})
  await page.getByLabel('Permissions').selectOption('trusted')
  await page.getByRole('button', { name: 'Use trusted profile' }).click()
  await saved({ permission_profile: 'trusted' })
  if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/task-settings.png` })

  await sql(`update public.tasks set status = 'queued' where id = $1`, task)
  await sql(`update public.tasks set status = 'running' where id = $1`, task)
  await sql(`update public.tasks set status = 'completed', finished_at = now() where id = $1`, task)
  await expect(page.getByLabel('Model', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Edit title' })).toHaveCount(0)
  await expect(page.getByText('haiku')).toBeVisible()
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
  const file = 'assets/third_party/licenses/attribution_overview_for_all_platforms_and_storefronts.generated.json'
  const asking = await addTask(owner, project, 'Publish the game', `FAKE: ask ${JSON.stringify([
    { question: `May ${file} be replaced, although two of the credited authors asked to be named differently?`, header: 'Licence file', options: [
      { label: `Replace ${file}`, description: `Keeps a copy as ${file}.backup next to it.` }, { label: 'Keep it' }] },
    { question: 'Which address should the imprint name?', options: [] }])}`)
  await rpc('run_task_now', { p_task_id: asking })
  await expect.poll(async () => (await sql('select status from public.tasks where id = $1', asking))[0].status).toBe('blocked')
  const [{ id: question }] = await sql('select id from public.task_questions where task_id = $1 and position = 2', asking)
  await rpc('answer_question', { p_question_id: question, p_answer: `The one in ${file}, but without the telephone number.` })
  const live = await addTask(owner, project, 'Generate level previews', 'FAKE: stream 200')
  await rpc('run_task_now', { p_task_id: live })
  await expect.poll(async () => (await sql('select status from public.tasks where id = $1', live))[0].status).toBe('running')
  await sql(`insert into public.prompt_templates (owner_id, name, prompt, project_id, recurrence_enabled, recurrence_kind, recurrence_time, recurrence_weekdays)
    values ($1, 'Weekly review', 'Review the week.', $2, true, 'weekly', '08:00', '{1,5}')`, owner.id, project)
  return { project, worker, sprint, failed, asking, live }
}

test('every page fits a phone and a desktop', async ({ page, owner, machine, browser, baseURL }) => {
  test.setTimeout(120_000)
  const ids = await seed(owner, machine)
  const paths = ['/', '/projects', `/projects/${ids.project}`, '/queues', `/queues/${ids.sprint}`, '/tasks', `/tasks/${ids.failed}`, `/tasks/${ids.live}`, `/tasks/${ids.asking}`,
    '/tasks/new', '/questions', '/questions?view=answered', '/schedule', '/machines', `/machines/${ids.worker}`, '/templates', '/templates/new', '/history', '/history?view=activity', '/settings']
  const phone = await (await browser.newContext({ ...devices['Pixel 7'], defaultBrowserType: undefined, baseURL, locale: 'en-GB', timezoneId: 'Europe/Berlin' } as object)).newPage()
  const wide: string[] = []
  await Promise.all([['phone', phone], ['desktop', page]].map(async ([name, target]) => {
    const view = target as Page
    const check = async (path: string, place: number) => {
      await view.waitForTimeout(250)
      // clientWidth, because a phone zooms out and enlarges innerWidth when something is too wide.
      wide.push(...(await view.evaluate(() => [document.documentElement, ...document.querySelectorAll('main *, nav *, [role=dialog] *')]
        .filter((el) => el.scrollWidth > el.clientWidth + 1 && (el === document.documentElement || (el.clientWidth > 0 && getComputedStyle(el).overflowX === 'visible' && getComputedStyle(el).display !== 'inline')))
        .map((el) => `${el.tagName} ${el.textContent?.slice(0, 50)} by ${el.scrollWidth - el.clientWidth}px`))).map((found) => `${name} ${path}: ${found}`))
      const unnamed = await view.evaluate(() => [...document.querySelectorAll('button, a, input, select, textarea')].filter((el) =>
        !(el.textContent?.trim() || el.getAttribute('aria-label') || (el as HTMLInputElement).labels?.length)).map((el) => el.outerHTML.slice(0, 120)))
      expect(unnamed, path).toEqual([])
      if (process.env.SCREENSHOTS) await view.screenshot({ path: `${process.env.SCREENSHOTS}/${name}${path.replaceAll(/[^a-z]+/g, '-').slice(0, 24)}-${place}.png`, fullPage: true })
    }
    await login(view, owner)
    for (const [i, path] of paths.entries()) {
      await view.goto(path)
      await expect(view.getByRole('heading', { level: 1 })).toBeVisible()
      await expect(view.getByText('Loading', { exact: true })).toHaveCount(0)
      await check(path, i)
    }
    // The popup with long texts, and the smallest phone.
    if (view === phone) await view.setViewportSize({ width: 320, height: 568 })
    await view.goto('/questions')
    await view.getByRole('button', { name: /Answer$/ }).click()
    await expect(view.getByRole('dialog').getByRole('radio')).toHaveCount(3)
    await check('/popup', paths.length)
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

test('finished tasks can be archived, selected ones or all of them', async ({ page, owner, machine }) => {
  const { project } = await setUpProject(owner, machine)
  const done = { status: 'completed', finished_at: new Date().toISOString() }
  for (const title of ['Menu', 'Sound', 'Score']) await addTask(owner, project, title, 'Done', done)
  await sql(`insert into public.tasks (owner_id, project_id, title, status, finished_at, created_at) select $1, $2, 'Old ' || n, 'completed', now() - interval '1 day', now() - interval '1 day' from generate_series(1, 40) n`, owner.id, project)
  await addTask(owner, project, 'Next level', 'Not started')
  const archived = async () => Number((await sql('select count(*) as n from public.tasks where owner_id = $1 and archived_at is not null', owner.id))[0].n)
  const row = (title: string) => page.getByRole('main').getByRole('link', { name: title })

  await login(page, owner, '/tasks')
  await page.getByLabel('Select Next level').check() // not finished, so it is left out
  await page.getByLabel('Select Menu').check()
  await page.getByLabel('Select Sound').check()
  await page.getByRole('button', { name: 'Archive (2)' }).click()
  await expect(page.getByRole('dialog').getByText('Archive 2 tasks?')).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: 'Go back' }).click()
  expect(await archived()).toBe(0)
  await page.getByRole('button', { name: 'Archive (2)' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).click()
  await expect(page.getByText('Archived 2 tasks')).toBeVisible()
  await page.getByRole('button', { name: 'Clear selection' }).click()
  await expect(row('Menu')).toHaveCount(0)
  await expect(row('Score')).toBeVisible()
  expect(await archived()).toBe(2)

  // "All" means every match, also those on other pages, and only the matches.
  await page.getByLabel('Search tasks').fill('Old')
  await expect(row('Score')).toHaveCount(0)
  await page.getByRole('button', { name: 'Archive all finished' }).click()
  await expect(page.getByRole('dialog').getByText('Archive all matching finished tasks (40)?')).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).click()
  await expect(page.getByText('No matching tasks')).toBeVisible()
  expect(await archived()).toBe(42)
  await page.getByLabel('Search tasks').fill('')
  await expect(row('Score')).toBeVisible()
  await expect(row('Next level')).toBeVisible()

  await page.goto('/history')
  await expect(row('Score')).toBeVisible()
  await expect(row('Menu')).toHaveCount(0)
})

test('one task can be queued from its menu without running now', async ({ page, owner, machine }) => {
  const { rpc, project } = await setUpProject(owner, machine)
  // The queue is not started, so nothing in it may run on its own.
  const [{ id: queue }] = await sql(`insert into public.queues (owner_id, project_id, name) values ($1, $2, 'Levels') returning id`, owner.id, project)
  const task = await addTask(owner, project, 'Jump', 'Do it', { queue_id: queue })
  const state = async () => (await sql('select status, run_now, scheduled_at from public.tasks where id = $1', task))[0]
  const queued = { status: 'queued', run_now: false, scheduled_at: null }
  const menu = page.getByRole('button', { name: 'Actions for Jump' })
  const item = page.getByRole('menuitem', { name: 'Queue', exact: true })
  const choose = async () => { await menu.click(); await item.click() }
  await login(page, owner, '/tasks')

  await choose()
  await expect(page.getByText('Queued. It waits for its turn, and until the queue is started.')).toBeVisible()
  expect(await state()).toEqual(queued)
  // Nothing is left to change, so the command is gone.
  await menu.click()
  await expect(page.getByRole('menuitem', { name: 'Run now' })).toBeVisible()
  await expect(item).toHaveCount(0)
  await page.keyboard.press('Escape')

  const row = page.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'Jump' }) })
  await rpc('run_task_now', { p_task_id: task })
  await expect(row.getByText('Run now')).toBeVisible()
  await choose()
  await expect.poll(state).toEqual(queued)

  await rpc('queue_task', { p_task_id: task, p_scheduled_at: new Date(Date.now() + 3600_000).toISOString() })
  await expect(row.getByText('Scheduled')).toBeVisible()
  await choose()
  await expect.poll(state).toEqual(queued)

  await rpc('cancel_task', { p_task_id: task })
  await expect(row.getByText('Cancelled')).toBeVisible()
  await choose()
  await expect.poll(state).toEqual(queued)
})

test('several items can be changed at once on every page', async ({ page, owner, machine }) => {
  const { rpc, project, worker } = await setUpProject(owner, machine)
  const [{ id: other }] = await sql(`insert into public.projects (owner_id, worker_id, name, local_path) values ($1, $2, 'Mars Rover', '/srv/rover') returning id`, owner.id, worker)
  const queue = async (project: string, name: string) => (await sql('insert into public.queues (owner_id, project_id, name) values ($1, $2, $3) returning id', owner.id, project, name))[0].id as string
  const statuses = async (...ids: string[]) => {
    const rows = await sql('select id, status from public.tasks where id = any($1)', ids)
    return ids.map((id) => rows.find((r) => r.id === id)?.status)
  }
  const main = page.getByRole('main')
  const section = (title: string) => page.locator('section', { has: page.getByRole('heading', { name: title }) })
  const choose = async (label: string, within: Locator = main) => {
    await within.getByRole('button', { name: 'Actions', exact: true }).click()
    await page.getByRole('menuitem', { name: label }).click()
  }
  const confirm = (label: string) => page.getByRole('dialog').getByRole('button', { name: label, exact: true }).click()
  await login(page, owner, '/tasks')

  await test.step('tasks: what the server refuses is named and stays selected', async () => {
    const [a, empty, b] = [await addTask(owner, project, 'Jump', 'Do it'), await addTask(owner, project, 'Without text', ''), await addTask(owner, project, 'Duck', 'Do it')]
    await expect(main.getByRole('link', { name: 'Duck' })).toBeVisible()
    await page.getByLabel('Select all').check()
    await expect(main.getByText('3 selected')).toBeVisible()
    await choose('Queue 3 tasks')
    await expect(page.getByText('Queued 2 tasks.')).toBeVisible()
    await expect(page.getByText('“Without text”: The prompt of "Without text" is empty')).toBeVisible()
    await expect(main.getByText('1 selected')).toBeVisible()
    await expect(page.getByLabel('Select Without text')).toBeChecked()
    expect(await statuses(a, empty, b)).toEqual(['queued', 'draft', 'queued'])
    await choose('Delete drafts 1 task')
    await confirm('Delete drafts')
    await expect.poll(() => statuses(empty)).toEqual([undefined])

    // The connection breaks at the second of two tasks.
    let requests = 0
    await page.route('**/rpc/unqueue_task', (route) => ++requests === 1 ? route.continue() : route.abort())
    await page.getByLabel('Select all').check()
    await choose('Back to draft 2 tasks')
    await expect(page.getByText('Moved 1 task back to drafts')).toBeVisible()
    await expect(page.getByText(/^No answer from the server for “(Jump|Duck)”, so it may or may not/)).toBeVisible()
    await expect(main.getByText('1 selected')).toBeVisible()
    expect((await statuses(a, b)).sort()).toEqual(['draft', 'queued'])
    await page.unroute('**/rpc/unqueue_task')
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/bulk-tasks.png` })
  })

  const levels = await queue(project, 'Levels')
  const driving = await queue(other, 'Driving')
  const steps: string[] = []
  for (const title of ['First', 'Second', 'Third']) steps.push(await addTask(owner, project, title, title, { queue_id: levels }))
  const wheels = await addTask(owner, other, 'Wheels', 'Tune them', { queue_id: driving })

  await test.step('queues', async () => {
    await page.goto('/queues')
    await page.getByLabel('Select all').check()
    await choose('Start 2 queues')
    await expect.poll(() => statuses(...steps, wheels)).toEqual(['queued', 'queued', 'queued', 'queued'])
    await expect(main.getByText('Select all')).toBeVisible()
    await page.getByLabel('Select all').check()
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/bulk-queues.png` })
    await choose('Pause 2 queues')
    await expect(main.getByText('Paused by you')).toHaveCount(2)
  })

  await test.step('inside a queue: the failed task is skipped last, so that nothing starts in between', async () => {
    await sql(`update public.queues set status = 'stopped', pause_reason = 'task_failed' where id = $1`, levels)
    await sql(`update public.tasks set status = 'running' where id = $1`, steps[0])
    await sql(`update public.tasks set status = 'failed', failure_reason = 'Broken' where id = $1`, steps[0])
    await page.goto(`/queues/${levels}`)
    await page.getByLabel('Select First').check()
    await page.getByLabel('Select Second').check()
    await page.getByLabel('Select Third').check()
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/bulk-queue.png` })
    await choose('Skip 3 tasks')
    await confirm('Skip')
    await expect.poll(() => statuses(...steps)).toEqual(['skipped', 'skipped', 'skipped'])
    const log = await sql(`select details ->> 'title' as title from public.audit_logs where owner_id = $1 and action = 'task_skipped' order by created_at`, owner.id)
    expect(log.map((entry) => entry.title)).toEqual(['Second', 'Third', 'First'])
  })

  await test.step('history', async () => {
    await page.goto('/history')
    await page.getByLabel('Select First').check()
    await page.getByLabel('Select Second').check()
    await page.getByRole('button', { name: 'Archive (2)' }).click()
    await confirm('Archive')
    await expect(main.getByRole('link', { name: 'Second' })).toHaveCount(0)
    await expect(main.getByRole('link', { name: 'Third' })).toBeVisible()
  })

  await test.step('overview', async () => {
    await sql(`update public.tasks set status = 'running' where id = $1`, wheels)
    await sql(`update public.tasks set status = 'failed', failure_reason = 'Broken' where id = $1`, wheels)
    await page.goto('/')
    await section('Needs attention').getByLabel('Select all').check()
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/bulk-overview.png`, fullPage: true })
    await choose('Retry 1 task', section('Needs attention'))
    await expect.poll(() => statuses(wheels)).toEqual(['queued'])
  })

  await test.step('schedule, with tasks, queues and templates together', async () => {
    await rpc('queue_task', { p_task_id: wheels, p_scheduled_at: new Date(Date.now() + 5 * 3600_000).toISOString() })
    await sql(`update public.queues set status = 'active', pause_reason = null, scheduled_at = now() + interval '3 hours' where id = $1`, driving)
    await sql(`insert into public.prompt_templates (owner_id, name, prompt, project_id, recurrence_enabled, recurrence_kind, recurrence_interval_hours) values ($1, 'Hourly check', 'Check', $2, true, 'interval', 1)`, owner.id, project)
    await page.goto('/schedule')
    await page.getByLabel('Select all').check()
    await expect(main.getByText('3 selected')).toBeVisible()
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/bulk-schedule.png` })
    await choose('Turn schedule off 1 template')
    await expect(main.getByRole('link', { name: /Hourly check/ })).toHaveCount(0)
    await choose('Schedule 1 task')
    await page.getByRole('button', { name: 'Tomorrow 09:00' }).click()
    await confirm('Schedule')
    await expect(main.getByRole('link', { name: /09:00.*Wheels/ })).toBeVisible()
    await choose('Pause 1 queue')
    await expect(main.getByRole('link', { name: /Driving/ })).toHaveCount(0)
  })

  await test.step('templates', async () => {
    await page.goto('/templates')
    await page.getByLabel('Select all').check()
    await choose('Turn schedule on 1 template')
    await expect(main.getByText(/Every hour, next/)).toBeVisible()
    await page.getByLabel('Select Hourly check').check()
    await page.getByLabel('Search templates').fill('nothing like it') // hidden items are not selected
    await expect(main.getByText('No matching templates')).toBeVisible()
    await expect(main.getByText('1 selected')).toHaveCount(0)
    await page.getByLabel('Search templates').fill('')
    await choose('Delete 1 template')
    await confirm('Delete')
    await expect(main.getByText('No templates yet')).toBeVisible()
  })

  await test.step('projects', async () => {
    await page.goto('/projects')
    await page.getByLabel('Select all').check()
    await choose('Delete 2 projects')
    await confirm('Delete')
    await expect(page.getByText(/tasks still use it/).first()).toBeVisible()
    await choose('Archive 2 projects')
    await confirm('Archive')
    await expect(main.getByText('(archived)')).toHaveCount(2)
  })

  await test.step('machines', async () => {
    await page.goto('/machines')
    await page.getByLabel('Select Studio PC').check()
    await choose('Pause 1 machine')
    await expect.poll(async () => (await sql('select status from public.workers where id = $1', worker))[0].status).toBe('paused')
  })
})
