/** Legacy keys are tokens that name their role. */
function isSecret(value: string): boolean {
  if (value.startsWith('sb_secret_')) return true
  try { return JSON.parse(atob(value.split('.')[1].replaceAll('-', '+').replaceAll('_', '/'))).role === 'service_role' } catch { return false }
}

/** Also used by the build of the Android app, which must not produce an app that cannot work. */
export const findProblem = (url: string | undefined, key: string | undefined): string | null => !url || !key
  ? 'VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY are not set for this build.'
  : isSecret(key)
    ? 'This build contains a Supabase secret key. Replace it with the publishable key and rotate the secret key now.'
    : null
