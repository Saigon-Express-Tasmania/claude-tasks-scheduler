import { ArrowDown, ArrowUp, FileUp, Trash2 } from 'lucide-react'
import { useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useUserId } from '@/lib/auth'
import { type ImportedPrompt, parseMarkdownFiles } from '@/lib/markdown-import'
import { insertRow, rpc, useAction, useProjects, useQueues } from '@/lib/query'
import { Button } from './ui/button'
import { Field, Input, Select } from './ui/form'
import { Dialog } from './ui/overlay'

export function ImportDialog({ onClose, queue }: { onClose: () => void; queue?: { id: string; project_id: string; name: string } }) {
  const owner = useUserId()
  const navigate = useNavigate()
  const projects = useProjects().data?.filter((p) => p.status === 'active') ?? []
  const queues = useQueues().data ?? []
  const [prompts, setPrompts] = useState<ImportedPrompt[]>([])
  const [project, setProject] = useState(queue?.project_id ?? '')
  const [target, setTarget] = useState(queue?.id ?? 'new')
  const [name, setName] = useState('Imported prompts')
  const files = useRef<HTMLInputElement>(null)
  const chosenProject = project || projects[0]?.id || ''

  const run = useAction(async () => {
    const queueId = target === 'new'
      ? (await insertRow<{ id: string }>('queues', { owner_id: owner, project_id: chosenProject, name: name.trim() })).id
      : target === 'none' ? null : target
    if (queueId && target === 'new') setTarget(queueId) // a second try must not create another queue
    await rpc('import_tasks', { p_project_id: chosenProject, p_queue_id: queueId, p_tasks: prompts })
    return queueId
  }, () => `Imported ${prompts.length} ${prompts.length === 1 ? 'draft' : 'drafts'}`)

  const read = async (list: FileList | null) => {
    const loaded = await Promise.all([...(list ?? [])].map(async (file) => ({ name: file.name, text: await file.text() })))
    setPrompts([...prompts, ...parseMarkdownFiles(loaded)])
    if (files.current) files.current.value = ''
  }
  const move = (from: number, to: number) => {
    const next = [...prompts]
    next.splice(to, 0, ...next.splice(from, 1))
    setPrompts(next)
  }

  return (
    <Dialog open onOpenChange={onClose} wide title="Import Markdown prompts" description="Each file becomes one draft, in file name order."
      footer={<>
        <Button variant="outline" onClick={onClose}>Go back</Button>
        <Button disabled={!prompts.length || !chosenProject || (target === 'new' && !name.trim()) || run.isPending}
          onClick={() => run.mutate(undefined, { onSuccess: (id) => { onClose(); navigate(id ? `/queues/${id}` : '/tasks') } })}>
          Import {prompts.length || ''} {prompts.length === 1 ? 'prompt' : 'prompts'}
        </Button>
      </>}>
      <div className="grid gap-3 md:gap-4">
        <input ref={files} type="file" multiple accept=".md,.markdown,.txt,text/markdown,text/plain" className="sr-only" aria-label="Markdown files" onChange={(e) => read(e.target.files)} />
        <Button variant="outline" className="w-full" onClick={() => files.current?.click()}><FileUp />{prompts.length ? 'Add more files' : 'Choose files'}</Button>
        {prompts.length > 0 && (
          <ol className="grid gap-1.5">
            {prompts.map((prompt, i) => (
              <li key={i} className="flex items-center gap-1">
                <span className="w-6 text-right text-xs text-muted-foreground tabular">{i + 1}</span>
                <Input value={prompt.title} aria-label={`Title of prompt ${i + 1}`} onChange={(e) => setPrompts(prompts.map((p, j) => j === i ? { ...p, title: e.target.value } : p))} />
                <Button variant="ghost" size="icon" aria-label="Move up" disabled={i === 0} onClick={() => move(i, i - 1)}><ArrowUp /></Button>
                <Button variant="ghost" size="icon" aria-label="Move down" disabled={i === prompts.length - 1} onClick={() => move(i, i + 1)}><ArrowDown /></Button>
                <Button variant="ghost" size="icon" aria-label="Remove" onClick={() => setPrompts(prompts.filter((_, j) => j !== i))}><Trash2 /></Button>
              </li>
            ))}
          </ol>
        )}
        {!queue && (
          <div className="grid gap-3 md:gap-4 sm:grid-cols-2">
            <Field label="Project"><Select value={chosenProject} onChange={(e) => { setProject(e.target.value); setTarget('new') }}>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select></Field>
            <Field label="Queue">
              <Select value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="new">New queue</option><option value="none">No queue</option>
                {queues.filter((q) => q.project_id === chosenProject).map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}
              </Select>
            </Field>
            {target === 'new' && <Field label="Queue name" className="sm:col-span-2"><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>}
          </div>
        )}
        <p className="text-xs text-muted-foreground">Optional front matter: title, category, tags, model, effort, permission_profile. A line <code>{'<!-- task: Title -->'}</code> splits one file into several prompts.</p>
      </div>
    </Dialog>
  )
}
