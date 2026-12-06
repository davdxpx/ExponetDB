import type { PlanView } from '@exponetdb/sdk/operations'
import { UntrustedName, useLinkComponent } from '@exponetdb/ui-patterns'
import { type ReactNode, useId } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { promotionPath } from '../changes/model.ts'
import { isMigrationId } from '../migrations/bundle-model.ts'
import { targetHrefOf } from '../targets/model.ts'
import { planBundlesOf } from './stored-files.tsx'

type Json = Readonly<Record<string, unknown>>
const obj = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {}
const ids = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string').slice(0, 32) : []

export interface LineageDifference {
  /** Applied on the evidence target, not on this one. */
  readonly missingHere: readonly string[]
  /** Applied on this target only. */
  readonly onlyHere: readonly string[]
}

/**
 * The lineage difference of a migration plan (MIG F-12,
 * `content.facts.lineageDifference`), or `undefined` when the plan has none
 * or both lists are empty. Ids may be `legacy:`/`baseline:` ledger ids, so
 * they stay untrusted text; at most 32 per list, as the server sends.
 */
export function lineageDifferenceOf(plan: PlanView): LineageDifference | undefined {
  if (!plan.kind.startsWith('migration.') || plan.change === undefined) return undefined
  const difference = obj(obj(obj(plan.change.content)['facts'])['lineageDifference'])
  const missingHere = ids(difference['missingHere'])
  const onlyHere = ids(difference['onlyHere'])
  return missingHere.length === 0 && onlyHere.length === 0 ? undefined : { missingHere, onlyHere }
}

export function PlanLineageBlock({ plan }: { readonly plan: PlanView }): ReactNode {
  const Link = useLinkComponent()
  const headingId = useId()
  const difference = lineageDifferenceOf(plan)
  if (difference === undefined) return null
  const projectId = planBundlesOf(plan)?.projectId
  const compare = projectId === undefined ? undefined : promotionPath(projectId)
  const targetPath = plan.subject.targetPath
  const historyOf = (id: string) =>
    targetPath === null || !isMigrationId(id)
      ? undefined
      : targetHrefOf(targetPath, `/migrations?view=history&q=${id}`)
  const idOf = (id: string, href: string | undefined) => (
    <li key={id} className="list-none">
      {href === undefined ? (
        <UntrustedName name={id} mono label={t('planLineage.migration')} />
      ) : (
        <Link href={href} className="font-mono text-xs text-primary underline focus-ring">
          {id}
        </Link>
      )}
    </li>
  )
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2" data-plan-block="lineage">
      <h3 id={headingId} className="m-0 text-base font-medium">
        {t('planLineage.title')}
      </h3>
      <p className="m-0 text-sm text-foreground-light">{t('planLineage.description')}</p>
      {difference.missingHere.length === 0 ? null : (
        <div className="flex flex-col gap-1 text-sm" data-lineage="missing-here">
          <span>{t('planLineage.missingHere')}</span>
          <ul className="m-0 flex flex-wrap gap-x-3 gap-y-1 p-0">
            {difference.missingHere.map((id) => idOf(id, undefined))}
          </ul>
          {compare === undefined ? null : (
            <Link href={compare} className="text-primary underline focus-ring">
              {t('planLineage.compare')}
            </Link>
          )}
        </div>
      )}
      {difference.onlyHere.length === 0 ? null : (
        <div className="flex flex-col gap-1 text-sm" data-lineage="only-here">
          <span>{t('planLineage.onlyHere')}</span>
          <ul className="m-0 flex flex-wrap gap-x-3 gap-y-1 p-0">
            {difference.onlyHere.map((id) => idOf(id, historyOf(id)))}
          </ul>
        </div>
      )}
    </section>
  )
}
