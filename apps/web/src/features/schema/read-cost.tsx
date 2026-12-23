import type { SchemaObject } from '@exponetdb/sdk/operations'
import { Button } from '@exponetdb/ui'
import { LoadingState, UntrustedName } from '@exponetdb/ui-patterns'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { actionError } from '../plans/failure.ts'
import { type PlanWords, planWords } from '../sql/plan-words.ts'
import { PlanWordsView } from '../sql/plan-words-view.tsx'
import { newUlid } from '../sql/sql-model.ts'
import { nounPhrase } from '../target/phrases.ts'
import type { BrowsePlan } from './browse-sql.ts'
import { unindexedFilters } from './filter-index.ts'
import type { RowFilter } from './search.ts'

/**
 * What the read of these rows costs, before it is made: the database plans
 * the same statement with the same values (a plain `EXPLAIN`, which reads no
 * rows) and the page says the plan in words. It is a `data.read` like every
 * other: a press, with the same gate and an audit event. An answer belongs to
 * the statement it was asked for; the owner gives this a `key` of the
 * statement, so another filter starts anew.
 */
type State =
  | { readonly kind: 'idle' }
  | { readonly kind: 'asking' }
  | { readonly kind: 'answered'; readonly words: PlanWords | undefined }
  | { readonly kind: 'failed'; readonly message: string; readonly code: string }

export function ReadCost(props: {
  readonly path: string
  readonly object: SchemaObject
  readonly plan: BrowsePlan
  readonly filters: readonly RowFilter[]
}): ReactNode {
  const { plan } = props
  const { client } = useApi()
  const [state, setState] = useState<State>({ kind: 'idle' })
  const shown = useRef(true)
  useEffect(() => {
    shown.current = true
    return () => {
      shown.current = false
    }
  }, [])

  const ask = async (): Promise<void> => {
    setState({ kind: 'asking' })
    let next: State
    try {
      const result = await client.operation('explainQuery', {
        params: { target: props.path },
        body: { sql: plan.sql, params: [...plan.params], queryId: `qry_${newUlid()}` },
      })
      next = { kind: 'answered', words: planWords(result.plan) }
    } catch (error) {
      const failure = actionError(error)
      next = { kind: 'failed', message: failure.message, code: failure.code }
    }
    if (shown.current) setState(next)
  }

  const words = state.kind === 'answered' ? state.words : undefined
  const missing = words === undefined ? [] : unindexedFilters(props.object, props.filters, words)
  return (
    <section
      aria-label={t('schema.cost.title')}
      className="flex min-w-0 flex-col items-start gap-2"
      data-slot="read-cost"
    >
      <Button
        type="button"
        variant="outline"
        size="tiny"
        disabled={state.kind === 'asking'}
        onClick={() => void ask()}
      >
        {t('schema.cost.ask')}
      </Button>
      <div role="status" className="w-full min-w-0">
        {state.kind === 'asking' ? (
          <LoadingState what={nounPhrase('schema.cost.title')} lines={2} />
        ) : state.kind === 'failed' ? (
          <p className="text-sm" data-state="cost-failed">
            {t('schema.cost.failed', { message: state.message, code: state.code })}
          </p>
        ) : state.kind === 'answered' ? (
          <div className="flex min-w-0 flex-col gap-2 rounded-md border border-default p-3">
            {words === undefined ? (
              <p className="text-sm">{t('schema.cost.unreadable')}</p>
            ) : (
              <PlanWordsView words={words} ownLimit />
            )}
            {missing.length === 0 ? null : (
              <p className="text-sm" data-note="no-index">
                {t('schema.cost.noIndex')}{' '}
                {missing.map((column) => (
                  <span key={column}>
                    <UntrustedName
                      name={column}
                      mono
                      maxCodePoints={63}
                      label={t('schema.browse.filter.column')}
                    />{' '}
                  </span>
                ))}
              </p>
            )}
          </div>
        ) : null}
      </div>
    </section>
  )
}
