import { type FormEvent, type ReactNode, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTheme } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { Field, Input } from '@/components/ui/form'
import { useAuth } from '@/lib/auth'
import { supabase } from '@/lib/supabase'

export function AuthPage({ title, children }: { title: string; children: ReactNode }) {
  useTheme()
  return (
    <main className="mx-auto grid min-h-dvh w-full max-w-sm content-center gap-6 px-5 py-10">
      <div><p className="text-sm text-muted-foreground">Claude Scheduler</p><h1 className="text-xl font-semibold tracking-tight">{title}</h1></div>
      {children}
    </main>
  )
}

export function Login() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [reset, setReset] = useState(false)
  const [state, setState] = useState<{ busy?: boolean; error?: string; info?: string }>({})
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setState({ busy: true })
    if (reset) {
      // No link can lead into the app. Without an address, Supabase uses its Site URL, which is the dashboard on the web.
      const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), __IN_APP__ ? {} : { redirectTo: `${location.origin}/reset-password` })
      setState(error ? { error: error.message } : { info: 'If this address belongs to an account, an email with a link is on its way.' })
      return
    }
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password })
    setState(error ? { error: error.code === 'invalid_credentials' ? 'The email or password is not correct.' : error.message } : {})
  }
  return (
    <AuthPage title={reset ? 'Reset your password' : 'Log in'}>
      <form onSubmit={submit} className="grid gap-4">
        <Field label="Email"><Input type="email" required autoComplete="username" autoCapitalize="none" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        {!reset && <Field label="Password"><Input type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>}
        {state.error && <p role="alert" className="text-bad">{state.error}</p>}
        {state.info && <p role="status">{state.info}</p>}
        <Button type="submit" disabled={state.busy}>{reset ? 'Send reset link' : 'Log in'}</Button>
        <Button variant="ghost" onClick={() => { setReset(!reset); setState({}) }}>{reset ? 'Back to login' : 'Forgot your password?'}</Button>
      </form>
    </AuthPage>
  )
}

export function ResetPassword() {
  const { session, finishRecovery } = useAuth()
  const navigate = useNavigate()
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  if (!session) {
    return <AuthPage title="This link does not work"><p className="text-muted-foreground">It may have expired or been used already. Request a new one.</p><Button onClick={() => { finishRecovery(); navigate('/') }}>Back to login</Button></AuthPage>
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const { error: problem } = await supabase.auth.updateUser({ password })
    if (problem) { setError(problem.message); return }
    finishRecovery()
    navigate('/', { replace: true })
  }
  return (
    <AuthPage title="Choose a new password">
      <form onSubmit={submit} className="grid gap-4">
        <Field label="New password" hint="At least 12 characters."><Input type="password" required minLength={12} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        {error && <p role="alert" className="text-bad">{error}</p>}
        <Button type="submit">Save password</Button>
      </form>
    </AuthPage>
  )
}

/** Signed in to Supabase, but without an owner profile: a worker identity or a stranger. */
export const NoAccess = () => (
  <AuthPage title="No dashboard access">
    <p className="text-muted-foreground">This account is not an owner of this deployment. If you are setting it up, run <code className="font-mono text-xs">select private.make_owner('you@example.com');</code> in the Supabase SQL editor.</p>
    <Button onClick={() => supabase.auth.signOut({ scope: 'local' })}>Log out</Button>
  </AuthPage>
)
