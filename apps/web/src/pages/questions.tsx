import { useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Empty, Loaded, Page, Pager } from '@/components/common'
import { QuestionList } from '@/components/questions'
import { Tabs } from '@/components/ui/tabs'
import { useAnsweredQuestions, useOpenQuestions } from '@/lib/query'

export default function Questions() {
  const [params, setParams] = useSearchParams()
  const view = params.get('view') === 'answered' ? 'answered' : 'open'
  const open = useOpenQuestions()
  return (
    <Page title="Questions">
      <Tabs label="Questions" value={view} onChange={(v) => setParams(v === 'open' ? {} : { view: v }, { replace: true })}
        items={[{ value: 'open', label: 'Open', count: open.data?.length }, { value: 'answered', label: 'Answered' }]} />
      {view === 'answered' ? <Answered /> : (
        <Loaded query={open}>{(questions) => questions.length ? <>
          <QuestionList questions={questions} />
          <p className="text-xs text-muted-foreground">A task continues in the same Claude session once all its questions are answered.</p>
        </> : (
          <Empty title="No open questions">
            If Claude cannot go on without a decision from you, the task stops and its questions appear here. Tasks that stopped for another reason are under <Link to="/tasks?view=attention" className="underline underline-offset-2">Needs attention</Link>.
          </Empty>
        )}</Loaded>
      )}
    </Page>
  )
}

function Answered() {
  const [page, setPage] = useState(0)
  return (
    <Loaded query={useAnsweredQuestions(page)}>
      {({ rows, more }) => <>
        {rows.length ? <QuestionList questions={rows} /> : <Empty title="Nothing answered yet" />}
        <Pager page={page} more={more} onChange={setPage} />
      </>}
    </Loaded>
  )
}
