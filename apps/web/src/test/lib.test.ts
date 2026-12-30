import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EFFORTS, MODELS, MODEL_NAME } from '@/components/settings-fields'
import { can, retryWarning } from '@/components/task-actions'
import { answerDraft, clearAllDrafts, countDrafts, loadDraft, pruneAnswerDrafts, saveDraft } from '@/lib/drafts'
import { describeWait, formatDateTime, formatDuration, isOnline, localizeLogLine, utcToZoned, zonedToUtc } from '@/lib/format'
import { fileName, parseMarkdownFile, parseMarkdownFiles, toMarkdown } from '@/lib/markdown-import'
import { POLLING_DEFAULTS, pollingInterval } from '@/lib/polling'
import { queryClient } from '@/lib/query'
import { ATTENTION, FINISHED, URGENT, WAITING, urgentFirst } from '@/lib/task-groups'
import { TASK_STATUSES, type TaskStatus } from '@/lib/types'

// The modules under test only build requests; nothing here may reach a network.
vi.mock('@/lib/supabase', () => ({ supabase: { auth: { onAuthStateChange: () => {} } }, configurationProblem: null }))

describe('timezones', () => {
  it('converts a chosen wall time to UTC', () => {
    expect(zonedToUtc('2026-07-01T02:00', 'Asia/Ho_Chi_Minh')).toBe('2026-06-30T19:00:00.000Z')
    expect(zonedToUtc('2026-01-15T09:30', 'America/New_York')).toBe('2026-01-15T14:30:00.000Z')
    expect(zonedToUtc('2026-07-15T09:30', 'America/New_York')).toBe('2026-07-15T13:30:00.000Z')
    expect(zonedToUtc('2026-01-15T00:15', 'Asia/Kathmandu')).toBe('2026-01-14T18:30:00.000Z')
  })
  it('handles the days on which clocks change', () => {
    expect(zonedToUtc('2026-03-29T01:59', 'Europe/Berlin')).toBe('2026-03-29T00:59:00.000Z')
    expect(zonedToUtc('2026-03-29T03:00', 'Europe/Berlin')).toBe('2026-03-29T01:00:00.000Z')
    expect(zonedToUtc('2026-10-25T04:00', 'Europe/Berlin')).toBe('2026-10-25T03:00:00.000Z')
    // 02:30 does not exist that night. Any result within the skipped hour's edges is acceptable, never another day.
    const skipped = zonedToUtc('2026-03-29T02:30', 'Europe/Berlin')
    expect(['2026-03-29T00:30:00.000Z', '2026-03-29T01:30:00.000Z']).toContain(skipped)
  })
  it('round-trips every hour of a year', () => {
    for (const zone of ['Europe/Berlin', 'America/New_York', 'Australia/Lord_Howe', 'UTC']) {
      let mismatches = 0
      for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += 3600_000) {
        const local = utcToZoned(t, zone)
        if (utcToZoned(zonedToUtc(local, zone), zone) !== local) mismatches++
      }
      expect(mismatches, zone).toBe(0)
    }
  })
  it('shows log times in the chosen timezone', () => {
    expect(localizeLogLine('11:25:57 Looking', '2026-12-27T11:26:10Z', 'Europe/Berlin')).toBe('12:25:57 Looking')
    // Uploaded after a night without a connection, across midnight and the clock change.
    expect(localizeLogLine('23:30:00 Working', '2026-03-29T06:00:00Z', 'Europe/Berlin')).toBe('00:30:00 Working')
    expect(localizeLogLine('01:30:00 Working', '2026-03-29T06:00:00Z', 'Europe/Berlin')).toBe('03:30:00 Working')
    expect(localizeLogLine('  continued line', '2026-03-29T06:00:00Z', 'Europe/Berlin')).toBe('  continued line')
  })
  it('names days in the chosen timezone, not in the browser’s', () => {
    const now = new Date('2026-06-30T20:00:00Z') // already 1 July in Vietnam
    expect(formatDateTime('2026-06-30T17:30:00Z', 'Asia/Ho_Chi_Minh', now)).toMatch(/^Today/)
    expect(formatDateTime('2026-06-30T17:30:00Z', 'UTC', now)).toMatch(/^Today/)
    expect(formatDateTime('2026-07-01T19:00:00Z', 'Asia/Ho_Chi_Minh', now)).toMatch(/^Tomorrow/)
    expect(formatDateTime(null, 'UTC')).toBe('–')
  })
})

