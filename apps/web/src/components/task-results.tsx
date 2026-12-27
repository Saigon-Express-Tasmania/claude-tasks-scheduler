import { type ReactNode, useEffect } from 'react'
import type { useTasks } from '@/lib/query'
import type { TaskSummary } from '@/lib/types'
import { TASK_ACTIONS } from './bulk-actions'
import { Card, Loaded, Pager } from './common'
import { SelectBox, type Selection, SelectionBar } from './selection'
import { TaskRow } from './task-row'

/** One page of tasks. The selection may span several pages. */
export function TaskResults({ query, selection, page, onPage, empty, children }: {
  query: ReturnType<typeof useTasks>; selection: Selection<TaskSummary>; page: number; onPage: (page: number) => void; empty: ReactNode; children?: ReactNode
}) {
  // Archiving or deleting can empty the last page.
  const gone = page > 0 && !query.isPlaceholderData && query.data?.rows.length === 0
  useEffect(() => { if (gone) onPage(page - 1) }, [gone, page, onPage])
  return (
    <Loaded query={query}>
      {({ rows, more }) => <>
        <SelectionBar selection={selection} actions={TASK_ACTIONS}>{children}</SelectionBar>
        {rows.length ? <Card><ul>{rows.map((task) => <TaskRow key={task.id} task={task} leading={<SelectBox className="-ml-2" selection={selection} item={task} />} />)}</ul></Card> : empty}
        <Pager page={page} more={more} onChange={onPage} />
      </>}
    </Loaded>
  )
}
