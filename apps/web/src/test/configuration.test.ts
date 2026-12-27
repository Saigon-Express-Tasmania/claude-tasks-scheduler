import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules() })
const problem = async (key: string) => {
  vi.stubEnv('VITE_SUPABASE_URL', 'https://example.supabase.co')
  vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', key)
  vi.resetModules()
  return (await import('@/lib/supabase')).configurationProblem
}
const legacy = (role: string) => `e30.${btoa(JSON.stringify({ role })).replaceAll('=', '')}.x`

it('accepts public keys and refuses secret ones', async () => {
  expect(await problem('sb_publishable_abc')).toBeNull()
  expect(await problem(legacy('anon'))).toBeNull()
  expect(await problem('sb_secret_abc')).toMatch(/secret key/)
  expect(await problem(legacy('service_role'))).toMatch(/secret key/)
  expect(await problem('')).toMatch(/not set/)
})
