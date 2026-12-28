import { Link } from 'react-router'
import { QUEUE_ACTIONS, TASK_ACTIONS, TEMPLATE_ACTIONS } from '@/components/bulk-actions'
import { Empty, Loading, Page, Section } from '@/components/common'
import { type BulkAction, SelectBox, SelectionBar, lift, useSelection } from '@/components/selection'
import { ROW, TaskList, TaskRow } from '@/components/task-list'
import { Button } from '@/components/ui/button'
import { formatTime } from '@/lib/format'
import { useProjects, useQueues, useTemplates, useTimezone, useUpcoming } from '@/lib/query'
import type { QueueOverview, TaskSummary, Template } from '@/lib/types'
import { describeRecurrence } from './templates'

interface Item { id: string; at: string; title: string; to: string; note: string; project: string; task?: TaskSummary; queue?: QueueOverview; template?: Template }
const ACTIONS: BulkAction<Item>[] = [...lift(TASK_ACTIONS, (i: Item) => i.task), ...lift(QUEUE_ACTIONS, (i: Item) => i.queue), ...lift(TEMPLATE_ACTIONS, (i: Item) => i.template)]

export default function Schedule() {
  const zone = useTimezone()
  const tasks = useUpcoming().data
  const queues = useQueues().data
  const templates = useTemplates().data
  const projects = useProjects().data
  const name = (id: string | null) => projects?.find((p) => p.id === id)?.name ?? ''
  const soon = (value: string | null): value is string => value !== null && Date.parse(value) > Date.now()
  const items: Item[] = !tasks || !queues || !templates ? [] : [
    ...queues.filter((q) => q.status === 'active' && soon(q.scheduled_at)).map((q) => ({ id: q.id, at: q.scheduled_at!, title: q.name, to: `/queues/${q.id}`, note: `Queue, ${q.pending} ${q.pending === 1 ? 'task' : 'tasks'}`, project: q.project_name, queue: q })),
    ...queues.filter((q) => q.pause_reason === 'usage_limit' && soon(q.resume_at)).map((q) => ({ id: q.id, at: q.resume_at!, title: q.name, to: `/queues/${q.id}`, note: 'Queue resumes after the usage limit', project: q.project_name, queue: q })),
    ...tasks.map((t) => ({ ...t, at: [t.scheduled_at, t.next_attempt_at].filter(soon).sort().at(-1) })).filter((t) => t.at).map((t) => ({ id: t.id, at: t.at!, title: t.title, to: `/tasks/${t.id}`, note: t.status === 'retry_wait' ? 'Next attempt' : 'Task', project: name(t.project_id), task: t })),
    ...templates.filter((t) => t.recurrence_enabled && t.next_run_at).map((t) => ({ id: t.id, at: t.next_run_at!, title: t.name, to: `/templates/${t.id}`, note: describeRecurrence(t), project: name(t.project_id), template: t })),
  ].sort((a, b) => a.at.localeCompare(b.at))
  const selection = useSelection(items)
  if (!tasks || !queues || !templates) return <Page title="Schedule"><Loading /></Page>
  const day = (at: string) => new Intl.DateTimeFormat(undefined, { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(at))
  const days = [...new Set(items.map((i) => day(i.at)))]

  return (
    <Page title="Schedule" meta={<span>Times are shown in {zone}</span>}>
      <SelectionBar selection={selection} actions={ACTIONS} />
      {days.length ? days.map((d) => (
        <Section key={d} title={d}>
          <TaskList>{items.filter((i) => day(i.at) === d).map((item) => item.task ? <TaskRow key={item.id} task={item.task} leading={<SelectBox selection={selection} item={item} />} time={formatTime(item.at, zone)} /> : (
            <li key={item.id} className={ROW}>
              <SelectBox selection={selection} item={item} />
              <Link to={item.to} className="col-[2/-1] grid gap-0.5 py-1.5">
                <span className="truncate font-medium"><span className="mr-2 font-normal text-muted-foreground tabular">{formatTime(item.at, zone)} </span>{item.title}</span>
                <span className="truncate text-xs text-muted-foreground">{[item.note, item.project].filter(Boolean).join(' · ')}</span>
              </Link>
            </li>
          ))}</TaskList>
        </Section>
      )) : <Empty title="Nothing is scheduled" action={<Button asChild><Link to="/queues">Go to queues</Link></Button>}>Schedule a task or a whole queue from its page, or let a template repeat.</Empty>}
    </Page>
  )
}
