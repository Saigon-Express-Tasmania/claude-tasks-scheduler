import { Ban, Pause, Play, Plus, ShieldOff } from 'lucide-react'
import { useState } from 'react'
import { Link, useParams } from 'react-router'
import { MACHINE_ACTIONS, TASK_ACTIONS } from '@/components/bulk-actions'
import { Card, Empty, Facts, Loaded, Notice, Page, Section } from '@/components/common'
import { useConfirm } from '@/components/confirm'
import { SelectBox, SelectionBar, useSelection } from '@/components/selection'
import { WorkerBadge } from '@/components/status'
import { TaskList, TaskRows } from '@/components/task-list'
import { Button } from '@/components/ui/button'
import { Field, Input } from '@/components/ui/form'
import { Dialog } from '@/components/ui/overlay'
import { PAUSE_REASONS, formatDateTime, formatDuration, humanize, isOnline, lastContact } from '@/lib/format'
import { rpc, updateRow, useAction, useOverview, useProjects, useTimezone, useUrgentTasks, useWorkerHistory, useWorkers } from '@/lib/query'
import type { Worker } from '@/lib/types'
import { useNow } from '@/lib/use-now'

function RegisterDialog({ onClose, worker }: { onClose: () => void; worker?: Worker }) {
  const [name, setName] = useState(worker?.name ?? '')
  const [email, setEmail] = useState('')
  const register = useAction(() => rpc<string>('register_worker', { p_name: name.trim(), p_email: email.trim(), p_worker_id: worker?.id ?? null }), worker ? 'New identity assigned' : 'Machine registered')
  return (
    <Dialog open onOpenChange={onClose} title={worker ? 'Give this machine a new identity' : 'Register a machine'} footer={<>
      <Button variant="outline" onClick={onClose}>Go back</Button>
      <Button disabled={!name.trim() || !email.includes('@') || register.isPending} onClick={() => register.mutate(undefined, { onSuccess: onClose })}>{worker ? 'Assign' : 'Register'}</Button>
    </>}>
      <div className="grid gap-3 md:gap-4">
        <ol className="grid list-decimal gap-1.5 pl-5 text-muted-foreground">
          <li>In Supabase, open Authentication, then Users, and add a user for this machine with its own email and a long random password.</li>
          <li>Enter that email here. It gives the account worker access only.</li>
          <li>On the machine, run <code className="font-mono text-xs text-foreground">scripts/install-worker.sh</code> and enter the same email and password.</li>
        </ol>
        <Field label="Machine name"><Input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder="Studio PC" /></Field>
        <Field label="Email of its Supabase user" hint="Not your own login."><Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoCapitalize="none" placeholder="worker-studio@example.com" /></Field>
      </div>
    </Dialog>
  )
}

const metrics = (w: Worker): [string, React.ReactNode][] => [
  ['CPU', w.cpu_percent === null ? '–' : `${Math.round(w.cpu_percent)}%`],
  ['RAM', w.ram_percent === null ? '–' : `${Math.round(w.ram_percent)}% of ${Math.round((w.ram_total_mb ?? 0) / 1024)} GB`],
  ['Disk free', w.disk_free_gb === null ? '–' : `${Math.round(w.disk_free_gb)} of ${Math.round(w.disk_total_gb ?? 0)} GB`],
]

export default function Machines() {
  const [adding, setAdding] = useState(false)
  const now = useNow(5000)
  const overview = useOverview().data
  const query = useWorkers()
  const selection = useSelection(query.data)
  return (
    <Page title="Machines" actions={<Button onClick={() => setAdding(true)}><Plus />Register machine</Button>}>
      <Loaded query={query}>
        {(workers) => workers.length ? <>
          <SelectionBar selection={selection} actions={MACHINE_ACTIONS} />
          <div className="grid gap-3 md:grid-cols-2">
            {workers.map((w) => {
              const tasks = overview?.running.filter((t) => t.worker_name === w.name)
              return (
                <div key={w.id} className="flex min-w-0 items-start rounded-lg border bg-card hover:border-muted-foreground/50">
                <SelectBox className="pt-2" selection={selection} item={w} />
                <Link to={`/machines/${w.id}`} className="grid min-w-0 flex-1 gap-3 py-4 pr-4">
                  <span className="flex items-center justify-between gap-3"><span className="truncate font-medium">{w.name}</span><WorkerBadge worker={w} now={now} /></span>
                  <Facts items={[...metrics(w), ['Running', tasks && `${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'}`]]} />
                  <span className="truncate text-xs text-muted-foreground">{tasks?.length ? <><span className="text-running">▸</span> {tasks.map((t) => t.title).join(', ')}</> : lastContact(w.last_heartbeat_at, now)}</span>
                </Link>
                </div>
              )
            })}
          </div>
        </> : <Empty title="No machines yet" action={<Button onClick={() => setAdding(true)}>Register machine</Button>}>Your computers run Claude Code themselves. They only make outgoing connections, so no ports need to be opened.</Empty>}
      </Loaded>
      {adding && <RegisterDialog onClose={() => setAdding(false)} />}
    </Page>
  )
}

