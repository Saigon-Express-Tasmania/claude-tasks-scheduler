import { Plus } from 'lucide-react'
import { Link } from 'react-router'
import { QUEUE_ACTIONS, TASK_ACTIONS } from '@/components/bulk-actions'
import { Card, Empty, Loaded, Page, Section } from '@/components/common'
import { QueueCard } from '@/components/queue-card'
import { SelectBox, SelectionBar, useSelection } from '@/components/selection'
import { WorkerBadge } from '@/components/status'
import { TaskList, TaskRows } from '@/components/task-list'
import { Button } from '@/components/ui/button'
import { formatAgo, formatDateTime, humanize, isOnline, lastContact } from '@/lib/format'
import { useOverview, useTimezone, useUrgentTasks } from '@/lib/query'
import type { AuditLog, Overview as OverviewData } from '@/lib/types'
import { useNow } from '@/lib/use-now'

export const describeActivity = (entry: AuditLog) => {
  const name = String(entry.details.title ?? entry.details.name ?? entry.details.command ?? entry.details.count ?? '')
  return `${humanize(entry.action)}${name ? `: ${name}` : ''}`
}
export const activityLink = (entry: AuditLog) => entry.entity_id === null ? null
  : { task: `/tasks/${entry.entity_id}`, queue: `/queues/${entry.entity_id}`, worker: `/machines/${entry.entity_id}` }[entry.entity_type] ?? null

export default function Overview() {
  useUrgentTasks() // loads side by side with the rest
  return (
    <Page title="Overview" actions={<Button asChild><Link to="/tasks/new"><Plus />New task</Link></Button>}>
      <Loaded query={useOverview()}>{(data) => data.workers.length ? <Dashboard data={data} /> : <FirstSteps />}</Loaded>
    </Page>
  )
}

const FirstSteps = () => (
  <Empty title="Connect your first machine" action={<Button asChild><Link to="/machines">Go to machines</Link></Button>}>
    Register the computer that runs Claude Code, then add a project directory and write your first prompts.
  </Empty>
)

const ATTENTION_SHOWN = 10

