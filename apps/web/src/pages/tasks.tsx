import { FileUp, Plus, Search } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Card, Empty, Loaded, Page, Pager } from '@/components/common'
import { ImportDialog } from '@/components/import-dialog'
import { TaskRow } from '@/components/task-row'
import { Button } from '@/components/ui/button'
import { Input, Select } from '@/components/ui/form'
import { Tabs } from '@/components/ui/tabs'
import { useProjects, useTasks } from '@/lib/query'
import type { TaskStatus } from '@/lib/types'

const VIEWS: Record<string, { label: string; statuses: TaskStatus[] }> = {
  all: { label: 'All', statuses: [] },
  drafts: { label: 'Drafts', statuses: ['draft'] },
  waiting: { label: 'Waiting', statuses: ['queued', 'scheduled', 'retry_wait'] },
  running: { label: 'Running', statuses: ['running'] },
  attention: { label: 'Needs attention', statuses: ['failed', 'blocked', 'interrupted'] },
  finished: { label: 'Finished', statuses: ['completed', 'cancelled', 'skipped'] },
}

export default function Tasks() {
  const [params, setParams] = useSearchParams()
  const view = params.get('view') ?? 'all'
  const project = params.get('project') ?? ''
  const [text, setText] = useState(params.get('q') ?? '')
  const [search, setSearch] = useState(text)
  const [page, setPage] = useState(0)
  const [importing, setImporting] = useState(false)
  const projects = useProjects().data ?? []
  useEffect(() => { const timer = setTimeout(() => { setSearch(text); setPage(0) }, 400); return () => clearTimeout(timer) }, [text])
  const update = (key: string, value: string) => { params.set(key, value); if (!value) params.delete(key); setParams(params, { replace: true }); setPage(0) }
  const query = useTasks({ statuses: VIEWS[view]?.statuses, project, search, page })
  const filtered = Boolean(search || project || view !== 'all')

  return (
    <Page title="Tasks" actions={<><Button variant="outline" disabled={!projects.length} onClick={() => setImporting(true)}><FileUp />Import</Button><Button asChild><Link to="/tasks/new"><Plus />New task</Link></Button></>}>
      <div className="grid gap-3">
        <Tabs label="Task status" value={view} onChange={(v) => update('view', v === 'all' ? '' : v)} items={Object.entries(VIEWS).map(([value, { label }]) => ({ value, label }))} />
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input type="search" className="bg-card pl-9" placeholder="Search titles, prompts and categories" aria-label="Search tasks" value={text} onChange={(e) => setText(e.target.value)} />
          </div>
          <Select aria-label="Project" className="w-36 bg-card sm:w-48" value={project} onChange={(e) => update('project', e.target.value)}>
            <option value="">All projects</option>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </div>
      </div>
      <Loaded query={query}>
        {({ rows, more }) => <>
          {rows.length ? <Card><ul>{rows.map((task) => <TaskRow key={task.id} task={task} />)}</ul></Card>
            : filtered ? <Empty title="No matching tasks" /> : <Empty title="No tasks yet" action={<Button asChild><Link to="/tasks/new">Write a prompt</Link></Button>}>Prepare prompts now and decide later when they run.</Empty>}
          <Pager page={page} more={more} onChange={setPage} />
        </>}
      </Loaded>
      {importing && <ImportDialog onClose={() => setImporting(false)} />}
    </Page>
  )
}
