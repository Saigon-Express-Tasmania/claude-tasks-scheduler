import { Plus } from 'lucide-react'
import { Link } from 'react-router'
import { PROJECT_ACTIONS } from '@/components/bulk-actions'
import { Card, Empty, Loaded, Page } from '@/components/common'
import { SelectBox, SelectionBar, useSelection } from '@/components/selection'
import { WorkerBadge } from '@/components/status'
import { Button } from '@/components/ui/button'
import { useProjects, useWorkers } from '@/lib/query'

export default function Projects() {
  const workers = useWorkers().data
  const query = useProjects()
  const selection = useSelection(query.data)
  return (
    <Page title="Projects" actions={<Button asChild><Link to="/projects/new"><Plus />New project</Link></Button>}>
      <Loaded query={query}>
        {(projects) => projects.length ? (
          <><SelectionBar selection={selection} actions={PROJECT_ACTIONS} />
          <Card><ul>{[...projects].sort((a, b) => a.status.localeCompare(b.status)).map((project) => {
            const worker = workers?.find((w) => w.id === project.worker_id)
            return (
              <li key={project.id} className="flex items-center border-b pl-1.5 last:border-b-0 hover:bg-raised">
                <SelectBox selection={selection} item={project} />
                <Link to={`/projects/${project.id}`} className="grid min-w-0 flex-1 gap-0.5 py-2 pr-3 pl-1.5 md:py-3 md:pr-4">
                  <span className="flex items-center justify-between gap-3"><span className="truncate font-medium">{project.name}{project.status === 'archived' && <span className="font-normal text-muted-foreground"> (archived)</span>}</span>
                    {worker && <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">{worker.name}<WorkerBadge worker={worker} /></span>}</span>
                  <span className="truncate font-mono text-xs text-muted-foreground">{project.local_path}</span>
                </Link>
              </li>
            )
          })}</ul></Card></>
        ) : <Empty title="No projects yet" action={workers?.length ? <Button asChild><Link to="/projects/new">New project</Link></Button> : <Button asChild><Link to="/machines">Register a machine first</Link></Button>}>A project is a directory on one of your machines, together with the defaults for its tasks.</Empty>}
      </Loaded>
    </Page>
  )
}
