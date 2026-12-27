import { type Page, devices } from '@playwright/test'
import { createUser, expect, login, setUpProject, sql, test } from './helpers'

const row = (page: Page, title: string) => page.getByRole('listitem').filter({ hasText: title })
const order = (page: Page) => page.getByRole('button', { name: /^Move / }).evaluateAll((buttons) => buttons.map((b) => b.getAttribute('aria-label')!.slice(5)))

// The user story from the specification, through the real interface.
test('prepare a queue, let it run tomorrow and supervise it from a phone', async ({ page, owner, machine, browser, baseURL }) => {
  test.setTimeout(150_000)

  await test.step('register the computer', async () => {
    await login(page, owner)
    await page.getByRole('link', { name: 'Go to machines' }).click()
    await page.getByRole('button', { name: 'Register machine' }).first().click()
    await page.getByLabel('Machine name').fill('Studio PC')
    await page.getByLabel('Email of its Supabase user').fill(machine.account.email)
    await page.getByRole('button', { name: 'Register', exact: true }).click()
    await expect(page.getByText('Offline')).toBeVisible()
    await machine.start()
    await expect(page.getByText('Online', { exact: true })).toBeVisible()
  })

  await test.step('register the game project', async () => {
    await page.getByRole('link', { name: 'Projects' }).click()
    await page.getByRole('link', { name: 'New project' }).first().click()
    await page.getByLabel('Name', { exact: true }).fill('Space Miner')
    await page.getByLabel('Directory on the machine').fill('/somewhere/else')
    await expect(page.getByText('Not in this machine’s allowlist')).toBeVisible()
    await page.getByLabel('Directory on the machine').fill(machine.game)
    await expect(page.getByText('Not in this machine’s allowlist')).toBeHidden()
    await page.getByLabel('Test command').fill('true')
    await page.getByRole('button', { name: 'Create project' }).click()
    await expect(page.getByRole('link', { name: /Space Miner/ })).toBeVisible()
  })

  await test.step('prepare five prompts in a queue', async () => {
    await page.getByRole('link', { name: 'Queues' }).click()
    await page.getByRole('button', { name: 'New queue' }).first().click()
    await page.getByLabel('Name', { exact: true }).fill('Holiday sprint')
    await page.getByRole('button', { name: 'Create queue' }).click()
    await page.getByRole('button', { name: 'Import Markdown' }).click()
    await page.getByLabel('Markdown files').setInputFiles([
      { name: '10-polish.md', mimeType: 'text/markdown', buffer: Buffer.from('# Polish menus\n\nFAKE: stream 24') },
      { name: '1-controls.md', mimeType: 'text/markdown', buffer: Buffer.from('---\ntitle: Touch controls\ntags: input, mobile\n---\nAdd **touch controls** to {{project_name}}.') },
      { name: '2-enemies.md', mimeType: 'text/markdown', buffer: Buffer.from('# Enemy waves\n\nBuild on this: {{previous_task_result}}') },
    ])
    await page.getByRole('button', { name: 'Import 3 prompts' }).click()
    await expect(page.getByRole('button', { name: /^Move / })).toHaveCount(3)
    expect(await order(page)).toEqual(['Touch controls', 'Enemy waves', 'Polish menus'])

    for (const [title, prompt] of [['Long simulation', 'FAKE: sleep 60'], ['Release notes', 'Write release notes.']]) {
      await page.getByRole('link', { name: 'Add task' }).click()
      await page.getByLabel('Title').fill(title)
      await page.getByRole('textbox', { name: 'Prompt' }).fill(prompt)
      await page.getByRole('button', { name: 'Save draft' }).click()
      await expect(page.getByText(/^Synced/).last()).toBeVisible()
      await page.goto((await sql('select id from public.queues where owner_id = $1', owner.id)).map((q) => `/queues/${q.id}`)[0])
      await expect(row(page, title)).toBeVisible()
    }
  })

  await test.step('arrange the order', async () => {
    await page.getByRole('button', { name: 'Move Long simulation' }).focus()
    await page.keyboard.press('Space')
    await page.waitForTimeout(300)
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(300)
    await page.keyboard.press('Space')
    const wanted = ['Touch controls', 'Enemy waves', 'Polish menus', 'Release notes', 'Long simulation']
    await expect.poll(() => order(page)).toEqual(wanted)
    await expect.poll(async () => (await sql('select title from public.tasks where owner_id = $1 order by position', owner.id)).map((t) => t.title)).toEqual(wanted)
  })

  await test.step('schedule it for tomorrow', async () => {
    await page.getByRole('button', { name: 'Schedule', exact: true }).click()
    await page.getByRole('button', { name: 'Tomorrow 09:00' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Schedule', exact: true }).click()
    await expect(page.getByText('Tomorrow 09:00').first()).toBeVisible()
    const [{ local }] = await sql(`select to_char(scheduled_at at time zone 'Europe/Berlin', 'HH24:MI') as local from public.queues where owner_id = $1`, owner.id)
    expect(local).toBe('09:00')
    await page.getByRole('link', { name: 'Schedule' }).click()
    await expect(page.getByRole('link', { name: /09:00.*Holiday sprint/ })).toBeVisible()
    expect(machine.calls()).toHaveLength(0)
  })

  // From here on only a phone is used.
  const phone = await (await browser.newContext({ ...devices['Pixel 7'], defaultBrowserType: undefined, baseURL, locale: 'en-GB' } as object)).newPage()
  await test.step('it starts by itself, watched on a phone', async () => {
    await login(phone, owner)
    await expect(phone.getByText('Tomorrow 09:00').first()).toBeVisible()
    await sql('update public.queues set scheduled_at = now() where owner_id = $1', owner.id) // the night passes
    const running = phone.locator('section', { hasText: 'Running now' })
    await expect(running.getByRole('link', { name: /Polish menus/ })).toBeVisible({ timeout: 20_000 })
    const calls = machine.calls()
    expect(calls[0].prompt).toContain('Add **touch controls** to Space Miner.')
    expect(calls[0].cwd).toBe(machine.game)
    expect(calls[1].prompt).toContain('Build on this: Done: Add **touch controls**')
    await running.getByRole('link', { name: /Polish menus/ }).click()
    await expect(phone.getByRole('log')).toContainText('Step 2 of 24')
    expect(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })

  await test.step('pause while a task runs, and resume', async () => {
    await phone.getByRole('link', { name: 'Holiday sprint' }).click()
    await phone.getByRole('button', { name: 'Pause' }).click()
    await expect(phone.getByText('Paused by you')).toBeVisible()
    await expect(row(phone, 'Polish menus')).toContainText('Completed', { timeout: 20_000 })
    await phone.waitForTimeout(1500)
    expect(machine.calls()).toHaveLength(3) // nothing new started
    await phone.getByRole('button', { name: 'Resume' }).click()
    await expect(row(phone, 'Release notes')).toContainText('Completed')
    await expect(row(phone, 'Long simulation')).toContainText('Running')
  })

  await test.step('stop the running task', async () => {
    await phone.getByRole('link', { name: /Long simulation/ }).click()
    await phone.getByRole('button', { name: 'Stop task' }).click()
    await phone.getByRole('dialog').getByRole('button', { name: 'Stop task' }).click()
    await expect(phone.getByText('Cancelled').first()).toBeVisible()
    await expect(phone.getByRole('button', { name: 'Retry' })).toBeVisible()
  })

  await test.step('review the results', async () => {
    await phone.getByRole('navigation').getByRole('link', { name: 'Tasks' }).click()
    await phone.getByRole('link', { name: /Enemy waves/ }).click()
    await expect(phone.getByText('Done: # Enemy waves')).toBeVisible()
    await phone.getByRole('tab', { name: 'Changes and tests' }).click()
    await expect(phone.getByText('Passed')).toBeVisible()
    await expect(phone.getByText('main', { exact: true })).toBeVisible()
  })
  await phone.context().close()
})

test('a task survives a lost connection', async ({ page, owner, machine }) => {
  const { rpc, project } = await setUpProject(owner, machine)
  await machine.start()
  const [task] = await sql(`insert into public.tasks (owner_id, project_id, title, prompt) values ($1, $2, 'Night work', 'FAKE: stream 16') returning id`, owner.id, project)
  await rpc('run_task_now', { p_task_id: task.id })
  await login(page, owner, `/tasks/${task.id}`)
  await expect(page.getByRole('log')).toContainText('Step 1 of 16')
  await machine.disconnect()
  // The machine keeps working on its own and delivers everything later.
  await expect.poll(() => machine.output, { timeout: 20_000 }).toMatch(/not reachable/)
  await page.waitForTimeout(5000)
  await expect(page.getByText('Running').first()).toBeVisible()
  await machine.connect()
  await expect(page.getByText('Completed').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('tab', { name: 'Result' }).click()
  await expect(page.getByText('Finished 16 steps.')).toBeVisible()
  await page.getByRole('tab', { name: 'Log' }).click()
  await expect(page.getByRole('log')).toContainText('Step 16 of 16')
  await page.getByLabel('Search this log').fill('step 16')
  await expect(page.getByRole('log').locator('mark')).toHaveText('Step 16')
  expect(machine.calls()).toHaveLength(1)
})

test('worker accounts cannot use the dashboard', async ({ page }) => {
  await login(page, await createUser('stranger'))
  await expect(page.getByRole('heading', { name: 'No dashboard access' })).toBeVisible()
})
