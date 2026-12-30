import { Ban, CalendarClock, Copy, Ellipsis, FileDown, FilePen, ListPlus, Play, Zap, RotateCcw, RotateCw, SkipForward, Trash2, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { deleteRow, isAsking, queryClient, rpc, unwrap, useAction } from '@/lib/query'
import { download, fileName, toMarkdown } from '@/lib/markdown-import'
import { supabase } from '@/lib/supabase'
import { ATTENTION, WAITING } from '@/lib/task-groups'
import type { FailureClass, TaskStatus, TaskSummary } from '@/lib/types'
import { useConfirm } from './confirm'
import { ScheduleDialog } from './schedule-dialog'
import { Button } from './ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './ui/overlay'

const REOPENABLE: TaskStatus[] = ['cancelled', 'skipped']

/** Mirrors the transitions the database accepts. */
export const can = {
  run: (s: TaskStatus) => s === 'draft' || WAITING.includes(s),
  /** For a queued task only to take back "Run now". Failed tasks are queued by a retry. */
  queue: (s: TaskStatus, runNow = false) => ['draft', 'scheduled', ...REOPENABLE].includes(s) || (s === 'queued' && runNow),
  schedule: (s: TaskStatus) => ['draft', 'scheduled', 'queued', ...REOPENABLE].includes(s),
  retry: (s: TaskStatus) => [...ATTENTION, ...REOPENABLE, 'retry_wait'].includes(s),
  /** `limited`: the machine is waiting for a limit, which also holds tasks that have not hit it themselves. */
  ignoreLimit: (s: TaskStatus, failure?: FailureClass | null, limited = false) => (s === 'retry_wait' && failure === 'rate_limited') || (s === 'queued' && limited),
  skip: (s: TaskStatus) => [...ATTENTION, ...WAITING, 'draft'].includes(s),
  cancel: (s: TaskStatus) => s === 'running' || WAITING.includes(s),
  edit: (s: TaskStatus) => s !== 'running' && s !== 'completed',
  draft: (s: TaskStatus) => WAITING.includes(s),
}

/** Asked before a retry that gives Claude no answer to its questions. */
export function retryWarning(tasks: readonly { id: string }[]) {
  const asking = tasks.filter((t) => isAsking(t.id)).length
  return asking ? {
    title: 'Retry without an answer?',
    description: `Claude has asked you something${tasks.length > 1 ? ` in ${asking} of these ${tasks.length} tasks` : ''}. Without an answer it may stop at the same point again.`,
  } : undefined
}

export function useTaskActions(task: TaskSummary) {
  const navigate = useNavigate()
  const confirm = useConfirm()
  const id = { p_task_id: task.id }
  const run = useAction(() => rpc('run_task_now', id), 'Queued. It starts at the machine’s next check.')
  const queue = useAction(() => rpc('queue_task', { ...id, p_scheduled_at: null }),
    task.queue_id ? 'Queued. It waits for its turn, and until the queue is started.' : 'Queued. It waits until its project is free, and for quiet hours to end.')
  const schedule = useAction((at: string) => rpc('queue_task', { ...id, p_scheduled_at: at }), 'Scheduled')
  const retry = useAction((fresh: boolean) => rpc('retry_task', { ...id, p_fresh: fresh }), 'Queued for another attempt')
  const ignoreLimit = useAction(() => rpc('ignore_usage_limit', id), 'Queued without waiting for the limit. If it still applies, the task waits again.')
  const skip = useAction(() => rpc('skip_task', id), 'Skipped')
  const cancel = useAction(() => rpc<string>('cancel_task', id),
    (result) => result === 'cancel_requested' ? 'Cancellation requested. The machine picks it up within seconds if it is online.' : 'Cancelled')
  const toDraft = useAction(() => rpc('unqueue_task', id), 'Moved back to drafts')
  const duplicate = useAction(() => rpc<string>('duplicate_task', id), 'Duplicated as a draft')
  const remove = useAction(() => deleteRow('tasks', task.id), 'Deleted')

  return {
    pending: [run, queue, schedule, retry, ignoreLimit, skip, cancel, toDraft, duplicate, remove].some((m) => m.isPending),
    queue: () => queue.mutate(),
    schedule: (at: string) => schedule.mutate(at),
    async retry(fresh = false) {
      const warning = retryWarning([task])
      if (!warning || await confirm({ ...warning, action: 'Retry anyway' })) retry.mutate(fresh)
    },
    ignoreLimit: () => ignoreLimit.mutate(),
    toDraft: () => toDraft.mutate(),
    async run() {
      if (task.queue_id && !await confirm({
        title: 'Run this task now?', action: 'Run now',
        description: 'It ignores the queue’s order, schedule and quiet hours. Explicit dependencies still apply, and it waits if the machine is busy.',
      })) return
      run.mutate()
    },
    async skip() {
      if (await confirm({ title: `Skip “${task.title}”?`, action: 'Skip task', description: 'Later tasks continue as if it had been completed.' })) skip.mutate()
    },
    async cancel() {
      if (task.status === 'running' && !await confirm({
        title: `Stop “${task.title}”?`, action: 'Stop task', destructive: true,
        description: 'Claude Code is stopped on the machine. Files it already changed stay as they are, and the queue pauses.',
      })) return
      cancel.mutate()
    },
    duplicate: () => duplicate.mutate(undefined, { onSuccess: (newId) => navigate(`/tasks/${newId}/edit`) }),
    async remove(after?: () => void) {
      if (await confirm({ title: `Delete “${task.title}”?`, action: 'Delete', destructive: true, description: 'The prompt is deleted permanently.' })) {
        remove.mutate(undefined, { onSuccess: after })
      }
    },
    async exportMarkdown() {
      const full = await queryClient.fetchQuery({ queryKey: ['export', task.id], queryFn: () => unwrap<{ prompt: string; model: string | null; effort: string | null; permission_profile: string | null }>(
        supabase.from('tasks').select('prompt,model,effort,permission_profile').eq('id', task.id).single()) })
      download(fileName(task.title), toMarkdown({ title: task.title, category: task.category, tags: task.tags, prompt: full.prompt,
        model: full.model ?? undefined, effort: full.effort ?? undefined, permission_profile: full.permission_profile ?? undefined }))
    },
  }
}

export function TaskMenu({ task, onDeleted }: { task: TaskSummary; onDeleted?: () => void }) {
  const actions = useTaskActions(task)
  const navigate = useNavigate()
  const [scheduling, setScheduling] = useState(false)
  const s = task.status
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label={`Actions for ${task.title}`} disabled={actions.pending}><Ellipsis /></Button></DropdownMenuTrigger>
        <DropdownMenuContent>
          {can.run(s) && <DropdownMenuItem onSelect={actions.run}><Play />Run now</DropdownMenuItem>}
          {can.ignoreLimit(s, task.failure_class) && <DropdownMenuItem onSelect={actions.ignoreLimit}><Zap />Ignore limit and retry</DropdownMenuItem>}
          {can.queue(s, task.run_now) && <DropdownMenuItem onSelect={actions.queue}><ListPlus />Queue</DropdownMenuItem>}
          {can.schedule(s) && <DropdownMenuItem onSelect={() => setScheduling(true)}><CalendarClock />Schedule</DropdownMenuItem>}
          {can.retry(s) && <DropdownMenuItem onSelect={() => actions.retry()}><RotateCw />Retry</DropdownMenuItem>}
          {can.retry(s) && <DropdownMenuItem onSelect={() => actions.retry(true)}><RotateCcw />Retry in a new session</DropdownMenuItem>}
          {can.skip(s) && <DropdownMenuItem onSelect={actions.skip}><SkipForward />Skip</DropdownMenuItem>}
          {can.draft(s) && <DropdownMenuItem onSelect={actions.toDraft}><Undo2 />Back to draft</DropdownMenuItem>}
          <DropdownMenuSeparator />
          {can.edit(s) && <DropdownMenuItem onSelect={() => navigate(`/tasks/${task.id}/edit`)}><FilePen />Edit</DropdownMenuItem>}
          <DropdownMenuItem onSelect={actions.duplicate}><Copy />Duplicate</DropdownMenuItem>
          <DropdownMenuItem onSelect={actions.exportMarkdown}><FileDown />Export Markdown</DropdownMenuItem>
          {(can.cancel(s) || s === 'draft') && <DropdownMenuSeparator />}
          {can.cancel(s) && <DropdownMenuItem destructive onSelect={actions.cancel}><Ban />{s === 'running' ? 'Stop task' : 'Cancel'}</DropdownMenuItem>}
          {s === 'draft' && <DropdownMenuItem destructive onSelect={() => actions.remove(onDeleted)}><Trash2 />Delete draft</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      <ScheduleDialog open={scheduling} onOpenChange={setScheduling} title={`Schedule “${task.title}”`} initial={task.scheduled_at} onSubmit={actions.schedule} />
    </>
  )
}
