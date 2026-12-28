import { Check, ChevronDown } from 'lucide-react'
import { Popover } from 'radix-ui'
import { type ComponentProps, type KeyboardEvent, useId, useState } from 'react'
import { cn } from '@/lib/utils'
import { Input } from './form'

/** The value null stands for "nothing chosen", which the label explains. */
export interface ComboboxOption { value: string | null; label: string; hint?: string }

/** A select box that also takes text that is not in its list. */
export function Combobox({ value, onChange, options, accepts = () => true, live, note, className, ...props }: {
  value: string | null
  onChange: (value: string | null) => void
  options: ComboboxOption[]
  accepts?: (text: string) => boolean
  /** Reports every keystroke, for forms that have a save button. Otherwise only a finished entry is reported. */
  live?: boolean
  /** Shown below the options. */
  note?: string
} & Omit<ComponentProps<'input'>, 'value' | 'onChange'>) {
  const id = useId()
  const [text, setText] = useState<string | null>(null) // null unless something is being typed
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const typed = text?.trim() ?? ''
  const needle = typed.toLowerCase()
  const shown = needle ? options.filter((o) => o.value !== null && `${o.label} ${o.hint ?? ''}`.toLowerCase().includes(needle)) : options
  const invalid = Boolean(text === null ? value && !accepts(value) : typed && !accepts(typed))

  const show = () => { if (!open) { setOpen(true); setActive(-1) } }
  const finish = (next: string | null) => { setText(null); setOpen(false); if (next !== value) onChange(next) }
  // Text that cannot be saved is dropped. It was marked while it was typed.
  const leave = () => { if (text === null || invalid) { setText(null); setOpen(false) } else finish(typed || null) }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) show()
      else if (shown.length) {
        const next = e.key === 'ArrowDown' ? (active + 1) % shown.length : (active <= 0 ? shown.length : active) - 1
        setActive(next)
        document.getElementById(`${id}-${next}`)?.scrollIntoView({ block: 'nearest' })
      }
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (open && shown[active]) finish(shown[active].value)
      else if (!invalid) leave()
    } else if (e.key === 'Escape' && (open || text !== null)) {
      e.stopPropagation()
      setText(null)
      setOpen(false)
    }
  }

  return (
    <Popover.Root open={open}>
      <Popover.Anchor asChild>
        <div className="relative min-w-0">
          <Input {...props} role="combobox" aria-expanded={open} aria-controls={open ? id : undefined} aria-autocomplete="list" aria-invalid={invalid || undefined}
            aria-activedescendant={open && active >= 0 ? `${id}-${active}` : undefined} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            className={cn('truncate pr-7', className)} value={text ?? value ?? ''}
            onClick={(e) => { if (!open) e.currentTarget.select(); show() }}
            onChange={(e) => { setText(e.target.value); setActive(-1); setOpen(true); if (live) onChange(e.target.value.trim() || null) }}
            onKeyDown={onKeyDown} onBlur={leave} />
          <ChevronDown aria-hidden strokeWidth={3} className="pointer-events-none absolute top-1/2 right-1.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        </div>
      </Popover.Anchor>
      <Popover.Portal>
        {/* The focus stays in the input, so that typing and choosing mix freely. */}
        <Popover.Content role="presentation" align="start" sideOffset={4} collisionPadding={8} onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          className="z-50 flex max-h-[min(24rem,var(--radix-popover-content-available-height))] w-72 max-w-[calc(100vw-1rem)] min-w-(--radix-popover-trigger-width) flex-col rounded-lg border bg-card shadow-lg">
          <div id={id} role="listbox" aria-label="Suggestions" className="min-h-0 overflow-y-auto p-1">
            {shown.map((option, i) => (
              <div key={option.value ?? ''} id={`${id}-${i}`} role="option" aria-selected={option.value === value} onClick={() => finish(option.value)} onMouseMove={() => { if (active !== i) setActive(i) }}
                className={cn('flex cursor-pointer items-center gap-2 rounded-md px-2 py-2.5 text-sm select-none md:py-1.5', active === i && 'bg-raised')}>
                <Check aria-hidden className={cn('size-3.5 shrink-0', option.value !== value && 'invisible')} />
                <span className="truncate">{option.label}</span>
                {option.hint && <span className="ml-auto shrink-0 text-xs text-muted-foreground">{option.hint}</span>}
              </div>
            ))}
          </div>
          {(note || typed) && <p className={cn('px-3 py-2 text-xs text-muted-foreground', shown.length > 0 && 'border-t', invalid && 'text-bad')}>
            {invalid ? 'This is not a valid name.' : typed && !options.some((o) => o.value === typed) ? `Press Enter to use “${typed}”.` : note}</p>}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
