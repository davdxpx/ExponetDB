import { RefreshCw } from '@exponetdb/icons'
import { Button } from '@exponetdb/ui'
import { PageContainer } from '@exponetdb/ui-patterns'
import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { targetListKeys } from '../targets/keys.ts'
import { wave9Keys } from '../wave9/keys.ts'
import { ControlPlane } from './control-plane.tsx'
import { CriticalFindings } from './critical-findings.tsx'
import { Databases } from './databases.tsx'
import { FirstDatabase } from './first-database.tsx'
import { fleetQuery } from './keys.ts'
import { NoRole } from './no-role.tsx'
import { RecentChanges } from './recent-changes.tsx'
import { OpenPoints, VerdictCard } from './verdict-card.tsx'
import { WorkQueue } from './work-queue.tsx'

/**
 * The start page (`/`, information-architecture.md §2.1). It answers one question first, "is
 * everything all right?", in one sentence with the five areas it rests on (`VerdictCard`); then
 * what stopped or is critical, only while there is such a thing; then the databases, what
 * happened lately and how ExponetDB itself is doing. While no database is connected the steps to
 * the first one take the place of the answer: there is nothing to be all right yet.
 * Somebody without any role is told so and nothing is read (`NoRole`). No read grows with the number of databases (C-28).
 */
export function FleetPage(): ReactNode {
  return useMe().effectivePermissions.length === 0 ? <NoRole /> : <Overview />
}

function Overview(): ReactNode {
  const { client } = useApi()
  const queryClient = useQueryClient()
  const targets = useQuery(fleetQuery(client)).data?.targets
  const refreshing = useIsFetching({ queryKey: ['fleet'] }) > 0
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['fleet'] })
    void queryClient.invalidateQueries({ queryKey: targetListKeys.list() })
    void queryClient.invalidateQueries({ queryKey: wave9Keys.overviewCounts() })
    // The projects, environments and clusters the first steps are read from.
    void queryClient.invalidateQueries({ queryKey: ['registry'] })
  }
  const none = targets !== undefined && targets.total === 0 && !targets.lowerBound
  return (
    <PageContainer size="large" className="flex flex-col gap-8 pt-6 pb-16 lg:gap-10 lg:pt-8">
      <div className="-mb-4 flex min-h-8 items-center justify-between gap-4 lg:-mb-5">
        <h1 className="m-0 text-xl font-semibold tracking-tight">{t('fleet.title')}</h1>
        <Button
          type="button"
          variant="text"
          size="small"
          loading={refreshing}
          icon={<RefreshCw aria-hidden="true" strokeWidth={1.5} />}
          onClick={refresh}
        >
          {t('fleet.refresh')}
        </Button>
      </div>
      {none ? (
        <>
          <FirstDatabase />
          <OpenPoints />
        </>
      ) : (
        <VerdictCard />
      )}
      <WorkQueue />
      <CriticalFindings />
      {none ? null : <Databases />}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-x-8 gap-y-8 xl:grid-cols-2">
        <RecentChanges />
        <ControlPlane />
      </div>
    </PageContainer>
  )
}
