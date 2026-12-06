import { Plus } from '@exponetdb/icons'
import { Button } from '@exponetdb/ui'
import type { ReactNode } from 'react'

/**
 * The primary "New …" action of a list page (design-system.md §3, "Create and edit"): in the
 * page header and again in the list's empty state, each opening the same resource sheet.
 */
export function CreateButton({
  onClick,
  children,
}: {
  readonly onClick: () => void
  readonly children: ReactNode
}): ReactNode {
  return (
    <Button
      type="button"
      variant="primary"
      size="small"
      icon={<Plus aria-hidden="true" />}
      onClick={onClick}
    >
      {children}
    </Button>
  )
}
