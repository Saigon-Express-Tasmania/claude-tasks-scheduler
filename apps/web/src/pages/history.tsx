import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Card, Empty, Loaded, Page, Pager } from '@/components/common'
import { useSelection } from '@/components/selection'
import { TaskResults } from '@/components/task-results'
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
  const selection = useSelection(query.data?.rows, { paged: true })
  return <TaskResults query={query} selection={selection} page={page} onPage={setPage} empty={<Empty title="Nothing has finished yet" />} />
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
            <li key={entry.id} className="flex flex-wrap justify-between gap-x-4 border-b px-3 py-1.5 last:border-b-0 md:px-4 md:py-2.5">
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
