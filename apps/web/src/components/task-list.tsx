import type { ComponentProps, ReactNode } from 'react'
import { Link } from 'react-router'
import { FAILURE_LABELS, formatDateTime, formatDuration } from '@/lib/format'
import { useOpenQuestions, useProjects, useQueueNames, useTimezone } from '@/lib/query'
import { ATTENTION, WAITING } from '@/lib/task-groups'
import type { TaskSummary } from '@/lib/types'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'
import { Card } from './common'
import { useAnswer } from './questions'
import { SelectBox, type Selection } from './selection'
import { TaskBadge } from './status'
import { TaskMenu } from './task-actions'
import { TaskSettingCells } from './task-fields'
import { Button } from './ui/button'

/**
 * The one list of tasks, used on every page. With enough room it is a table,
 * otherwise each task is a block of lines. Rows share the columns of the list.
 */
export const TaskList = ({ children }: { children: ReactNode }) => (
  <Card className="@container">
    <ul className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-1.5 md:gap-x-2.5 @4xl:grid-cols-[auto_minmax(0,1fr)_8.5rem_10.5rem_8.5rem_7.5rem_auto]">
      <li aria-hidden className="col-span-full hidden grid-cols-subgrid border-b py-2 text-xs text-muted-foreground @4xl:grid">
        <span className="col-start-2">Task</span><span>Status</span><span className="px-2">Model</span><span className="px-2">Effort</span><span>Time</span>
      </li>
      {children}
    </ul>
  </Card>
)

export const ROW = 'col-span-full grid grid-cols-subgrid items-center border-b py-0.5 pr-0.5 pl-1 last:border-b-0 hover:bg-raised/60 md:py-1.5 md:pr-1 md:pl-1.5'

export const GroupLabel = ({ children }: { children: ReactNode }) =>
  <li className="col-span-full border-b px-3 pt-2 pb-1 text-xs md:px-3.5 md:pt-3 md:pb-1.5 font-medium text-muted-foreground">{children}</li>

const Elapsed = ({ since }: { since: string }) => <>{formatDuration(useNow() - Date.parse(since))}</>

/** The time that matters most in this status. */
function when(task: TaskSummary): [label: string, at: string | null] {
  if (task.status === 'running') return ['Started', task.started_at]
  if (task.status === 'retry_wait') return ['Next attempt', task.next_attempt_at]
  if (task.status === 'scheduled') return ['Starts', task.scheduled_at]
  if (task.finished_at) return ['Finished', task.finished_at]
  return ['Created', task.created_at]
}

export function TaskRow({ task, leading, time, showPlace = true, className, ...props }: {
  task: TaskSummary; leading?: ReactNode; time?: string
  /** Project and queue. */
  showPlace?: boolean
} & ComponentProps<'li'>) {
  const zone = useTimezone()
  const project = useProjects().data?.find((p) => p.id === task.project_id)
  const queue = useQueueNames().data?.find((q) => q.id === task.queue_id)
  const questions = useOpenQuestions().data?.filter((q) => q.task_id === task.id) ?? []
  const answer = useAnswer()
  const [label, at] = when(task)
  const facts = [
    task.status === 'running' && task.started_at && <Elapsed key="elapsed" since={task.started_at} />,
    // Only these end at the moment the attempt did.
    ['completed', 'failed', 'blocked'].includes(task.status) && task.started_at && task.finished_at && formatDuration(Date.parse(task.finished_at) - Date.parse(task.started_at)),
    task.run_now && WAITING.includes(task.status) && 'Run now',
    task.attempt_count > 1 && `${task.attempt_count} attempts`,
  ].filter(Boolean)
  const about = [
    showPlace && project?.name, showPlace && queue?.name, task.priority !== 0 && `Priority ${task.priority}`, task.category, ...task.tags.map((tag) => `#${tag}`),
  ].filter(Boolean).join(' · ')
  const problem = [...ATTENTION, 'skipped', 'retry_wait'].includes(task.status) && [
    task.failure_class && !['permanent', 'interrupted'].includes(task.failure_class) && FAILURE_LABELS[task.failure_class], task.failure_reason].filter(Boolean).join(': ')
  return (
    <li className={cn(ROW, className)} {...props}>
      <div className="flex items-center self-start @4xl:self-center">{leading}</div>
      {/* The link covers this whole cell, but is named after the task alone. */}
      <div className="relative grid gap-0.5 pt-1.5 pb-0.5 md:py-1.5">
        <Link to={`/tasks/${task.id}`} className="truncate font-medium after:absolute after:inset-0">{time && <span className="mr-2 font-normal text-muted-foreground tabular">{time} </span>}{task.title}</Link>
        {about && <span className="truncate text-xs text-muted-foreground">{about}</span>}
        {task.status === 'running' && task.progress && <span className="truncate font-mono text-xs text-muted-foreground"><span className="text-running">▸</span> {task.progress}</span>}
        {questions.length > 0 ? (
          <span className="mt-0.5 flex items-center gap-2 text-xs">
            <Button size="sm" variant="outline" className="relative z-1" onClick={() => answer(questions[0])}>Answer</Button>
            <span className="truncate" title={questions[0].question}>{questions.length > 1 && `${questions.length} questions: `}{questions[0].question}</span>
          </span>
        ) : problem && <span className="truncate text-xs" title={problem}>{problem}</span>}
      </div>
      <div className="col-span-2 col-start-2 row-start-2 flex flex-wrap items-center gap-x-3 gap-y-2 pr-2.5 pb-1.5 text-xs md:gap-x-4 @4xl:contents">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 @4xl:text-xs">
          <TaskBadge status={task.status} cancelling={Boolean(task.cancel_requested_at)} />
          {facts.length > 0 && <span className="text-muted-foreground tabular @4xl:basis-full">{facts.map((fact, i) => <span key={i}>{i > 0 && ' · '}{fact}</span>)}</span>}
        </div>
        {/* On phones only on the page of the task. */}
        <div className="contents max-md:hidden"><TaskSettingCells task={task} /></div>
        <div className="text-muted-foreground tabular @4xl:grid @4xl:text-xs"><span>{label} </span><span>{formatDateTime(at, zone)}</span></div>
      </div>
      <div className="col-start-3 row-start-1 self-start @4xl:col-auto @4xl:row-auto @4xl:self-center"><TaskMenu task={task} /></div>
    </li>
  )
}

/** Tasks that are already sorted, for lists without anything special in their rows. */
export const TaskRows = ({ tasks, selection }: { tasks: readonly TaskSummary[]; selection: Selection<TaskSummary> }) => 
  tasks.map((task) => <TaskRow key={task.id} task={task} leading={<SelectBox selection={selection} item={task} />} />)
