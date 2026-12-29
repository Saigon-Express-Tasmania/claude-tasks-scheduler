/**
 * The security policy of netlify.toml for a page that no web server delivers.
 * Only the one Supabase project of this build may be contacted.
 */
export function pagePolicy(netlifyToml: string, supabaseUrl: string): string {
  const policy = /Content-Security-Policy = "(.+)"/.exec(netlifyToml)?.[1]
  if (!policy?.includes('https://*.supabase.co')) throw new Error('netlify.toml has no Content-Security-Policy that allows Supabase')
  return policy.split('; ')
    .filter((rule) => !rule.startsWith('frame-ancestors')) // browsers accept this only as a header
    .join('; ').replace('https://*.supabase.co', new URL(supabaseUrl).origin)
}
