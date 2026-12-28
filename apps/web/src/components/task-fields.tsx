import { type ComponentProps, useState } from 'react'
import { humanize } from '@/lib/format'
import { updateRow, useAction, useProjects } from '@/lib/query'
import type { Task, TaskSummary } from '@/lib/types'
import { cn } from '@/lib/utils'
import { EffortSelect, ModelSelect } from './settings-fields'
import { can } from './task-actions'
import { Input } from './ui/form'

/**
 * Saves one field of a task at once. Nothing else is sent, so an edit of another
 * field on another device stays. The new value is shown until the task was loaded again.
 */
export function useTaskField<K extends keyof Task>(task: Pick<Task, K | 'id'>, key: K) {
  const save = useAction((value: Task[K]) => updateRow('tasks', task.id, { [key]: value }), 'Saved', `task-${task.id}`)
  return { value: save.isPending ? save.variables : task[key], save: save.mutate, pending: save.isPending }
}

/** What a task without its own setting uses: the project's, or else whatever Claude Code chooses. */
const byDefault = (value: string | null | undefined, show = (text: string) => text) => value ? `Default (${show(value)})` : 'Claude default'
const useDefaults = (task: TaskSummary) => useProjects().data?.find((p) => p.id === task.project_id)

export function TaskModel({ task, className, ...props }: { task: TaskSummary } & Omit<ComponentProps<typeof ModelSelect>, 'value' | 'onChange' | 'fallback'>) {
  const { value, save } = useTaskField(task, 'model')
  return <ModelSelect {...props} className={cn('placeholder:text-muted-foreground', className)} value={value} onChange={(model) => save(model)} fallback={byDefault(useDefaults(task)?.default_model)} />
}

export function TaskEffort({ task, className, ...props }: { task: TaskSummary } & Omit<ComponentProps<typeof EffortSelect>, 'value' | 'onChange' | 'fallback'>) {
  const { value, save } = useTaskField(task, 'effort')
  return <EffortSelect {...props} className={cn(!value && 'text-muted-foreground', className)} value={value} onChange={(effort) => save(effort)} fallback={byDefault(useDefaults(task)?.default_effort, humanize)} />
}

/** Model and effort inside a list. What has started or finished cannot be changed any more. */
export function TaskSettingCells({ task }: { task: TaskSummary }) {
  if (!can.edit(task.status)) {
    return <>
      {([['Model', task.model], ['Effort', task.effort && humanize(task.effort)]] as const).map(([label, value]) => (
        <span key={label} className={cn('truncate text-muted-foreground @4xl:px-2', !value && 'hidden @4xl:inline')}><span className="@4xl:hidden">{label}: </span>{value ?? 'Project default'}</span>
      ))}
    </>
  }
  // Without a frame the table stays calm. The arrows still show that these can be changed.
  const look = 'h-9 px-2 text-xs md:h-8 @4xl:border-transparent @4xl:bg-transparent @4xl:hover:border-border @4xl:focus:border-border'
  return (
    <div className="order-last flex basis-full gap-2 @4xl:contents">
      <div className="max-w-60 flex-1 @4xl:max-w-none"><TaskModel task={task} aria-label={`Model of ${task.title}`} className={cn(look, 'pr-6')} /></div>
      <div className="max-w-60 flex-1 @4xl:max-w-none"><TaskEffort task={task} aria-label={`Effort of ${task.title}`} className={cn(look, 'pr-1 pl-1')} /></div>
    </div>
  )
}

/** Saved with Enter or when you leave the field. Escape brings the stored text back. */
export function TextSetting({ value, onSave, ...props }: { value: string; onSave: (text: string) => void } & Omit<ComponentProps<typeof Input>, 'value' | 'onChange'>) {
  const [text, setText] = useState<string | null>(null)
  const commit = () => { if (text !== null && text.trim() !== value) onSave(text.trim()); setText(null) }
  return <Input {...props} value={text ?? value} onChange={(e) => setText(e.target.value)} onBlur={commit}
    onKeyDown={(e) => { if (e.key === 'Enter') commit(); else if (e.key === 'Escape') setText(null) }} />
}
