import { ChevronDown, type LucideIcon, X } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { toast } from 'sonner'
import { unanswered, useAction } from '@/lib/query'
import { cn } from '@/lib/utils'
import { useConfirm } from './confirm'
import { ScheduleDialog } from './schedule-dialog'
import { Button } from './ui/button'
import { Checkbox } from './ui/form'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/overlay'

export interface Selectable { id: string; title?: string; name?: string }

export interface BulkAction<T> {
  label: string
  icon: LucideIcon
  noun: string
  /** Mirrors what the server accepts. Selected items that do not fit are left out. */
  can: (item: T) => boolean
  run?: (item: T, at: string | null) => Promise<unknown>
  /** One request for all of them. Returns how many were changed. */
  batch?: (items: T[]) => Promise<number>
  /** Lower ranks go first. */
  rank?: (item: T) => number
  done: (count: string, at: string | null) => string
  /** Asked before anything is sent, unless there is nothing to ask. */
  ask?: (count: string, items: T[]) => { title: string; description: string } | undefined
  schedule?: boolean
  destructive?: boolean
  /** Has its own button next to the menu. */
  primary?: boolean
}

export const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

/** Lets actions for one kind of item work in a list that mixes several kinds. */
export const lift = <T, I>(actions: BulkAction<T>[], pick: (item: I) => T | undefined): BulkAction<I>[] => actions.map((action) => ({
  ...action,
  can: (item) => { const inner = pick(item); return inner !== undefined && action.can(inner) },
  run: action.run && ((item, at) => action.run!(pick(item)!, at)),
  batch: action.batch && ((items) => action.batch!(items.map((item) => pick(item)!))),
  rank: action.rank && ((item) => action.rank!(pick(item)!)),
  ask: action.ask && ((count, items) => action.ask!(count, items.map((item) => pick(item)!))),
}))

/**
 * Pass the rows on screen. An item that leaves them is no longer selected, so
 * nothing invisible is changed by accident, except in lists with pages.
 */
export function useSelection<T extends Selectable>(rows: readonly T[] = [], { paged = false } = {}) {
  const [chosen, setChosen] = useState<ReadonlyMap<string, T>>(new Map())
  const current = new Map(rows.map((row) => [row.id, row]))
  const items = [...chosen.values()].flatMap((item) => current.get(item.id) ?? (paged ? item : []))
  return {
    rows, items,
    has: (id: string) => chosen.has(id),
    set(changed: readonly T[], on: boolean) {
      const next = new Map(items.map((item) => [item.id, item]))
      for (const item of changed) if (on) next.set(item.id, item); else next.delete(item.id)
      setChosen(next)
    },
    drop: (ids: ReadonlySet<string>) => setChosen((before) => new Map([...before].filter(([id]) => !ids.has(id)))),
    clear: () => setChosen(new Map()),
  }
}
export type Selection<T extends Selectable> = ReturnType<typeof useSelection<T>>

export const SelectBox = <T extends Selectable>({ selection, item, className }: { selection: Selection<T>; item: T; className?: string }) =>
  <Checkbox className={className} aria-label={`Select ${item.title ?? item.name}`} checked={selection.has(item.id)} onChange={(e) => selection.set([item], e.target.checked)} />

