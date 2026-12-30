import { Ban, ChevronDown, FilePen, MessageCircleQuestionMark, Pencil, Play, RotateCw, SkipForward, Zap } from 'lucide-react'
import { type ReactNode, Suspense, lazy, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { Card, Empty, Facts, Loaded, Loading, Notice, Page, Section, TITLE } from '@/components/common'
import { LogViewer } from '@/components/log-viewer'
import { QuestionList, QuestionRows, useAnswer } from '@/components/questions'
import { PROFILES } from '@/components/settings-fields'
import { TaskBadge } from '@/components/status'
import { TaskMenu, can, useTaskActions } from '@/components/task-actions'
import { TaskEffort, TaskModel, TextSetting, useTaskField } from '@/components/task-fields'
import { Button } from '@/components/ui/button'
import { Field, Input, Select, SwitchField } from '@/components/ui/form'
import { Tabs } from '@/components/ui/tabs'
import { FAILURE_LABELS, formatDateTime, formatDuration, humanize, parseTags } from '@/lib/format'
import { fileName } from '@/lib/markdown-import'
import { rpc, useAction, useAttempts, useCancelCommand, useProjects, useQueues, useTask, useTaskQuestions, useTimezone, useWorkers } from '@/lib/query'
import type { Attempt, PermissionProfile, Project, Task } from '@/lib/types'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'
import { useConfirm } from '@/components/confirm'
import { WaitReasons } from '@/components/wait-reasons'

const Markdown = lazy(() => import('@/components/markdown'))
const Rendered = ({ text }: { text: string }) => <Card className="p-3 md:p-4"><Suspense fallback={<Loading />}><Markdown text={text} /></Suspense></Card>

export default function TaskDetail() {
  const { id = '' } = useParams()
  const query = useTask(id)
  return (
    <Loaded query={query}>
      {(task) => task ? <Detail key={task.id} task={task} />
        : <Page title="Task" back={{ to: '/tasks', label: 'Tasks' }}><Empty title="This task does not exist">It may have been archived or deleted.</Empty></Page>}
    </Loaded>
  )
}

function Detail({ task }: { task: Task }) {
  const navigate = useNavigate()
  const zone = useTimezone()
  const now = useNow()
  const actions = useTaskActions(task)
  const project = useProjects().data?.find((p) => p.id === task.project_id)
  const queue = useQueues().data?.find((q) => q.id === task.queue_id)
  const worker = useWorkers().data?.find((w) => w.id === project?.worker_id)
  const attempts = useAttempts(task.id, `${task.attempt_count}-${task.status}`).data ?? []
  const questions = useTaskQuestions(task.id, `${task.attempt_count}-${task.status}`).data ?? []
  const open = questions.filter((q) => q.status === 'open')
  const answer = useAnswer()
  const [chosen, setChosen] = useState<string | null>(null)
  const attempt = attempts.find((a) => a.id === chosen) ?? attempts[0]
  const running = task.status === 'running'
  const [tab, setTab] = useState<'log' | 'result' | 'prompt' | 'changes' | 'questions'>(task.status === 'completed' ? 'result' : task.attempt_count ? 'log' : 'prompt')
  const keep = useTaskField(task, 'keep_logs')
  const editable = can.edit(task.status)
  const limited = can.ignoreLimit(task.status, task.failure_class, Boolean(worker?.usage_limited_until && Date.parse(worker.usage_limited_until) > now))

  return (
    <Page title={task.title} heading={editable && <Title task={task} />} back={queue ? { to: `/queues/${queue.id}`, label: queue.name } : { to: '/tasks', label: 'Tasks' }}
      meta={<>
        <TaskBadge status={task.status} cancelling={Boolean(task.cancel_requested_at)} />
        {project && <Link to={`/projects/${project.id}`} className="hover:text-foreground">{project.name}</Link>}
        {worker && <Link to={`/machines/${worker.id}`} className="hover:text-foreground">{worker.name}</Link>}
        {[task.category, ...task.tags].filter(Boolean).map((tag) => <span key={tag}>#{tag}</span>)}
      </>}
      actions={<>
        {editable && <Button variant="outline" asChild><Link to={`/tasks/${task.id}/edit`}><FilePen />Edit</Link></Button>}
        {['failed', 'blocked', 'interrupted'].includes(task.status) && <Button variant="outline" disabled={actions.pending} onClick={actions.skip}><SkipForward />Skip</Button>}
        {/* Without an answer, a retry stays possible in the menu. */}
        {open.length > 0 ? <Button onClick={() => answer(open[0])}><MessageCircleQuestionMark />Answer</Button>
          : ['failed', 'blocked', 'interrupted', 'cancelled', 'skipped'].includes(task.status) && <Button disabled={actions.pending} onClick={() => actions.retry()}><RotateCw />Retry</Button>}
        {limited ? <Button disabled={actions.pending} onClick={actions.ignoreLimit}><Zap />{task.status === 'queued' ? 'Ignore limit' : 'Ignore limit and retry'}</Button>
          : can.run(task.status) && <Button disabled={actions.pending} onClick={actions.run}><Play />Run now</Button>}
        {running && !task.cancel_requested_at && <Button variant="destructive" disabled={actions.pending} onClick={actions.cancel}><Ban />Stop task</Button>}
        <TaskMenu task={task} onDeleted={() => navigate('/tasks')} />
      </>}>
      <WaitReasons task={task} />
      <CancelProgress task={task} />
      <LostContact task={task} attempt={attempts.find((a) => a.id === task.current_attempt_id)} now={now} />
      {open.length > 0 ? (
        <Notice tone="hold">
          <p className="font-medium">{open.length === 1 ? 'Claude has a question' : `Claude has ${open.length} questions`}</p>
          {task.failure_reason !== open[0].question && <p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">{task.failure_reason}</p>}
          <p className="mt-0.5 text-muted-foreground">The task continues in the same Claude session after your {open.length > 1 && 'last '}answer.</p>
          <div className="mt-2.5 rounded-lg border bg-card"><QuestionRows questions={open} /></div>
        </Notice>
      ) : task.failure_reason && !running && (
        <Notice tone={task.status === 'failed' ? 'bad' : task.status === 'retry_wait' || task.status === 'skipped' ? 'waiting' : 'hold'}>
          <p className="font-medium">{task.failure_class ? FAILURE_LABELS[task.failure_class] : 'Not completed'}</p>
          <p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">{task.failure_reason}</p>
          {task.failure_class === 'authentication_required' && <p className="mt-1.5">On the machine, run <code className="font-mono text-xs">claude auth login</code>, resume the machine, then retry this task.</p>}
          {task.status === 'interrupted' && <p className="mt-1.5">Files may have been partly changed. Retry continues in the same Claude session and starts by checking the project.</p>}
        </Notice>
      )}
      {running && task.progress && <p className="truncate font-mono text-xs text-muted-foreground"><span className="text-running">▸</span> {task.progress}</p>}

      <Details>
        {editable && <Settings task={task} project={project} />}
        <Facts className="p-3 md:p-4" items={[
          ['Duration', running && task.started_at ? formatDuration(now - Date.parse(task.started_at)) : formatDuration(attempt?.duration_ms)],
          // While the settings above can be changed, these say what the shown attempt really used.
          ...(!editable || attempt ? [
            [editable ? 'Model used' : 'Model', attempt?.model ?? task.model ?? project?.default_model ?? 'Claude default'],
            [editable ? 'Effort used' : 'Effort', humanize(attempt?.effort ?? task.effort ?? project?.default_effort ?? 'Claude default')],
          ] as [string, string][] : []),
          ...(!editable ? [['Permissions', project && PROFILES[task.permission_profile ?? project.default_permission_profile].label], ['Priority', task.priority]] as [string, ReactNode][] : []),
          ['Machine', worker?.name],
          ['Scheduled start', formatDateTime(task.scheduled_at ?? queue?.scheduled_at, zone)],
          ['Started', formatDateTime(task.started_at, zone)],
          ['Finished', formatDateTime(task.finished_at, zone)],
          ['Attempts', task.attempt_count],
          ['Turns', attempt?.num_turns],
          ['Claude session', task.claude_session_id && <button type="button" className="max-w-full truncate font-mono text-xs underline underline-offset-2" title="Copy the session ID" onClick={() => navigator.clipboard?.writeText(task.claude_session_id!)}>{task.claude_session_id.slice(0, 8)}</button>],
        ]} />
      </Details>

      <div className="flex flex-wrap items-end justify-between gap-2">
        <Tabs label="Task details" value={tab} onChange={setTab} className="flex-1" items={[
          { value: 'log', label: 'Log' }, { value: 'result', label: 'Result' }, { value: 'changes', label: 'Changes and tests' },
          ...(questions.length ? [{ value: 'questions' as const, label: 'Questions' }] : []), { value: 'prompt', label: 'Prompt' }]} />
        {attempts.length > 1 && tab !== 'prompt' && tab !== 'questions' && (
          <Select className="w-auto" aria-label="Attempt" value={attempt?.id} onChange={(e) => setChosen(e.target.value)}>
            {attempts.map((a) => <option key={a.id} value={a.id}>Attempt {a.attempt_number}: {a.failure_class ? FAILURE_LABELS[a.failure_class] : humanize(a.status)}</option>)}
          </Select>
        )}
      </div>
      {tab === 'prompt' && (task.prompt ? <Rendered text={task.prompt} /> : <Empty title="The prompt is empty" />)}
      {tab === 'questions' && <QuestionList questions={questions} showTask={false} />}
      {tab === 'result' && <Result task={task} />}
      {tab === 'changes' && <Changes attempt={attempt} />}
      {tab === 'log' && (attempt
        ? <div className="grid gap-3">
            <LogViewer key={attempt.id} attemptId={attempt.id} live={attempt.id === task.current_attempt_id && running} name={fileName(task.title).slice(0, -3)} />
            <SwitchField label="Keep cloud logs" hint="Exclude this task from automatic log cleanup. Its record and result are always kept." checked={keep.value ?? false} disabled={keep.pending} onChange={(v) => keep.save(v)} />
          </div>
        : <Empty title="Nothing has run yet">The log appears here once the machine starts this task.</Empty>)}
    </Page>
  )
}

/** On phones this waits behind one line, so that the log and the result are close to the top. */
function Details({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <Card>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full items-center justify-between gap-2 px-3 py-2 font-medium md:hidden">
        Settings and details<ChevronDown className={cn('size-4 text-muted-foreground transition-transform', open && 'rotate-180')} />
      </button>
      <div className={cn('divide-y md:block', open ? 'border-t md:border-t-0' : 'hidden')}>{children}</div>
    </Card>
  )
}

function Title({ task }: { task: Task }) {
  const [text, setText] = useState<string | null>(null)
  const { value, save, pending } = useTaskField(task, 'title')
  if (text === null) {
    return (
      <div className="flex min-w-0 items-center gap-1">
        <h1 className={TITLE}>{value}</h1>
        <Button variant="ghost" size="icon" className="text-muted-foreground" aria-label="Edit title" onClick={() => setText(task.title)}><Pencil /></Button>
      </div>
    )
  }
  const next = text.trim()
  // Stays open if it could not be saved, so that nothing typed is lost.
  const submit = () => { if (next === task.title) setText(null); else if (next && !pending) save(next, { onSuccess: () => setText(null) }) }
  return (
    <div className="flex w-full max-w-2xl min-w-0 gap-2">
      <h1 className="sr-only">{task.title}</h1>
      <Input autoFocus aria-label="Title" maxLength={300} className="bg-card font-semibold" value={text} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') submit(); else if (e.key === 'Escape') setText(null) }} />
      <Button disabled={!next || pending} onClick={submit}>Save</Button>
      <Button variant="outline" onClick={() => setText(null)}>Cancel</Button>
    </div>
  )
}

/** What can be changed without opening the editor. Each field is saved by itself. */
function Settings({ task, project }: { task: Task; project: Project | undefined }) {
  const confirm = useConfirm()
  const permissions = useTaskField(task, 'permission_profile')
  const priority = useTaskField(task, 'priority')
  const category = useTaskField(task, 'category')
  const tags = useTaskField(task, 'tags')
  const setPermissions = async (profile: PermissionProfile | null) => {
    if (profile === 'trusted' && !await confirm({ title: 'Skip all permission checks?', action: 'Use trusted profile', destructive: true,
      description: 'Claude Code can then run any command as the worker’s user without asking when this task runs. The machine must allow it for this directory or have full access.' })) return
    permissions.save(profile)
  }
  return (
    <div className="grid grid-cols-2 gap-3 md:gap-4 p-3 md:p-4 sm:grid-cols-3">
      <Field label="Model"><TaskModel task={task} /></Field>
      <Field label="Effort"><TaskEffort task={task} className="pr-2" /></Field>
      <Field label="Permissions" className="col-span-2 sm:col-span-1">
        <Select className={permissions.value ? 'pr-2' : 'pr-2 text-muted-foreground'} value={permissions.value ?? ''} onChange={(e) => setPermissions((e.target.value || null) as PermissionProfile | null)}>
          <option value="">Default{project && ` (${PROFILES[project.default_permission_profile].label})`}</option>
          {Object.entries(PROFILES).map(([key, { label }]) => <option key={key} value={key}>{label}</option>)}
        </Select>
      </Field>
      <Field label="Priority"><TextSetting type="number" min={-100} max={100} value={String(priority.value)} onSave={(text) => priority.save(Math.max(-100, Math.min(100, Math.round(Number(text)) || 0)))} /></Field>
      <Field label="Category"><TextSetting maxLength={100} placeholder="None" value={category.value ?? ''} onSave={(text) => category.save(text)} /></Field>
      <Field label="Tags" className="col-span-2 sm:col-span-1"><TextSetting placeholder="input, mobile" value={(tags.value ?? []).join(', ')} onSave={(text) => tags.save(parseTags(text))} /></Field>
    </div>
  )
}

/** Says exactly how far a cancellation got, instead of implying it already happened. */
function CancelProgress({ task }: { task: Task }) {
  const active = task.status === 'running' && Boolean(task.cancel_requested_at)
  const command = useCancelCommand(task.id, active).data
  const zone = useTimezone()
  if (!active) return null
  const text = command?.status === 'acknowledged' ? 'The machine received it and is stopping Claude Code.'
    : command?.status === 'delivered' ? 'The machine picked it up.'
      : 'Not delivered yet. The machine picks it up at its next check. If it is offline, the task may still be running.'
  return <Notice><p className="font-medium">Cancellation requested {formatDateTime(task.cancel_requested_at, zone)}</p><p className="mt-0.5 text-muted-foreground">{text}</p></Notice>
}

function LostContact({ task, attempt, now }: { task: Task; attempt: Attempt | undefined; now: number }) {
  const confirm = useConfirm()
  const mark = useAction(() => rpc('mark_task_interrupted', { p_task_id: task.id }), 'Marked as interrupted')
  const zone = useTimezone()
  if (task.status !== 'running' || !attempt || Date.parse(attempt.lease_expires_at) > now) return null
  return (
    <Notice tone="hold">
      <p className="font-medium">No contact with the machine</p>
      <p className="mt-0.5 text-muted-foreground">Its last confirmation expired {formatDateTime(attempt.lease_expires_at, zone)}. The task may still be running there, and its result arrives when the machine reconnects.</p>
      <Button className="mt-2" size="sm" variant="outline" disabled={mark.isPending} onClick={async () => {
        if (await confirm({ title: 'Give up on this execution?', action: 'Mark as interrupted', destructive: true, description: 'Do this only if the machine will not come back. If it does, it stops the task and its result is not accepted.' })) mark.mutate()
      }}>Mark as interrupted</Button>
    </Notice>
  )
}

function Result({ task }: { task: Task }) {
  if (task.result_summary) return <Rendered text={task.result_summary} />
  return <Empty title={task.status === 'running' ? 'Still working' : 'No result'}>{task.status === 'running' ? 'Claude’s final summary appears here when the task ends.' : 'Claude did not produce a final summary.'}</Empty>
}

function Changes({ attempt }: { attempt: Attempt | undefined }) {
  const git = attempt?.git_info
  const tests = attempt?.test_result
  if (!git && !tests) return <Empty title="Nothing recorded">Turn on Git protection or set a test command in the project to see changes and test results here.</Empty>
  return (
    <div className="grid gap-4 md:gap-5">
      {tests && (
        <Section title="Tests">
          <Card className="grid gap-3 p-3 md:p-4">
            <p><span className={tests.passed ? 'text-good' : 'text-bad'}>{tests.passed ? 'Passed' : `Failed (exit code ${tests.exit_code ?? 'none'})`}</span> <code className="ml-1 font-mono text-xs">{tests.command}</code> <span className="text-muted-foreground">{formatDuration(tests.duration_ms)}</span></p>
            {tests.output_tail && <pre className="max-h-72 overflow-auto rounded-md bg-terminal p-3 font-mono text-xs whitespace-pre-wrap text-white/85">{tests.output_tail}</pre>}
          </Card>
        </Section>
      )}
      {git && (
        <Section title="Git">
          <Card className="grid gap-3 md:gap-4 p-3 md:p-4">
            <Facts items={[
              ['Branch', git.task_branch ?? git.after?.branch ?? git.before?.branch], ['Started from', git.before?.commit?.slice(0, 10)],
              ['Commit', git.task_commit?.slice(0, 10) ?? 'Not committed'], ['Uncommitted before', `${git.before?.dirty_files ?? 0} files`]]} />
            {(git.commit_skipped || git.error) && <p className="text-waiting">{git.commit_skipped ?? git.error}</p>}
            {git.diff_stat && <p>{git.diff_stat}</p>}
            {git.changed_files?.length ? <ul className="grid gap-0.5 font-mono text-xs">{git.changed_files.map((f) => <li key={f}>{f}</li>)}</ul> : <p className="text-muted-foreground">No changed files.</p>}
            {(git.changed_count ?? 0) > (git.changed_files?.length ?? 0) && <p className="text-muted-foreground">and {git.changed_count! - git.changed_files!.length} more</p>}
          </Card>
        </Section>
      )}
    </div>
  )
}
