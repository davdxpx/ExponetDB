import { PlanBlock } from '@exponetdb/ui-data'
import { Admonition, UntrustedName } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'

/**
 * What giving up a stopped migration leaves behind (`migration.give_up`,
 * failure-and-recovery.md §2): the statements that finished stay, the invalid
 * index of the stopped one goes, and what the catalog cannot prove is said.
 * Read from the stored plan (`change.content.giveUp`); anything that does not
 * have its shape is shown as not readable, never as "nothing".
 */

/** How many finished statements the page lists; the rest is counted. */
const SHOWN = 10

interface Statement {
  /** 1-based, as the page counts statements everywhere. */
  readonly number: number
  readonly kind: string | null
}

interface GiveUp {
  readonly finished: readonly Statement[]
  readonly finishedCount: number
  /** How many statements behind the one it stopped at never ran. */
  readonly neverRan: number
  readonly dropped: string | null
  readonly stopped: Statement | null
  /** The catalog cannot prove whether the stopped statement left something. */
  readonly unproven: boolean
  /** An invalid index that stays: the plan leaves it alone, or a stopped drop left it. */
  readonly staysInvalid: string | null
}

type Fields = Readonly<Record<string, unknown>>
const fields = (value: unknown): Fields | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : undefined

function statementOf(value: unknown): Statement | undefined {
  const s = fields(value)
  const index = s?.['statementIndex']
  const kind = s?.['kind']
  if (!Number.isInteger(index) || typeof kind !== 'string') return undefined
  return { number: Number(index) + 1, kind: kind === '' || kind === 'unknown' ? null : kind }
}

/** `schema.name`, `null` for none, `undefined` for something this version cannot read. */
function indexOf(value: unknown): string | null | undefined {
  if (value === null) return null
  const i = fields(value)
  return typeof i?.['schema'] === 'string' && typeof i['name'] === 'string'
    ? `${i['schema']}.${i['name']}`
    : undefined
}

/** The plan's give-up part, or `undefined` when it does not have the shape this version knows. */
export function giveUpOf(content: unknown): GiveUp | undefined {
  const g = fields(fields(content)?.['giveUp'])
  if (g === undefined || !Array.isArray(g['finished'])) return undefined
  const finished = g['finished'].map(statementOf)
  const count = g['finishedCount']
  const dropped = indexOf(g['cleanup'])
  if (finished.includes(undefined) || !Number.isInteger(count) || dropped === undefined) {
    return undefined
  }
  const base = {
    finished: finished.filter((s) => s !== undefined),
    finishedCount: Number(count),
    dropped,
    neverRan: Number.isInteger(g['statements'])
      ? Math.max(0, Number(g['statements']) - Number(count) - (g['stopped'] === null ? 0 : 1))
      : 0,
  }
  if (g['stopped'] === null) return { ...base, stopped: null, unproven: false, staysInvalid: null }
  const s = fields(g['stopped'])
  const stopped = statementOf(s)
  const staysInvalid = indexOf(s?.['invalidIndex'])
  if (stopped === undefined || staysInvalid === undefined) return undefined
  return { ...base, stopped, unproven: s?.['nothingElseLeft'] !== true, staysInvalid }
}

function StatementText({ statement }: { readonly statement: Statement }): ReactNode {
  return (
    <>
      {t('plans.giveUp.statement', { number: statement.number })}
      {statement.kind === null ? null : (
        <>
          {' '}
          <UntrustedName name={statement.kind} mono label={t('plans.giveUp.kind')} />
        </>
      )}
    </>
  )
}

export function GiveUpBlock({ content }: { readonly content: unknown }): ReactNode {
  const giveUp = giveUpOf(content)
  if (giveUp === undefined) {
    return (
      <Admonition
        type="warning"
        title={t('plans.giveUp.unreadable.title')}
        description={t('plans.giveUp.unreadable.body')}
      />
    )
  }
  const shown = giveUp.finished.slice(0, SHOWN)
  const more = giveUp.finishedCount - shown.length
  return (
    <>
      {giveUp.unproven && giveUp.stopped !== null ? (
        <Admonition
          type="warning"
          title={t('plans.giveUp.unproven.title', { number: giveUp.stopped.number })}
          description={t('plans.giveUp.unproven.body')}
        />
      ) : null}
      <PlanBlock
        title={t('plans.giveUp.title')}
        headingLevel={3}
        data-plan-block="give-up"
        description={t('plans.giveUp.description')}
      >
        <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-[10rem_minmax(0,1fr)]">
          <dt className="text-foreground-light">{t('plans.giveUp.stays')}</dt>
          <dd className="m-0 min-w-0" data-give-up="stays">
            {giveUp.finishedCount === 0 && giveUp.staysInvalid === null ? (
              t('plans.giveUp.stays.none')
            ) : (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {shown.map((s) => (
                  <li key={s.number}>
                    <StatementText statement={s} />
                  </li>
                ))}
                {more > 0 ? <li>{t('plans.giveUp.stays.more', { count: more })}</li> : null}
                {giveUp.staysInvalid === null ? null : (
                  <li>
                    {t('plans.giveUp.dropped.index')}{' '}
                    <UntrustedName
                      name={giveUp.staysInvalid}
                      mono
                      label={t('plans.giveUp.index')}
                    />
                    <span className="block text-foreground-light">
                      {t('plans.giveUp.stays.invalid')}
                    </span>
                  </li>
                )}
              </ul>
            )}
          </dd>
          <dt className="text-foreground-light">{t('plans.giveUp.dropped')}</dt>
          <dd className="m-0 min-w-0" data-give-up="dropped">
            {giveUp.dropped === null ? (
              t('plans.giveUp.dropped.none')
            ) : (
              <>
                {t('plans.giveUp.dropped.index')}{' '}
                <UntrustedName name={giveUp.dropped} mono label={t('plans.giveUp.index')} />
              </>
            )}
          </dd>
          {giveUp.stopped === null ? null : (
            <>
              <dt className="text-foreground-light">{t('plans.giveUp.stopped')}</dt>
              <dd className="m-0 min-w-0" data-give-up="stopped">
                <StatementText statement={giveUp.stopped} />
              </dd>
            </>
          )}
          {giveUp.neverRan === 0 ? null : (
            <>
              <dt className="text-foreground-light">{t('plans.giveUp.neverRan')}</dt>
              <dd className="m-0 min-w-0" data-give-up="never-ran">
                {t('plans.giveUp.neverRan.count', { count: giveUp.neverRan })}
              </dd>
            </>
          )}
        </dl>
      </PlanBlock>
    </>
  )
}
