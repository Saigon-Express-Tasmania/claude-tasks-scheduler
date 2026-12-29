import { Dialog as DialogPrimitive, DropdownMenu as Menu } from 'radix-ui'
import { X } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Button } from './button'

/** A sheet from the bottom on phones, a centred dialog on larger screens. */
export function Dialog({ open, onOpenChange, title, description, children, footer, wide }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; description?: ReactNode; children?: ReactNode; footer?: ReactNode; wide?: boolean
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-black/55" />
        <DialogPrimitive.Content aria-describedby={undefined} className={cn(
          'fixed inset-x-0 bottom-0 z-50 flex max-h-[92dvh] flex-col rounded-t-xl border bg-card shadow-xl outline-none',
          'sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[calc(100%-2rem)] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl',
          wide ? 'sm:max-w-2xl' : 'sm:max-w-md')}>
          <div className="flex items-start justify-between gap-3 border-b px-3 py-2 md:px-4 md:py-3">
            <div className="grid gap-1">
              <DialogPrimitive.Title className="text-base font-semibold">{title}</DialogPrimitive.Title>
              {description && <div className="text-sm text-muted-foreground">{description}</div>}
            </div>
            <DialogPrimitive.Close asChild><Button variant="ghost" size="icon" className="-mr-1.5 md:-mt-1 md:-mr-2" aria-label="Close"><X /></Button></DialogPrimitive.Close>
          </div>
          {children && <div className={cn('min-h-0 overflow-y-auto px-3 py-3 md:px-4 md:py-4', !footer && 'max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]')}>{children}</div>}
          {footer && <div className="flex flex-wrap justify-end gap-2 border-t px-3 py-2.5 max-sm:pb-[max(0.625rem,env(safe-area-inset-bottom))] md:px-4 md:py-3">{footer}</div>}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

export const DropdownMenu = Menu.Root
export const DropdownMenuTrigger = Menu.Trigger
export const DropdownMenuContent = ({ className, ...props }: ComponentProps<typeof Menu.Content>) => (
  <Menu.Portal>
    <Menu.Content align="end" sideOffset={4} className={cn('z-50 min-w-44 rounded-lg border bg-card p-1 shadow-lg', className)} {...props} />
  </Menu.Portal>
)
export const DropdownMenuItem = ({ className, destructive, ...props }: ComponentProps<typeof Menu.Item> & { destructive?: boolean }) => (
  <Menu.Item className={cn('flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-2.5 text-sm outline-none select-none data-disabled:opacity-50 data-highlighted:bg-raised md:py-1.5 [&_svg]:size-4 [&_svg]:text-muted-foreground',
    destructive && 'text-bad [&_svg]:text-bad', className)} {...props} />
)
export const DropdownMenuSeparator = () => <Menu.Separator className="my-1 h-px bg-border" />
