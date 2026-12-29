import { QueryClientProvider } from '@tanstack/react-query'
import { Component, type ReactNode, StrictMode, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { Toaster } from 'sonner'
import { App } from './app'
import { ConfirmProvider } from './components/confirm'
import { AuthProvider } from './lib/auth'
import { queryClient } from './lib/query'
import { configurationProblem } from './lib/supabase'
import './index.css'

document.documentElement.dataset.theme = localStorage.getItem('scheduler:theme') === 'light' ? 'light' : 'dark'

class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError = () => ({ failed: true })
  render() {
    if (!this.state.failed) return this.props.children
    // Also reached when a new deployment removed a script this page still wants.
    return <main className="mx-auto grid max-w-md gap-3 px-4 py-16"><h1 className="text-lg font-semibold">This page stopped working</h1><p>Your machines and tasks are not affected.</p><button type="button" className="w-fit underline" onClick={() => location.reload()}>Reload</button></main>
  }
}

const phone = matchMedia('(width < 48rem)') // the breakpoint “md”

/** On phones above the navigation and the buttons of a sheet, because the actions of a page are at the top. */
function Notifications() {
  const onPhone = useSyncExternalStore((notify) => { phone.addEventListener('change', notify); return () => phone.removeEventListener('change', notify) }, () => phone.matches)
  const offset = onPhone ? { bottom: 'calc(4rem + env(safe-area-inset-bottom))' } : { top: 'calc(1.5rem + env(safe-area-inset-top))' }
  return <Toaster position={onPhone ? 'bottom-center' : 'top-center'} offset={offset} mobileOffset={offset} theme="system" toastOptions={{ style: { background: 'var(--card)', color: 'var(--foreground)', borderColor: 'var(--border)' } }} />
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {configurationProblem ? <main className="mx-auto max-w-md px-4 py-16"><h1 className="text-lg font-semibold">Configuration needed</h1><p className="mt-2">{configurationProblem}</p></main> : (
      <ErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <BrowserRouter>
            <AuthProvider><ConfirmProvider><App /></ConfirmProvider></AuthProvider>
          </BrowserRouter>
          <Notifications />
        </QueryClientProvider>
      </ErrorBoundary>
    )}
  </StrictMode>,
)

if (__IN_APP__) void import('./lib/android').then((app) => app.start())
else if (import.meta.env.PROD && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js')
