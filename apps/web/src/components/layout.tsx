import { CalendarClock, CloudOff, FileText, FolderGit2, History, LayoutDashboard, ListChecks, ListOrdered, LogOut, type LucideIcon, Menu,
  MessageCircleQuestionMark, Monitor, RefreshCw, Settings } from 'lucide-react'
import { Suspense, useEffect, useState, useSyncExternalStore } from 'react'
import { NavLink, Outlet, useLocation } from 'react-router'
import { signOut } from '@/lib/auth'
import { formatAgo } from '@/lib/format'
import { useOpenQuestions, useSettings, useSyncState } from '@/lib/query'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'
import { Loading } from './common'
import { AnswerProvider } from './questions'
import { Dialog } from './ui/overlay'

const NAVIGATION: { to: string; label: string; icon: LucideIcon; phone?: boolean }[] = [
  { to: '/', label: 'Overview', icon: LayoutDashboard, phone: true },
  { to: '/projects', label: 'Projects', icon: FolderGit2 },
  { to: '/queues', label: 'Queues', icon: ListOrdered, phone: true },
  { to: '/tasks', label: 'Tasks', icon: ListChecks, phone: true },
  { to: '/questions', label: 'Questions', icon: MessageCircleQuestionMark, phone: true },
  { to: '/schedule', label: 'Schedule', icon: CalendarClock },
  { to: '/machines', label: 'Machines', icon: Monitor, phone: true },
  { to: '/templates', label: 'Templates', icon: FileText },
  { to: '/history', label: 'History', icon: History },
  { to: '/settings', label: 'Settings', icon: Settings },
]

const onlineStore = (notify: () => void) => {
  window.addEventListener('online', notify)
  window.addEventListener('offline', notify)
  return () => { window.removeEventListener('online', notify); window.removeEventListener('offline', notify) }
}

function SyncStatus() {
  const online = useSyncExternalStore(onlineStore, () => navigator.onLine)
  const { lastSync, failing } = useSyncState()
  const now = useNow(5000)
  const problem = !online || failing
  return (
    <span role="status" className={cn('inline-flex items-center gap-1.5 text-xs text-muted-foreground', problem && 'text-waiting')}>
      {problem ? <CloudOff className="size-3.5" /> : <RefreshCw className="size-3.5" />}
      {!online ? `Offline. Data from ${formatAgo(lastSync, now)}` : failing ? `Reconnecting. Data from ${formatAgo(lastSync, now)}`
        : lastSync ? `Synced ${formatAgo(lastSync, now)}` : 'Connecting'}
    </span>
  )
}

/** How many questions wait for you. */
function OpenCount({ to, className }: { to: string; className: string }) {
  const count = useOpenQuestions().data?.length
  if (to !== '/questions' || !count) return null
  return <span className={cn('rounded-full bg-hold px-1.5 text-center font-semibold text-background tabular', className)}>{count}<span className="sr-only"> open</span></span>
}

const linkClass = ({ isActive }: { isActive: boolean }) =>
  cn('flex items-center gap-2.5 rounded-md px-2.5 py-2 text-muted-foreground transition-colors hover:bg-raised hover:text-foreground', isActive && 'bg-raised font-medium text-foreground')

export function useTheme() {
  const theme = useSettings().data?.theme
  useEffect(() => {
    // Remembered locally so the login page and the first paint match.
    if (theme) localStorage.setItem('scheduler:theme', theme)
    const chosen = theme ?? localStorage.getItem('scheduler:theme') ?? 'dark'
    const media = matchMedia('(prefers-color-scheme: light)')
    const apply = () => {
      const resolved = chosen === 'system' ? (media.matches ? 'light' : 'dark') : chosen
      document.documentElement.dataset.theme = resolved
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', resolved === 'light' ? '#f5f7fa' : '#151a24')
    }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme])
}

export function Layout() {
  useTheme()
  const [menu, setMenu] = useState(false)
  const { pathname } = useLocation()
  useEffect(() => { setMenu(false); window.scrollTo(0, 0) }, [pathname])
  const more = NAVIGATION.filter((item) => !item.phone)

  return (
    <div className="min-h-dvh md:grid md:grid-cols-[13rem_minmax(0,1fr)]">
      <aside className="sticky top-0 hidden h-dvh flex-col gap-4 border-r p-3 md:flex">
        <p className="px-2.5 pt-2 font-semibold">Claude Scheduler</p>
        <nav aria-label="Main" className="grid gap-0.5">
          {NAVIGATION.map(({ to, label, icon: Icon }) => <NavLink key={to} to={to} end={to === '/'} className={linkClass}><Icon className="size-4" />{label}<OpenCount to={to} className="ml-auto text-xs" /></NavLink>)}
        </nav>
        <div className="mt-auto grid gap-2">
          <div className="px-2.5"><SyncStatus /></div>
          <button type="button" onClick={signOut} className={linkClass({ isActive: false })}><LogOut className="size-4" />Log out</button>
        </div>
      </aside>

      <div className="min-w-0 pb-[calc(4.25rem+env(safe-area-inset-bottom))] md:pb-0">
        <div className="flex h-10 items-center justify-between border-b px-4 pt-[env(safe-area-inset-top)] md:hidden">
          <span className="text-xs font-semibold">Claude Scheduler</span><SyncStatus />
        </div>
        <AnswerProvider><main><Suspense fallback={<div className="px-4"><Loading /></div>}><Outlet /></Suspense></main></AnswerProvider>
      </div>

      <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-6 border-t bg-card pb-[env(safe-area-inset-bottom)] md:hidden">
        {NAVIGATION.filter((item) => item.phone).map(({ to, label, icon: Icon }) => (
          <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => cn('relative grid h-16 place-content-center justify-items-center gap-1 text-[0.6875rem] text-muted-foreground', isActive && 'font-medium text-foreground')}>
            <Icon className="size-5" />{label}<OpenCount to={to} className="absolute top-1.5 left-1/2 ml-1 min-w-4 px-1 text-[0.625rem] leading-4" />
          </NavLink>
        ))}
        <button type="button" onClick={() => setMenu(true)} className={cn('grid h-16 place-content-center justify-items-center gap-1 text-[0.6875rem] text-muted-foreground', more.some((i) => pathname.startsWith(i.to)) && 'font-medium text-foreground')}>
          <Menu className="size-5" />More
        </button>
      </nav>
      <Dialog open={menu} onOpenChange={setMenu} title="More">
        <div className="grid gap-1 text-base">
          {more.map(({ to, label, icon: Icon }) => <NavLink key={to} to={to} className={(s) => cn(linkClass(s), 'py-3')}><Icon className="size-5" />{label}</NavLink>)}
          <button type="button" onClick={signOut} className={cn(linkClass({ isActive: false }), 'py-3')}><LogOut className="size-5" />Log out</button>
        </div>
      </Dialog>
    </div>
  )
}
