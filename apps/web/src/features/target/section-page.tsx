import {
  LoadingState,
  PageContainer,
  PageHeader,
  PageHeaderAside,
  PageHeaderDescription,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
  readableValue,
  TierChip,
} from '@exponetdb/ui-patterns'
import { lazy, type ReactNode, Suspense } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { TARGET_NAV, type TargetSection } from '../../shell/navigation.ts'
import { RefreshBar } from '../target-overview/overview-refresh.tsx'
import { ContentWrapper } from './content-wrapper.tsx'
import type { SchemaKind } from './params.ts'
import { useTargetHealth } from './queries.ts'
import { useTargetScope } from './scope.tsx'

// Each body is its own chunk, loaded when its section opens: a target page
// does not download the schema browser, the SQL workspace and the overview
// together (the bundle budget of `scripts/budgets.ts` checks it).
const TargetOverviewBody = lazy(async () => {
  const module = await import('../target-overview/overview-page.tsx')
  return { default: module.TargetOverviewBody }
})
const DataBody = lazy(async () => {
  const module = await import('../schema/data-page.tsx')
  return { default: module.DataBody }
})
const SchemaBody = lazy(async () => {
  const module = await import('../schema/schema-page.tsx')
  return { default: module.SchemaBody }
})
const SqlBody = lazy(async () => {
  const module = await import('../sql/sql-page.tsx')
  return { default: module.SqlBody }
})

/**
 * The page of one target section: the title, then `ContentWrapper` with the
 * section's requirements from `TARGET_NAV`, then the section's body. It
 * serves the overview, the data page, the schema browser and the SQL editor; every other
 * section has its own route and page.
 */
export function TargetSectionPage({
  section,
  kind,
}: {
  readonly section: SectionPageId
  /** The kind of schema object below `/schema/<kind>` (already validated). */
  readonly kind?: SchemaKind
}): ReactNode {
  const scope = useTargetScope()
  const item = TARGET_NAV.find((entry) => entry.id === section)
  // Every section is in TARGET_NAV; a missing one would be a bug that shows as a page without gates.
  const requires = item?.requires ?? []
  const label = item?.label ?? section
  const needsHealth = requires.some((r) => r === 'target.reachable' || r === 'node.online')
  const health = useTargetHealth(scope.target.path, needsHealth)
  const value = readableValue(scope.read)
  return (
    <>
      <PageHeader size="large">
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle
              productionCue={
                value !== undefined && value.tier === 'prod' ? <TierChip tier="prod" /> : undefined
              }
            >
              {label}
            </PageHeaderTitle>
            {kind === undefined ? null : (
              <PageHeaderDescription>{t('target.schema.kind', { kind })}</PageHeaderDescription>
            )}
          </PageHeaderSummary>
          {/* The overview's page action, at the top right as Studio places a page's actions. */}
          {section === 'overview' && value !== undefined ? (
            <PageHeaderAside>
              <RefreshBar />
            </PageHeaderAside>
          ) : null}
        </PageHeaderMeta>
      </PageHeader>
      <PageContainer size="large" className="py-6">
        <ContentWrapper
          requires={requires}
          target={scope.read}
          health={needsHealth ? health.readable : undefined}
          feature={label}
          onRetry={scope.refetch}
          onRetryHealth={health.refetch}
          busy={scope.fetching}
        >
          <Suspense fallback={<LoadingState what={label} lines={6} />}>
            <SectionBody section={section} kind={kind} />
          </Suspense>
        </ContentWrapper>
      </PageContainer>
    </>
  )
}

/** The sections served by this page; every other section has a route of its own. */
type SectionPageId = Extract<TargetSection, 'overview' | 'data' | 'schema' | 'sql'>

/** The content of a section once `ContentWrapper` lets it through. */
function SectionBody(props: {
  readonly section: SectionPageId
  readonly kind: SchemaKind | undefined
}): ReactNode {
  const scope = useTargetScope()
  const value = readableValue(scope.read)
  switch (props.section) {
    case 'overview':
      // The wrapper only opens with a target read that has a value.
      return value === undefined ? null : <TargetOverviewBody target={value} />
    case 'data':
      return value === undefined ? null : <DataBody route={scope.target} target={value} />
    case 'schema':
      return <SchemaBody target={scope.target} kind={props.kind} />
    case 'sql':
      return value === undefined ? null : <SqlBody route={scope.target} target={value} />
  }
}
