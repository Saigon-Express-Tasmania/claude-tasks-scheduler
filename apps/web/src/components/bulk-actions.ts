import { Archive, ArchiveRestore, Ban, CalendarClock, Copy, ListPlus, Pause, Play, Repeat, RotateCcw, RotateCw, SkipForward, Trash2, Undo2, Zap } from 'lucide-react'
import { deleteRow, rpc, updateRow } from '@/lib/query'
import { FINISHED, WAITING } from '@/lib/task-groups'
import type { Project, QueueOverview, TaskSummary, Template, Worker } from '@/lib/types'
import type { BulkAction } from './selection'
import { can, retryWarning } from './task-actions'

export type TaskItem = Pick<TaskSummary, 'id' | 'title' | 'status'> & Partial<Pick<TaskSummary, 'position' | 'cancel_requested_at' | 'failure_class'>>
export type QueueItem = Pick<QueueOverview, 'id' | 'name' | 'status' | 'scheduled_at' | 'total' | 'drafts' | 'pending' | 'running'>

export const ARCHIVE_NOTE = 'Archived tasks disappear from every list, count and history, and the dashboard cannot bring them back. Their records stay in the database.'
export const archiveTasks = (ids: string[]) => rpc<number>('archive_tasks', { p_task_ids: ids })

// Waiting tasks first. Skipping the failed task lets its queue continue, and
// then the next one could start before its own turn to be skipped came.
const rank = (t: TaskItem) => (WAITING.includes(t.status) || t.status === 'draft' ? 0 : t.status === 'running' ? 1 : 2) * 1e10 + (t.position ?? 0)

const tasks = (action: Omit<BulkAction<TaskItem>, 'noun' | 'rank'>): BulkAction<TaskItem> => ({ noun: 'task', rank, ...action })
export const TASK_ACTIONS: BulkAction<TaskItem>[] = [
  tasks({ label: 'Archive', icon: Archive, primary: true, can: (t) => FINISHED.includes(t.status), batch: (items) => archiveTasks(items.map((t) => t.id)),
    done: (n) => `Archived ${n}`, ask: (n) => ({ title: `Archive ${n}?`, description: ARCHIVE_NOTE }) }),
  tasks({ label: 'Run now', icon: Play, can: (t) => can.run(t.status), run: (t) => rpc('run_task_now', { p_task_id: t.id }),
    done: (n) => `Queued ${n} to run now. The machine starts them as soon as their project is free.`,
    ask: (n) => ({ title: `Run ${n} now?`, description: 'This ignores the order and schedule of queues, and quiet hours. Explicit dependencies still apply, and each project runs one task at a time.' }) }),
  tasks({ label: 'Ignore limit and retry', icon: Zap, can: (t) => can.ignoreLimit(t.status, t.failure_class), run: (t) => rpc('ignore_usage_limit', { p_task_id: t.id }),
    done: (n) => `Queued ${n} without waiting for the limit. If it still applies, they wait again.` }),
  tasks({ label: 'Queue', icon: ListPlus, can: (t) => t.status === 'draft', run: (t) => rpc('queue_task', { p_task_id: t.id, p_scheduled_at: null }),
    done: (n) => `Queued ${n}. In a queue they wait for their turn, and until the queue is started.` }),
  tasks({ label: 'Schedule', icon: CalendarClock, schedule: true, can: (t) => can.schedule(t.status), run: (t, at) => rpc('queue_task', { p_task_id: t.id, p_scheduled_at: at }), done: (n) => `Scheduled ${n}` }),
  tasks({ label: 'Retry', icon: RotateCw, can: (t) => can.retry(t.status), run: (t) => rpc('retry_task', { p_task_id: t.id, p_fresh: false }), done: (n) => `Queued ${n} for another attempt`,
    ask: (_, items) => retryWarning(items) }),
  tasks({ label: 'Retry in a new session', icon: RotateCcw, can: (t) => can.retry(t.status), run: (t) => rpc('retry_task', { p_task_id: t.id, p_fresh: true }), done: (n) => `Queued ${n} for another attempt`,
    ask: (_, items) => retryWarning(items) }),
  tasks({ label: 'Skip', icon: SkipForward, can: (t) => can.skip(t.status), run: (t) => rpc('skip_task', { p_task_id: t.id }), done: (n) => `Skipped ${n}`,
    ask: (n) => ({ title: `Skip ${n}?`, description: 'Later tasks continue as if these had been completed.' }) }),
  tasks({ label: 'Back to draft', icon: Undo2, can: (t) => can.draft(t.status), run: (t) => rpc('unqueue_task', { p_task_id: t.id }), done: (n) => `Moved ${n} back to drafts` }),
  tasks({ label: 'Duplicate', icon: Copy, can: () => true, run: (t) => rpc('duplicate_task', { p_task_id: t.id }), done: (n) => `Duplicated ${n} as drafts` }),
  tasks({ label: 'Cancel', icon: Ban, destructive: true, can: (t) => WAITING.includes(t.status), run: (t) => rpc('cancel_task', { p_task_id: t.id }), done: (n) => `Cancelled ${n}`,
    ask: (n) => ({ title: `Cancel ${n}?`, description: 'You can queue cancelled tasks again. One that has started in the meantime is stopped.' }) }),
  tasks({ label: 'Stop', icon: Ban, destructive: true, can: (t) => t.status === 'running' && !t.cancel_requested_at, run: (t) => rpc('cancel_task', { p_task_id: t.id }),
    done: (n) => `Asked to stop ${n}. The machine picks it up within seconds if it is online.`,
    ask: (n) => ({ title: `Stop ${n}?`, description: 'Claude Code is stopped on the machine. Files it already changed stay as they are, and the queues pause.' }) }),
  tasks({ label: 'Delete drafts', icon: Trash2, destructive: true, can: (t) => t.status === 'draft', run: (t) => deleteRow('tasks', t.id), done: (n) => `Deleted ${n}`,
    ask: (n) => ({ title: `Delete ${n}?`, description: 'The prompts are deleted permanently.' }) }),
]

