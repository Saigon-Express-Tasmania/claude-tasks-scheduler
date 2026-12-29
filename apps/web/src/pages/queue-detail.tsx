import { DndContext, KeyboardSensor, PointerSensor, closestCenter, type DragEndEvent, useSensor, useSensors } from '@dnd-kit/core'
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Archive, Ban, CalendarClock, Ellipsis, FileUp, GripVertical, Pause, Play, Plus, Settings2, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { TASK_ACTIONS } from '@/components/bulk-actions'
import { Card, Empty, Facts, Loaded, Notice, Page, Section } from '@/components/common'
import { useConfirm } from '@/components/confirm'
import { ImportDialog } from '@/components/import-dialog'
import { ScheduleDialog } from '@/components/schedule-dialog'
import { SelectBox, type Selection, SelectionBar, useSelection } from '@/components/selection'
import { QueueBadge, QueueTrack } from '@/components/status'
import { GroupLabel, TaskList, TaskRow } from '@/components/task-list'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/overlay'
import { WaitReasons } from '@/components/wait-reasons'
import { PAUSE_REASONS, formatDateTime } from '@/lib/format'
import { deleteRow, rpc, useAction, useOpenQuestions, useQueue, useQueueTasks, useTimezone } from '@/lib/query'
import { FINISHED, URGENT, WAITING, urgentFirst } from '@/lib/task-groups'
import type { QueueOverview, TaskSummary } from '@/lib/types'
import { cn } from '@/lib/utils'
import { FAILURE_POLICIES, QueueForm } from './queues'

const MOVABLE = ['draft', 'queued', 'scheduled']

export default function QueueDetail() {
  const { id = '' } = useParams()
  return (
    <Loaded query={useQueue(id)}>
      {(queue) => queue ? <Detail queue={queue} /> : <Page title="Queue" back={{ to: '/queues', label: 'Queues' }}><Empty title="This queue does not exist" /></Page>}
    </Loaded>
  )
}

