import type { Session } from '@supabase/supabase-js'
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react'
import { countDrafts, clearAllDrafts } from './drafts'
import { resetSession } from './query'
import { supabase } from './supabase'

interface AuthState { session: Session | null; loading: boolean; recovering: boolean; finishRecovery: () => void }
const AuthContext = createContext<AuthState | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(true)
  const [recovering, setRecovering] = useState(false)

  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((event, next) => {
      if (event === 'PASSWORD_RECOVERY') setRecovering(true)
      if (event === 'SIGNED_OUT') resetSession() // also ends all polling
      setSession(next)
      setLoading(false)
    })
    return () => data.subscription.unsubscribe()
  }, [])

  return <AuthContext value={{ session, loading, recovering, finishRecovery: () => setRecovering(false) }}>{children}</AuthContext>
}

export function useAuth(): AuthState {
  const value = useContext(AuthContext)
  if (!value) throw new Error('AuthProvider is missing')
  return value
}

export const useUserId = () => useAuth().session?.user.id ?? ''

export async function signOut() {
  if (countDrafts() > 0 && !window.confirm('Some prompt changes or answers are saved only on this device. Log out and delete them?')) return
  clearAllDrafts()
  const { error } = await supabase.auth.signOut({ scope: 'local' })
  if (!error) return
  // Without a connection the library keeps the session. Logging out must still work.
  Object.keys(localStorage).filter((key) => key.startsWith('sb-')).forEach((key) => localStorage.removeItem(key))
  location.assign('/')
}
