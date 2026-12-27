import { Link } from 'react-router'
import { formatDuration } from '@/lib/format'
import type { Overview } from '@/lib/types'
import { Card } from './common'
import { TaskBadge } from './status'

export const RunningTasks = ({ tasks, now }: { tasks: Overview['running']; now: number }) => tasks.length ? (
  <Card><ul>{tasks.map((task) => (
    <li key={task.id} className="border-b last:border-b-0">
      <Link to={`/tasks/${task.id}`} className="grid gap-1 px-4 py-3 hover:bg-raised">
        <span className="flex items-center gap-3"><span className="truncate font-medium">{task.title}</span><TaskBadge status="running" cancelling={Boolean(task.cancel_requested_at)} className="ml-auto" /><span className="shrink-0 text-xs tabular">{formatDuration(now - Date.parse(task.started_at))}</span></span>
        <span className="truncate text-xs text-muted-foreground">{[task.project_name, task.queue_name, task.worker_name].filter(Boolean).join(' · ')}</span>
        {task.progress && <span className="truncate font-mono text-xs text-muted-foreground"><span className="text-running">▸</span> {task.progress}</span>}
      </Link>
    </li>
  ))}</ul></Card>
) : <p className="text-muted-foreground">Nothing is running.</p>
