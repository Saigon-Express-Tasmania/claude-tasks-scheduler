import { type ComponentProps, type ReactElement, type ReactNode, cloneElement, useId } from 'react'
import { Switch as SwitchPrimitive } from 'radix-ui'
import { cn } from '@/lib/utils'

const control = 'w-full min-w-0 rounded-md border bg-background px-3 text-sm placeholder:text-muted-foreground/70 disabled:opacity-60 aria-invalid:border-bad'

export const Input = ({ className, ...props }: ComponentProps<'input'>) => <input className={cn(control, 'h-10 md:h-9', className)} {...props} />
export const Textarea = ({ className, ...props }: ComponentProps<'textarea'>) =>
  <textarea className={cn(control, 'min-h-20 py-2 leading-relaxed', className)} {...props} />
/** The native control gives phones their own comfortable picker. */
export const Select = ({ className, ...props }: ComponentProps<'select'>) =>
  <select className={cn(control, 'h-10 pr-8 md:h-9', className)} {...props} />

/** The label around it is large enough for a thumb. */
export const Checkbox = ({ className, children, ...props }: Omit<ComponentProps<'input'>, 'type'>) => (
  <label className={cn('inline-flex min-h-9 min-w-9 shrink-0 cursor-pointer items-center justify-center gap-2', className)}>
    <input type="checkbox" className="size-4 cursor-pointer accent-primary" {...props} />{children}
  </label>
)

export function Field({ label, hint, className, children }:
  { label: string; hint?: ReactNode; className?: string; children: ReactElement<{ id?: string; 'aria-describedby'?: string }> }) {
  const id = useId()
  return (
    <div className={cn('grid min-w-0 content-start gap-1.5', className)}>
      <label htmlFor={id} className="text-xs font-medium">{label}</label>
      {cloneElement(children, { id, 'aria-describedby': hint ? `${id}-hint` : undefined })}
      {hint && <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

export function SwitchField({ label, hint, checked, onChange, disabled }:
  { label: string; hint?: ReactNode; checked: boolean; onChange: (value: boolean) => void; disabled?: boolean }) {
  const id = useId()
  return (
    <div className="flex items-start justify-between gap-4 py-1">
      <div className="grid gap-0.5">
        <label htmlFor={id} className="text-sm font-medium">{label}</label>
        {hint && <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      <SwitchPrimitive.Root id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} aria-describedby={hint ? `${id}-hint` : undefined}
        className="inline-flex h-6 w-10 shrink-0 items-center rounded-full border bg-raised p-0.5 transition-colors data-[state=checked]:bg-primary">
        <SwitchPrimitive.Thumb className="block size-4.5 rounded-full bg-muted-foreground transition-transform data-[state=checked]:translate-x-4 data-[state=checked]:bg-primary-foreground" />
      </SwitchPrimitive.Root>
    </div>
  )
}
