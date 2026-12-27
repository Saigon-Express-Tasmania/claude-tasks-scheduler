import { useState } from 'react'
import { formatDateTime, utcToZoned, zonedToUtc } from '@/lib/format'
import { useTimezone } from '@/lib/query'
import { Button } from './ui/button'
import { Field, Input } from './ui/form'
import { Dialog } from './ui/overlay'

export function ScheduleDialog({ open, onOpenChange, title, initial, onSubmit }:
  { open: boolean; onOpenChange: (open: boolean) => void; title: string; initial?: string | null; onSubmit: (utc: string) => void }) {
  return open ? <Inner {...{ onOpenChange, title, initial, onSubmit }} /> : null
}

function Inner({ onOpenChange, title, initial, onSubmit }: Omit<Parameters<typeof ScheduleDialog>[0], 'open'>) {
  const zone = useTimezone()
  const [value, setValue] = useState(() => utcToZoned(initial && Date.parse(initial) > Date.now() ? initial : Date.now() + 3600_000, zone))
  const utc = value ? zonedToUtc(value, zone) : null
  const past = utc !== null && Date.parse(utc) <= Date.now()
  const at = (days: number, time: string) => setValue(`${utcToZoned(Date.now() + days * 86_400_000, zone).slice(0, 10)}T${time}`)
  return (
    <Dialog open onOpenChange={onOpenChange} title={title} footer={<>
      <Button variant="outline" onClick={() => onOpenChange(false)}>Go back</Button>
      <Button disabled={!utc || past} onClick={() => { onSubmit(utc!); onOpenChange(false) }}>Schedule</Button>
    </>}>
      <div className="grid gap-3">
        <Field label="Start" hint={past ? 'This time has already passed.' : `Your timezone: ${zone}. ${utc ? `Starts ${formatDateTime(utc, zone)}.` : ''}`}>
          <Input type="datetime-local" value={value} aria-invalid={past} onChange={(e) => setValue(e.target.value)} />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => at(0, '22:00')}>Today 22:00</Button>
          <Button variant="outline" size="sm" onClick={() => at(1, '02:00')}>Tomorrow 02:00</Button>
          <Button variant="outline" size="sm" onClick={() => at(1, '09:00')}>Tomorrow 09:00</Button>
        </div>
        <p className="text-xs text-muted-foreground">If the machine is offline at that time, the work starts as soon as it reconnects.</p>
      </div>
    </Dialog>
  )
}