const queues = (action: Omit<BulkAction<QueueItem>, 'noun'>): BulkAction<QueueItem> => ({ noun: 'queue', ...action })
const startable = (q: QueueItem) => (['draft', 'completed'].includes(q.status) && q.drafts + q.pending > 0) || (q.status === 'active' && q.drafts > 0)
const later = (at: string | null) => at && Date.parse(at) > Date.now() ? at : null
export const QUEUE_ACTIONS: BulkAction<QueueItem>[] = [
  // Like the button on the queue's page, this keeps an earliest start.
  queues({ label: 'Start', icon: Play, can: startable, run: (q) => rpc('start_queue', { p_queue_id: q.id, p_scheduled_at: later(q.scheduled_at) }), done: (n) => `Started ${n}. An earliest start still applies.` }),
  queues({ label: 'Schedule', icon: CalendarClock, schedule: true, can: (q) => startable(q) || (q.status === 'active' && later(q.scheduled_at) !== null),
    run: (q, at) => rpc('start_queue', { p_queue_id: q.id, p_scheduled_at: at }), done: (n) => `Scheduled ${n}` }),
  queues({ label: 'Pause', icon: Pause, can: (q) => q.status === 'active', run: (q) => rpc('pause_queue', { p_queue_id: q.id }), done: (n) => `Paused ${n}. Running tasks finish; nothing new starts.` }),
  queues({ label: 'Resume', icon: Play, can: (q) => q.status === 'paused' || q.status === 'stopped', run: (q) => rpc('resume_queue', { p_queue_id: q.id }), done: (n) => `Resumed ${n}. A failed task still holds its queue until you retry or skip it.` }),
  queues({ label: 'Cancel waiting tasks', icon: Ban, destructive: true, can: (q) => q.pending > 0 && q.status !== 'archived', run: (q) => rpc('cancel_queue_pending', { p_queue_id: q.id }), done: (n) => `Cancelled the waiting tasks of ${n}`,
    ask: (n) => ({ title: `Cancel all waiting tasks of ${n}?`, description: 'Running tasks continue. You can queue cancelled tasks again.' }) }),
  queues({ label: 'Archive', icon: Archive, can: (q) => q.status !== 'archived' && !q.running, run: (q) => rpc('archive_queue', { p_queue_id: q.id, p_archived: true }), done: (n) => `Archived ${n}`,
    ask: (n) => ({ title: `Archive ${n}?`, description: 'Their waiting tasks do not run. You can restore queues under Archived.' }) }),
  queues({ label: 'Restore', icon: ArchiveRestore, can: (q) => q.status === 'archived', run: (q) => rpc('archive_queue', { p_queue_id: q.id, p_archived: false }), done: (n) => `Restored ${n}, paused` }),
  queues({ label: 'Delete', icon: Trash2, destructive: true, can: (q) => q.total === 0, run: (q) => deleteRow('queues', q.id), done: (n) => `Deleted ${n}`,
    ask: (n) => ({ title: `Delete ${n}?`, description: 'Only queues without tasks can be deleted.' }) }),
]