function Dashboard({ data }: { data: OverviewData }) {
  const zone = useTimezone()
  const now = useNow()
  const tasks = useUrgentTasks()
  const runningTasks = tasks.data?.filter((t) => t.status === 'running') ?? []
  const attentionTasks = tasks.data?.filter((t) => t.status !== 'running') ?? []
  const attentionShown = attentionTasks.slice(0, ATTENTION_SHOWN)
  const running = useSelection(runningTasks)
  const attention = useSelection(attentionShown)
  const queues = useSelection(data.queues)
  const count = (...keys: (keyof typeof data.counts)[]) => keys.reduce((sum, key) => sum + (data.counts[key] ?? 0), 0)
  const online = data.workers.filter((w) => isOnline(w.last_heartbeat_at, now)).length
  const figures: [label: string, onPhones: string, value: string | number, to: string, tone?: string][] = [
    ['Machines online', 'Online', `${online}/${data.workers.length}`, '/machines', online < data.workers.length ? 'text-bad' : undefined],
    ['Running', 'Running', count('running'), '/tasks?view=running', count('running') ? 'text-running' : undefined],
    ['Waiting', 'Waiting', count('queued', 'scheduled', 'retry_wait'), '/tasks?view=waiting'],
    ['Completed, 24 h', 'Done 24 h', data.completed_24h, '/history'],
    ['Need attention', 'Attention', count('failed', 'blocked', 'interrupted'), '/tasks?view=attention', count('failed', 'blocked', 'interrupted') ? 'text-bad' : undefined],
  ]
  return (
    <>
      <Card className="grid grid-cols-5">
        {figures.map(([label, short, value, to, tone]) => (
          <Link key={label} to={to} className="px-1.5 py-1.5 not-first:border-l hover:bg-raised max-sm:text-center sm:px-4 sm:py-3">
            <span aria-hidden className="block truncate text-[0.6875rem] text-muted-foreground sm:hidden">{short}</span><span className="block text-xs text-muted-foreground max-sm:sr-only">{label}</span>
            <span className={`text-lg leading-6 font-semibold sm:text-xl tabular ${tone ?? ''}`}>{value}</span>
          </Link>
        ))}
      </Card>

      <Section title="Running now" action={<SelectionBar compact selection={running} actions={TASK_ACTIONS} />}>
        <Loaded query={tasks}>{() => runningTasks.length ? <TaskList><TaskRows tasks={runningTasks} selection={running} /></TaskList> : <p className="text-muted-foreground">Nothing is running.</p>}</Loaded>
      </Section>

      {attentionShown.length > 0 && (
        <Section title="Needs attention" action={<SelectionBar compact selection={attention} actions={TASK_ACTIONS}>
          {attentionTasks.length > attentionShown.length && <Link to="/tasks?view=attention" className="text-xs text-muted-foreground hover:text-foreground">All {attentionTasks.length}</Link>}
        </SelectionBar>}>
          <TaskList><TaskRows tasks={attentionShown} selection={attention} /></TaskList>
        </Section>
      )}

      {data.queues.length > 0 && <Section title="Queues" action={<SelectionBar compact selection={queues} actions={QUEUE_ACTIONS} />}><div className="grid gap-1.5 md:grid-cols-2 md:gap-3 xl:grid-cols-3">{data.queues.map((q) => <QueueCard key={q.id} queue={q} leading={<SelectBox className="pt-1" selection={queues} item={q} />} />)}</div></Section>}

      <div className="grid gap-4 md:gap-5 lg:grid-cols-3">
        <Section title="Upcoming" action={<Link to="/schedule" className="text-xs text-muted-foreground hover:text-foreground">Schedule</Link>}>
          {data.upcoming.length ? <ul className="grid gap-2.5">{data.upcoming.map((item) => (
            <li key={item.kind + item.id}>
              <Link to={{ task: `/tasks/${item.id}`, queue: `/queues/${item.id}`, recurring: '/templates' }[item.kind]} className="grid hover:underline">
                <span className="text-xs text-muted-foreground tabular">{formatDateTime(item.due_at, zone)}</span><span className="truncate">{item.title}{item.kind !== 'task' && <span className="text-muted-foreground"> ({item.kind})</span>}</span>
              </Link>
            </li>
          ))}</ul> : <p className="text-muted-foreground">Nothing is scheduled.</p>}
        </Section>
        <Section title="Machines">
          <ul className="grid gap-2.5">{data.workers.map((w) => (
            <li key={w.id}><Link to={`/machines/${w.id}`} className="grid">
              <span className="flex items-center gap-3"><span className="truncate font-medium">{w.name}</span><WorkerBadge worker={w} now={now} /></span>
              <span className="text-xs text-muted-foreground tabular">{w.usage_limited_until && Date.parse(w.usage_limited_until) > now ? `Usage limit until ${formatDateTime(w.usage_limited_until, zone)}`
                : isOnline(w.last_heartbeat_at, now) ? `${w.running} running, CPU ${Math.round(w.cpu_percent ?? 0)}%, RAM ${Math.round(w.ram_percent ?? 0)}%` : lastContact(w.last_heartbeat_at, now)}</span>
            </Link></li>
          ))}</ul>
        </Section>
        <Section title="Recent activity" action={<Link to="/history?view=activity" className="text-xs text-muted-foreground hover:text-foreground">All activity</Link>}>
          <ul className="grid gap-2.5">{data.activity.slice(0, 6).map((entry) => {
            const to = activityLink(entry)
            const body = <><span className="text-xs text-muted-foreground tabular">{formatAgo(entry.created_at, now)}</span><span className="truncate">{describeActivity(entry)}</span></>
            return <li key={entry.id}>{to ? <Link to={to} className="grid hover:underline">{body}</Link> : <span className="grid">{body}</span>}</li>
          })}</ul>
        </Section>
      </div>
    </>
  )
}
