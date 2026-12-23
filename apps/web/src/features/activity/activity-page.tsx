import type { AuditEvent } from '@exponetdb/sdk/operations'
import { EventRow, UntrustedName } from '@exponetdb/ui-patterns'
import { useInfiniteQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { planPath } from '../plans/plan-model.ts'
import { nounPhrase } from '../target/phrases.ts'
import type { Target } from '../target/queries.ts'
import { operationPath } from '../target-ops/ids.ts'
import { auditQuery } from '../target-ops/keys.ts'
import { LoadMore, pagedQuery } from '../target-ops/paged.tsx'
import { ReadSection } from '../target-ops/read-section.tsx'
import { Section } from '../target-ops/section.tsx'
import { TargetPage } from '../target-ops/target-page.tsx'
import { actorText, auditClientText, auditOutcome } from './activity-model.ts'
import type { TimelineSearch } from './timeline.ts'
import { TimelineSection } from './timeline-section.tsx'

/**
 * `/t/<product>/<project>/<environment>/activity[?show=changes|problems]`: the history of the
 * database. The timeline puts its changes, problems and times of bad health in one list by day
 * (`TimelineSection`); the audit events (`GET /audit-events?target=`, `audit.read`) say who asked
 * for what. A person without `audit.read` sees a named "not permitted" state, never an empty
 * list. Actors are pseudonyms and client names are the clients' own words ("name not verified").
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

function AuditSection({ target }: { readonly target: Target }): ReactNode {
  const { client } = useApi()
  const query = useInfiniteQuery(auditQuery(client, target.id))
  return (
    <Section
      id="audit"
      title={t('activity.audit.title')}
      description={t('activity.audit.description')}
    >
      <ReadSection
        query={pagedQuery(query)}
        what={nounPhrase('activity.audit.what')}
        permission="audit.read"
        missing={(value) => (value.more ? [t('activity.audit.more')] : undefined)}
        empty={{ isEmpty: (value) => value.items.length === 0 }}
        ready={(value) => (
          <>
            <ul className="m-0 list-none p-0" aria-label={t('activity.audit.caption')}>
              {value.items.map((event) => (
                <AuditItem key={event.id} event={event} />
              ))}
            </ul>
            <LoadMore
              more={value.more}
              loading={query.isFetchingNextPage}
              onLoad={() => void query.fetchNextPage()}
              label={t('activity.loadMore')}
            />
          </>
        )}
      />
    </Section>
  )
}

function AuditItem({ event }: { readonly event: AuditEvent }): ReactNode {
  const client = auditClientText(event)
  const plan = planPath(event.refs.planId)
  const operation = operationPath(event.refs.operationId)
  const errorCode = event.result.errorCode
  return (
    <li data-audit={event.id}>
      <EventRow
        actor={actorText(event.actor)}
        {...(client === undefined ? {} : { client })}
        action={`${event.action} (${event.phase})`}
        {...(event.subject.targetPath === null ? {} : { subject: event.subject.targetPath })}
        outcome={auditOutcome(event.result.status)}
        {...(errorCode === null ? {} : { errorCode })}
        occurredAt={event.occurredAt}
        links={{
          ...(plan === undefined ? {} : { plan }),
          ...(operation === undefined ? {} : { operation }),
        }}
      />
      {event.reason === null ? null : (
        <p className="m-0 border-b border-default px-3 py-1 text-xs text-foreground-light">
          {t('activity.audit.reason')}{' '}
          <UntrustedName
            name={event.reason}
            maxCodePoints={200}
            label={t('activity.audit.reason')}
          />
        </p>
      )}
    </li>
  )
}