const projects = (action: Omit<BulkAction<Project>, 'noun'>): BulkAction<Project> => ({ noun: 'project', ...action })
export const PROJECT_ACTIONS: BulkAction<Project>[] = [
  projects({ label: 'Archive', icon: Archive, can: (p) => p.status === 'active', run: (p) => updateRow('projects', p.id, { status: 'archived' }), done: (n) => `Archived ${n}`,
    ask: (n) => ({ title: `Archive ${n}?`, description: 'Their waiting tasks do not start until you restore the project.' }) }),
  projects({ label: 'Restore', icon: ArchiveRestore, can: (p) => p.status === 'archived', run: (p) => updateRow('projects', p.id, { status: 'active' }), done: (n) => `Restored ${n}` }),
  projects({ label: 'Delete', icon: Trash2, destructive: true, can: () => true, run: (p) => deleteRow('projects', p.id), done: (n) => `Deleted ${n}`,
    ask: (n) => ({ title: `Delete ${n}?`, description: 'Only possible for projects without tasks or queues. Files on the machine are not touched.' }) }),
]

const templates = (action: Omit<BulkAction<Template>, 'noun'>): BulkAction<Template> => ({ noun: 'template', ...action })
export const TEMPLATE_ACTIONS: BulkAction<Template>[] = [
  templates({ label: 'Turn schedule on', icon: Repeat, can: (t) => !t.recurrence_enabled && t.recurrence_kind !== null && t.project_id !== null, run: (t) => updateRow('prompt_templates', t.id, { recurrence_enabled: true }), done: (n) => `Turned the schedule on for ${n}` }),
  templates({ label: 'Turn schedule off', icon: Pause, can: (t) => t.recurrence_enabled, run: (t) => updateRow('prompt_templates', t.id, { recurrence_enabled: false }), done: (n) => `Turned the schedule off for ${n}` }),
  templates({ label: 'Delete', icon: Trash2, destructive: true, can: () => true, run: (t) => deleteRow('prompt_templates', t.id), done: (n) => `Deleted ${n}`,
    ask: (n) => ({ title: `Delete ${n}?`, description: 'Tasks created from them are kept.' }) }),
]

// Revoking access stays on the machine's own page: it cannot be undone.
const machine = (action: string) => (w: Worker) => rpc('set_worker_status', { p_worker_id: w.id, p_action: action })
const machines = (action: Omit<BulkAction<Worker>, 'noun'>): BulkAction<Worker> => ({ noun: 'machine', ...action })
const NOTICE = 'A machine that is online confirms at its next check, others when they reconnect.'
export const MACHINE_ACTIONS: BulkAction<Worker>[] = [
  machines({ label: 'Resume', icon: Play, can: (w) => !['active', 'revoked'].includes(w.status), run: machine('resume'), done: (n) => `Saved for ${n}. ${NOTICE}` }),
  machines({ label: 'Pause', icon: Pause, can: (w) => w.status === 'active', run: machine('pause'), done: (n) => `Saved for ${n}. ${NOTICE}` }),
  machines({ label: 'Disable', icon: Ban, can: (w) => !['disabled', 'revoked'].includes(w.status), run: machine('disable'), done: (n) => `Saved for ${n}. ${NOTICE}`,
    ask: (n) => ({ title: `Disable ${n}?`, description: 'They start no more tasks until you resume them. Running tasks finish.' }) }),
]
