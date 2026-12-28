import type { FailureClass, WaitReason } from './types'

/** Milliseconds without a heartbeat after which a machine counts as offline. */
export const OFFLINE_AFTER = 3 * 60_000

export const isOnline = (lastHeartbeat: string | null, now = Date.now()) =>
  lastHeartbeat !== null && now - Date.parse(lastHeartbeat) < OFFLINE_AFTER

/** Without a heartbeat the worker was stopped, or it never ran. */
export const lastContact = (lastHeartbeat: string | null, now = Date.now()) =>
  lastHeartbeat ? `Last heartbeat ${formatAgo(lastHeartbeat, now)}` : 'The worker is not running'

export const formatTime = (value: string, timeZone: string) =>
  new Intl.DateTimeFormat(undefined, { timeZone, hour: '2-digit', minute: '2-digit' }).format(new Date(value))

export function formatDateTime(value: string | null | undefined, timeZone: string, now = new Date()): string {
  if (!value) return '–'
  const date = new Date(value)
  const day = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(d)
  const time = formatTime(value, timeZone)
  const offset = (days: number) => day(new Date(now.getTime() + days * 86_400_000))
  if (day(date) === offset(0)) return `Today ${time}`
  if (day(date) === offset(1)) return `Tomorrow ${time}`
  if (day(date) === offset(-1)) return `Yesterday ${time}`
  const sameYear = day(date).slice(0, 4) === offset(0).slice(0, 4)
  const label = new Intl.DateTimeFormat(undefined, { timeZone, day: 'numeric', month: 'short', year: sameYear ? undefined : 'numeric' }).format(date)
  return `${label}, ${time}`
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || ms < 0) return '–'
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export function formatAgo(value: string | number | null | undefined, now = Date.now()): string {
  if (!value) return 'never'
  const seconds = Math.max(0, Math.round((now - (typeof value === 'number' ? value : Date.parse(value))) / 1000))
  if (seconds < 5) return 'just now'
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`
  return `${Math.floor(seconds / 86_400)}d ago`
}

const wallClocks = new Map<string, Intl.DateTimeFormat>() // creating one is slow
function wallClock(timeZone: string): Intl.DateTimeFormat {
  let clock = wallClocks.get(timeZone)
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    })
    wallClocks.set(timeZone, clock)
  }
  return clock
}

function zoneOffset(utc: number, timeZone: string): number {
  const parts = Object.fromEntries(wallClock(timeZone).formatToParts(new Date(utc)).map((p) => [p.type, Number(p.value)]))
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - utc
}

/** "2026-03-29T02:30" as typed in the chosen timezone, to a UTC ISO string. */
export function zonedToUtc(local: string, timeZone: string): string {
  const wall = Date.parse(`${local.length === 16 ? `${local}:00` : local}Z`)
  // The offset can differ between the guess and the result around a clock change.
  const guess = wall - zoneOffset(wall, timeZone)
  return new Date(wall - zoneOffset(guess, timeZone)).toISOString()
}

/** The inverse, for a datetime-local input. */
export function utcToZoned(value: string | number, timeZone: string): string {
  const utc = Math.floor((typeof value === 'number' ? value : Date.parse(value)) / 1000) * 1000
  return new Date(utc + zoneOffset(utc, timeZone)).toISOString().slice(0, 16)
}

export const parseTags = (text: string) => text.split(',').map((tag) => tag.trim()).filter(Boolean)

export const humanize = (value: string) => {
  const text = value.replaceAll('_', ' ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** The worker writes "HH:MM:SS text" in UTC. Shows it in the chosen timezone, using the upload time to find the day. */
export function localizeLogLine(line: string, uploadedAt: string, timeZone: string): string {
  const match = /^(\d\d):(\d\d):(\d\d)(?= )/.exec(line)
  if (!match) return line
  const limit = Date.parse(uploadedAt) + 5 * 60_000 // clocks differ a little
  let at = Math.floor(limit / 86_400_000) * 86_400_000 + (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])) * 1000
  if (at > limit) at -= 86_400_000
  return new Date(at + zoneOffset(at, timeZone)).toISOString().slice(11, 19) + line.slice(8)
}

export const FAILURE_LABELS: Record<FailureClass, string> = {
  transient: 'Temporary problem', rate_limited: 'Claude usage limit', authentication_required: 'Claude Code needs a new login',
  permission_required: 'Needs your permission or answer', validation_failed: 'Tests failed', permanent: 'Task failed', interrupted: 'Interrupted',
}

export const PAUSE_REASONS: Record<string, string> = {
  manual: 'Paused by you', task_failed: 'Stopped after a failed task', review: 'Waiting for your review',
  recovery: 'A task was interrupted and needs inspection', usage_limit: 'Claude usage limit reached',
  authentication_required: 'Claude Code needs a new login on the machine', permission_required: 'A task needs your permission or answer',
  task_cancelled: 'Paused because you cancelled a task',
}

const time = (value: string | undefined) => value?.slice(0, 5) ?? ''

export function describeWait(reason: WaitReason, timeZone: string): string {
  const until = reason.until ? formatDateTime(reason.until, timeZone) : ''
  switch (reason.code) {
    case 'project_archived': return 'The project is archived'
    case 'scheduled': return `Scheduled for ${until}`
    case 'retry_wait': return `Next attempt ${until}`
    case 'dependency': return `Depends on “${reason.title}” (${humanize(reason.status ?? '')})`
    case 'queue_not_active':
      if (reason.status === 'draft') return 'The queue has not been started'
      return `The queue is ${reason.status}${reason.reason ? `: ${PAUSE_REASONS[reason.reason] ?? reason.reason}` : ''}${until ? `, resumes ${until}` : ''}`
    case 'queue_scheduled': return `The queue starts ${until}`
    case 'queue_window': return `Outside the queue's window (${time(reason.start)}–${time(reason.end)})`
    case 'earlier_task': return `Waiting for “${reason.title}” (${humanize(reason.status ?? '')})`
    case 'queue_busy': return 'Another task of this queue is running'
    case 'project_busy': return reason.title ? `Waiting for “${reason.title}”, which is running in the same project folder` : 'Another task of this project is running'
    case 'quiet_hours': return `Quiet hours (${time(reason.start)}–${time(reason.end)})`
    case 'worker_not_active': return `${reason.title} is ${reason.status}${reason.reason && reason.reason !== 'manual' ? `: ${PAUSE_REASONS[reason.reason] ?? reason.reason}` : ''}`
    case 'usage_limited': return `Claude usage limit until ${until}`
    case 'worker_busy': return `${reason.title} is already running as many tasks as you allow`
    case 'worker_offline': return reason.since ? `${reason.title} is offline (last seen ${formatAgo(reason.since)})` : `The worker on ${reason.title} is not running`
    default: return humanize(reason.code)
  }
}
