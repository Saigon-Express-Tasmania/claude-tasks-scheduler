import { Archive, FileUp, Plus, Search } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { ARCHIVE_NOTE, archiveTasks } from '@/components/bulk-actions'
import { Empty, Page } from '@/components/common'
import { useConfirm } from '@/components/confirm'
import { ImportDialog } from '@/components/import-dialog'
import { plural, useSelection } from '@/components/selection'
import { TaskResults } from '@/components/task-results'
import { Button } from '@/components/ui/button'
import { Input, Select } from '@/components/ui/form'
import { Tabs } from '@/components/ui/tabs'
import { findTaskIds, useAction, useProjects, useTasks } from '@/lib/query'
import { ATTENTION, FINISHED, WAITING } from '@/lib/task-groups'
import type { TaskStatus } from '@/lib/types'

const VIEWS: Record<string, { label: string; statuses: readonly TaskStatus[] }> = {
  all: { label: 'All', statuses: [] },
  drafts: { label: 'Drafts', statuses: ['draft'] },
  waiting: { label: 'Waiting', statuses: WAITING },
  running: { label: 'Running', statuses: ['running'] },
  attention: { label: 'Needs attention', statuses: ATTENTION },
  finished: { label: 'Finished', statuses: FINISHED },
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
  const query = useTasks({ statuses: VIEWS[view]?.statuses, project, search, page, urgentFirst: view === 'all' })
  const selection = useSelection(query.data?.rows, { paged: true })
  // What is selected always matches the filter.
  useEffect(() => selection.clear(), [view, project, search])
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
      <TaskResults query={query} selection={selection} page={page} onPage={setPage} grouped={view === 'all'} empty={filtered ? <Empty title="No matching tasks" />
        : <Empty title="No tasks yet" action={<Button asChild><Link to="/tasks/new">Write a prompt</Link></Button>}>Prepare prompts now and decide later when they run.</Empty>}>
        {(view === 'all' || view === 'finished') && <ArchiveAll project={project} search={search} />}
      </TaskResults>
      {importing && <ImportDialog onClose={() => setImporting(false)} />}
    </Page>
  )
}

/** Every match, not just this page. */
function ArchiveAll({ project, search }: { project: string; search: string }) {
  const confirm = useConfirm()
  const [finding, setFinding] = useState(false)
  const archive = useAction(archiveTasks, (done, ids) =>
    `Archived ${plural(done, 'task')}.${done < ids.length ? ` ${ids.length - done} stayed, because the status changed or another task depends on it.` : ''}`)
  const start = async () => {
    setFinding(true)
    // The question names the exact number, and only those tasks are archived.
    const ids = await findTaskIds({ statuses: FINISHED, project, search }).catch(() => null)
    setFinding(false)
    if (!ids) toast.error('The finished tasks could not be loaded. Nothing was archived.')
    else if (!ids.length) toast.info('There are no finished tasks to archive.')
    else if (await confirm({ title: `Archive ${project || search ? 'all matching finished tasks' : 'all finished tasks'} (${ids.length})?`, action: 'Archive', description: ARCHIVE_NOTE })) archive.mutate(ids)
  }
  return <Button variant="outline" size="sm" disabled={finding || archive.isPending} onClick={start}><Archive />Archive all finished</Button>
}
