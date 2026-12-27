import type { PollingSettings } from './types'

/** Seconds. Pages that are not visible do not poll at all (see queryClient). */
export const POLLING_DEFAULTS: Required<PollingSettings> = { overview: 20, lists: 30, task: 8, logs: 5 }
const MAX_BACKOFF = 5 * 60_000

export function pollingInterval(kind: keyof PollingSettings, settings: PollingSettings | undefined, failures: number): number {
  const base = Math.max(2, settings?.[kind] ?? POLLING_DEFAULTS[kind]) * 1000
  return Math.min(base * 2 ** Math.min(failures, 8), Math.max(base, MAX_BACKOFF))
}
