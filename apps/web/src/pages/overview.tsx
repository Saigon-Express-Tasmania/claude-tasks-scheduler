import { Plus } from 'lucide-react'
import { Link } from 'react-router'
import { Card, Empty, Loaded, Page, Section } from '@/components/common'
import { QueueCard } from '@/components/queue-card'
import { TaskBadge, WorkerBadge } from '@/components/status'
import { Button } from '@/components/ui/button'
import { formatAgo, formatDateTime, formatDuration, humanize, isOnline } from '@/lib/format'
import { useOverview, useTimezone } from '@/lib/query'
import type { AuditLog, Overview as OverviewData } from '@/lib/types'
import { useNow } from '@/lib/use-now'

export const describeActivity = (entry: AuditLog) => {
  const name = String(entry.details.title ?? entry.details.name ?? entry.details.command ?? '')
  return `${humanize(entry.action)}${name ? `: ${name}` : ''}`
}
export const activityLink = (entry: AuditLog) => entry.entity_id === null ? null
  : { task: `/tasks/${entry.entity_id}`, queue: `/queues/${entry.entity_id}`, worker: `/machines/${entry.entity_id}` }[entry.entity_type] ?? null

export default function Overview() {
  return (
    <Page title="Overview" actions={<Button asChild><Link to="/tasks/new"><Plus />New task</Link></Button>}>
      <Loaded query={useOverview()}>{(data) => data.workers.length ? <Dashboard data={data} /> : <FirstSteps />}</Loaded>
    </Page>
  )
}

const FirstSteps = () => (
  <Empty title="Connect your first machine" action={<Button asChild><Link to="/machines">Go to machines</Link></Button>}>
    Register the Ubuntu computer that runs Claude Code, then add a project directory and write your first prompts.
  </Empty>
)

function Dashboard({ data }: { data: OverviewData }) {
  const zone = useTimezone()
  const now = useNow()
  const count = (...keys: (keyof typeof data.counts)[]) => keys.reduce((sum, key) => sum + (data.counts[key] ?? 0), 0)
  const online = data.workers.filter((w) => isOnline(w.last_heartbeat_at, now)).length
  const figures: [string, string | number, string, string?][] = [
    ['Machines online', `${online}/${data.workers.length}`, '/machines', online < data.workers.length ? 'text-bad' : undefined],
    ['Running', count('running'), '/tasks?view=running', count('running') ? 'text-running' : undefined],
    ['Waiting', count('queued', 'scheduled', 'retry_wait'), '/tasks?view=waiting'],
    ['Completed, 24 h', data.completed_24h, '/history'],
    ['Need attention', count('failed', 'blocked', 'interrupted'), '/tasks?view=attention', count('failed', 'blocked', 'interrupted') ? 'text-bad' : undefined],
  ]
  return (
    <>
      <Card className="grid grid-cols-2 sm:grid-cols-5">
        {figures.map(([label, value, to, tone], i) => (
          <Link key={label} to={to} className={`px-4 py-3 hover:bg-raised ${i === 0 ? 'col-span-2 border-b sm:col-span-1 sm:border-b-0' : 'nth-[2n+3]:border-l sm:border-l'} ${i === 1 || i === 2 ? 'border-b sm:border-b-0' : ''}`}>
            <span className="block text-xs text-muted-foreground">{label}</span><span className={`text-xl font-semibold tabular ${tone ?? ''}`}>{value}</span>
          </Link>
        ))}
      </Card>

      <Section title="Running now">
        {data.running.length ? (
          <Card><ul>{data.running.map((task) => (
            <li key={task.id} className="border-b last:border-b-0">
              <Link to={`/tasks/${task.id}`} className="grid gap-1 px-4 py-3 hover:bg-raised">
                <span className="flex items-center gap-3"><span className="truncate font-medium">{task.title}</span><TaskBadge status="running" cancelling={Boolean(task.cancel_requested_at)} className="ml-auto" /><span className="shrink-0 text-xs tabular">{formatDuration(now - Date.parse(task.started_at))}</span></span>
                <span className="truncate text-xs text-muted-foreground">{[task.project_name, task.queue_name, task.worker_name].filter(Boolean).join(' · ')}</span>
                {task.progress && <span className="truncate font-mono text-xs text-muted-foreground"><span className="text-running">▸</span> {task.progress}</span>}
              </Link>
            </li>
          ))}</ul></Card>
        ) : <p className="text-muted-foreground">Nothing is running.</p>}
      </Section>

      {data.attention.length > 0 && (
        <Section title="Needs attention">
          <Card><ul>{data.attention.map((task) => (
            <li key={task.id} className="border-b last:border-b-0">
              <Link to={`/tasks/${task.id}`} className="grid gap-0.5 px-4 py-2.5 hover:bg-raised">
                <span className="flex items-center gap-3"><span className="truncate font-medium">{task.title}</span><TaskBadge status={task.status} className="ml-auto" /></span>
                <span className="truncate text-xs text-muted-foreground">{task.failure_reason}</span>
              </Link>
            </li>
          ))}</ul></Card>
        </Section>
      )}

      {data.queues.length > 0 && <Section title="Queues"><div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">{data.queues.map((q) => <QueueCard key={q.id} queue={q} />)}</div></Section>}

      <div className="grid gap-5 lg:grid-cols-3">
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
                : isOnline(w.last_heartbeat_at, now) ? `${w.running}/${w.max_concurrency} slots, CPU ${Math.round(w.cpu_percent ?? 0)}%, RAM ${Math.round(w.ram_percent ?? 0)}%` : `Last seen ${formatAgo(w.last_heartbeat_at, now)}`}</span>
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
