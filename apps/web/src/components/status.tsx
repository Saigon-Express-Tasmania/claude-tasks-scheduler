import { Ban, Check, CircleDashed, CirclePause, Clock, type LucideIcon, Lock, Play, RotateCw, SkipForward, TriangleAlert, X } from 'lucide-react'
import { isOnline } from '@/lib/format'
import type { QueueOverview, QueueStatus, TaskStatus, WorkerStatus } from '@/lib/types'
import { cn } from '@/lib/utils'

type Tone = 'running' | 'good' | 'bad' | 'waiting' | 'hold' | 'idle'
const TEXT: Record<Tone, string> = {
  running: 'text-running', good: 'text-good', bad: 'text-bad', waiting: 'text-waiting', hold: 'text-hold', idle: 'text-idle',
}

export const TASK_STATUS: Record<TaskStatus, { label: string; tone: Tone; icon: LucideIcon }> = {
  draft: { label: 'Draft', tone: 'idle', icon: CircleDashed },
  scheduled: { label: 'Scheduled', tone: 'waiting', icon: Clock },
  queued: { label: 'Queued', tone: 'waiting', icon: Clock },
  running: { label: 'Running', tone: 'running', icon: Play },
  retry_wait: { label: 'Waiting to retry', tone: 'waiting', icon: RotateCw },
  blocked: { label: 'Blocked', tone: 'hold', icon: Lock },
  completed: { label: 'Completed', tone: 'good', icon: Check },
  failed: { label: 'Failed', tone: 'bad', icon: X },
  cancelled: { label: 'Cancelled', tone: 'idle', icon: Ban },
  interrupted: { label: 'Interrupted', tone: 'hold', icon: TriangleAlert },
  skipped: { label: 'Skipped', tone: 'idle', icon: SkipForward },
}

function Badge({ label, tone, icon: Icon, className }: { label: string; tone: Tone; icon: LucideIcon; className?: string }) {
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1 text-xs font-medium whitespace-nowrap', TEXT[tone], className)}>
      <Icon className={cn('size-3.5', tone === 'running' && 'animate-pulse')} aria-hidden />{label}
    </span>
  )
}

export const TaskBadge = ({ status, cancelling, className }: { status: TaskStatus; cancelling?: boolean; className?: string }) =>
  <Badge {...TASK_STATUS[status]} {...(cancelling && status === 'running' ? { label: 'Cancelling', tone: 'waiting' as const } : {})} className={className} />

export function queueState(queue: { status: QueueStatus; scheduled_at: string | null; running: number; pending: number }): { label: string; tone: Tone; icon: LucideIcon } {
  switch (queue.status) {
    case 'draft': return { label: 'Not started', tone: 'idle', icon: CircleDashed }
    case 'active':
      if (queue.running) return { label: 'Running', tone: 'running', icon: Play }
      if (queue.scheduled_at && Date.parse(queue.scheduled_at) > Date.now()) return { label: 'Scheduled', tone: 'waiting', icon: Clock }
      return { label: queue.pending ? 'Waiting' : 'Active', tone: 'waiting', icon: Clock }
    case 'paused': return { label: 'Paused', tone: 'hold', icon: CirclePause }
    case 'stopped': return { label: 'Stopped', tone: 'bad', icon: X }
    case 'completed': return { label: 'Completed', tone: 'good', icon: Check }
    case 'archived': return { label: 'Archived', tone: 'idle', icon: Ban }
  }
}
export const QueueBadge = ({ queue }: { queue: Parameters<typeof queueState>[0] }) => <Badge {...queueState(queue)} />

export function WorkerBadge({ worker, now }: { worker: { status: WorkerStatus; last_heartbeat_at: string | null }; now?: number }) {
  if (worker.status === 'revoked') return <Badge label="Revoked" tone="idle" icon={Ban} />
  if (!isOnline(worker.last_heartbeat_at, now)) return <Badge label="Offline" tone="bad" icon={X} />
  if (worker.status === 'paused') return <Badge label="Paused" tone="hold" icon={CirclePause} />
  if (worker.status === 'disabled') return <Badge label="Disabled" tone="idle" icon={Ban} />
  return <Badge label="Online" tone="good" icon={Check} />
}

const SEGMENTS = [['completed', 'bg-good'], ['closed', 'bg-idle/60'], ['failed', 'bg-bad'], ['running', 'bg-running animate-pulse'],
  ['pending', 'bg-waiting/45'], ['drafts', 'bg-border']] as const

/** One segment per task in run order, so progress and trouble are visible at a glance. */
export function QueueTrack({ queue }: { queue: Pick<QueueOverview, 'total' | 'drafts' | 'pending' | 'running' | 'completed' | 'failed' | 'closed'> }) {
  const label = `${queue.completed} of ${queue.total} completed${queue.failed ? `, ${queue.failed} need attention` : ''}`
  return (
    <div role="img" aria-label={label} className="flex h-1.5 w-full gap-0.5">
      {queue.total === 0 && <span className="flex-1 rounded-full bg-border" />}
      {SEGMENTS.flatMap(([key, color]) => queue.total <= 40
        ? Array.from({ length: queue[key] }, (_, i) => <span key={`${key}${i}`} className={cn('flex-1 rounded-full', color)} />)
        : queue[key] ? [<span key={key} style={{ flexGrow: queue[key] }} className={cn('basis-0 rounded-full', color)} />] : [])}
    </div>
  )
}
