import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Card, Empty, Loaded, Page, Pager } from '@/components/common'
import { TaskRow } from '@/components/task-row'
import { Tabs } from '@/components/ui/tabs'
import { formatDateTime } from '@/lib/format'
import { useAuditLog, useTasks, useTimezone } from '@/lib/query'
import { activityLink, describeActivity } from './overview'

export default function History() {
  const [params, setParams] = useSearchParams()
  const view = params.get('view') === 'activity' ? 'activity' : 'runs'
  return (
    <Page title="History">
      <Tabs label="History" value={view} onChange={(v) => setParams(v === 'runs' ? {} : { view: v }, { replace: true })} items={[{ value: 'runs', label: 'Finished tasks' }, { value: 'activity', label: 'Activity' }]} />
      {view === 'runs' ? <Runs /> : <Activity />}
    </Page>
  )
}

function Runs() {
  const [page, setPage] = useState(0)
  const query = useTasks({ statuses: ['completed', 'failed', 'cancelled', 'skipped', 'blocked', 'interrupted'], order: 'finished_at', page })
  return <Loaded query={query}>{({ rows, more }) => rows.length ? <><Card><ul>{rows.map((t) => <TaskRow key={t.id} task={t} />)}</ul></Card><Pager page={page} more={more} onChange={setPage} /></> : <Empty title="Nothing has finished yet" />}</Loaded>
}

function Activity() {
  const [page, setPage] = useState(0)
  const zone = useTimezone()
  return (
    <Loaded query={useAuditLog(page)}>
      {({ rows, more }) => <>
        {rows.length ? <Card><ul>{rows.map((entry) => {
          const to = activityLink(entry)
          return (
            <li key={entry.id} className="flex flex-wrap justify-between gap-x-4 border-b px-4 py-2.5 last:border-b-0">
              {to ? <Link to={to} className="min-w-0 truncate hover:underline">{describeActivity(entry)}</Link> : <span className="min-w-0 truncate">{describeActivity(entry)}</span>}
              <span className="text-xs text-muted-foreground">{{ owner: 'You', worker: 'Machine', system: 'Automatic' }[entry.actor_type ?? 'system']}, {formatDateTime(entry.created_at, zone)}</span>
            </li>
          )
        })}</ul></Card> : <Empty title="No activity yet" />}
        <Pager page={page} more={more} onChange={setPage} />
      </>}
    </Loaded>
  )
}
