import { type ReactNode, useEffect } from 'react'
import type { useTasks } from '@/lib/query'
import { URGENT } from '@/lib/task-groups'
import type { TaskSummary } from '@/lib/types'
import { TASK_ACTIONS } from './bulk-actions'
import { Loaded, Pager } from './common'
import { type Selection, SelectionBar } from './selection'
import { GroupLabel, TaskList, TaskRows } from './task-list'

/** One page of tasks. The selection may span several pages. */
export function TaskResults({ query, selection, page, onPage, grouped, empty, children }: {
  query: ReturnType<typeof useTasks>; selection: Selection<TaskSummary>; page: number; onPage: (page: number) => void; empty: ReactNode; children?: ReactNode
  /** The urgent tasks come first and are set apart from the rest. */
  grouped?: boolean
}) {
  // Archiving or deleting can empty the last page.
  const gone = page > 0 && !query.isPlaceholderData && query.data?.rows.length === 0
  useEffect(() => { if (gone) onPage(page - 1) }, [gone, page, onPage])
  return (
    <Loaded query={query}>
      {({ rows, more }) => {
        const urgent = grouped ? rows.filter((task) => URGENT.includes(task.status)) : []
        const others = rows.filter((task) => !urgent.includes(task))
        return <>
          <SelectionBar selection={selection} actions={TASK_ACTIONS}>{children}</SelectionBar>
          {rows.length ? (
            <TaskList>
              {urgent.length > 0 && <GroupLabel>Running and needs attention</GroupLabel>}
              <TaskRows tasks={urgent} selection={selection} />
              {urgent.length > 0 && others.length > 0 && <GroupLabel>All others, newest first</GroupLabel>}
              <TaskRows tasks={others} selection={selection} />
            </TaskList>
          ) : empty}
          <Pager page={page} more={more} onChange={onPage} />
        </>
      }}
    </Loaded>
  )
}