function Detail({ queue }: { queue: QueueOverview }) {
  const navigate = useNavigate()
  const confirm = useConfirm()
  const zone = useTimezone()
  const [dialog, setDialog] = useState<'schedule' | 'import' | 'edit' | null>(null)
  const id = { p_queue_id: queue.id }
  const start = useAction((at: string | null) => rpc<number>('start_queue', { ...id, p_scheduled_at: at }),
    (count, at) => at ? `Scheduled for ${formatDateTime(at, zone)}` : `Started with ${count} ${count === 1 ? 'task' : 'tasks'}. The machine begins at its next check.`)
  const pause = useAction(() => rpc('pause_queue', id), queue.running ? 'Paused. The current task finishes; nothing new starts.' : 'Paused')
  const resume = useAction(() => rpc('resume_queue', id), 'Resumed')
  const cancel = useAction(() => rpc<number>('cancel_queue_pending', id), (n) => `Cancelled ${n} waiting ${n === 1 ? 'task' : 'tasks'}`)
  const archive = useAction((value: boolean) => rpc('archive_queue', { ...id, p_archived: value }), (_, value) => value ? 'Archived' : 'Restored. The queue is paused.')
  const remove = useAction(() => deleteRow('queues', queue.id), 'Deleted')
  const busy = [start, pause, resume, cancel, archive, remove].some((m) => m.isPending)
  const held = queue.status === 'paused' || queue.status === 'stopped'
  const asking = useOpenQuestions().data?.some((q) => q.queue_id === queue.id)
  const notBefore = queue.scheduled_at && Date.parse(queue.scheduled_at) > Date.now() ? queue.scheduled_at : null
  const waiting = queue.status === 'active' && notBefore !== null
  const startable = queue.status === 'draft' || queue.status === 'completed' || (queue.status === 'active' && queue.drafts > 0)

  return (
    <Page title={queue.name} back={{ to: '/queues', label: 'Queues' }}
      meta={<><QueueBadge queue={queue} /><Link to={`/projects/${queue.project_id}`} className="hover:text-foreground">{queue.project_name}</Link><Link to={`/machines/${queue.worker_id}`} className="hover:text-foreground">{queue.worker_name}</Link></>}
      actions={queue.status === 'archived' ? <Button variant="outline" disabled={busy} onClick={() => archive.mutate(false)}>Restore</Button> : <>
        {queue.status === 'active' && <Button variant="outline" disabled={busy} onClick={() => pause.mutate()}><Pause />Pause</Button>}
        {(startable || waiting) && <Button variant="outline" disabled={busy || !queue.total} onClick={() => setDialog('schedule')}><CalendarClock />Schedule</Button>}
        {held && <Button disabled={busy} onClick={() => resume.mutate()}><Play />{queue.pause_reason === 'usage_limit' ? 'Try now' : 'Resume'}</Button>}
        {startable && <Button disabled={busy || !queue.total} onClick={() => start.mutate(notBefore)}><Play />{queue.status === 'active' ? 'Start drafts' : notBefore ? 'Start' : 'Start now'}</Button>}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label="Queue actions"><Ellipsis /></Button></DropdownMenuTrigger>
          <DropdownMenuContent>
            {notBefore && (startable || waiting || queue.pause_reason === 'manual') && <DropdownMenuItem disabled={busy || !queue.total} onSelect={() => start.mutate(null)}><Play />Start now, ignore the date</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => setDialog('edit')}><Settings2 />Settings</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setDialog('import')}><FileUp />Import Markdown</DropdownMenuItem>
            <DropdownMenuSeparator />
            {queue.pending > 0 && <DropdownMenuItem destructive onSelect={async () => {
              if (await confirm({ title: `Cancel ${queue.pending} waiting tasks?`, action: 'Cancel tasks', destructive: true, description: 'The current task keeps running. You can queue cancelled tasks again.' })) cancel.mutate()
            }}><Ban />Cancel waiting tasks</DropdownMenuItem>}
            <DropdownMenuItem disabled={queue.running > 0} onSelect={() => archive.mutate(true)}><Archive />Archive</DropdownMenuItem>
            {queue.total === 0 && <DropdownMenuItem destructive onSelect={() => remove.mutate(undefined, { onSuccess: () => navigate('/queues') })}><Trash2 />Delete</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </>}>
      {held && queue.pause_reason && (
        <Notice tone={queue.pause_reason === 'manual' || queue.pause_reason === 'usage_limit' ? 'waiting' : 'hold'}>
          <p className="font-medium">{PAUSE_REASONS[queue.pause_reason]}</p>
          <p className="mt-0.5 text-muted-foreground">{queue.resume_at ? `Continues by itself ${formatDateTime(queue.resume_at, zone)}.`
            : !queue.failed ? 'Nothing new starts until you resume it.' : asking ? 'The queue continues once you answer the task below, or retry or skip it.'
              : 'Open the task marked below, then retry or skip it to continue.'}</p>
        </Notice>
      )}
      {notBefore && queue.status !== 'archived' && (
        <Notice tone="waiting">
          <p className="font-medium">Not before {formatDateTime(notBefore, zone)}</p>
          <p className="mt-0.5 text-muted-foreground">{waiting ? 'The queue is started and begins by itself at that time.' : held ? 'Resume the queue so that it can begin at that time.' : 'Start the queue so that it can begin at that time.'}</p>
        </Notice>
      )}
      {queue.status === 'active' && !queue.running && !notBefore && <NextTask queue={queue} />}
      <Card className="grid gap-3 md:gap-4 p-3 md:p-4">
        <QueueTrack queue={queue} />
        <Facts items={[
          ['Progress', `${queue.completed} of ${queue.total} completed`],
          [notBefore ? 'Earliest start' : 'Start', queue.scheduled_at ? formatDateTime(queue.scheduled_at, zone) : queue.started_at ? formatDateTime(queue.started_at, zone) : 'Not scheduled'],
          ['If a task fails', FAILURE_POLICIES[queue.failure_policy].label],
          ['Runs at once', queue.max_concurrency === 1 ? 'One task, in order' : `Up to ${queue.max_concurrency}`],
          ['Daily window', queue.window_start ? `${queue.window_start.slice(0, 5)}–${queue.window_end!.slice(0, 5)}` : 'Any time'],
        ]} />
      </Card>
      <Tasks queue={queue} onImport={() => setDialog('import')} />
      <ScheduleDialog open={dialog === 'schedule'} onOpenChange={() => setDialog(null)} title={`Schedule “${queue.name}”`} initial={queue.scheduled_at} onSubmit={(at) => start.mutate(at)} />
      {dialog === 'import' && <ImportDialog queue={queue} onClose={() => setDialog(null)} />}
      {dialog === 'edit' && <QueueForm queue={queue} onClose={() => setDialog(null)} />}
    </Page>
  )
}