export function MachineDetail() {
  const { id = '' } = useParams()
  return (
    <Loaded query={useWorkers()}>
      {(workers) => {
        const worker = workers.find((w) => w.id === id)
        return worker ? <Detail worker={worker} /> : <Page title="Machine" back={{ to: '/machines', label: 'Machines' }}><Empty title="This machine does not exist" /></Page>
      }}
    </Loaded>
  )
}

function Detail({ worker: w }: { worker: Worker }) {
  const zone = useTimezone()
  const now = useNow(5000)
  const confirm = useConfirm()
  const history = useWorkerHistory(w.id)
  const projects = useProjects().data?.filter((p) => p.worker_id === w.id)
  const tasks = useUrgentTasks()
  const running = tasks.data?.filter((t) => t.status === 'running' && projects?.some((p) => p.id === t.project_id)) ?? []
  const selection = useSelection(running)
  const [relinking, setRelinking] = useState(false)
  const [slots, setSlots] = useState(String(w.max_concurrency))
  const online = isOnline(w.last_heartbeat_at, now)
  const act = useAction((action: string) => rpc('set_worker_status', { p_worker_id: w.id, p_action: action }),
    (_, action) => action === 'revoke' ? 'Access revoked' : `Saved. ${online ? 'The machine confirms at its next check.' : 'The machine is offline and learns about it when it reconnects.'}`)
  const saveSlots = useAction(() => updateRow('workers', w.id, { max_concurrency: Number(slots) }), 'Saved')
  const limited = w.usage_limited_until && Date.parse(w.usage_limited_until) > now

  return (
    <Page title={w.name} back={{ to: '/machines', label: 'Machines' }} meta={<><WorkerBadge worker={w} now={now} /><span>{lastContact(w.last_heartbeat_at, now)}</span></>}
      actions={w.status === 'revoked' ? <Button onClick={() => setRelinking(true)}>Give new identity</Button> : <>
        {w.status !== 'active' && <Button disabled={act.isPending} onClick={() => act.mutate('resume')}><Play />Resume</Button>}
        {w.status === 'active' && <Button variant="outline" disabled={act.isPending} onClick={() => act.mutate('pause')}><Pause />Pause</Button>}
        {w.status !== 'disabled' && <Button variant="outline" disabled={act.isPending} onClick={async () => {
          if (await confirm({ title: `Disable “${w.name}”?`, action: 'Disable', description: 'It starts no more tasks until you resume it. Running tasks finish.' })) act.mutate('disable')
        }}><Ban />Disable</Button>}
        <Button variant="destructive" disabled={act.isPending} onClick={async () => {
          if (await confirm({ title: `Revoke access for “${w.name}”?`, action: 'Revoke access', destructive: true, description: 'It loses all access at once and stops its running tasks. To use it again you have to give it a new Supabase user.' })) act.mutate('revoke')
        }}><ShieldOff />Revoke</Button>
      </>}>
      {w.status_reason && w.status_reason !== 'manual' && w.status !== 'revoked' && <Notice tone="hold"><p className="font-medium">{PAUSE_REASONS[w.status_reason] ?? humanize(w.status_reason)}</p><p className="mt-0.5 text-muted-foreground">Run <code className="font-mono text-xs">claude auth login</code> on the machine, then resume it.</p></Notice>}
      {limited && <Notice><p className="font-medium">Claude usage limit until {formatDateTime(w.usage_limited_until, zone)}</p><p className="mt-0.5 text-muted-foreground">Tasks continue by themselves after that.</p></Notice>}
      <Card className="p-3 md:p-4">
        <Facts items={[
          ['Hostname', w.hostname], ['Operating system', w.os], ['Worker version', w.worker_version], ['Claude Code version', w.claude_version],
          ...metrics(w),
        ]} />
      </Card>
      <Section title="Running now" action={<SelectionBar compact selection={selection} actions={TASK_ACTIONS} />}>
        <Loaded query={tasks}>{() => running.length ? <TaskList><TaskRows tasks={running} selection={selection} /></TaskList> : <p className="text-muted-foreground">Nothing is running.</p>}</Loaded>
      </Section>
      <div className="grid gap-4 md:gap-5 lg:grid-cols-2">
        <Section title="Recent runs">
          <Loaded query={history}>{({ attempts }) => attempts.length ? <Card><ul>{attempts.map((a) => (
            <li key={a.id} className="border-b last:border-b-0"><Link to={`/tasks/${a.task_id}`} className="flex items-center gap-3 px-3 py-1.5 hover:bg-raised md:px-4 md:py-2.5">
              <span className="min-w-0 flex-1"><span className="block truncate">{a.title}</span><span className="text-xs text-muted-foreground">{formatDateTime(a.started_at, zone)}, attempt {a.attempt_number}</span></span>
              <span className="shrink-0 text-right text-xs"><span className={{ completed: 'text-good', failed: 'text-bad', running: 'text-running', interrupted: 'text-hold' }[a.status]}>{humanize(a.status)}</span><span className="block text-muted-foreground tabular">{formatDuration(a.duration_ms)}</span></span>
            </Link></li>
          ))}</ul></Card> : <p className="text-muted-foreground">Nothing has run here yet.</p>}</Loaded>
        </Section>
        <div className="grid content-start gap-4 md:gap-5">
          <Section title="Remote commands">
            <Loaded query={history}>{({ commands }) => commands.length ? <Card><ul>{commands.map((c) => (
              <li key={c.id} className="grid gap-0.5 border-b px-3 py-1.5 last:border-b-0 md:px-4 md:py-2.5">
                <span className="flex justify-between gap-3"><span>{humanize(c.command)}</span><span className="text-xs text-muted-foreground">{c.status === 'pending' ? 'Not delivered yet' : humanize(c.status)}</span></span>
                <span className="text-xs text-muted-foreground">Sent {formatDateTime(c.created_at, zone)}{c.acknowledged_at && `, confirmed after ${formatDuration(Date.parse(c.acknowledged_at) - Date.parse(c.created_at))}`}{c.result_message && `. ${c.result_message}`}</span>
              </li>
            ))}</ul></Card> : <p className="text-muted-foreground">No commands have been sent.</p>}</Loaded>
          </Section>
          <Section title="Allowed directories">
            {w.allowed_paths.includes('/') ? <div className="grid gap-1"><p className="font-medium">Full access</p><p className="text-muted-foreground">Tasks may use every directory that the machine’s user can write to, every test command and the trusted profile. To limit it again, run <code className="font-mono text-xs">claude-scheduler-worker full-access off</code> on the machine and restart the worker.</p></div>
              : w.allowed_paths.length ? <ul className="grid gap-1 font-mono text-xs">{w.allowed_paths.map((p) => <li key={p}>{p}</li>)}</ul> : <p className="text-muted-foreground">None yet. On the machine, run <code className="font-mono text-xs">claude-scheduler-worker add-project PATH</code>.</p>}
          </Section>
          <Section title="Tasks at once">
            <p className="text-muted-foreground">How many tasks may run side by side on this machine, normally one per project. Lower it if the computer gets slow or your Claude limit runs out too soon.</p>
            <div className="flex gap-2"><Input type="number" min={1} max={16} value={slots} aria-label="Tasks at once" className="w-24 bg-card" onChange={(e) => setSlots(e.target.value)} />
              <Button variant="outline" disabled={saveSlots.isPending || Number(slots) === w.max_concurrency || !(Number(slots) >= 1 && Number(slots) <= 16)} onClick={() => saveSlots.mutate()}>Save</Button></div>
          </Section>
        </div>
      </div>
      {relinking && <RegisterDialog worker={w} onClose={() => setRelinking(false)} />}
    </Page>
  )
}
