import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { Card, Empty, Loaded, Loading, Page, Section } from '@/components/common'
import { useConfirm } from '@/components/confirm'
import { EFFORTS, GIT_MODES, ModelField, ModelList, PROFILES } from '@/components/settings-fields'
import { Button } from '@/components/ui/button'
import { Field, Input, Select, SwitchField, Textarea } from '@/components/ui/form'
import { useUserId } from '@/lib/auth'
import { humanize } from '@/lib/format'
import { deleteRow, insertRow, updateRow, useAction, useProjects, useWorkers } from '@/lib/query'
import type { Project, Worker } from '@/lib/types'

const BLANK: Omit<Project, 'id'> = {
  worker_id: '', name: '', description: '', status: 'active', local_path: '', git_url: null, default_model: null, default_effort: null,
  default_permission_profile: 'restricted', instructions: '', default_timeout_minutes: 120, default_max_attempts: 3, retry_backoff_seconds: 60,
  test_command: null, run_tests: true, git_checkpoint: 'record', git_commit: false, auto_resume_interrupted: false, max_concurrency: 1,
}

const FULL_ACCESS_HINTS = {
  restricted: 'Only the approved tools on the machine, even though it has full access. Choose Trusted to skip all permission checks.',
  trusted: 'Skips all permission checks. This machine allows it everywhere.',
}

export default function ProjectForm() {
  const { id } = useParams()
  const projects = useProjects()
  const workers = useWorkers()
  if (!projects.data || !workers.data) return <Page title="Project"><Loaded query={projects.data ? workers : projects}>{() => <Loading />}</Loaded></Page>
  const project = projects.data.find((p) => p.id === id)
  const usable = workers.data.filter((w) => w.status !== 'revoked' || w.id === project?.worker_id)
  if (id && !project) return <Page title="Project" back={{ to: '/projects', label: 'Projects' }}><Empty title="This project does not exist" /></Page>
  if (!usable.length) return <Page title="New project" back={{ to: '/projects', label: 'Projects' }}><Empty title="Register a machine first" action={<Button asChild><Link to="/machines">Go to machines</Link></Button>}>Every project lives in a directory on one machine.</Empty></Page>
  return <Form key={id ?? 'new'} project={project} workers={usable} />
}

