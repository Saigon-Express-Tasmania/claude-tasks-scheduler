import { useQuery } from '@tanstack/react-query'
import { lazy } from 'react'
import { Navigate, Route, Routes, useLocation } from 'react-router'
import { Empty, Loading } from '@/components/common'
import { Layout } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/lib/auth'
import { unwrap } from '@/lib/query'
import { supabase } from '@/lib/supabase'
import { Login, NoAccess, ResetPassword } from '@/pages/login'
import Overview from '@/pages/overview'

const Projects = lazy(() => import('@/pages/projects'))
const ProjectForm = lazy(() => import('@/pages/project-form'))
const Queues = lazy(() => import('@/pages/queues'))
const QueueDetail = lazy(() => import('@/pages/queue-detail'))
const Tasks = lazy(() => import('@/pages/tasks'))
const TaskDetail = lazy(() => import('@/pages/task-detail'))
const TaskEditor = lazy(() => import('@/pages/task-editor'))
const Questions = lazy(() => import('@/pages/questions'))
const Schedule = lazy(() => import('@/pages/schedule'))
const Machines = lazy(() => import('@/pages/machines'))
const MachineDetail = lazy(() => import('@/pages/machines').then((m) => ({ default: m.MachineDetail })))
const Templates = lazy(() => import('@/pages/templates'))
const TemplateForm = lazy(() => import('@/pages/templates').then((m) => ({ default: m.TemplateForm })))
const History = lazy(() => import('@/pages/history'))
const Settings = lazy(() => import('@/pages/settings'))

export function App() {
  const { session, loading, recovering } = useAuth()
  const { pathname } = useLocation()
  if (loading) return <div className="px-4"><Loading /></div>
  if (recovering || pathname === '/reset-password') return <ResetPassword />
  // The address stays the same, so logging in continues where you wanted to go.
  if (!session) return <Login />
  return <OwnerOnly userId={session.user.id} />
}

/** For clarity only. The database enforces ownership on every request. */
function OwnerOnly({ userId }: { userId: string }) {
  const profile = useQuery({
    queryKey: ['profile', userId], staleTime: Infinity, gcTime: Infinity,
    queryFn: () => unwrap<{ role: string } | null>(supabase.from('profiles').select('role').eq('id', userId).maybeSingle()),
  })
  if (profile.isPending && profile.fetchStatus !== 'paused') return <div className="px-4"><Loading /></div>
  if (!profile.data && (profile.isError || profile.fetchStatus === 'paused')) {
    return <main className="mx-auto max-w-md px-4 py-10"><Empty title="The server cannot be reached" action={<Button onClick={() => profile.refetch()}>Try again</Button>}>Check your connection. A free Supabase project also pauses after a week without use; you can restore it in the Supabase dashboard.</Empty></main>
  }
  if (profile.data?.role !== 'owner') return <NoAccess />
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Overview />} />
        <Route path="projects" element={<Projects />} />
        <Route path="projects/new" element={<ProjectForm />} />
        <Route path="projects/:id" element={<ProjectForm />} />
        <Route path="queues" element={<Queues />} />
        <Route path="queues/:id" element={<QueueDetail />} />
        <Route path="tasks" element={<Tasks />} />
        <Route path="tasks/new" element={<TaskEditor />} />
        <Route path="tasks/:id" element={<TaskDetail />} />
        <Route path="tasks/:id/edit" element={<TaskEditor />} />
        <Route path="questions" element={<Questions />} />
        <Route path="schedule" element={<Schedule />} />
        <Route path="machines" element={<Machines />} />
        <Route path="machines/:id" element={<MachineDetail />} />
        <Route path="templates" element={<Templates />} />
        <Route path="templates/new" element={<TemplateForm />} />
        <Route path="templates/:id" element={<TemplateForm />} />
        <Route path="history" element={<History />} />
        <Route path="settings" element={<Settings />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}
