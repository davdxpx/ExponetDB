import { Button } from '@exponetdb/ui'
import { EmptyState, PageContainer, useLinkComponent } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { useSession } from '../../lib/session/guard.tsx'

/**
 * The start page of somebody who holds no permission at all, usually right after the invitation:
 * one sentence and whom to ask, in place of a refusal for every part of the overview. Nothing
 * else is read. "Check again" reads who the person is; with a role the overview takes its place.
 */
export function NoRole(): ReactNode {
  const Link = useLinkComponent()
  const session = useSession()
  return (
    <PageContainer size="large" className="flex flex-col gap-8 pt-6 pb-16 lg:gap-10 lg:pt-8">
      <h1 className="m-0 text-xl font-semibold tracking-tight">{t('fleet.title')}</h1>
      <EmptyState
        title={t('fleet.noRole.title')}
        description={t('fleet.noRole.body')}
        headingLevel={2}
      >
        <div className="flex flex-wrap justify-center gap-2">
          <Button
            type="button"
            variant="primary"
            size="small"
            loading={session.isFetching}
            onClick={() => void session.refetch()}
          >
            {t('fleet.noRole.check')}
          </Button>
          <Button asChild variant="outline" size="small">
            <Link href="/account">{t('fleet.noRole.account')}</Link>
          </Button>
        </div>
      </EmptyState>
      {session.isError ? (
        <p role="alert" className="m-0 text-center text-sm text-foreground-light">
          {t('fleet.noRole.failed')}
        </p>
      ) : null}
    </PageContainer>
  )
}
