import { Plus, Repeat, Search } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { TEMPLATE_ACTIONS } from '@/components/bulk-actions'
import { Card, Empty, Loaded, Loading, Page, Section } from '@/components/common'
import { useConfirm } from '@/components/confirm'
import { PromptEditor } from '@/components/prompt-editor'
import { SelectBox, SelectionBar, useSelection } from '@/components/selection'
import { EFFORTS, ModelField, ModelList, PROFILES } from '@/components/settings-fields'
import { Button } from '@/components/ui/button'
import { Field, Input, Select, SwitchField } from '@/components/ui/form'
import { useUserId } from '@/lib/auth'
import { formatDateTime, humanize } from '@/lib/format'
import { deleteRow, insertRow, updateRow, useAction, useProjects, useQueues, useTemplates, useTimezone } from '@/lib/query'
import type { Template } from '@/lib/types'

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
export function describeRecurrence(t: Template): string {
  const at = t.recurrence_time?.slice(0, 5)
  if (t.recurrence_kind === 'interval') return `Every ${t.recurrence_interval_hours === 1 ? 'hour' : `${t.recurrence_interval_hours} hours`}`
  if (t.recurrence_kind === 'daily') return `Every day at ${at}`
  return `${[...(t.recurrence_weekdays ?? [])].sort().map((d) => DAYS[d - 1]).join(', ')} at ${at}`
}

export default function Templates() {
  const [search, setSearch] = useState('')
  const zone = useTimezone()
  const needle = search.trim().toLowerCase()
  const query = useTemplates()
  const shown = query.data?.filter((t) => [t.name, t.category, t.prompt, ...t.tags].some((s) => s.toLowerCase().includes(needle))) ?? []
  const selection = useSelection(shown)
  return (
    <Page title="Templates" actions={<Button asChild><Link to="/templates/new"><Plus />New template</Link></Button>}>
      <Loaded query={query}>
        {(templates) => templates.length ? <>
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input type="search" className="bg-card pl-9" aria-label="Search templates" placeholder="Search templates" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            <SelectionBar selection={selection} actions={TEMPLATE_ACTIONS} />
            {shown.length ? <Card><ul>{shown.map((t) => (
              <li key={t.id} className="flex items-center gap-3 border-b px-4 py-2.5 last:border-b-0">
                <SelectBox className="-mr-2 -ml-2.5" selection={selection} item={t} />
                <Link to={`/templates/${t.id}`} className="grid min-w-0 flex-1 gap-0.5">
                  <span className="truncate font-medium">{t.name}</span>
                  <span className="truncate text-xs text-muted-foreground">{t.recurrence_enabled ? <><Repeat className="mr-1 inline size-3" />{describeRecurrence(t)}, next {formatDateTime(t.next_run_at, zone)}</> : t.description || t.category || t.prompt.slice(0, 120)}</span>
                </Link>
                <Button variant="outline" size="sm" asChild><Link to={`/tasks/new?template=${t.id}`}>Use</Link></Button>
              </li>
            ))}</ul></Card> : <Empty title="No matching templates" />}
          </> : <Empty title="No templates yet" action={<Button asChild><Link to="/templates/new">New template</Link></Button>}>Keep prompts you use often, or let one run on a schedule such as every night.</Empty>}
      </Loaded>
    </Page>
  )
}

const BLANK: Omit<Template, 'id' | 'next_run_at'> = {
  name: '', description: '', prompt: '', category: '', tags: [], model: null, effort: null, permission_profile: null, recurrence_enabled: false,
  recurrence_kind: null, recurrence_interval_hours: null, recurrence_time: null, recurrence_weekdays: null, project_id: null, queue_id: null,
}

export function TemplateForm() {
  const { id } = useParams()
  const query = useTemplates()
  if (!query.data) return <Page title="Template"><Loaded query={query}>{() => <Loading />}</Loaded></Page>
  const template = query.data.find((t) => t.id === id)
  if (id && !template) return <Page title="Template" back={{ to: '/templates', label: 'Templates' }}><Empty title="This template does not exist" /></Page>
  return <Form key={id ?? 'new'} template={template} />
}

