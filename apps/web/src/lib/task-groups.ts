import type { TaskStatus } from './types'

export const WAITING: readonly TaskStatus[] = ['scheduled', 'queued', 'retry_wait']
export const FINISHED: readonly TaskStatus[] = ['completed', 'cancelled', 'skipped']
export const ATTENTION: readonly TaskStatus[] = ['failed', 'blocked', 'interrupted']
/** What every list of tasks shows first. */
export const URGENT: readonly TaskStatus[] = ['running', ...ATTENTION]

const rank = (status: TaskStatus) => status === 'running' ? 0 : ATTENTION.includes(status) ? 1 : 2

/** Running tasks, then those that need attention, then the rest. Each group keeps its order. */
export const urgentFirst = <T extends { status: TaskStatus }>(tasks: readonly T[]): T[] => [...tasks].sort((a, b) => rank(a.status) - rank(b.status))
