import fs from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import { isWebLink } from '@/components/markdown'
import { convert } from '../../scripts/icons'
import { pagePolicy } from '../../scripts/page-policy'

const web = path.resolve(import.meta.dirname, '../..')
const icon = (body: string) => `<svg viewBox="0 0 512 512"><rect fill="#000000"/><g stroke-width="20" stroke-linecap="round">${body}</g></svg>`

it('converts the website icon, and the stored files are up to date', () => {
  const files = convert(fs.readFileSync(path.join(web, 'public/icons/icon.svg'), 'utf8'))
  expect(Object.keys(files)).toHaveLength(3)
  for (const [name, content] of Object.entries(files)) {
    expect(fs.readFileSync(path.join(web, 'android/app/src/main/res', name), 'utf8'), name).toBe(content)
  }
  const drawing = files['drawable/ic_launcher_foreground.xml']
  expect(drawing.match(/<path/g)).toHaveLength(4)
  expect(drawing).toContain('android:strokeColor="#4f9cf9"')
  expect(files['mipmap-anydpi-v26/ic_launcher.xml']).toContain('<monochrome')
})

it('centres the icon where no launcher cuts it off', () => {
  // Reaches from 90 to 210 and from 40 to 60 with its line width, so the canvas is 120 / 0.4.
  const drawing = convert(icon('<path d="M100 50h50H200" stroke="#ffffff"/>'))['drawable/ic_launcher_foreground.xml']
  expect(drawing).toContain('android:viewportWidth="300"')
  expect(drawing).toContain('android:translateX="0"')
  expect(drawing).toContain('android:translateY="100"')
})

it('refuses an icon that it would draw incompletely', () => {
  expect(() => convert(icon('<path d="M0 0C1 1 2 2 3 3" stroke="#ffffff"/>'))).toThrow(/command “C”/)
  expect(() => convert(icon('<circle r="5"/>'))).toThrow(/has: svg rect g circle/)
  expect(() => convert(icon('<path d="M0 0h9" fill="#ffffff"/>'))).toThrow(/stroked lines/)
})

it('keeps the security policy of the website and allows only its own Supabase project', () => {
  const toml = fs.readFileSync(path.join(web, '../../netlify.toml'), 'utf8')
  const policy = pagePolicy(toml, 'https://example.supabase.co/')
  expect(policy).toContain("script-src 'self';")
  expect(policy).toContain("connect-src 'self' https://example.supabase.co;")
  expect(policy).not.toMatch(/\*|frame-ancestors/)
  expect(() => pagePolicy('', 'https://example.supabase.co')).toThrow(/netlify.toml/)
})

it('opens only links that lead to the web', () => {
  expect(['https://example.com', 'HTTP://example.com', 'mailto:a@example.com'].every(isWebLink)).toBe(true)
  expect(['src/app.ts', '/tasks', '#notes', 'javascript:alert(1)', 'file:///etc', '', undefined].some(isWebLink)).toBe(false)
})
