import { Link } from 'react-router'
import { describeWait } from '@/lib/format'
import { useTimezone, useWaitReasons } from '@/lib/query'
import { WAITING } from '@/lib/task-groups'
import type { TaskSummary } from '@/lib/types'
import { Notice } from './common'

/** Why a task has not started yet, from the same rules that decide when it may start. */
export function WaitReasons({ task, title }: { task: Pick<TaskSummary, 'id' | 'status'>; title?: string }) {
  const waiting = WAITING.includes(task.status)
  const reasons = useWaitReasons(task.id, waiting).data
  const zone = useTimezone()
  if (!waiting || !reasons) return null
  const ready = 'Ready. The machine starts it at its next check.'
  return (
    <Notice>
      <p className="font-medium">{title ?? (reasons.length ? 'Why this is waiting' : ready)}</p>
      {title && !reasons.length && <p className="mt-1 text-muted-foreground">{ready}</p>}
      {reasons.length > 0 && <ul className="mt-1 grid gap-0.5 text-muted-foreground">{reasons.map((r, i) => (
        <li key={i}>{r.task_id ? <Link className="underline underline-offset-2" to={`/tasks/${r.task_id}`}>{describeWait(r, zone)}</Link> : describeWait(r, zone)}</li>
      ))}</ul>}
    </Notice>
  )
}
