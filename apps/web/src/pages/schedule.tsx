import { Link } from 'react-router'
import { Card, Empty, Loading, Page, Section } from '@/components/common'
import { Button } from '@/components/ui/button'
import { formatTime } from '@/lib/format'
import { useProjects, useQueues, useTemplates, useTimezone, useUpcoming } from '@/lib/query'
import { describeRecurrence } from './templates'

export default function Schedule() {
  const zone = useTimezone()
  const tasks = useUpcoming().data
  const queues = useQueues().data
  const templates = useTemplates().data
  const projects = useProjects().data
  if (!tasks || !queues || !templates) return <Page title="Schedule"><Loading /></Page>

  const name = (id: string | null) => projects?.find((p) => p.id === id)?.name ?? ''
  const soon = (value: string | null): value is string => value !== null && Date.parse(value) > Date.now()
  const items = [
    ...queues.filter((q) => q.status === 'active' && soon(q.scheduled_at)).map((q) => ({ key: q.id, at: q.scheduled_at!, title: q.name, to: `/queues/${q.id}`, note: `Queue, ${q.pending} ${q.pending === 1 ? 'task' : 'tasks'}`, project: q.project_name })),
    ...queues.filter((q) => q.pause_reason === 'usage_limit' && soon(q.resume_at)).map((q) => ({ key: q.id, at: q.resume_at!, title: q.name, to: `/queues/${q.id}`, note: 'Queue resumes after the usage limit', project: q.project_name })),
    ...tasks.map((t) => ({ ...t, at: [t.scheduled_at, t.next_attempt_at].filter(soon).sort().at(-1) })).filter((t) => t.at).map((t) => ({ key: t.id, at: t.at!, title: t.title, to: `/tasks/${t.id}`, note: t.status === 'retry_wait' ? 'Next attempt' : 'Task', project: name(t.project_id) })),
    ...templates.filter((t) => t.recurrence_enabled && t.next_run_at).map((t) => ({ key: t.id, at: t.next_run_at!, title: t.name, to: `/templates/${t.id}`, note: describeRecurrence(t), project: name(t.project_id) })),
  ].sort((a, b) => a.at.localeCompare(b.at))
  const day = (at: string) => new Intl.DateTimeFormat(undefined, { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(at))
  const days = [...new Set(items.map((i) => day(i.at)))]

  return (
    <Page title="Schedule" meta={<span>Times are shown in {zone}</span>}>
      {days.length ? days.map((d) => (
        <Section key={d} title={d}>
          <Card><ul>{items.filter((i) => day(i.at) === d).map((item) => (
            <li key={item.key} className="border-b last:border-b-0"><Link to={item.to} className="flex gap-4 px-4 py-2.5 hover:bg-raised">
              <span className="w-20 shrink-0 text-muted-foreground tabular">{formatTime(item.at, zone)}</span>
              <span className="min-w-0"><span className="block truncate font-medium">{item.title}</span><span className="block truncate text-xs text-muted-foreground">{[item.note, item.project].filter(Boolean).join(', ')}</span></span>
            </Link></li>
          ))}</ul></Card>
        </Section>
      )) : <Empty title="Nothing is scheduled" action={<Button asChild><Link to="/queues">Go to queues</Link></Button>}>Schedule a task or a whole queue from its page, or let a template repeat.</Empty>}
    </Page>
  )
}
