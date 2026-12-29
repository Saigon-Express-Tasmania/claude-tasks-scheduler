import { CloudOff, RefreshCw } from 'lucide-react'
import { useSyncExternalStore } from 'react'
import { formatAgo } from '@/lib/format'
import { useSyncState } from '@/lib/query'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'

const onlineStore = (notify: () => void) => {
  window.addEventListener('online', notify)
  window.addEventListener('offline', notify)
  return () => { window.removeEventListener('online', notify); window.removeEventListener('offline', notify) }
}

/** The short form is for the header on phones. A problem is always written out, there on a line of its own. */
export function SyncStatus({ short, className }: { short?: boolean; className?: string }) {
  const online = useSyncExternalStore(onlineStore, () => navigator.onLine)
  const { lastSync, failing } = useSyncState()
  const now = useNow(5000)
  const problem = !online || failing
  const ago = formatAgo(lastSync, now)
  return (
    <span role="status" className={cn('inline-flex items-center gap-1.5 text-xs text-muted-foreground', problem && 'text-waiting', problem && short && 'order-first basis-full', className)}>
      {problem ? <CloudOff className="size-3.5" /> : <RefreshCw className="size-3.5" />}
      {!online ? `Offline. Data from ${ago}` : failing ? `Reconnecting. Data from ${ago}`
        : lastSync ? <><span className={cn(short && 'sr-only')}>Synced </span>{ago}</> : 'Connecting'}
    </span>
  )
}
