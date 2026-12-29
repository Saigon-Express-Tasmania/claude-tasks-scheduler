import { Ellipsis, FileDown, FileText, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { Card, Empty, Loaded, Loading, Notice, Page, Section } from '@/components/common'
import { PromptEditor } from '@/components/prompt-editor'
import { TaskSettingsFields } from '@/components/settings-fields'
import { TaskBadge } from '@/components/status'
import { can } from '@/components/task-actions'
import { Button } from '@/components/ui/button'
import { Field, Input, Select, SwitchField } from '@/components/ui/form'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/overlay'
import { useUserId } from '@/lib/auth'
import { clearDraft, loadDraft, saveDraft } from '@/lib/drafts'
import { formatAgo, parseTags } from '@/lib/format'
import { download, fileName, toMarkdown } from '@/lib/markdown-import'
import { RequestError, deleteRow, insertRow, rpc, unwrap, useAction, useDependencies, useProjects, useQueues, useTask, useTasks, useTemplates } from '@/lib/query'
import { supabase } from '@/lib/supabase'
import type { Task, TaskSettings } from '@/lib/types'
import { useNow } from '@/lib/use-now'

interface Values extends TaskSettings {
  title: string; prompt: string; project_id: string; queue_id: string | null; category: string; tags: string; priority: number; keep_logs: boolean
}
const EMPTY: Values = {
  title: '', prompt: '', project_id: '', queue_id: null, category: '', tags: '', priority: 0, keep_logs: false, model: null, effort: null,
  permission_profile: null, timeout_minutes: null, max_turns: null, max_attempts: null, retry_backoff_seconds: null, run_tests: null,
  git_checkpoint: null, session_mode: 'fresh', resume_session_id: null,
}
const fromTask = (task: Task): Values => Object.fromEntries(
  Object.keys(EMPTY).map((key) => [key, key === 'tags' ? task.tags.join(', ') : task[key as keyof Task]])) as unknown as Values
const toRow = (values: Values) => ({ ...values, title: values.title.trim(), tags: parseTags(values.tags) })

const AUTOSAVE_MS = 5000

export default function TaskEditor() {
  const { id } = useParams()
  const [params] = useSearchParams()
  const task = useTask(id)
  const templates = useTemplates()
  const projects = useProjects()
  const templateId = params.get('template')

  const initial = useMemo<Values | null>(() => {
    if (id) return task.data ? fromTask(task.data) : null
    if (!projects.data || (templateId && !templates.data)) return null
    const template = templates.data?.find((t) => t.id === templateId)
    return {
      ...EMPTY, project_id: params.get('project') ?? template?.project_id ?? projects.data.find((p) => p.status === 'active')?.id ?? '',
      queue_id: params.get('queue'),
      ...(template && { title: template.name, prompt: template.prompt, category: template.category, tags: template.tags.join(', '), model: template.model,
        effort: template.effort, permission_profile: template.permission_profile }),
    }
    // The form owns the values after it opened; polling must not overwrite typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, Boolean(task.data), Boolean(projects.data), Boolean(templates.data)])

  if (id && task.data === null) return <Page title="Edit task"><Empty title="This task no longer exists" /></Page>
  if (!initial) {
    return <Page title={id ? 'Edit task' : 'New task'}>{id ? <Loaded query={task}>{() => <Loading />}</Loaded> : <Loaded query={projects}>{() => <Loading />}</Loaded>}</Page>
  }
  if (task.data && !can.edit(task.data.status)) {
    return <Page title={task.data.title} back={{ to: `/tasks/${id}`, label: 'Task' }}><Empty title={`A ${task.data.status} task cannot be edited`}>Duplicate it to change and run it again.</Empty></Page>
  }
  if (!id && !projects.data?.length) {
    return <Page title="New task"><Empty title="Create a project first" action={<Button asChild><Link to="/projects/new">New project</Link></Button>}>A task runs inside a project directory on one of your machines.</Empty></Page>
  }
  return <Editor key={id ?? 'new'} task={task.data ?? undefined} initial={initial} />
}

function Editor({ task, initial }: { task: Task | undefined; initial: Values }) {
  const owner = useUserId()
  const navigate = useNavigate()
  const draftId = task?.id ?? 'new'
  const [recovered, setRecovered] = useState(() => {
    const local = loadDraft<Values>(owner, draftId)
    return local && JSON.stringify(local.values) !== JSON.stringify(initial) ? local : null
  })
  const [params, setParams] = useSearchParams()
  const projectQuery = useProjects()
  const queueQuery = useQueues()
  const projects = projectQuery.data ?? []
  const queues = queueQuery.data ?? []
  const [values, setValues] = useState<Values>(() => {
    if (!recovered) return initial
    const restored = { ...initial, ...recovered.values }
    // Recovered text goes where the owner is adding a task now, and never to a project that is gone.
    const linked = params.has('project') || params.has('queue')
    if (task || (!linked && projects.some((p) => p.id === restored.project_id && p.status === 'active'))) return restored
    const { project_id, queue_id } = initial
    return { ...restored, project_id, queue_id, session_mode: !queue_id && restored.session_mode === 'continue_previous' ? 'fresh' : restored.session_mode }
  })
  const [synced, setSynced] = useState(initial)
  const [base, setBase] = useState(recovered ? recovered.baseUpdatedAt : task?.updated_at ?? null)
  const [localAt, setLocalAt] = useState<number | null>(recovered?.savedAt ?? null)
  const [cloudAt, setCloudAt] = useState<number | null>(null)
  const [conflict, setConflict] = useState(false)
  const [saving, setSaving] = useState(false)
  const latest = useRef(values)
  latest.current = values

  const project = projects.find((p) => p.id === values.project_id)
  const dirty = JSON.stringify(values) !== JSON.stringify(synced)
  const complete = Boolean(values.title.trim() && values.project_id && (values.session_mode !== 'resume' || values.resume_session_id))
  // Only drafts sync by themselves. A half-finished edit of a waiting task must not run.
  const autosync = task?.status === 'draft'
  const now = useNow(5000)
  const set = (patch: Partial<Values>) => setValues((v) => ({ ...v, ...patch }))

  const place = (project_id: string, queue_id: string | null) => {
    set({ project_id, queue_id, ...(!queue_id && values.session_mode === 'continue_previous' && { session_mode: 'fresh' }) })
    // From now on this choice counts, not the link that opened the page.
    if (params.has('project') || params.has('queue')) setParams((p) => { p.delete('project'); p.delete('queue'); return p }, { replace: true })
  }
  const ownQueues = queues.filter((q) => q.project_id === values.project_id)
  const otherProjects = projects.filter((p) => p.status === 'active' && p.id !== values.project_id && queues.some((q) => q.project_id === p.id))

  // Every pause in typing is saved in this browser, never sent.
  useEffect(() => {
    if (!dirty) return
    const timer = setTimeout(() => { if (saveDraft(owner, draftId, values, base)) setLocalAt(Date.now()) }, 400)
    return () => clearTimeout(timer)
  }, [values, dirty, owner, draftId, base])

  const save = async (overwrite = false): Promise<string> => {
    const sent = latest.current
    setSaving(true)
    try {
      let id = task?.id
      if (!id) {
        id = (await insertRow<{ id: string }>('tasks', { ...toRow(sent), owner_id: owner })).id
      } else {
        let request = supabase.from('tasks').update(toRow(sent)).eq('id', id)
        if (base && !overwrite) request = request.eq('updated_at', base)
        const rows = await unwrap<{ updated_at: string }[]>(request.select('updated_at'))
        if (!rows.length) {
          setConflict(true)
          throw new RequestError('This task was changed somewhere else since you opened it. Nothing was overwritten.', 'conflict')
        }
        setBase(rows[0].updated_at)
      }
      setSynced(sent)
      setConflict(false)
      setRecovered(null)
      setCloudAt(Date.now())
      if (latest.current === sent) { clearDraft(owner, draftId); setLocalAt(null) }
      return id
    } finally {
      setSaving(false)
    }
  }

  useEffect(() => {
    if (!autosync || !dirty || !complete || conflict || recovered) return
    // A failed background save keeps the local copy and tries again after the next edit.
    const timer = setTimeout(() => { if (navigator.onLine) save().catch(() => {}) }, AUTOSAVE_MS)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values, autosync, dirty, complete, conflict, recovered])

  const saveNow = useAction((overwrite: boolean) => save(overwrite), 'Saved to the cloud')
  const queue = useAction(async () => {
    const id = dirty || !task ? await save() : task.id
    await rpc('queue_task', { p_task_id: id })
    return id
  }, 'Queued')
  const template = useAction(() => {
    const row = toRow(values)
    return insertRow('prompt_templates', { owner_id: owner, name: row.title, prompt: row.prompt, category: row.category, tags: row.tags, model: row.model,
      effort: row.effort, permission_profile: row.permission_profile, project_id: row.project_id })
  }, 'Saved as a template')
  const exportMarkdown = () => {
    const row = toRow(values)
    download(fileName(row.title), toMarkdown({ ...row, model: row.model ?? undefined, effort: row.effort ?? undefined, permission_profile: row.permission_profile ?? undefined }))
  }
  const done = (id: string) => navigate(values.queue_id ? `/queues/${values.queue_id}` : `/tasks/${id}`)

  const state = saving ? 'Saving' : dirty ? (localAt ? `Only on this device, saved ${formatAgo(localAt, now)}` : 'Not saved yet')
    : cloudAt ? `Synced ${formatAgo(cloudAt, now)}` : task ? 'Synced' : ''

  return (
    <Page title={task ? 'Edit task' : 'New task'} back={task ? { to: `/tasks/${task.id}`, label: 'Task' } : { to: '/tasks', label: 'Tasks' }}
      meta={task && <TaskBadge status={task.status} />}
      actions={<>
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label="More actions"><Ellipsis /></Button></DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem disabled={!complete || template.isPending} onSelect={() => template.mutate()}><FileText />Save as template</DropdownMenuItem>
            <DropdownMenuItem onSelect={exportMarkdown}><FileDown />Export Markdown</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button variant="outline" disabled={!complete || saving || (!dirty && Boolean(task))}
          onClick={() => saveNow.mutate(false, { onSuccess: (id) => { if (!task) navigate(`/tasks/${id}/edit`, { replace: true }) } })}>{task && task.status !== 'draft' ? 'Save changes' : 'Save draft'}</Button>
        {(!task || ['draft', 'cancelled', 'skipped'].includes(task.status)) && <Button disabled={!complete || !values.prompt.trim() || saving || queue.isPending} onClick={() => queue.mutate(undefined, { onSuccess: done })}>Queue task</Button>}
      </>}>
      {recovered && (
        <Notice>
          <p className="font-medium">Restored unsaved changes from this device</p>
          <p className="mt-0.5 text-muted-foreground">Written {formatAgo(recovered.savedAt, now)}. They are not in the cloud yet.</p>
          <div className="mt-2 flex gap-2">
            <Button size="sm" variant="outline" onClick={() => setRecovered(null)}>Keep them</Button>
            <Button size="sm" variant="ghost" onClick={() => { clearDraft(owner, draftId); setValues(initial); setBase(task?.updated_at ?? null); setLocalAt(null); setRecovered(null) }}>Discard them</Button>
          </div>
        </Notice>
      )}
      {conflict && (
        <Notice tone="bad">
          <p className="font-medium">This task was changed somewhere else</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => { clearDraft(owner, draftId); location.reload() }}>Load the cloud version</Button>
            <Button size="sm" variant="destructive" onClick={() => saveNow.mutate(true)}>Overwrite it with mine</Button>
          </div>
        </Notice>
      )}
      <div className="grid min-w-0 gap-4 md:gap-5 lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_25rem]">
        <div className="grid min-w-0 content-start gap-3 md:gap-4">
          <Field label="Title"><Input value={values.title} maxLength={300} onChange={(e) => set({ title: e.target.value })} placeholder="Add touch controls" /></Field>
          <PromptEditor value={values.prompt} onChange={(prompt) => set({ prompt })} status={state} />
        </div>
        <div className="grid min-w-0 content-start gap-4 md:gap-5">
          <Section title="Where it runs">
            <Card className="grid gap-3 md:gap-4 p-3 md:p-4">
              <Field label="Project">
                <Select value={values.project_id} onChange={(e) => place(e.target.value, null)}>
                  {projects.filter((p) => p.status === 'active' || p.id === values.project_id).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </Select>
              </Field>
              <Field label="Queue" hint={queueQuery.isError && !queueQuery.data ? 'The queues could not be loaded.' : values.queue_id ? 'Runs in the queue’s order.' : 'Runs on its own.'}>
                <Select value={values.queue_id ?? ''} onChange={(e) => place(queues.find((q) => q.id === e.target.value)?.project_id ?? values.project_id, e.target.value || null)}>
                  <option value="">No queue</option>
                  {values.queue_id && !ownQueues.some((q) => q.id === values.queue_id) && <option value={values.queue_id}>{queueQuery.data ? 'Archived or deleted queue' : 'Loading'}</option>}
                  {ownQueues.map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}
                  {otherProjects.map((p) => (
                    <optgroup key={p.id} label={`Changes the project to ${p.name}`}>
                      {queues.filter((q) => q.project_id === p.id).map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}
                    </optgroup>
                  ))}
                </Select>
              </Field>
              {task ? <Dependencies task={task} /> : <p className="text-xs text-muted-foreground">Save the draft to add dependencies on other tasks.</p>}
            </Card>
          </Section>
          <Section title="How it runs">
            <Card className="p-3 md:p-4"><TaskSettingsFields value={values} onChange={set} project={project} inQueue={Boolean(values.queue_id)} /></Card>
          </Section>
          <Section title="Organise">
            <Card className="grid gap-3 md:gap-4 p-3 md:p-4">
              <Field label="Category"><Input value={values.category} maxLength={100} onChange={(e) => set({ category: e.target.value })} /></Field>
              <Field label="Tags" hint="Separate tags with commas."><Input value={values.tags} onChange={(e) => set({ tags: e.target.value })} /></Field>
              <Field label="Priority" hint="Higher runs first among tasks that are ready.">
                <Input type="number" min={-100} max={100} value={values.priority} onChange={(e) => set({ priority: Math.max(-100, Math.min(100, Number(e.target.value) || 0)) })} />
              </Field>
              <SwitchField label="Keep cloud logs" hint="Exclude this task from automatic log cleanup." checked={values.keep_logs} onChange={(keep_logs) => set({ keep_logs })} />
            </Card>
          </Section>
        </div>
      </div>
    </Page>
  )
}

function Dependencies({ task }: { task: Task }) {
  const owner = useUserId()
  const links = useDependencies(task.id)
  const candidates = useTasks({ page: 0, statuses: ['draft', 'scheduled', 'queued', 'running', 'retry_wait', 'blocked', 'failed', 'interrupted'] })
  const add = useAction((id: string) => insertRow('task_dependencies', { owner_id: owner, task_id: task.id, depends_on_task_id: id }))
  const remove = useAction((id: string) => deleteRow('task_dependencies', id))
  const used = new Set([task.id, ...(links.data ?? []).map((l) => l.id)])
  return (
    <div className="grid gap-2">
      <Field label="Runs after" hint={task.queue_id ? 'The queue’s order already applies. Add only dependencies beyond it.' : undefined}>
        <Select value="" disabled={add.isPending} onChange={(e) => e.target.value ? add.mutate(e.target.value) : toast.dismiss()}>
          <option value="">Add a task</option>
          {candidates.data?.rows.filter((t) => !used.has(t.id)).map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
        </Select>
      </Field>
      {links.data?.map((link) => (
        <div key={link.linkId} className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate">{link.title}</span>{link.status && <TaskBadge status={link.status} />}
          <Button variant="ghost" size="icon" aria-label={`Remove dependency on ${link.title}`} onClick={() => remove.mutate(link.linkId)}><Trash2 /></Button>
        </div>
      ))}
    </div>
  )
}
