import { ArrowLeft, LoaderCircle } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { cn } from '@/lib/utils'
import { SyncStatus } from './sync-status'
import { Button } from './ui/button'

export const TITLE = 'min-w-0 text-lg leading-snug font-semibold tracking-tight md:text-xl'

export function Page({ title, heading, back, actions, children, meta }: {
  title: string; back?: { to: string; label: string }; actions?: ReactNode; meta?: ReactNode; children: ReactNode
  /** Replaces the plain title. Has to contain the h1. */
  heading?: ReactNode
}) {
  return (
    <div className="mx-auto grid w-full max-w-6xl min-w-0 grid-cols-[minmax(0,1fr)] gap-4 px-3 py-2.5 md:gap-5 md:px-6 md:py-5">
      <header className="grid gap-1 md:gap-2">
        {back && (
          <div className="flex flex-wrap items-center justify-between gap-x-3">
            <div className="flex min-w-0 flex-1 basis-40">
              <Link to={back.to} className="inline-flex min-w-0 items-center gap-1 py-2 text-xs text-muted-foreground hover:text-foreground md:py-1"><ArrowLeft className="size-3.5 shrink-0" /><span className="truncate">{back.label}</span></Link>
            </div>
            <SyncStatus short className="shrink-0 md:hidden" />
          </div>
        )}
        <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 md:min-h-0 md:gap-x-4 md:gap-y-3">
          {heading || <h1 className={TITLE}>{title}</h1>}
          {!back && <SyncStatus short className="ml-auto md:hidden" />}
          {actions && <div className="flex flex-wrap items-center gap-1.5 md:gap-2">{actions}</div>}
        </div>
        {meta && <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">{meta}</div>}
      </header>
      {children}
    </div>
  )
}

export const Card = ({ className, children }: { className?: string; children: ReactNode }) =>
  <div className={cn('min-w-0 rounded-lg border bg-card', className)}>{children}</div>

export function Section({ title, action, children, className }: { title: string; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn('grid min-w-0 content-start gap-1.5 md:gap-2', className)}>
      <div className="flex min-h-6 items-center justify-between gap-2"><h2 className="text-sm font-semibold">{title}</h2>{action}</div>
      {children}
    </section>
  )
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="grid justify-items-start gap-2 rounded-lg border border-dashed px-3 py-4 md:px-4 md:py-6">
      <p className="font-medium">{title}</p>
      {children && <p className="max-w-prose text-muted-foreground">{children}</p>}
      {action && <div className="mt-1">{action}</div>}
    </div>
  )
}

export const Loading = () => (
  <div role="status" className="flex items-center gap-2 py-8 text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />Loading</div>
)

/** Loading, first-load failure, or the content. Later failures keep the old data on screen. */
export function Loaded<T>({ query, children }: { query: { data: T | undefined; error: Error | null; fetchStatus: string; refetch: () => unknown }; children: (data: T) => ReactNode }) {
  if (query.data !== undefined) return children(query.data)
  if (query.error) {
    return <Empty title="This could not be loaded" action={<Button variant="outline" onClick={() => query.refetch()}>Try again</Button>}>{query.error.message}</Empty>
  }
  // Requests wait while the browser is offline and continue by themselves.
  if (query.fetchStatus === 'paused') return <Empty title="You are offline">This has not been loaded on this device yet. It appears as soon as you are connected.</Empty>
  return <Loading />
}

export function Facts({ items, className }: { items: [string, ReactNode][]; className?: string }) {
  return (
    <dl className={cn('grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] gap-x-3 gap-y-2 md:grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] md:gap-x-4 md:gap-y-3', className)}>
      {items.map(([label, value]) => (
        <div key={label} className="min-w-0"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="mt-0.5 tabular">{value ?? '–'}</dd></div>
      ))}
    </dl>
  )
}

export function Pager({ page, more, onChange }: { page: number; more: boolean; onChange: (page: number) => void }) {
  if (page === 0 && !more) return null
  return (
    <div className="flex items-center justify-between gap-3">
      <Button variant="outline" size="sm" disabled={page === 0} onClick={() => onChange(page - 1)}>Newer</Button>
      <span className="text-xs text-muted-foreground">Page {page + 1}</span>
      <Button variant="outline" size="sm" disabled={!more} onClick={() => onChange(page + 1)}>Older</Button>
    </div>
  )
}

export const Notice = ({ tone = 'waiting', children }: { tone?: 'waiting' | 'bad' | 'hold'; children: ReactNode }) => (
  <div role="status" className={cn('rounded-lg border px-3 py-2.5 md:px-3.5 md:py-3', { waiting: 'border-waiting/40 bg-waiting/8', bad: 'border-bad/40 bg-bad/8', hold: 'border-hold/40 bg-hold/8' }[tone])}>{children}</div>
)
