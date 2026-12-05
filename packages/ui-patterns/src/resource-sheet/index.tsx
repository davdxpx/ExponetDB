import {
  Button,
  cn,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@exponetdb/ui'
import { type FormEvent, type ReactNode, useCallback, useRef } from 'react'

import { useDirtyGuard } from '../form/dirty-guard.tsx'

/**
 * The one create-and-edit surface of a resource (design-system.md §3, "Create and edit"): a
 * page's primary "New …" button, the action of its empty state and a row's "Edit" open the same
 * form in a right sheet. The sheet owns the frame (title, description, a scrolling body, the
 * footer with Cancel and the submit button) and the form element; the caller owns the fields,
 * their validation and what the submit asks the server for (in ExponetDB usually a plan whose
 * review page opens).
 *
 * - While `pending`, nothing closes it: Escape, the overlay, the close button and Cancel are
 *   ignored, so a request in flight is never orphaned behind a closed panel.
 * - While `dirty`, a close the person asks for goes through the in-app "Discard changes?"
 *   dialog first (never a native dialog); "Keep editing" leaves the sheet and its fields as
 *   they were.
 * - The form has `noValidate`: the caller validates and shows each problem next to its field
 *   (with `aria-invalid="true"`); after a submit the first such field takes focus.
 *
 * Mount it while it is open (`{open ? <ProductSheet … /> : null}`) to start every opening with
 * fresh fields; focus returns to the control that opened it when it closes.
 */
export interface ResourceSheetProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly title: ReactNode
  readonly description: ReactNode
  /** The submit button's label, naming the outcome: "Create plan to add product". */
  readonly submitLabel: string
  /** Defaults to "Cancel". */
  readonly cancelLabel?: string
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void | Promise<void>
  /** A request is in flight: the submit shows it and the sheet cannot be closed. */
  readonly pending?: boolean
  /** The fields differ from where they started: closing asks first. */
  readonly dirty?: boolean
  /** The form element's id (tests and `form=` attributes reach it by this). */
  readonly formId?: string
  /** The form's accessible name; defaults to the sheet title when that is a string. */
  readonly formLabel?: string
  /** `default` is 656 px, `wide` 800 px; both take the whole width on a phone. */
  readonly size?: 'default' | 'wide'
  /** The submit button's variant: `danger` only for a form whose outcome destroys. */
  readonly submitVariant?: 'primary' | 'danger'
  readonly children: ReactNode
  readonly className?: string
}

export function ResourceSheet({
  open,
  onOpenChange,
  title,
  description,
  submitLabel,
  cancelLabel = 'Cancel',
  onSubmit,
  pending = false,
  dirty = false,
  formId,
  formLabel,
  size = 'default',
  submitVariant = 'primary',
  children,
  className,
}: ResourceSheetProps): ReactNode {
  const guard = useDirtyGuard({ when: dirty && !pending })
  // The control that opened the sheet gets focus back when it closes. Radix returns focus only to
  // its own trigger, and a page opens the sheet from its header, its empty state or a row.
  const opener = useRef<HTMLElement | null>(null)
  const wasOpen = useRef(false)
  if (open && !wasOpen.current && typeof document !== 'undefined') {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }
  wasOpen.current = open
  const close = useCallback(() => onOpenChange(false), [onOpenChange])
  const requestClose = useCallback((): boolean => {
    if (pending) return false
    if (!dirty) return true
    guard.requestLeave(close)
    return false
  }, [pending, dirty, guard, close])

  return (
    <Sheet open={open} onOpenChange={onOpenChange} onRequestClose={requestClose}>
      <SheetContent
        side="right"
        size={size === 'wide' ? 'w800' : 'w656'}
        data-slot="resource-sheet"
        className={cn('flex flex-col gap-0 p-0', className)}
        aria-busy={pending || undefined}
        onCloseAutoFocus={(event) => {
          const target = opener.current
          if (target?.isConnected) {
            event.preventDefault()
            target.focus()
          }
        }}
      >
        <SheetHeader className="shrink-0 pr-12">
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription>{description}</SheetDescription>
        </SheetHeader>
        <form
          id={formId}
          noValidate
          aria-label={formLabel ?? (typeof title === 'string' ? title : undefined)}
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault()
            if (pending) return
            const form = event.currentTarget
            void Promise.resolve(onSubmit(event)).then(() => {
              // After the caller rendered its field errors: the first invalid field takes focus,
              // unless the person already moved it elsewhere or the sheet closed.
              setTimeout(() => {
                if (!form.isConnected) return
                const active = document.activeElement
                if (active !== null && active !== document.body && !form.contains(active)) return
                const invalid = form.querySelector<HTMLElement>('[aria-invalid="true"]')
                invalid?.focus()
              }, 0)
            })
          }}
        >
          <div
            data-slot="resource-sheet-body"
            className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-5"
          >
            {children}
          </div>
          <SheetFooter className="shrink-0">
            <Button
              type="button"
              variant="default"
              disabled={pending}
              onClick={() => {
                if (requestClose()) close()
              }}
            >
              {cancelLabel}
            </Button>
            <Button type="submit" variant={submitVariant} loading={pending}>
              {submitLabel}
            </Button>
          </SheetFooter>
        </form>
        {guard.dialog}
      </SheetContent>
    </Sheet>
  )
}

/**
 * A short line of the form that is about the whole request, not one field: the server's
 * refusal, or "Nothing was changed. Change a field first.". An alert, so it is announced.
 */
export function ResourceSheetAlert({ children }: { readonly children: ReactNode }): ReactNode {
  if (children === undefined || children === null || children === '' || children === false) {
    return null
  }
  return (
    <p role="alert" data-slot="resource-sheet-alert" className="m-0 text-sm text-destructive">
      {children}
    </p>
  )
}