describe('Markdown import and export', () => {
  it('keeps every field in a round trip', () => {
    const task = { title: 'Fix "quoted" \\ titles: part 2', prompt: '# Goal\n\nDo it.\n\n---\n\nThen stop.', category: 'Bugs', tags: ['ui', 'touch input'], model: 'opus', effort: 'high', permission_profile: 'automatic' }
    expect(parseMarkdownFile('x.md', toMarkdown(task))).toEqual([task])
  })
  it('uses the first heading or the file name as title', () => {
    expect(parseMarkdownFile('01-intro.md', '# Add menus\n\nText')[0].title).toBe('Add menus')
    expect(parseMarkdownFile('01-intro.md', 'Text only')[0].title).toBe('01-intro')
  })
  it('does not mistake a horizontal rule for front matter', () => {
    const text = '---\nThis is prose, not settings.\n---\n\nMore'
    expect(parseMarkdownFile('a.md', text)[0].prompt).toBe(text)
  })
  it('splits one file into ordered tasks', () => {
    const file = '<!-- task: First -->\nOne\n<!-- task: Second -->\r\nTwo\n<!-- task -->\n# Third\nThree\n'
    expect(parseMarkdownFile('batch.md', file).map((t) => t.title)).toEqual(['First', 'Second', 'Third'])
  })
  it('keeps the text above the first task line as a task of its own', () => {
    const guide = readFileSync(path.resolve(import.meta.dirname, '../../../../docs/USER_GUIDE.md'), 'utf8')
    expect(parseMarkdownFile('batch.md', /^```markdown\n([\s\S]*?)^```$/m.exec(guide)![1])).toEqual([
      { title: 'Add touch controls', tags: ['input', 'mobile'], model: 'opus', prompt: 'Add touch controls to {{project_name}} ...' },
      { title: 'Write release notes', prompt: 'Write release notes ...' },
    ])
    expect(parseMarkdownFile('batch.md', 'Zero\n<!-- task: First -->\nOne').map((t) => t.title)).toEqual(['batch', 'First'])
    // Settings or blank lines alone are not a prompt.
    for (const above of ['\n \n', '---\ntags: a\n---\n\n']) {
      expect(parseMarkdownFile('batch.md', `${above}<!-- task: First -->\nOne`).map((t) => t.title)).toEqual(['First'])
    }
  })
  it('orders files naturally and ignores empty ones', () => {
    const files = ['10-c.md', '2-b.md', '1-a.md'].map((name) => ({ name, text: name }))
    expect(parseMarkdownFiles([...files, { name: '3-empty.md', text: ' \n' }]).map((t) => t.prompt)).toEqual(['1-a.md', '2-b.md', '10-c.md'])
  })
  it('imports the sample queue from the documentation', () => {
    const folder = path.resolve(import.meta.dirname, '../../../../examples/sample-queue')
    const tasks = parseMarkdownFiles(readdirSync(folder).map((name) => ({ name, text: readFileSync(path.join(folder, name), 'utf8') })))
    expect(tasks.map((t) => t.title)).toEqual(['Create the game skeleton', 'Add player movement and scoring', 'Test and polish'])
    expect(tasks.every((t) => t.tags?.[0] === 'sample' && !t.prompt.includes('---'))).toBe(true)
  })
  it('imports the template and the example for other projects', () => {
    const guide = readFileSync(path.resolve(import.meta.dirname, '../../../../docs/PROMPT_TEMPLATE.md'), 'utf8')
    const tasks = [...guide.matchAll(/^````markdown\n([\s\S]*?)^````$/gm)].flatMap((block) => parseMarkdownFile('x.md', block[1]))
    expect(tasks.map((t) => t.title)).toEqual(['<Verb and object, for example: Add touch controls>', 'Remember the volume between visits'])
    for (const task of tasks) {
      expect(task).toMatchObject({ permission_profile: 'automatic', effort: 'high' })
      expect(task.tags).toHaveLength(2)
      expect(task.prompt.startsWith('## Goal')).toBe(true)
    }
    expect(tasks[1].prompt).not.toMatch(/<[^>]+>/)
  })
  it('creates safe file names', () => {
    expect(fileName('../../etc/passwd: Größe!')).toBe('etc-passwd-größe.md')
    expect(fileName('***')).toBe('prompt.md')
  })
})

describe('local drafts', () => {
  beforeEach(() => localStorage.clear())
  it('keeps users apart and clears only drafts', () => {
    localStorage.setItem('other', '1')
    saveDraft('user-a', 'new', { title: 'A' }, null)
    expect(loadDraft('user-b', 'new')).toBeNull()
    expect(loadDraft<{ title: string }>('user-a', 'new')?.values.title).toBe('A')
    clearAllDrafts()
    expect(countDrafts()).toBe(0)
    expect(localStorage.getItem('other')).toBe('1')
  })
  it('forgets answers to questions that no longer wait, and nothing else', () => {
    for (const id of ['new', answerDraft('open'), answerDraft('gone')]) saveDraft('user-a', id, id, null)
    saveDraft('user-b', answerDraft('gone'), 'b', null)
    pruneAnswerDrafts('user-a', ['open', 'other'])
    expect(loadDraft('user-a', answerDraft('gone'))).toBeNull()
    expect(countDrafts()).toBe(3)
  })
  it('survives damaged or full storage', () => {
    localStorage.setItem('scheduler:draft:u:new', '{broken')
    expect(loadDraft('u', 'new')).toBeNull()
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    expect(saveDraft('u', 'new', {}, null)).toBe(false)
    full.mockRestore()
  })
})

