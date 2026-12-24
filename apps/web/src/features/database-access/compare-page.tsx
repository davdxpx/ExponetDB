import { ReadableView, readableValue } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useMemo } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { classifyFailure } from '../../lib/query/errors.ts'
import { DiagnosticsFrame } from '../connections/page-frame.tsx'
import { ChosenEnvironment, EnvironmentPicker } from '../target/environment-choice.tsx'
import { nounPhrase } from '../target/phrases.ts'
import { useProjectEnvironments } from '../target/queries.ts'
import { useTargetScope } from '../target/scope.tsx'
import { ReadSection } from '../target-ops/read-section.tsx'
import { Section } from '../target-ops/section.tsx'
import {
  Answer,
  ChangedRoles,
  DifferentRights,
  Functions,
  NotCompared,
  OneSide,
  Protection,
  Schemas,
  SidesProvider,
} from './differences.tsx'
import { BackToAll, inside, OLD_AFTER_MS } from './parts.tsx'
import { accessComparisonQuery } from './queries.ts'
import { ChosenPairs, PairRoles } from './role-pairs.tsx'
import { type AccessCompareSearch, pairsOf } from './search.ts'

/**
 * `/t/<product>/<project>/<environment>/access/compare?to=<environment>`: who may do what in the
 * databases of two environments of a project, and where they differ
 * ([database-access.md §6](../../../../../exponetdb-docs/03-database-model/database-access.md)).
 * Both sides are always named by their environment, the answer comes first, and what it leaves open last.
 */
export function AccessComparePage({ search }: { readonly search: AccessCompareSearch }): ReactNode {
  return (
    <DiagnosticsFrame section="access" description={t('accessCompare.description')}>
      <div className="flex min-w-0 flex-col gap-8">
        <BackToAll />
        <Compare search={search} />
      </div>
    </DiagnosticsFrame>
  )
}

function Compare({ search }: { readonly search: AccessCompareSearch }): ReactNode {
  const { target: route } = useTargetScope()
  const environments = useProjectEnvironments(route.product, route.project)
  return (
    <>
      <Section
        title={t('compare.pick.title')}
        description={t('compare.pick.description', { environment: route.environment })}
      >
        <ReadableView
          readable={environments.readable}
          what={nounPhrase('compare.environments.what')}
          onRetry={environments.refetch}
          onRefresh={environments.refetch}
          busy={environments.fetching}
          headingLevel={3}
          empty={{
            isEmpty: (value) => value.environments.every((e) => e.slug === route.environment),
            content: (
              <p className="m-0 text-sm text-foreground-light" data-empty="environments">
                {t('compare.pick.none')}
              </p>
            ),
          }}
          ready={(value) => (
            <EnvironmentPicker list={value} route={route} to={search.to} suffix="/access/compare" />
          )}
        />
      </Section>
      <ChosenEnvironment
        same={t('accessCompare.same', { environment: route.environment })}
        route={route}
        to={search.to}
        list={readableValue(environments.readable)}
        listRead={environments.readable}
      >
        {(other) => (
          <Read
            // A choice made for one environment must not reach another.
            key={other.path}
            left={{ slug: route.environment, path: route.path }}
            right={{ slug: other.slug, path: other.path }}
            pairs={search.pairs}
          />
        )}
      </ChosenEnvironment>
    </>
  )
}

interface Place {
  readonly slug: string
  readonly path: string
}

function Read({
  left,
  right,
  pairs: text,
}: {
  readonly left: Place
  readonly right: Place
  readonly pairs: string | undefined
}): ReactNode {
  const { client } = useApi()
  const pairs = useMemo(() => pairsOf(text), [text])
  const query = useQuery(accessComparisonQuery(client, left.path, right.path, pairs))
  const refused =
    pairs.length > 0 &&
    query.data === undefined &&
    query.isError &&
    classifyFailure(query.error).code === 'VALIDATION_FAILED'
  return (
    <SidesProvider left={left} right={right}>
      {refused ? (
        <p role="alert" className="text-sm text-destructive">
          {t('accessCompare.pairs.refused')}
        </p>
      ) : (
        <>
          {query.data === undefined && query.isError ? (
            <p className="text-sm">
              {t('accessCompare.needsBoth', { left: left.slug, right: right.slug })}
            </p>
          ) : null}
          <ReadSection
            query={query}
            what={nounPhrase('accessCompare.what')}
            permission="diagnostics.read, schema.read"
            staleAfterMs={OLD_AFTER_MS}
            missing={(d) =>
              d.limits.includes('list_incomplete') ? [inside(t('dbAccess.incomplete'))] : undefined
            }
            ready={(d) => (
              <div className="flex min-w-0 flex-col gap-8">
                <Answer d={d} busy={query.isFetching} onRead={() => void query.refetch()} />
                <ChangedRoles roles={d.roles} />
                <Schemas schemas={d.schemas} />
                <DifferentRights rights={d.rights} />
                <Protection relations={d.relations} />
                <Functions functions={d.functions} />
                <OneSide d={d} />
                <PairRoles roles={d.rolesOnOneSide} pairs={pairs} />
                <NotCompared d={d} />
              </div>
            )}
          />
        </>
      )}
      <ChosenPairs pairs={pairs} />
    </SidesProvider>
  )
}
