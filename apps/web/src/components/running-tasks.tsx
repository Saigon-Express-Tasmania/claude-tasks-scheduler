import { Link } from 'react-router'
import { formatDuration } from '@/lib/format'
import type { Overview } from '@/lib/types'
import { SelectBox, type Selection } from './selection'
import { Card } from './common'
import { TaskBadge } from './status'

export type RunningTask = Overview['running'][number] & { status: 'running' }
/** The overview returns only running tasks, so it leaves their status out. */
export const withStatus = (tasks: Overview['running']): RunningTask[] => tasks.map((task) => ({ ...task, status: 'running' }))

export const RunningTasks = ({ tasks, now, selection }: { tasks: RunningTask[]; now: number; selection: Selection<RunningTask> }) => tasks.length ? (
  <Card><ul>{tasks.map((task) => (
    <li key={task.id} className="flex items-center border-b pl-1.5 last:border-b-0 hover:bg-raised">
      <SelectBox selection={selection} item={task} />
      <Link to={`/tasks/${task.id}`} className="grid min-w-0 flex-1 gap-1 py-3 pr-4 pl-1.5">
        <span className="flex items-center gap-3"><span className="truncate font-medium">{task.title}</span><TaskBadge status="running" cancelling={Boolean(task.cancel_requested_at)} className="ml-auto" /><span className="shrink-0 text-xs tabular">{formatDuration(now - Date.parse(task.started_at))}</span></span>
        <span className="truncate text-xs text-muted-foreground">{[task.project_name, task.queue_name, task.worker_name].filter(Boolean).join(' · ')}</span>
        {task.progress && <span className="truncate font-mono text-xs text-muted-foreground"><span className="text-running">▸</span> {task.progress}</span>}
      </Link>
    </li>
  ))}</ul></Card>
) : <p className="text-muted-foreground">Nothing is running.</p>
