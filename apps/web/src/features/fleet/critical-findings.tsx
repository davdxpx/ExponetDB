import type { FleetFinding } from '@exponetdb/sdk/operations'
import {
  LinkCard,
  ObservedTime,
  ReadableView,
  UntrustedName,
  UntrustedText,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useId } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { SeverityBadge } from '../target-ops/paged.tsx'
import { targetHrefOf } from '../targets/model.ts'
import { criticalFindingsQuery, fleetQuery } from './keys.ts'
import { FINDINGS_PATH } from './links.ts'
import { SectionHeading } from './section-heading.tsx'
import { useSettled } from './settled.ts'

/**
 * The newest open critical findings, each a whole-row link to the findings of its database. The
 * section is hidden while the fleet's counts say that none is open, which the answer at the top
 * of the page says.
 */
export function CriticalFindings(): ReactNode {
  const { client } = useApi()
  const counts = useSettled(useQuery(fleetQuery(client)))
  const part = counts.data?.findings
  // A counted zero hides the list, and so does a refusal, which the answer above already says.
  // While the count is missing for another reason the list says what it finds.
  const none =
    part?.available === true
      ? part.bySeverity.critical === 0 && !part.lowerBound
      : part?.reason === 'permission_denied'
  const hidden = none || (counts.data === undefined && !counts.isError)
  const findings = useQuery({ ...criticalFindingsQuery(client), enabled: !hidden })
  const settled = useSettled(findings)
  if (hidden) return null
  return (
    <section aria-labelledby="fleet-critical" className="flex min-w-0 flex-col gap-3">
      <SectionHeading
        id="fleet-critical"
        title={t('fleet.critical.title')}
        href={`${FINDINGS_PATH}?severity=critical`}
        link={t('fleet.critical.all')}
      />
      <ReadableView
        readable={toReadable(settled, {
          missing: (value) => (value.nextCursor === null ? undefined : [t('fleet.critical.more')]),
        })}
        what={t('fleet.critical.what')}
        onRetry={() => void findings.refetch()}
        onRefresh={() => void findings.refetch()}
        busy={findings.isFetching}
        headingLevel={3}
        empty={{
          isEmpty: (value) => value.items.length === 0,
          content: <p className="m-0 text-sm text-foreground-light">{t('fleet.critical.empty')}</p>,
        }}
        ready={(value) => <FindingRows items={value.items} />}
      />
    </section>
  )
}

function FindingRows({ items }: { readonly items: readonly FleetFinding[] }): ReactNode {
  const baseId = useId()
  return (
    <ul aria-label={t('fleet.critical.caption')} className="m-0 flex list-none flex-col gap-2 p-0">
      {items.map((finding, index) => {
        const href = targetHrefOf(finding.targetPath, '/findings')
        const summaryId = `${baseId}-${index}`
        const body = (
          <>
            <span className="flex flex-wrap items-center gap-2">
              <SeverityBadge severity={finding.severity} />
              <UntrustedName
                name={finding.code}
                mono
                expandable={false}
                className="text-xs text-foreground-light"
                label="finding code"
              />
              <span className="ml-auto text-xs text-foreground-lighter">
                <ObservedTime observedAt={finding.lastSeenAt} />
              </span>
            </span>
            <UntrustedText
              id={summaryId}
              text={finding.summary}
              expandable={false}
              maxLines={2}
              maxCodePoints={240}
              className="text-sm"
            />
            <UntrustedName
              name={finding.targetPath}
              mono
              expandable={false}
              className="text-xs text-foreground-light"
              label={t('fleet.critical.column.target')}
            />
          </>
        )
        return (
          <li key={finding.id} data-finding={finding.id}>
            {href === undefined ? (
              // A path the page cannot link is shown as marked text, in a plain card.
              <div className="flex flex-col gap-1.5 rounded-lg border bg-surface-100 p-3">
                {body}
              </div>
            ) : (
              <LinkCard
                href={href}
                bare
                // The path is three slugs here (it is linkable) and the code a fixed grammar.
                aria-label={t('fleet.critical.open', { target: finding.targetPath })}
                aria-describedby={summaryId}
                className="gap-1.5 p-3"
              >
                {body}
              </LinkCard>
            )}
          </li>
        )
      })}
    </ul>
  )
}
