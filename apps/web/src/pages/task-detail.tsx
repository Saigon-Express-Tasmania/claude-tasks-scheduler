import { Ban, FilePen, Play, RotateCw, SkipForward } from 'lucide-react'
import { Suspense, lazy, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { Card, Empty, Facts, Loaded, Loading, Notice, Page, Section } from '@/components/common'
import { LogViewer } from '@/components/log-viewer'
import { PROFILES } from '@/components/settings-fields'
import { TaskBadge } from '@/components/status'
import { TaskMenu, can, useTaskActions } from '@/components/task-actions'
import { Button } from '@/components/ui/button'
import { Select, SwitchField } from '@/components/ui/form'
import { Tabs } from '@/components/ui/tabs'
import { FAILURE_LABELS, describeWait, formatDateTime, formatDuration, humanize } from '@/lib/format'
import { fileName } from '@/lib/markdown-import'
import { rpc, updateRow, useAction, useAttempts, useCancelCommand, useProjects, useQueues, useTask, useTimezone, useWaitReasons, useWorkers } from '@/lib/query'
import type { Attempt, Task } from '@/lib/types'
import { useNow } from '@/lib/use-now'
import { useConfirm } from '@/components/confirm'

const Markdown = lazy(() => import('@/components/markdown'))
const Rendered = ({ text }: { text: string }) => <Card className="p-4"><Suspense fallback={<Loading />}><Markdown text={text} /></Suspense></Card>

export default function TaskDetail() {
  const { id = '' } = useParams()
  const query = useTask(id)
  return (
    <Loaded query={query}>
      {(task) => task ? <Detail key={task.id} task={task} />
        : <Page title="Task" back={{ to: '/tasks', label: 'Tasks' }}><Empty title="This task does not exist">It may have been deleted.</Empty></Page>}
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
  const [chosen, setChosen] = useState<string | null>(null)
  const attempt = attempts.find((a) => a.id === chosen) ?? attempts[0]
  const running = task.status === 'running'
  const [tab, setTab] = useState<'log' | 'result' | 'prompt' | 'changes'>(task.status === 'completed' ? 'result' : task.attempt_count ? 'log' : 'prompt')
  const keep = useAction((value: boolean) => updateRow('tasks', task.id, { keep_logs: value }), 'Saved')

  return (
    <Page title={task.title} back={queue ? { to: `/queues/${queue.id}`, label: queue.name } : { to: '/tasks', label: 'Tasks' }}
      meta={<>
        <TaskBadge status={task.status} cancelling={Boolean(task.cancel_requested_at)} />
        {project && <Link to={`/projects/${project.id}`} className="hover:text-foreground">{project.name}</Link>}
        {worker && <Link to={`/machines/${worker.id}`} className="hover:text-foreground">{worker.name}</Link>}
        {[task.category, ...task.tags].filter(Boolean).map((tag) => <span key={tag}>#{tag}</span>)}
      </>}
      actions={<>
        {can.edit(task.status) && <Button variant="outline" asChild><Link to={`/tasks/${task.id}/edit`}><FilePen />Edit</Link></Button>}
        {['failed', 'blocked', 'interrupted'].includes(task.status) && <Button variant="outline" disabled={actions.pending} onClick={actions.skip}><SkipForward />Skip</Button>}
        {['failed', 'blocked', 'interrupted', 'cancelled', 'skipped'].includes(task.status) && <Button disabled={actions.pending} onClick={() => actions.retry()}><RotateCw />Retry</Button>}
        {can.run(task.status) && <Button disabled={actions.pending} onClick={actions.run}><Play />Run now</Button>}
        {running && !task.cancel_requested_at && <Button variant="destructive" disabled={actions.pending} onClick={actions.cancel}><Ban />Stop task</Button>}
        <TaskMenu task={task} onDeleted={() => navigate('/tasks')} />
      </>}>
      <WaitReasons task={task} />
      <CancelProgress task={task} />
      <LostContact task={task} attempt={attempts.find((a) => a.id === task.current_attempt_id)} now={now} />
      {task.failure_reason && !running && (
        <Notice tone={task.status === 'failed' ? 'bad' : task.status === 'retry_wait' || task.status === 'skipped' ? 'waiting' : 'hold'}>
          <p className="font-medium">{task.failure_class ? FAILURE_LABELS[task.failure_class] : 'Not completed'}</p>
          <p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">{task.failure_reason}</p>
          {task.failure_class === 'authentication_required' && <p className="mt-1.5">On the machine, run <code className="font-mono text-xs">claude auth login</code>, resume the machine, then retry this task.</p>}
          {task.status === 'interrupted' && <p className="mt-1.5">Files may have been partly changed. Retry continues in the same Claude session and starts by checking the project.</p>}
        </Notice>
      )}
      {running && task.progress && <p className="truncate font-mono text-xs text-muted-foreground"><span className="text-running">▸</span> {task.progress}</p>}

      <Card className="p-4">
        <Facts items={[
          ['Duration', running && task.started_at ? formatDuration(now - Date.parse(task.started_at)) : formatDuration(attempt?.duration_ms)],
          ['Model', attempt?.model ?? task.model ?? project?.default_model ?? 'Claude default'],
          ['Effort', humanize(attempt?.effort ?? task.effort ?? project?.default_effort ?? 'Claude default')],
          ['Permissions', project && PROFILES[task.permission_profile ?? project.default_permission_profile].label],
          ['Machine', worker?.name],
          ['Scheduled start', formatDateTime(task.scheduled_at ?? queue?.scheduled_at, zone)],
          ['Started', formatDateTime(task.started_at, zone)],
          ['Finished', formatDateTime(task.finished_at, zone)],
          ['Attempts', task.attempt_count],
          ['Turns', attempt?.num_turns],
          ['Claude session', task.claude_session_id && <button type="button" className="max-w-full truncate font-mono text-xs underline underline-offset-2" title="Copy the session ID" onClick={() => navigator.clipboard?.writeText(task.claude_session_id!)}>{task.claude_session_id.slice(0, 8)}</button>],
        ]} />
      </Card>

      <div className="flex flex-wrap items-end justify-between gap-2">
        <Tabs label="Task details" value={tab} onChange={setTab} className="flex-1" items={[
          { value: 'log', label: 'Log' }, { value: 'result', label: 'Result' }, { value: 'changes', label: 'Changes and tests' }, { value: 'prompt', label: 'Prompt' }]} />
        {attempts.length > 1 && tab !== 'prompt' && (
          <Select className="w-auto" aria-label="Attempt" value={attempt?.id} onChange={(e) => setChosen(e.target.value)}>
            {attempts.map((a) => <option key={a.id} value={a.id}>Attempt {a.attempt_number}: {a.failure_class ? FAILURE_LABELS[a.failure_class] : humanize(a.status)}</option>)}
          </Select>
        )}
      </div>
      {tab === 'prompt' && (task.prompt ? <Rendered text={task.prompt} /> : <Empty title="The prompt is empty" />)}
      {tab === 'result' && <Result task={task} />}
      {tab === 'changes' && <Changes attempt={attempt} />}
      {tab === 'log' && (attempt
        ? <div className="grid gap-3">
            <LogViewer key={attempt.id} attemptId={attempt.id} live={attempt.id === task.current_attempt_id && running} name={fileName(task.title).slice(0, -3)} />
            <SwitchField label="Keep cloud logs" hint="Exclude this task from automatic log cleanup. Its record and result are always kept." checked={task.keep_logs} disabled={keep.isPending} onChange={(v) => keep.mutate(v)} />
          </div>
        : <Empty title="Nothing has run yet">The log appears here once the machine starts this task.</Empty>)}
    </Page>
  )
}

function WaitReasons({ task }: { task: Task }) {
  const waiting = ['queued', 'scheduled', 'retry_wait'].includes(task.status)
  const reasons = useWaitReasons(task.id, waiting).data
  const zone = useTimezone()
  if (!waiting || !reasons) return null
  return (
    <Notice>
      <p className="font-medium">{reasons.length ? 'Why this is waiting' : 'Ready. The machine starts it at its next check.'}</p>
      {reasons.length > 0 && <ul className="mt-1 grid gap-0.5 text-muted-foreground">{reasons.map((r, i) => (
        <li key={i}>{r.task_id ? <Link className="underline underline-offset-2" to={`/tasks/${r.task_id}`}>{describeWait(r, zone)}</Link> : describeWait(r, zone)}</li>
      ))}</ul>}
    </Notice>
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
    <div className="grid gap-5">
      {tests && (
        <Section title="Tests">
          <Card className="grid gap-3 p-4">
            <p><span className={tests.passed ? 'text-good' : 'text-bad'}>{tests.passed ? 'Passed' : `Failed (exit code ${tests.exit_code ?? 'none'})`}</span> <code className="ml-1 font-mono text-xs">{tests.command}</code> <span className="text-muted-foreground">{formatDuration(tests.duration_ms)}</span></p>
            {tests.output_tail && <pre className="max-h-72 overflow-auto rounded-md bg-terminal p-3 font-mono text-xs whitespace-pre-wrap text-white/85">{tests.output_tail}</pre>}
          </Card>
        </Section>
      )}
      {git && (
        <Section title="Git">
          <Card className="grid gap-4 p-4">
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
