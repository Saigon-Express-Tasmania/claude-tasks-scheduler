export interface ImportedPrompt {
  title: string; prompt: string; category?: string; tags?: string[]; model?: string; effort?: string; permission_profile?: string
}

const SEPARATOR = /^<!--\s*task\s*(?::\s*(.*?))?\s*-->\s*$/im
const FIELDS = ['title', 'category', 'model', 'effort', 'permission_profile'] as const

function unquote(value: string): string {
  if (/^".*"$/.test(value)) try { return String(JSON.parse(value)) } catch { /* not an escaped string */ }
  return value.replace(/^(["'])(.*)\1$/, '$2')
}

function parseOne(text: string, fallbackTitle: string): ImportedPrompt {
  const meta: Partial<ImportedPrompt> = {}
  let body = text
  const front = /^\s*---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  // Only treat it as front matter if every line looks like "key: value".
  if (front && front[1].split(/\r?\n/).every((line) => !line.trim() || /^[a-z_]+\s*:/i.test(line))) {
    body = text.slice(front[0].length)
    for (const line of front[1].split(/\r?\n/)) {
      const [, name, raw] = /^([a-z_]+)\s*:\s*(.*)$/i.exec(line) ?? []
      const value = unquote(raw?.trim() ?? '')
      if (!name || !value) continue
      const key = name.toLowerCase()
      if (key === 'tags') meta.tags = value.replace(/^\[|\]$/g, '').split(',').map((t) => t.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
      else if ((FIELDS as readonly string[]).includes(key)) meta[key as (typeof FIELDS)[number]] = value
    }
  }
  const heading = /^#\s+(.+)$/m.exec(body)?.[1].trim()
  return { ...meta, title: (meta.title ?? heading ?? fallbackTitle).slice(0, 300), prompt: body.trim() }
}

/** One file is one prompt, unless it contains `<!-- task: Title -->` lines. Text above the first of them is a prompt too. */
export function parseMarkdownFile(name: string, text: string): ImportedPrompt[] {
  const base = name.replace(/\.(md|markdown|txt)$/i, '')
  const clean = text.replace(/^\uFEFF/, '')
  if (!SEPARATOR.test(clean)) {
    const single = parseOne(clean, base)
    return single.prompt ? [single] : []
  }
  const parts = clean.split(new RegExp(SEPARATOR.source, 'gim'))
  // split() with one group yields: before, title, body, title, body, ...
  const prompts = [parseOne(parts[0], base)].filter((first) => first.prompt)
  for (let i = 1; i < parts.length; i += 2) {
    const parsed = parseOne(parts[i + 1] ?? '', `${base} ${(i + 1) / 2}`)
    if (parsed.prompt) prompts.push({ ...parsed, title: (parts[i]?.trim() || parsed.title).slice(0, 300) })
  }
  return prompts
}

/** Files in natural name order: 2-foo.md comes before 10-bar.md. */
export function parseMarkdownFiles(files: { name: string; text: string }[]): ImportedPrompt[] {
  return [...files]
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
    .flatMap((file) => parseMarkdownFile(file.name, file.text))
}

export function toMarkdown(task: ImportedPrompt): string {
  const lines = [`title: ${JSON.stringify(task.title)}`]
  for (const key of FIELDS.slice(1)) if (task[key]) lines.push(`${key}: ${task[key]}`)
  if (task.tags?.length) lines.push(`tags: ${task.tags.join(', ')}`)
  return `---\n${lines.join('\n')}\n---\n\n${task.prompt.trim()}\n`
}

export const fileName = (title: string) =>
  `${title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'prompt'}.md`

export async function download(name: string, text: string, type = 'text/markdown') {
  if (__IN_APP__) return (await import('./android')).shareFile(name, text)
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = Object.assign(document.createElement('a'), { href: url, download: name })
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
