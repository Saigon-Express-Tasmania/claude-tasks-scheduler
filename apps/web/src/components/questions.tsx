import { Check, CircleSlash, MessageCircleQuestionMark } from 'lucide-react'
import { type ComponentProps, type ReactNode, Suspense, createContext, lazy, useCallback, useContext, useEffect, useId, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router'
import { toast } from 'sonner'
import { useUserId } from '@/lib/auth'
import { answerDraft, clearDraft, loadDraft, pruneAnswerDrafts, saveDraft } from '@/lib/drafts'
import { formatDateTime } from '@/lib/format'
import { rpc, useAction, useOpenQuestions, useTask, useTimezone } from '@/lib/query'
import { WAITING } from '@/lib/task-groups'
import type { Question, TaskStatus } from '@/lib/types'
import { Card, Loaded, Loading } from './common'
import { Button } from './ui/button'
import { Field, Textarea } from './ui/form'
import { Dialog } from './ui/overlay'

const Markdown = lazy(() => import('./markdown'))

/** other: "Something else" is chosen, so that an option can be taken back. */
interface Answer { choices: string[]; text: string; other?: boolean }

const AnswerContext = createContext<(question: Question) => void>(() => {})
/** Opens the popup in which one question is answered. */
export const useAnswer = () => useContext(AnswerContext)

/** One popup for all pages. It keeps a question while the lists behind it refresh. */
export function AnswerProvider({ children }: { children: ReactNode }) {
  const owner = useUserId()
  const open = useOpenQuestions().data
  const visit = useLocation().key
  const [shown, setShown] = useState<{ question: Question; answer: Answer } | null>(null)
  const { question, answer } = shown ?? {}
  useEffect(() => setShown(null), [visit])
  useEffect(() => { if (open) pruneAnswerDrafts(owner, open.map((q) => q.id)) }, [owner, open])

  // What was typed earlier but never sent is still there.
  const withAnswer = useCallback((next: Question) => ({ question: next, answer:
    (next.status === 'open' && loadDraft<Answer>(owner, answerDraft(next.id))?.values) || { choices: next.choices, text: next.answer } }), [owner])
  const show = useCallback((next: Question) => setShown(withAnswer(next)), [withAnswer])
  const change = (next: Answer) => {
    setShown({ question: question!, answer: next })
    if (question!.status === 'open') saveDraft(owner, answerDraft(question!.id), next, null)
  }
  const send = useAction((sent: NonNullable<typeof shown>) => rpc<{ task_status: TaskStatus; open: Question[] }>('answer_question',
    { p_question_id: sent.question.id, p_choices: sent.answer.choices, p_answer: sent.answer.text }))
  const submit = () => send.mutate(shown!, {
    onSuccess: ({ task_status, open: others }, { question: sent }) => {
      clearDraft(owner, answerDraft(sent.id))
      const next = sent.status === 'open' && (others.find((q) => q.position > sent.position) ?? others[0])
      // Unless the popup was closed in the meantime.
      setShown((now) => now?.question.id !== sent.id ? now : next ? withAnswer(next) : null)
      if (!next) toast.success(WAITING.includes(task_status) ? 'Answer saved. The task continues when it is its turn.' : 'Answer saved')
    },
  })

  return (
    <AnswerContext value={show}>
      {children}
      <Dialog open={shown !== null} onOpenChange={(value) => !value && setShown(null)} title={question?.task_title ?? ''}
        description={question && [question.total > 1 && `Question ${question.position} of ${question.total}`, question.header, question.project_name].filter(Boolean).join(' · ')}
        footer={question && answer && <>
          <Button variant="outline" onClick={() => setShown(null)}>Go back</Button>
          <Button disabled={send.isPending || (!answer.choices.length && !answer.text.trim())} onClick={submit}>{question.status === 'open' ? 'Send answer' : 'Change answer'}</Button>
        </>}>
        {question && answer && <AnswerForm question={question} answer={answer} onChange={change} />}
      </Dialog>
    </AnswerContext>
  )
}

function AnswerForm({ question, answer, onChange }: { question: Question; answer: Answer; onChange: (answer: Answer) => void }) {
  const id = useId()
  const heading = useRef<HTMLParagraphElement>(null)
  const text = useRef<HTMLTextAreaElement>(null)
  const shown = useRef(question.id)
  // The next question of a task takes the place of the one just answered.
  useEffect(() => { if (shown.current !== question.id) { shown.current = question.id; heading.current?.focus() } }, [question.id])

  const several = question.multi_select
  const labels = [...new Set(question.options.map((option) => option.label))]
  const toggle = (label: string) => {
    const chosen = !several ? [label] : answer.choices.includes(label) ? answer.choices.filter((c) => c !== label) : [...answer.choices, label]
    onChange({ ...answer, other: false, choices: labels.filter((l) => chosen.includes(l)) })
  }
  return (
    <div className="grid gap-3 md:gap-4">
      <p id={id} ref={heading} tabIndex={-1} className="text-base leading-snug font-medium whitespace-pre-wrap outline-none">{question.question}</p>
      {labels.length > 0 && (
        <div role={several ? 'group' : 'radiogroup'} aria-labelledby={id} className="grid gap-2">
          {question.options.map((option, i) => (
            <Choice key={i} type={several ? 'checkbox' : 'radio'} name={question.id} {...option} checked={answer.choices.includes(option.label)} onChange={() => toggle(option.label)} />
          ))}
          {!several && <Choice type="radio" name={question.id} label="Something else" checked={!answer.choices.length && (answer.other || Boolean(answer.text.trim()))}
            onChange={() => { onChange({ ...answer, choices: [], other: true }); text.current?.focus() }} />}
        </div>
      )}
      <Field label={labels.length ? 'Your own answer or a note' : 'Your answer'} hint="Claude reads this and it is stored in Supabase, so leave out passwords and keys.">
        <Textarea ref={text} maxLength={10_000} value={answer.text} onChange={(e) => onChange({ ...answer, text: e.target.value })} />
      </Field>
      <Report taskId={question.task_id} />
      <p className="text-xs text-muted-foreground"><Link to={`/tasks/${question.task_id}`} className="underline underline-offset-2">Open the task</Link> to read its log, or to change its prompt or permissions.</p>
    </div>
  )
}

const Choice = ({ label, description, ...props }: { label: string; description?: string } & ComponentProps<'input'>) => (
  <label className="flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 hover:bg-raised has-checked:border-foreground has-checked:bg-raised">
    <input className="mt-0.5 size-4 shrink-0 cursor-pointer accent-primary" {...props} />
    <span className="grid gap-0.5"><span className="font-medium">{label}</span>{description && <span className="text-muted-foreground">{description}</span>}</span>
  </label>
)

/** Loaded only when it is wanted. */
function Report({ taskId }: { taskId: string }) {
  const [open, setOpen] = useState(false)
  const task = useTask(open ? taskId : undefined)
  return (
    <details className="rounded-lg border" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="px-3 py-2.5 font-medium">What Claude reported</summary>
      {open && <div className="border-t px-3 py-3"><Loaded query={task}>{(data) => data?.result_summary
        ? <Suspense fallback={<Loading />}><Markdown text={data.result_summary} /></Suspense> : <p className="text-muted-foreground">Nothing besides the question.</p>}</Loaded></div>}
    </details>
  )
}

/** Questions that Claude asked together stay together. */
export function QuestionList({ questions, showTask = true }: { questions: readonly Question[]; showTask?: boolean }) {
  const zone = useTimezone()
  const groups: Question[][] = []
  for (const question of questions) {
    const group = groups.at(-1)
    if (group?.[0].task_id === question.task_id && group[0].attempt_number === question.attempt_number) group.push(question)
    else groups.push([question])
  }
  return (
    <ul className="grid gap-3">
      {groups.map((group) => (
        <li key={group[0].id}>
          <Card>
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 border-b px-3 py-2 md:px-4 md:py-2.5">
              {showTask ? <Link to={`/tasks/${group[0].task_id}`} className="max-w-full truncate font-medium hover:underline">{group[0].task_title}</Link>
                : <span className="font-medium">Attempt {group[0].attempt_number}</span>}
              <span className="text-xs text-muted-foreground">{[showTask && group[0].project_name, showTask && group[0].queue_name, `Asked ${formatDateTime(group[0].created_at, zone)}`].filter(Boolean).join(' · ')}</span>
            </div>
            <QuestionRows questions={group} />
          </Card>
        </li>
      ))}
    </ul>
  )
}

export function QuestionRows({ questions }: { questions: readonly Question[] }) {
  const answer = useAnswer()
  return (
    <ul className="divide-y">
      {[...questions].sort((a, b) => a.position - b.position).map((question) => (
        <li key={question.id}>
          {question.status !== 'open' ? <Settled question={question} /> : (
            <button type="button" onClick={() => answer(question)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left md:px-4 md:py-3 hover:bg-raised">
              <MessageCircleQuestionMark className="size-4 shrink-0 text-hold" aria-hidden />
              <span className="line-clamp-3 min-w-0 flex-1">{question.question}</span>
              <span className="text-xs font-medium underline underline-offset-2">Answer</span>
            </button>
          )}
        </li>
      ))}
    </ul>
  )
}

function Settled({ question }: { question: Question }) {
  const zone = useTimezone()
  const answer = useAnswer()
  const answered = question.status === 'answered'
  const Icon = answered ? Check : CircleSlash
  return (
    <div className="flex items-start gap-3 px-3 py-2.5 md:px-4 md:py-3">
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="grid min-w-0 flex-1 gap-1">
        <p className="text-muted-foreground">{question.question}</p>
        {question.choices.length > 0 && <p className="font-medium">{question.choices.join('; ')}</p>}
        {question.answer && <p className="whitespace-pre-wrap">{question.answer}</p>}
        <p className="text-xs text-muted-foreground">{!answered ? 'The task moved on without an answer'
          : `Answered ${formatDateTime(question.answered_at, zone)}, ${question.continued_at ? `picked up ${formatDateTime(question.continued_at, zone)}` : 'not delivered yet'}`}</p>
      </div>
      {answered && !question.continued_at && <Button size="sm" variant="outline" onClick={() => answer(question)}>Change</Button>}
    </div>
  )
}
