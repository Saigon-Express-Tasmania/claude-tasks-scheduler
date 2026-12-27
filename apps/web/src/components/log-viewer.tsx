import { ArrowDownToLine, Download, Pause, Search } from 'lucide-react'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { localizeLogLine } from '@/lib/format'
import { download } from '@/lib/markdown-import'
import { pollingInterval } from '@/lib/polling'
import { unwrap, useSettings, useTimezone } from '@/lib/query'
import { supabase } from '@/lib/supabase'
import type { LogChunk } from '@/lib/types'
import { cn } from '@/lib/utils'
import { Button } from './ui/button'
import { Input } from './ui/form'

const PAGE = 40
const fetchChunks = (attemptId: string, side: 'gt' | 'lt', seq: number, ascending: boolean, limit: number) =>
  unwrap<LogChunk[]>(supabase.from('task_logs').select('id,seq,kind,content,created_at').eq('attempt_id', attemptId)[side]('seq', seq)
    .order('seq', { ascending }).limit(limit))

/** Loads the newest part first, then only what was added since. */
function useLog(attemptId: string, live: boolean) {
  const [chunks, setChunks] = useState<LogChunk[]>([])
  const [earlier, setEarlier] = useState(false)
  const settings = useSettings().data?.polling
  const known = useRef<LogChunk[]>([])
  const merge = (added: LogChunk[]) => {
    const seen = new Set(known.current.map((c) => c.seq))
    known.current = [...known.current, ...added.filter((c) => !seen.has(c.seq))].sort((a, b) => a.seq - b.seq)
    setChunks(known.current)
  }
  const query = useQuery({
    queryKey: ['logs', attemptId, live], gcTime: 0, staleTime: 0,
    refetchInterval: (q) => live ? pollingInterval('logs', settings, q.state.status === 'error' ? q.state.errorUpdateCount : 0) : false,
    queryFn: async () => {
      const first = known.current.length === 0
      const rows = first ? await fetchChunks(attemptId, 'gt', -1, false, PAGE) : await fetchChunks(attemptId, 'gt', known.current.at(-1)!.seq, true, 200)
      if (first) setEarlier(rows.length === PAGE)
      merge(rows)
      return rows.length
    },
  })
  const loadEarlier = async () => {
    const rows = await fetchChunks(attemptId, 'lt', known.current[0].seq, false, PAGE)
    setEarlier(rows.length === PAGE)
    merge(rows)
  }
  const loadAll = async () => {
    let from = -1
    const all: LogChunk[] = []
    for (;;) {
      const rows = await fetchChunks(attemptId, 'gt', from, true, 200)
      all.push(...rows)
      if (rows.length < 200) return all
      from = rows.at(-1)!.seq
    }
  }
  return { chunks, query, earlier, loadEarlier, loadAll }
}

const mark = (line: string, needle: string) => {
  if (!needle) return line
  const parts = line.split(new RegExp(`(${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'))
  return parts.map((part, i) => i % 2 ? <mark key={i} className="rounded-xs bg-waiting text-black">{part}</mark> : <Fragment key={i}>{part}</Fragment>)
}

export function LogViewer({ attemptId, live, name }: { attemptId: string; live: boolean; name: string }) {
  const { chunks, query, earlier, loadEarlier, loadAll } = useLog(attemptId, live)
  const [search, setSearch] = useState('')
  const [follow, setFollow] = useState(true)
  const box = useRef<HTMLDivElement>(null)
  const zone = useTimezone()

  const lines = useMemo(() => chunks.flatMap((chunk) => chunk.content.replace(/\n$/, '').split('\n')
    .map((text, i) => ({ key: `${chunk.seq}-${i}`, text: localizeLogLine(text, chunk.created_at, zone), important: chunk.kind === 'important' }))), [chunks, zone])
  const needle = search.trim().toLowerCase()
  const shown = needle ? lines.filter((line) => line.text.toLowerCase().includes(needle)) : lines

  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight
  }, [shown.length, follow])

  // Scrolling up pauses following; returning to the end resumes it.
  const onScroll = () => {
    const el = box.current!
    setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24)
  }

  return (
    <div className="overflow-hidden rounded-lg border">
      <div className="flex items-center gap-1.5 border-b bg-card p-1.5">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search this log" aria-label="Search this log" className="border-transparent bg-transparent pl-8" />
        </div>
        {needle && <span className="shrink-0 text-xs text-muted-foreground tabular">{shown.length} lines</span>}
        <Button variant="ghost" size="sm" aria-pressed={follow} onClick={() => setFollow(!follow)}>{follow ? <Pause /> : <ArrowDownToLine />}<span className="hidden sm:inline">{follow ? 'Pause scrolling' : 'Follow'}</span></Button>
        <Button variant="ghost" size="icon" aria-label="Download log" onClick={async () => download(`${name}.log`, (await loadAll()).map((c) => c.content).join(''), 'text/plain')}><Download /></Button>
      </div>
      <div ref={box} onScroll={onScroll} tabIndex={0} role="log" aria-label="Execution log" aria-live="off"
        className="h-[min(60dvh,34rem)] overflow-auto bg-terminal px-3 py-2 font-mono text-xs leading-5 text-[oklch(0.86_0.01_255)]">
        {earlier && !needle && <Button variant="outline" size="sm" className="mb-2 bg-transparent text-inherit hover:bg-white/10" onClick={loadEarlier}>Load earlier output</Button>}
        {shown.map((line) => <div key={line.key} className={cn('whitespace-pre-wrap', line.important && 'font-semibold text-white')}>{mark(line.text, needle) || ' '}</div>)}
        {!lines.length && <p className="text-white/60">{query.isPending ? 'Loading' : query.isError ? 'The log could not be loaded. Trying again.' : live ? 'No output yet. The machine uploads its log every few seconds.' : 'No cloud log. It may have been cleaned up; the machine keeps the complete log.'}</p>}
        {needle && lines.length > 0 && !shown.length && <p className="text-white/60">No line contains “{search.trim()}”.</p>}
      </div>
    </div>
  )
}
