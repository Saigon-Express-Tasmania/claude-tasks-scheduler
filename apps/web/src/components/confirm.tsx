import { createContext, type ReactNode, useCallback, useContext, useRef, useState } from 'react'
import { Button } from './ui/button'
import { Dialog } from './ui/overlay'

interface Question { title: string; description?: ReactNode; action: string; destructive?: boolean }
const ConfirmContext = createContext<(question: Question) => Promise<boolean>>(() => Promise.resolve(false))
export const useConfirm = () => useContext(ConfirmContext)

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [question, setQuestion] = useState<Question | null>(null)
  const answer = useRef<(value: boolean) => void>(() => {})
  const ask = useCallback((next: Question) => new Promise<boolean>((resolve) => { answer.current = resolve; setQuestion(next) }), [])
  const close = (value: boolean) => { answer.current(value); setQuestion(null) }
  return (
    <ConfirmContext value={ask}>
      {children}
      <Dialog open={question !== null} onOpenChange={(open) => !open && close(false)} title={question?.title ?? ''} description={question?.description}
        footer={<>
          <Button variant="outline" onClick={() => close(false)}>Go back</Button>
          <Button variant={question?.destructive ? 'destructive' : 'default'} onClick={() => close(true)}>{question?.action}</Button>
        </>} />
    </ConfirmContext>
  )
}
