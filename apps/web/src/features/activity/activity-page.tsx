import { useLinkComponent } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsAt } from '../../lib/session/holds-at.ts'
import { auditHref } from '../audit/search.ts'
import type { Target } from '../target/queries.ts'
import { Section } from '../target-ops/section.tsx'
import { TargetPage } from '../target-ops/target-page.tsx'
import type { TimelineSearch } from './timeline.ts'
import { TimelineSection } from './timeline-section.tsx'

/**
 * `/t/<product>/<project>/<environment>/activity[?show=changes|problems]`: the history of the
 * database. The timeline puts its changes, problems and times of bad health in one list by day
 * (`TimelineSection`). Single records are on the audit page, which this one links to with the
 * database as its filter instead of repeating the list. The filter finds events with the target as
 * their subject; plans, approvals, backups and operation steps carry only references, so the text
 * says that they are not under it.
 */
export function ActivityPage({ search }: { readonly search: TimelineSearch }): ReactNode {
  return (
    <TargetPage section="activity" description={t('activity.description')}>
      {(target) => (
        <>
          <TimelineSection target={target} show={search.show} />
          <AuditSection target={target} />
        </>
      )}
    </TargetPage>
  )
}

/** The way to the full record; a person who may not read it is told which permission it needs. */
function AuditSection({ target }: { readonly target: Target }): ReactNode {
  const Link = useLinkComponent()
  const permitted = holdsAt(useMe(), 'audit.read', {
    productId: target.productId,
    projectId: target.projectId,
    environmentId: target.environmentId,
    targetId: target.id,
  })
  return (
    <Section
      id="audit"
      title={t('activity.audit.title')}
      description={t('activity.audit.description')}
    >
      <p className="m-0 text-sm">
        {permitted ? (
          <Link href={auditHref({ target: target.id })} className="underline">
            {t('activity.audit.open')}
          </Link>
        ) : (
          t('activity.audit.denied')
        )}
      </p>
    </Section>
  )
}
