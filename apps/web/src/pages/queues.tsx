import { Plus } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { QUEUE_ACTIONS } from '@/components/bulk-actions'
import { Empty, Loaded, Page } from '@/components/common'
import { QueueCard } from '@/components/queue-card'
import { SelectBox, SelectionBar, useSelection } from '@/components/selection'
import { Button } from '@/components/ui/button'
import { Field, Input, Select, SwitchField, Textarea } from '@/components/ui/form'
import { Dialog } from '@/components/ui/overlay'
import { Tabs } from '@/components/ui/tabs'
import { useUserId } from '@/lib/auth'
import { formatDateTime, utcToZoned, zonedToUtc } from '@/lib/format'
import { insertRow, updateRow, useAction, useProjects, useQueues, useTimezone } from '@/lib/query'
import type { FailurePolicy, QueueOverview } from '@/lib/types'

export const FAILURE_POLICIES: Record<FailurePolicy, { label: string; hint: string }> = {
  stop: { label: 'Stop the queue', hint: 'Later tasks wait until you retry or skip the failed one.' },
  retry: { label: 'Retry the task', hint: 'Repeats any failure up to the task’s attempt limit, then stops.' },
  skip: { label: 'Skip the task', hint: 'Marks it as skipped and continues with the next one.' },
  continue: { label: 'Continue independent tasks', hint: 'Only tasks that explicitly depend on it stay blocked.' },
  pause: { label: 'Pause for review', hint: 'Waits for you to look at the result.' },
}

