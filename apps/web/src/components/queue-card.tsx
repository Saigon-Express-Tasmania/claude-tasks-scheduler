import { Link } from 'react-router'
import { PAUSE_REASONS, formatDateTime } from '@/lib/format'
import { useTimezone } from '@/lib/query'
import type { QueueOverview } from '@/lib/types'
import { QueueBadge, QueueTrack } from './status'

export function QueueCard({ queue }: { queue: Pick<QueueOverview, 'id' | 'name' | 'status' | 'pause_reason' | 'resume_at' | 'scheduled_at' | 'project_name' | 'total' | 'drafts' | 'pending' | 'running' | 'completed' | 'failed' | 'closed'> }) {
  const zone = useTimezone()
  const note = queue.pause_reason && ['paused', 'stopped'].includes(queue.status)
    ? `${PAUSE_REASONS[queue.pause_reason]}${queue.resume_at ? ` until ${formatDateTime(queue.resume_at, zone)}` : ''}`
    : queue.scheduled_at && Date.parse(queue.scheduled_at) > Date.now() ? `Starts ${formatDateTime(queue.scheduled_at, zone)}` : queue.project_name
  return (
    <Link to={`/queues/${queue.id}`} className="grid gap-2.5 rounded-lg border bg-card p-3.5 transition-colors hover:border-muted-foreground/50">
      <span className="flex items-center justify-between gap-3"><span className="truncate font-medium">{queue.name}</span><QueueBadge queue={queue} /></span>
      <QueueTrack queue={queue} />
      <span className="flex justify-between gap-3 text-xs text-muted-foreground"><span className="truncate">{note}</span><span className="shrink-0 tabular">{queue.completed}/{queue.total}</span></span>
    </Link>
  )
}
