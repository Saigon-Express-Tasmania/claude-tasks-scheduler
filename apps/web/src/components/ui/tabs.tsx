import { cn } from '@/lib/utils'

/** Tabs that double as filters. The caller renders the selected panel. */
export function Tabs<T extends string>({ value, onChange, items, label, className }:
  { value: T; onChange: (value: T) => void; items: { value: T; label: string; count?: number }[]; label: string; className?: string }) {
  return (
    <div role="tablist" aria-label={label} className={cn('flex gap-1 overflow-x-auto border-b [scrollbar-width:none]', className)}>
      {items.map((item) => (
        <button key={item.value} type="button" role="tab" aria-selected={item.value === value} onClick={() => onChange(item.value)}
          className={cn('-mb-px shrink-0 border-b-2 border-transparent px-2.5 py-2 text-sm text-muted-foreground transition-colors hover:text-foreground md:px-3',
            item.value === value && 'border-foreground font-medium text-foreground')}>
          {item.label}{item.count !== undefined && <span className="ml-1.5 text-xs text-muted-foreground tabular">{item.count}</span>}
        </button>
      ))}
    </div>
  )
}
