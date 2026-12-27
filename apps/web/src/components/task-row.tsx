import type { ComponentProps, ReactNode } from 'react'
import { Link } from 'react-router'
import { FAILURE_LABELS, formatDateTime, formatDuration } from '@/lib/format'
import { useProjects, useTimezone } from '@/lib/query'
import type { TaskSummary } from '@/lib/types'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'
import { TaskBadge } from './status'
import { TaskMenu } from './task-actions'

const Elapsed = ({ since }: { since: string }) => <>{formatDuration(useNow() - Date.parse(since))}</>

export function TaskMeta({ task }: { task: TaskSummary }) {
  const zone = useTimezone()
  if (task.status === 'running' && task.started_at) return <><Elapsed since={task.started_at} />{task.progress && ` · ${task.progress}`}</>
  if (task.status === 'retry_wait') return <>Next attempt {formatDateTime(task.next_attempt_at, zone)}</>
  if (task.status === 'scheduled') return <>Starts {formatDateTime(task.scheduled_at, zone)}</>
  if (task.failure_reason && ['failed', 'blocked', 'interrupted', 'skipped'].includes(task.status)) return <>{task.failure_reason}</>
  if (task.finished_at) return <>{formatDateTime(task.finished_at, zone)}</>
  return <>Created {formatDateTime(task.created_at, zone)}</>
}

export function TaskRow({ task, leading, showProject = true, className, ...props }: { task: TaskSummary; leading?: ReactNode; showProject?: boolean } & ComponentProps<'li'>) {
  const project = useProjects().data?.find((p) => p.id === task.project_id)
  return (
    <li className={cn('flex items-center gap-2 border-b pr-1 pl-3.5 last:border-b-0', className)} {...props}>
      {leading}
      <Link to={`/tasks/${task.id}`} className="grid min-w-0 flex-1 gap-0.5 py-2.5">
        <span className="flex min-w-0 items-center gap-2.5">
          <span className="truncate font-medium">{task.title}</span>
          <TaskBadge status={task.status} cancelling={Boolean(task.cancel_requested_at)} className="ml-auto" />
        </span>
        <span className="flex min-w-0 gap-2 text-xs text-muted-foreground">
          {showProject && project && <span className="shrink-0">{project.name}</span>}
          <span className="truncate"><TaskMeta task={task} /></span>
          {task.failure_class && !['permanent', 'interrupted'].includes(task.failure_class) && task.status !== 'completed' && <span className="ml-auto hidden shrink-0 sm:inline">{FAILURE_LABELS[task.failure_class]}</span>}
        </span>
      </Link>
      <TaskMenu task={task} />
    </li>
  )
}