/** Children are shown while nothing is selected. */
export function SelectionBar<T extends Selectable>({ selection, actions, compact, children }: { selection: Selection<T>; actions: BulkAction<T>[]; compact?: boolean; children?: ReactNode }) {
  const confirm = useConfirm()
  const [scheduling, setScheduling] = useState<{ action: BulkAction<T>; items: T[] } | null>(null)
  const [progress, setProgress] = useState<string | null>(null)
  const { rows, items } = selection
  const work = useAction(async ({ action, items, at }: { action: BulkAction<T>; items: T[]; at: string | null }) => {
    if (action.batch) {
      const done = await action.batch(items)
      if (done) toast.success(action.done(plural(done, action.noun), at))
      if (done < items.length) toast.warning(`${plural(items.length - done, action.noun)} stayed as before, because the status changed or another task depends on it.`, { duration: 8000 })
      selection.drop(new Set(items.map((item) => item.id)))
      return
    }
    // One after another: the order matters in queues, and one refusal must not undo the rest.
    const done = new Set<string>()
    const refused: string[] = []
    let lost = false
    for (const [i, item] of items.entries()) {
      setProgress(`${i + 1} of ${items.length}`)
      try {
        await action.run!(item, at)
        done.add(item.id)
      } catch (error) {
        if (unanswered(error)) { lost = true; break }
        refused.push(`“${item.title ?? item.name}”: ${(error as Error).message}`)
      }
    }
    setProgress(null)
    selection.drop(done)
    if (done.size) toast.success(action.done(plural(done.size, action.noun), at))
    if (refused.length) toast.error(`Refused for ${plural(refused.length, action.noun)}`, { description: refused.slice(0, 3).join(' ') + (refused.length > 3 ? ` And ${refused.length - 3} more.` : ''), duration: 10_000 })
    if (lost) {
      const unsent = items.length - done.size - refused.length - 1
      toast.error(`No answer from the server for “${items[done.size + refused.length].title ?? items[done.size + refused.length].name}”, so it may or may not have gone through.`
        + `${unsent ? ` ${plural(unsent, action.noun)} after it ${unsent === 1 ? 'was' : 'were'} not sent.` : ''} Check the current status before you try again.`, { duration: 10_000 })
    }
  })
  if (!rows.length && !items.length) return null

  const start = async (action: BulkAction<T>, chosen: T[]) => {
    if (action.rank) chosen.sort((a, b) => action.rank!(a) - action.rank!(b))
    if (action.schedule) { setScheduling({ action, items: chosen }); return }
    const question = action.ask?.(plural(chosen.length, action.noun), chosen)
    if (question && !await confirm({ ...question, action: action.label, destructive: action.destructive })) return
    work.mutate({ action, items: chosen, at: null })
  }
  const possible = actions.map((action) => ({ action, chosen: items.filter(action.can) })).filter(({ chosen }) => chosen.length)
  const onPage = rows.filter((row) => selection.has(row.id)).length
  const all = rows.length > 0 && onPage === rows.length
  return (
    <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-2', !compact && 'min-h-9 md:min-h-11', !compact && items.length > 0 && 'sticky top-[env(safe-area-inset-top)] z-10 -my-1 bg-background py-1')}>
      <Checkbox className={cn('justify-start', !compact && 'mr-auto pl-4')} disabled={work.isPending} checked={all} ref={(box) => { if (box) box.indeterminate = items.length > 0 && !all }}
        onChange={() => selection.set(rows, !all)}>{items.length ? `${items.length} selected` : 'Select all'}</Checkbox>
      {items.length ? (
        <div className="flex flex-wrap items-center gap-2">
          {possible.filter(({ action }) => action.primary).map(({ action, chosen }) => (
            <Button key={action.label} variant="outline" size="sm" disabled={work.isPending} onClick={() => start(action, chosen)}><action.icon />{action.label} ({chosen.length})</Button>
          ))}
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="outline" size="sm" disabled={work.isPending || !possible.length}>{work.isPending ? `Working ${progress ?? ''}` : 'Actions'}<ChevronDown /></Button></DropdownMenuTrigger>
            <DropdownMenuContent>
              {possible.map(({ action, chosen }) => (
                <DropdownMenuItem key={action.noun + action.label} destructive={action.destructive} onSelect={() => start(action, chosen)}>
                  <action.icon />{action.label}<span className="ml-auto pl-4 text-xs text-muted-foreground tabular">{plural(chosen.length, action.noun)}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button variant="ghost" size="sm" aria-label="Clear selection" disabled={work.isPending} onClick={selection.clear}><X /></Button>
        </div>
      ) : children}
      <ScheduleDialog open={scheduling !== null} onOpenChange={() => setScheduling(null)} title={`Schedule ${scheduling ? plural(scheduling.items.length, scheduling.action.noun) : ''}`}
        onSubmit={(at) => work.mutate({ ...scheduling!, at })} />
    </div>
  )
}
