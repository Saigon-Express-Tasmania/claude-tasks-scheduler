import { type ReactNode, Suspense, lazy, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { Loading } from './common'
import { Button } from './ui/button'
import { Tabs } from './ui/tabs'

const Markdown = lazy(() => import('./markdown'))
export const VARIABLES = ['project_name', 'project_path', 'task_title', 'previous_task_result', 'current_date'] as const

export function PromptEditor({ value, onChange, status, readOnly }: { value: string; onChange: (value: string) => void; status?: ReactNode; readOnly?: boolean }) {
  const [tab, setTab] = useState<'write' | 'preview'>('write')
  const input = useRef<HTMLTextAreaElement>(null)

  const insert = (name: string) => {
    const el = input.current!
    const text = `{{${name}}}`
    const at = el.selectionStart
    onChange(value.slice(0, at) + text + value.slice(el.selectionEnd))
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(at + text.length, at + text.length) })
  }

  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-lg border bg-card focus-within:border-ring">
      <div className="flex items-center justify-between gap-3 border-b pr-3">
        <Tabs label="Prompt view" value={tab} onChange={setTab} className="border-b-0" items={[{ value: 'write', label: 'Write' }, { value: 'preview', label: 'Preview' }]} />
        <span className="truncate text-xs text-muted-foreground">{status}</span>
      </div>
      {tab === 'write' ? (
        <>
          <textarea ref={input} value={value} readOnly={readOnly} onChange={(e) => onChange(e.target.value)} aria-label="Prompt" spellCheck
            placeholder="Describe the task in Markdown. Say what done looks like and how to verify it."
            className="min-h-[50dvh] w-full resize-y bg-transparent px-4 py-3 font-mono text-[0.8125rem] leading-6 outline-none md:min-h-[60dvh]" />
          <div className="flex items-center gap-1.5 overflow-x-auto border-t px-2 py-1.5">
            <span className="shrink-0 pl-1 text-xs text-muted-foreground">Insert</span>
            {VARIABLES.map((name) => <Button key={name} variant="ghost" size="sm" className="font-mono font-normal" onClick={() => insert(name)}>{`{{${name}}}`}</Button>)}
          </div>
        </>
      ) : (
        <div className={cn('min-h-[50dvh] px-4 py-3 md:min-h-[60dvh]')}>
          {value.trim() ? <Suspense fallback={<Loading />}><Markdown text={value} /></Suspense> : <p className="text-muted-foreground">Nothing to preview yet.</p>}
        </div>
      )}
    </div>
  )
}