function Form({ template }: { template?: Template }) {
  const owner = useUserId()
  const navigate = useNavigate()
  const confirm = useConfirm()
  const zone = useTimezone()
  const projects = useProjects().data?.filter((p) => p.status === 'active') ?? []
  const queues = useQueues().data ?? []
  const [form, setForm] = useState<typeof BLANK>(() => {
    if (!template) return BLANK
    const { id: _, next_run_at: __, ...rest } = template
    return rest
  })
  const [tags, setTags] = useState(form.tags.join(', '))
  const set = (patch: Partial<typeof form>) => setForm({ ...form, ...patch })
  const save = useAction(async () => {
    const row = { ...form, name: form.name.trim(), tags: tags.split(',').map((t) => t.trim()).filter(Boolean) }
    if (template) await updateRow('prompt_templates', template.id, row)
    else await insertRow('prompt_templates', { ...row, owner_id: owner })
  }, 'Saved')
  const remove = useAction(() => deleteRow('prompt_templates', template!.id), 'Deleted')
  const valid = form.name.trim() && (!form.recurrence_enabled || (form.project_id && form.prompt.trim() && (form.recurrence_kind !== 'weekly' || form.recurrence_weekdays?.length)))

  return (
    <Page title={template ? 'Edit template' : 'New template'} back={{ to: '/templates', label: 'Templates' }} actions={<>
      {template && <Button variant="destructive" disabled={remove.isPending} onClick={async () => { if (await confirm({ title: `Delete “${template.name}”?`, action: 'Delete', destructive: true, description: 'Tasks created from it are kept.' })) remove.mutate(undefined, { onSuccess: () => navigate('/templates') }) }}>Delete</Button>}
      <Button disabled={!valid || save.isPending} onClick={() => save.mutate(undefined, { onSuccess: () => navigate('/templates') })}>Save template</Button>
    </>}>
      <ModelList />
      <div className="grid min-w-0 gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="grid min-w-0 content-start gap-4">
          <Field label="Name"><Input value={form.name} maxLength={200} onChange={(e) => set({ name: e.target.value })} placeholder="Nightly dependency check" /></Field>
          <PromptEditor value={form.prompt} onChange={(prompt) => set({ prompt })} />
        </div>
        <div className="grid min-w-0 content-start gap-5">
          <Section title="Repeat">
            <Card className="grid gap-4 p-4">
              <SwitchField label="Create a task on a schedule" checked={form.recurrence_enabled} onChange={(on) => set({ recurrence_enabled: on, ...(on && !form.recurrence_kind && { recurrence_kind: 'daily', recurrence_time: '02:00', project_id: form.project_id ?? projects[0]?.id ?? null }) })} />
              {form.recurrence_enabled && <>
                <Field label="Frequency"><Select value={form.recurrence_kind ?? 'daily'} onChange={(e) => {
                  const kind = e.target.value as Template['recurrence_kind']
                  set({ recurrence_kind: kind, recurrence_time: kind === 'interval' ? null : form.recurrence_time ?? '02:00', recurrence_interval_hours: kind === 'interval' ? form.recurrence_interval_hours ?? 24 : null, recurrence_weekdays: kind === 'weekly' ? form.recurrence_weekdays ?? [1] : null })
                }}><option value="daily">Every day</option><option value="weekly">On chosen weekdays</option><option value="interval">Every few hours</option></Select></Field>
                {form.recurrence_kind === 'weekly' && <fieldset className="grid gap-1.5"><legend className="mb-1.5 text-xs font-medium">Weekdays</legend><div className="flex flex-wrap gap-1">{DAYS.map((d, i) => {
                  const on = form.recurrence_weekdays?.includes(i + 1) ?? false
                  return <Button key={d} size="sm" variant={on ? 'default' : 'outline'} aria-pressed={on} onClick={() => set({ recurrence_weekdays: on ? form.recurrence_weekdays!.filter((x) => x !== i + 1) : [...(form.recurrence_weekdays ?? []), i + 1] })}>{d}</Button>
                })}</div></fieldset>}
                {form.recurrence_kind === 'interval'
                  ? <Field label="Hours between tasks"><Input type="number" min={1} max={8760} value={form.recurrence_interval_hours ?? 24} onChange={(e) => set({ recurrence_interval_hours: Math.max(1, Number(e.target.value) || 1) })} /></Field>
                  : <Field label="Time" hint={zone}><Input type="time" value={form.recurrence_time?.slice(0, 5) ?? ''} onChange={(e) => set({ recurrence_time: e.target.value || '00:00' })} /></Field>}
                <p className="text-xs text-muted-foreground">Missed times collapse into one task, and no new one is created while the previous one is unfinished.</p>
              </>}
              <Field label="Project"><Select value={form.project_id ?? ''} onChange={(e) => set({ project_id: e.target.value || null, queue_id: null })}><option value="">Choose when used</option>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select></Field>
              {form.recurrence_enabled && form.project_id && <Field label="Add to queue"><Select value={form.queue_id ?? ''} onChange={(e) => set({ queue_id: e.target.value || null })}><option value="">No queue</option>{queues.filter((q) => q.project_id === form.project_id).map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}</Select></Field>}
            </Card>
          </Section>
          <Section title="Details">
            <Card className="grid gap-4 p-4">
              <Field label="Description"><Input value={form.description} onChange={(e) => set({ description: e.target.value })} /></Field>
              <Field label="Category"><Input value={form.category} maxLength={100} onChange={(e) => set({ category: e.target.value })} /></Field>
              <Field label="Tags" hint="Separate tags with commas."><Input value={tags} onChange={(e) => setTags(e.target.value)} /></Field>
              <ModelField value={form.model} onChange={(model) => set({ model })} fallback="Project default" />
              <Field label="Reasoning effort"><Select value={form.effort ?? ''} onChange={(e) => set({ effort: e.target.value || null })}><option value="">Project default</option>{EFFORTS.map((e) => <option key={e} value={e}>{humanize(e)}</option>)}</Select></Field>
              <Field label="Permissions"><Select value={form.permission_profile ?? ''} onChange={(e) => set({ permission_profile: (e.target.value || null) as Template['permission_profile'] })}><option value="">Project default</option>{Object.entries(PROFILES).map(([key, { label }]) => <option key={key} value={key}>{label}</option>)}</Select></Field>
            </Card>
          </Section>
        </div>
      </div>
    </Page>
  )
}