function Form({ project, workers }: { project?: Project; workers: Worker[] }) {
  const owner = useUserId()
  const navigate = useNavigate()
  const confirm = useConfirm()
  const [form, setForm] = useState<Omit<Project, 'id'>>(() => {
    if (!project) return { ...BLANK, worker_id: workers[0].id }
    const { id: _, ...rest } = project
    return rest
  })
  const set = (patch: Partial<typeof form>) => setForm({ ...form, ...patch })
  const worker = workers.find((w) => w.id === form.worker_id)
  const path = form.local_path.trim()
  const fullAccess = worker?.allowed_paths.includes('/') ?? false
  const listed = fullAccess || worker?.allowed_paths.some((p) => path === p || path.startsWith(`${p}/`))
  const save = useAction(async (patch: Partial<Project>) => {
    const row = { ...form, name: form.name.trim(), local_path: path.length > 1 ? path.replace(/\/+$/, '') : path, ...patch }
    if (project) { await updateRow('projects', project.id, row); return project.id }
    return (await insertRow<{ id: string }>('projects', { ...row, owner_id: owner })).id
  }, project ? 'Saved' : 'Project created')
  const remove = useAction(() => deleteRow('projects', project!.id), 'Deleted')
  const count = (key: 'default_timeout_minutes' | 'default_max_attempts' | 'retry_backoff_seconds' | 'max_concurrency', min: number, max: number) => ({
    type: 'number', inputMode: 'numeric' as const, min, max, value: form[key], onChange: (e: { target: { value: string } }) => set({ [key]: Number(e.target.value) }),
    onBlur: () => set({ [key]: Math.min(max, Math.max(min, Math.round(form[key]) || min)) }),
  })

  return (
    <Page title={project ? project.name : 'New project'} back={{ to: '/projects', label: 'Projects' }} actions={<>
      {project && <Button variant="outline" asChild><Link to={`/tasks?project=${project.id}`}>Tasks</Link></Button>}
      <Button disabled={!form.name.trim() || !path.startsWith('/') || save.isPending} onClick={() => save.mutate({}, { onSuccess: () => navigate('/projects') })}>{project ? 'Save' : 'Create project'}</Button>
    </>}>
      <ModelList />
      <div className="grid gap-5 lg:grid-cols-2">
        <Section title="Location">
          <Card className="grid gap-4 p-4">
            <Field label="Name"><Input value={form.name} maxLength={200} onChange={(e) => set({ name: e.target.value })} placeholder="Space Miner" /></Field>
            <Field label="Machine"><Select value={form.worker_id} onChange={(e) => set({ worker_id: e.target.value })}>{workers.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</Select></Field>
            <Field label="Directory on the machine" hint={path && worker?.hostname && !listed
              ? <span className="text-waiting">Not in this machine’s allowlist. On the machine, run: <code className="font-mono">claude-scheduler-worker add-project {path}</code></span>
              : fullAccess ? 'This machine has full access: any directory its user can write to.' : 'The machine only accepts directories from its own allowlist.'}>
              <Input value={form.local_path} onChange={(e) => set({ local_path: e.target.value })} list="paths" placeholder="/home/dev/games/space-miner" className="font-mono" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
            </Field>
            <datalist id="paths">{worker?.allowed_paths.filter((p) => p !== '/').map((p) => <option key={p} value={p} />)}</datalist>
            <Field label="Git repository URL" hint="For your reference. The worker never clones or pushes."><Input value={form.git_url ?? ''} onChange={(e) => set({ git_url: e.target.value.trim() || null })} autoCapitalize="none" /></Field>
            <Field label="Description"><Textarea value={form.description} onChange={(e) => set({ description: e.target.value })} /></Field>
          </Card>
        </Section>
        <Section title="Defaults for tasks">
          <Card className="grid gap-4 p-4 sm:grid-cols-2">
            <ModelField value={form.default_model} onChange={(default_model) => set({ default_model })} fallback="Claude default" />
            <Field label="Reasoning effort"><Select value={form.default_effort ?? ''} onChange={(e) => set({ default_effort: e.target.value || null })}><option value="">Claude default</option>{EFFORTS.map((e) => <option key={e} value={e}>{humanize(e)}</option>)}</Select></Field>
            <Field label="Permissions" hint={fullAccess ? { ...FULL_ACCESS_HINTS, automatic: PROFILES.automatic.hint }[form.default_permission_profile] : PROFILES[form.default_permission_profile].hint} className="sm:col-span-2">
              <Select value={form.default_permission_profile} onChange={async (e) => {
                const value = e.target.value as Project['default_permission_profile']
                if (value === 'trusted' && !await confirm({ title: 'Skip all permission checks?', action: 'Use trusted profile', destructive: true, description: 'Claude Code can then run any command as the worker’s user without asking. Use it only on a dedicated or isolated machine. ' + (fullAccess ? 'This machine has full access, so it takes effect with the next task.' : 'It also has to be enabled on the machine for this directory.') })) return
                set({ default_permission_profile: value })
              }}>{Object.entries(PROFILES).map(([key, { label }]) => <option key={key} value={key}>{label}</option>)}</Select>
            </Field>
            <Field label="Time limit (minutes)"><Input {...count('default_timeout_minutes', 1, 1440)} /></Field>
            <Field label="Tasks at once" hint="Keep 1, so that queues of this project take turns. More would change the same files at once."><Input {...count('max_concurrency', 1, 16)} /></Field>
            <Field label="Attempts"><Input {...count('default_max_attempts', 1, 20)} /></Field>
            <Field label="First retry after (seconds)" hint="Doubles with every attempt."><Input {...count('retry_backoff_seconds', 5, 86400)} /></Field>
          </Card>
        </Section>
        <Section title="Verification and safety">
          <Card className="grid gap-4 p-4">
            <Field label="Test command" hint={`Runs after every task without a shell. ${fullAccess ? 'This machine allows every command.' : 'The exact command must be allowlisted on the machine.'}`}><Input value={form.test_command ?? ''} onChange={(e) => set({ test_command: e.target.value || null })} placeholder="npm test" className="font-mono" autoCapitalize="none" spellCheck={false} /></Field>
            <SwitchField label="Run tests after each task" hint="A task counts as completed only if they pass." checked={form.run_tests} disabled={!form.test_command} onChange={(run_tests) => set({ run_tests })} />
            <Field label="Git protection" hint={{ off: 'Changes are not recorded.', record: 'Records the branch, commit and changed files.', branch: 'Each task works on its own branch. Your changes are carried along.' }[form.git_checkpoint]}>
              <Select value={form.git_checkpoint} onChange={(e) => set({ git_checkpoint: e.target.value as Project['git_checkpoint'] })}>{Object.entries(GIT_MODES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</Select>
            </Field>
            <SwitchField label="Commit after a successful task" hint="Never pushes. Skipped if you had uncommitted changes, unless the task has its own branch." checked={form.git_commit} disabled={form.git_checkpoint === 'off'} onChange={(git_commit) => set({ git_commit })} />
            <SwitchField label="Resume by itself after an interruption" hint="After a restart, continue the same Claude session instead of waiting for you to inspect the project." checked={form.auto_resume_interrupted} onChange={(auto_resume_interrupted) => set({ auto_resume_interrupted })} />
          </Card>
        </Section>
        <Section title="Project instructions">
          <Card className="grid gap-3 p-4">
            <Field label="Added to every task of this project"><Textarea className="min-h-48 font-mono text-xs" value={form.instructions} maxLength={20000} onChange={(e) => set({ instructions: e.target.value })} placeholder="Godot 4 project. Run the headless tests with ./run-tests.sh." /></Field>
          </Card>
          {project && (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button variant="outline" disabled={save.isPending} onClick={() => save.mutate({ status: project.status === 'active' ? 'archived' : 'active' }, { onSuccess: () => navigate('/projects') })}>{project.status === 'active' ? 'Archive project' : 'Restore project'}</Button>
              <Button variant="destructive" disabled={remove.isPending} onClick={async () => {
                if (await confirm({ title: `Delete “${project.name}”?`, action: 'Delete project', destructive: true, description: 'Only possible while it has no tasks or queues. Files on the machine are not touched.' })) remove.mutate(undefined, { onSuccess: () => navigate('/projects') })
              }}>Delete</Button>
            </div>
          )}
        </Section>
      </div>
    </Page>
  )
}
