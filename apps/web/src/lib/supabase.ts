import { createClient } from '@supabase/supabase-js'
import { findProblem } from './configuration'

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
// Projects that predate publishable keys can keep using their anon key.
const key = (import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? import.meta.env.VITE_SUPABASE_ANON_KEY) as string | undefined

export const configurationProblem = findProblem(url, key)

export const supabase = createClient(configurationProblem ? 'http://localhost' : url!, configurationProblem ? 'missing' : key!, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  db: { retry: false }, // React Query already retries; doing both hides a lost connection for a long time
})
