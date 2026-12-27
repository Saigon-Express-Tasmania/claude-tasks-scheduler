import { createClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
// Projects that predate publishable keys can keep using their anon key.
const key = (import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? import.meta.env.VITE_SUPABASE_ANON_KEY) as string | undefined

/** Legacy keys are tokens that name their role. */
function isSecret(value: string): boolean {
  if (value.startsWith('sb_secret_')) return true
  try { return JSON.parse(atob(value.split('.')[1].replaceAll('-', '+').replaceAll('_', '/'))).role === 'service_role' } catch { return false }
}

export const configurationProblem = !url || !key
  ? 'VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY are not set for this build.'
  : isSecret(key)
    ? 'This build contains a Supabase secret key. Replace it with the publishable key and rotate the secret key now.'
    : null

export const supabase = createClient(configurationProblem ? 'http://localhost' : url!, configurationProblem ? 'missing' : key!, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  db: { retry: false }, // React Query already retries; doing both hides a lost connection for a long time
})