export function QueueForm({ queue, onClose, projectId }: { queue?: QueueOverview; onClose: () => void; projectId?: string }) {
  const owner = useUserId()
  const navigate = useNavigate()
  const projects = useProjects().data?.filter((p) => p.status === 'active' || p.id === queue?.project_id) ?? []
  const [form, setForm] = useState({
    name: queue?.name ?? '', description: queue?.description ?? '', project_id: queue?.project_id ?? projectId ?? '', failure_policy: queue?.failure_policy ?? 'stop' as FailurePolicy,
    max_concurrency: queue?.max_concurrency ?? 1, window_start: queue?.window_start?.slice(0, 5) ?? null, window_end: queue?.window_end?.slice(0, 5) ?? null,
  })
  const zone = useTimezone()
  const [initialStart] = useState(() => queue?.scheduled_at && Date.parse(queue.scheduled_at) > Date.now() ? utcToZoned(queue.scheduled_at, zone) : null)
  const [start, setStart] = useState(initialStart)
  const startUtc = start ? zonedToUtc(start, zone) : null
  const startInvalid = start !== null && start !== initialStart && (!startUtc || Date.parse(startUtc) <= Date.now())
  const set = (patch: Partial<typeof form>) => setForm({ ...form, ...patch })
  const project = form.project_id || projects[0]?.id || ''
  const save = useAction(async () => {
    const row = { ...form, name: form.name.trim(), project_id: project, ...(start !== initialStart && { scheduled_at: startUtc }) }
    if (queue) { await updateRow('queues', queue.id, row); return queue.id }
    return (await insertRow<{ id: string }>('queues', { ...row, owner_id: owner })).id
  }, queue ? 'Saved' : 'Queue created')
  return (
    <Dialog open onOpenChange={onClose} title={queue ? 'Queue settings' : 'New queue'} footer={<>
      <Button variant="outline" onClick={onClose}>Go back</Button>
      <Button disabled={!form.name.trim() || !project || startInvalid || save.isPending} onClick={() => save.mutate(undefined, { onSuccess: (id) => { onClose(); if (!queue) navigate(`/queues/${id}`) } })}>{queue ? 'Save' : 'Create queue'}</Button>
    </>}>
      <div className="grid gap-3 md:gap-4">
        <Field label="Name"><Input autoFocus value={form.name} maxLength={200} onChange={(e) => set({ name: e.target.value })} placeholder="Holiday sprint" /></Field>
        <Field label="Project" hint={queue?.total ? 'A queue that has tasks stays in its project.' : 'Queues of different projects run side by side. Queues of one project take turns.'}>
          <Select value={project} disabled={Boolean(queue?.total)} onChange={(e) => set({ project_id: e.target.value })}>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select>
        </Field>
        <Field label="If a task fails" hint={FAILURE_POLICIES[form.failure_policy].hint}>
          <Select value={form.failure_policy} onChange={(e) => set({ failure_policy: e.target.value as FailurePolicy })}>
            {Object.entries(FAILURE_POLICIES).map(([key, { label }]) => <option key={key} value={key}>{label}</option>)}
          </Select>
        </Field>
        <Field label="Tasks at once" hint={form.max_concurrency > 1 ? 'Tasks no longer wait for the one before. The project and machine limits must allow it too.' : 'Strictly one after another.'}>
          <Input type="number" min={1} max={16} value={form.max_concurrency} onChange={(e) => set({ max_concurrency: Math.min(16, Math.max(1, Number(e.target.value) || 1)) })} />
        </Field>
        <SwitchField label="Set an earliest start" hint="The queue waits for this time, even after you start or resume it." checked={start !== null}
          onChange={(on) => setStart(on ? initialStart ?? `${utcToZoned(Date.now() + 86_400_000, zone).slice(0, 10)}T09:00` : null)} />
        {start !== null && (
          <Field label="Not before" hint={startInvalid ? 'Choose a time in the future.' : `Your timezone: ${zone}. ${startUtc ? formatDateTime(startUtc, zone) : ''}`}>
            <Input type="datetime-local" value={start} aria-invalid={startInvalid} onChange={(e) => setStart(e.target.value)} />
          </Field>
        )}
        <SwitchField label="Only run during a daily window" checked={form.window_start !== null} onChange={(on) => set(on ? { window_start: '22:00', window_end: '07:00' } : { window_start: null, window_end: null })} />
        {form.window_start !== null && (
          <div className="grid grid-cols-2 gap-3 md:gap-4">
            <Field label="From"><Input type="time" value={form.window_start} onChange={(e) => set({ window_start: e.target.value || '00:00' })} /></Field>
            <Field label="Until"><Input type="time" value={form.window_end ?? ''} onChange={(e) => set({ window_end: e.target.value || '00:00' })} /></Field>
          </div>
        )}
        <Field label="Notes"><Textarea value={form.description} onChange={(e) => set({ description: e.target.value })} /></Field>
      </div>
    </Dialog>
  )
}

export default function Queues() {
  const [tab, setTab] = useState<'open' | 'archived'>('open')
  const [creating, setCreating] = useState(false)
  const query = useQueues(tab === 'archived')
  const selection = useSelection(query.data)
  const hasProject = Boolean(useProjects().data?.length)
  return (
    <Page title="Queues" actions={<Button disabled={!hasProject} onClick={() => setCreating(true)}><Plus />New queue</Button>}>
      <Tabs label="Queues" value={tab} onChange={setTab} items={[{ value: 'open', label: 'Open' }, { value: 'archived', label: 'Archived' }]} />
      <Loaded query={query}>
        {(queues) => queues.length ? <><SelectionBar selection={selection} actions={QUEUE_ACTIONS} /><div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">{queues.map((q) => <QueueCard key={q.id} queue={q} leading={<SelectBox className="pt-1" selection={selection} item={q} />} />)}</div></>
          : tab === 'archived' ? <Empty title="No archived queues" />
            : <Empty title="No queues yet" action={hasProject ? <Button onClick={() => setCreating(true)}>New queue</Button> : <Button asChild><Link to="/projects/new">Create a project first</Link></Button>}>A queue runs the prompts of one project one after another, now or at a time you choose. Queues of different projects run side by side.</Empty>}
      </Loaded>
      {creating && <QueueForm onClose={() => setCreating(false)} />}
    </Page>
  )
}