describe('polling', () => {
  it('uses settings, never goes below two seconds and backs off', () => {
    expect(pollingInterval('task', undefined, 0)).toBe(POLLING_DEFAULTS.task * 1000)
    expect(pollingInterval('task', { task: 0.1 }, 0)).toBe(2000)
    expect(pollingInterval('task', { task: 10 }, 2)).toBe(40_000)
    expect(pollingInterval('task', { task: 10 }, 50)).toBe(300_000)
    expect(pollingInterval('task', { task: 600 }, 3)).toBe(600_000)
  })
})

describe('task state', () => {
  it('warns before a retry that leaves questions unanswered', () => {
    const tasks = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    expect(retryWarning(tasks)).toBeUndefined() // nothing loaded yet
    queryClient.setQueryData(['questions', 'open'], [{ task_id: 'b' }, { task_id: 'b' }, { task_id: 'z' }])
    expect(retryWarning([{ id: 'a' }])).toBeUndefined()
    expect(retryWarning([{ id: 'b' }])?.description).toMatch(/^Claude has asked you something\. /)
    expect(retryWarning(tasks)?.description).toMatch(/ in 1 of these 3 tasks\. /)
    queryClient.clear()
  })
  it('offers only actions that make sense', () => {
    const allowed = (status: TaskStatus) => Object.entries(can).filter(([, test]) => test(status)).map(([name]) => name).sort()
    expect(allowed('running')).toEqual(['cancel'])
    expect(allowed('completed')).toEqual([])
    expect(allowed('interrupted')).toEqual(['edit', 'retry', 'skip'])
    expect(allowed('queued')).toEqual(['cancel', 'draft', 'edit', 'run', 'schedule', 'skip'])
    expect(allowed('scheduled')).toContain('queue')
    expect(can.queue('queued', true)).toBe(true) // takes back "Run now"
    expect(can.queue('retry_wait', true)).toBe(false) // the database refuses it
    expect(can.ignoreLimit('retry_wait', 'rate_limited')).toBe(true)
    expect(can.ignoreLimit('retry_wait', 'transient', true)).toBe(false)
    expect([can.ignoreLimit('queued', null, true), can.ignoreLimit('queued', null)]).toEqual([true, false])
  })
  it('explains waiting in words', () => {
    expect(describeWait({ code: 'earlier_task', title: 'Menus', status: 'failed' }, 'UTC')).toBe('Waiting for “Menus” (Failed)')
    expect(describeWait({ code: 'queue_not_active', status: 'paused', reason: 'usage_limit' }, 'UTC')).toBe('The queue is paused: Claude usage limit reached')
    expect(describeWait({ code: 'project_busy', task_id: '1', title: 'Levels' }, 'UTC')).toBe('Waiting for “Levels”, which is running in the same project folder')
    expect(describeWait({ code: 'something_new' }, 'UTC')).toBe('Something new')
  })
  it('derives online state from the heartbeat', () => {
    const now = Date.parse('2026-01-01T12:00:00Z')
    expect(isOnline('2026-01-01T11:58:00Z', now)).toBe(true)
    expect(isOnline('2026-01-01T11:55:00Z', now)).toBe(false)
    expect(isOnline(null, now)).toBe(false)
    expect(formatDuration(3_725_000)).toBe('1h 2m')
  })
})

describe('order and settings of tasks', () => {
  it('puts running tasks first, then those that need attention, and keeps the order of the rest', () => {
    const tasks = (['queued', 'failed', 'completed', 'running', 'draft', 'interrupted', 'running'] as TaskStatus[]).map((status, id) => ({ id, status }))
    expect(urgentFirst(tasks).map((t) => t.id)).toEqual([3, 6, 1, 5, 0, 2, 4])
  })
  it('has a place for every status', () => {
    expect([...URGENT, ...WAITING, ...FINISHED, 'draft'].sort()).toEqual([...TASK_STATUSES].sort())
    expect(ATTENTION.every((s) => URGENT.includes(s))).toBe(true)
  })
  it('accepts and suggests exactly what the database accepts', () => {
    const schema = readFileSync(path.resolve(import.meta.dirname, '../../../../supabase/migrations/20260101000001_schema.sql'), 'utf8')
    const table = schema.slice(schema.indexOf('create table public.tasks'))
    expect(/model ~ '(.+?)'/.exec(table)![1]).toBe(MODEL_NAME.source.replaceAll('\\/', '/'))
    expect(/effort in \((.+?)\)/.exec(table)![1]).toBe(EFFORTS.map((e) => `'${e}'`).join(', '))
    expect(MODELS.filter(([name]) => !MODEL_NAME.test(name))).toEqual([])
  })
})
