import { ListChecks } from '@exponetdb/icons'
import { Button } from '@exponetdb/ui'
import { EmptyState, type HeadingLevel, ObservedTime } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'

/**
 * A list that was read and holds nothing. The title says what there is none of, the line below it
 * when that was checked, so it is never mistaken for a read that failed. The mark is neutral: an
 * empty list is a fact, not a good state. With `onReset` the filters left nothing, and the way
 * back stands below.
 */
export function EmptyList({
  title,
  checkedAt,
  onReset,
  headingLevel = 3,
  name,
}: {
  readonly title: string
  /** When the list was read (ISO 8601): the last read that succeeded. */
  readonly checkedAt: string
  readonly onReset?: () => void
  readonly headingLevel?: HeadingLevel
  /** `data-empty`, for tests that name the list. */
  readonly name?: string
}): ReactNode {
  return (
    <div data-empty={name}>
      <EmptyState
        icon={ListChecks}
        iconClassName="text-foreground-lighter"
        title={title}
        description={
          <>
            {t('emptyList.checked')} <ObservedTime observedAt={checkedAt} />
          </>
        }
        headingLevel={headingLevel}
      >
        {onReset === undefined ? null : (
          <Button type="button" variant="default" size="small" onClick={onReset}>
            {t('emptyList.reset')}
          </Button>
        )}
      </EmptyState>
    </div>
  )
}
