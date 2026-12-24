import { formatCount, UntrustedName } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { nounPhrase } from '../target/phrases.ts'
import type { PlanWords } from './plan-words.ts'

const MAX_READS = 6

/** What a read costs, in sentences (`plan-words.ts`): the same words on the data page and beside a plan. */
export function PlanWordsView(props: {
  readonly words: PlanWords
  /** The LIMIT is the page's own: say how many rows match, not where the page cuts them. */
  readonly ownLimit?: boolean
}): ReactNode {
  const { words } = props
  const cut =
    words.matching !== null && words.rows !== null && words.matching > words.rows
      ? words.matching
      : undefined
  return (
    <div className="flex min-w-0 flex-col gap-2 text-sm" data-slot="plan-words">
      <p className="font-medium" data-weight={words.weight}>
        {t(`sql.cost.${words.weight}`)}
      </p>
      <ul className="m-0 flex list-disc flex-col gap-1 pl-5">
        {words.reads.slice(0, MAX_READS).map((read) => (
          <li key={JSON.stringify(read)} data-how={read.how}>
            <UntrustedName name={read.table} mono maxCodePoints={63} label={t('sql.cost.table')} />
            {': '}
            {nounPhrase(`sql.cost.how.${read.how}`)}
            {read.indexes.map((index) => (
              <span key={index}>
                {' '}
                <UntrustedName name={index} mono maxCodePoints={63} label={t('sql.cost.index')} />
              </span>
            ))}
          </li>
        ))}
        {words.reads.length > MAX_READS ? (
          <li>{t('sql.cost.moreTables', { count: words.reads.length - MAX_READS })}</li>
        ) : null}
        {words.sorts ? <li>{t('sql.cost.sorts')}</li> : null}
        {words.rows === null ? null : (
          <li>
            {cut === undefined
              ? t('sql.cost.rows', { rows: formatCount(words.rows) })
              : props.ownLimit === true
                ? t('sql.cost.matching', { matching: formatCount(cut) })
                : t('sql.cost.rowsCut', {
                    matching: formatCount(cut),
                    rows: formatCount(words.rows),
                  })}
          </li>
        )}
      </ul>
      <p className="text-xs text-foreground-light">
        {t('sql.cost.note', { cost: formatCount(Math.round(words.totalCost)) })}
      </p>
    </div>
  )
}