/** What a started queue waits for while none of its tasks runs, for example for another queue of the same project. */
function NextTask({ queue }: { queue: QueueOverview }) {
  const next = useQueueTasks(queue.id).data?.find((t) => WAITING.includes(t.status))
  return next ? <WaitReasons task={next} title={`Next: “${next.title}”`} /> : null
}

function Tasks({ queue, onImport }: { queue: QueueOverview; onImport: () => void }) {
  const query = useQueueTasks(queue.id)
  const selection = useSelection(query.data)
  const reorder = useAction((ids: string[]) => rpc('reorder_queue', { p_queue_id: queue.id, p_task_ids: ids }))
  // Shows the dropped order at once; the next poll confirms or corrects it.
  const [order, setOrder] = useState<string[] | null>(null)
  useEffect(() => { if (!reorder.isPending) setOrder(null) }, [query.data, reorder.isPending])
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }))
  const add = `/tasks/new?project=${queue.project_id}&queue=${queue.id}`

  return (
    <Loaded query={query}>
      {(tasks) => {
        const urgent = urgentFirst(tasks.filter((t) => URGENT.includes(t.status)))
        const retrying = tasks.filter((t) => t.status === 'retry_wait')
        const finished = tasks.filter((t) => FINISHED.includes(t.status))
        const movable = tasks.filter((t) => MOVABLE.includes(t.status))
        const ids = order ?? movable.map((t) => t.id)
        const sorted = ids.map((id) => movable.find((t) => t.id === id)).filter((t) => t !== undefined)
        const fixed = (list: TaskSummary[]) => list.map((t) => (
          <TaskRow key={t.id} task={t} showPlace={false} leading={<><SelectBox selection={selection} item={t} />{sorted.length > 0 && <span className="w-8 shrink-0" />}</>} />
        ))
        const onDragEnd = ({ active, over }: DragEndEvent) => {
          if (!over || active.id === over.id) return
          const next = arrayMove(ids, ids.indexOf(String(active.id)), ids.indexOf(String(over.id)))
          setOrder(next)
          reorder.mutate(next)
        }
        return (
          <Section title="Tasks" action={<div className="flex gap-1"><Button variant="ghost" size="sm" onClick={onImport}><FileUp />Import</Button><Button variant="outline" size="sm" asChild><Link to={add}><Plus />Add task</Link></Button></div>}>
            {!tasks.length ? (
              <Empty title="No tasks yet" action={<div className="flex gap-2"><Button asChild><Link to={add}>Write a prompt</Link></Button><Button variant="outline" onClick={onImport}>Import Markdown</Button></div>}>
                Add prompts in the order they should run. They stay drafts until you start or schedule the queue.
              </Empty>
            ) : <>
              <SelectionBar selection={selection} actions={TASK_ACTIONS} />
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
                <TaskList>
                  {urgent.length > 0 && <GroupLabel>Running and needs attention</GroupLabel>}
                  {fixed(urgent)}
                  {retrying.length + sorted.length > 0 && tasks.length > retrying.length + sorted.length && <GroupLabel>Up next, in this order</GroupLabel>}
                  {fixed(retrying)}
                  <SortableContext items={ids} strategy={verticalListSortingStrategy}>
                    {sorted.map((t) => <Sortable key={t.id} task={t} selection={selection} />)}
                  </SortableContext>
                  {finished.length > 0 && tasks.length > finished.length && <GroupLabel>Finished</GroupLabel>}
                  {fixed(finished)}
                </TaskList>
              </DndContext>
            </>}
          </Section>
        )
      }}
    </Loaded>
  )
}

function Sortable({ task, selection }: { task: TaskSummary; selection: Selection<TaskSummary> }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: task.id })
  return (
    <TaskRow ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className={cn('bg-card', isDragging && 'relative z-10 shadow-lg')}
      task={task} showPlace={false} leading={<>
        <SelectBox selection={selection} item={task} />
        <button ref={setActivatorNodeRef} type="button" aria-label={`Move ${task.title}`} className="grid size-8 shrink-0 cursor-grab touch-none place-items-center text-muted-foreground" {...attributes} {...listeners}><GripVertical className="size-4" /></button>
      </>} />
  )
}
