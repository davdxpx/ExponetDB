import type { MigrationStream, Project } from '@exponetdb/sdk/operations'
import { cn } from '@exponetdb/ui'
import { MigrationTimeline } from '@exponetdb/ui-data'
import {
  PageContainer,
  PageHeader,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
  ReadableView,
  UntrustedName,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { classifyFailure } from '../../lib/query/errors.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { PromotePanel } from '../migrations/promote-panel.tsx'
import { projectsQuery } from '../targets/keys.ts'
import { EnvironmentSteps } from './environment-steps.tsx'
import { migrationStreamQuery } from './keys.ts'
import { type PromotionSearch, promotionPath, timelineOf } from './model.ts'

/**
 * The promotion view (`/changes/promotion?project=prj_…`): the migration
 * stream of one project, bundles in dependency order against the product's
 * environments in evidence order, each cell the state the Control Store's
 * mirror holds for the project's target there (`GET
 * /projects/{id}/migrations`, source `cached` with the time of each mirror).
 * A cell the mirror does not hold is `unknown`, never "not applied". The
 * project is picked from the projects the person may read; the only one is
 * shown at once. First one step per environment says what waits there or needs
 * a look (`EnvironmentSteps`), then the bundles not applied on an environment are planned there by
 * id ("Plan on <environment>", the plan review page opens), with their SQL
 * and the evidence environment's state, and the environment is compared
 * with its evidence environment on the compare page.
 */
export function PromotionPage({ search }: { readonly search: PromotionSearch }): ReactNode {
  const { client } = useApi()
  const projects = useQuery(projectsQuery(client))
  // With exactly one project there is nothing to pick: the page shows it.
  const only =
    projects.data !== undefined && !projects.data.more && projects.data.items.length === 1
      ? projects.data.items[0]
      : undefined
  const projectId = search.project ?? only?.id
  const project = projects.data?.items.find((item) => item.id === projectId)
  // Until the projects are read it is not known whether there is anything to pick. A failed read
  // stays in view, also a failed refresh of the only project.
  const picker =
    projects.isError || (!projects.isPending && (only === undefined || only.id !== projectId))
  return (
    <>
      <PageHeader size="large">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>{t('changes.promotion.title')}</PageHeaderTitle>
            <PageHeaderDescription>{t('changes.promotion.description')}</PageHeaderDescription>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer
        size="large"
        className={cn(
          'grid grid-cols-[minmax(0,1fr)] gap-6 py-6',
          picker && 'lg:grid-cols-[16rem_minmax(0,1fr)]',
        )}
      >
        {picker ? (
          <nav aria-label={t('changes.promotion.projects')} className="flex min-w-0 flex-col gap-2">
            <h2 className="text-sm font-medium">{t('changes.promotion.projects')}</h2>
            <ReadableView
              readable={toReadable(projects, {
                missing: (value) =>
                  value.more ? [t('changes.promotion.projectsMore')] : undefined,
              })}
              what={t('changes.promotion.projects.what')}
              onRetry={() => void projects.refetch()}
              onRefresh={() => void projects.refetch()}
              busy={projects.isFetching}
              headingLevel={3}
              empty={{ isEmpty: (value) => value.items.length === 0 }}
              ready={(value) => <ProjectList projects={value.items} selected={projectId} />}
            />
          </nav>
        ) : null}
        <section aria-labelledby="promotion-stream" className="flex min-w-0 flex-col gap-4">
          <h2 id="promotion-stream" className="m-0 text-base font-medium">
            {project === undefined ? (
              t('changes.promotion.stream')
            ) : (
              <UntrustedName name={project.path} mono label={t('changes.promotion.project')} />
            )}
          </h2>
          {projectId === undefined && projects.isPending ? null : projectId === undefined ? (
            <p className="text-sm text-foreground-light">{t('changes.promotion.pick')}</p>
          ) : (
            <ProjectStream projectId={projectId} />
          )}
        </section>
      </PageContainer>
    </>
  )
}

function ProjectList({
  projects,
  selected,
}: {
  readonly projects: readonly Project[]
  readonly selected: string | undefined
}): ReactNode {
  const Link = useLinkComponent()
  return (
    <ul className="flex flex-col gap-1 text-sm">
      {projects.map((project) => {
        const href = promotionPath(project.id)
        const current = project.id === selected
        return (
          <li key={project.id} data-project={project.id}>
            {href === undefined ? (
              <UntrustedName name={project.path} mono label={t('changes.promotion.project')} />
            ) : (
              <Link
                href={href}
                aria-current={current ? 'page' : undefined}
                className={cn(
                  'block rounded-md px-2 py-1 focus-ring hover:bg-surface-200',
                  current && 'bg-surface-200 font-medium',
                )}
              >
                <UntrustedName name={project.path} mono label={t('changes.promotion.project')} />
              </Link>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function streamMissing(stream: MigrationStream): readonly string[] | undefined {
  const missing: string[] = []
  if (stream.truncated) {
    missing.push(
      t('changes.promotion.truncated', {
        shown: stream.bundles.length,
        total: stream.bundleCount,
      }),
    )
  }
  if (!stream.graph.valid) {
    missing.push(
      t('changes.promotion.graphInvalid', {
        codes: stream.graph.errors
          .map((error) => (/^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : '?'))
          .join(', '),
      }),
    )
  }
  return missing.length === 0 ? undefined : missing
}

function ProjectStream({ projectId }: { readonly projectId: string }): ReactNode {
  const { client } = useApi()
  const stream = useQuery(migrationStreamQuery(client, projectId))
  // The stream is a project read: a person bound to one target is refused it (as not found).
  // Say who can promote instead of "Could not read" (UXT-1 round 2 N-03; OD-87 is open).
  const kind = stream.isError ? classifyFailure(stream.error).kind : undefined
  if (kind === 'not_found' || kind === 'not_permitted') {
    return (
      <div className="flex flex-col gap-2" data-stream={projectId} data-stream-refused="">
        <p className="m-0 text-sm">{t('changes.promotion.projectOnly')}</p>
      </div>
    )
  }
  const readable = toReadable(stream, { missing: streamMissing })
  const refetch = (): void => void stream.refetch()
  return (
    <div className="flex flex-col gap-6" data-stream={projectId}>
      {/* One frame around everything the read says, so an old or partial read is named first. */}
      <ReadableView
        readable={readable}
        what={t('changes.promotion.what')}
        onRetry={refetch}
        onRefresh={refetch}
        busy={stream.isFetching}
        headingLevel={3}
        ready={(value, meta) => {
          const listed = value.bundles.length > 0
          return (
            <div className="flex min-w-0 flex-col gap-6">
              <EnvironmentSteps stream={value} current={readable.state !== 'stale'} />
              {listed ? <PromotePanel stream={value} /> : null}
              <div className="flex min-w-0 flex-col gap-3">
                {listed ? (
                  <h3 className="m-0 text-base font-medium">{t('changes.promotion.all')}</h3>
                ) : null}
                <MigrationTimeline
                  readable={{
                    state: 'ready',
                    value: timelineOf(value),
                    source: meta.source,
                    observedAt: meta.observedAt,
                  }}
                  what={t('changes.promotion.what')}
                  headingLevel={listed ? 4 : 3}
                />
              </div>
            </div>
          )
        }}
      />
    </div>
  )
}
