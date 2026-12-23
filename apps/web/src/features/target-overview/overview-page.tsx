import { ChevronRight } from '@exponetdb/icons'
import type { Target } from '@exponetdb/sdk/operations'
import {
  type KeyValueItem,
  KeyValueList,
  ObservedTime,
  SourceLabel,
  UntrustedName,
  useResolvedNow,
} from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { readSourceOf } from '../target/gate.ts'
import { type TargetHealth, type TargetRead, useTargetHealth } from '../target/queries.ts'
import { useTargetScope } from '../target/scope.tsx'
import { FindingsBlock, OperationsBlock } from './activity-blocks.tsx'
import { Block } from './block.tsx'
import { CapacityValue } from './capacity-row.tsx'
import { HealthBlock } from './health-block.tsx'
import { TargetHero } from './hero.tsx'
import { HistoryBlock } from './history-block.tsx'
import { HostValue } from './host-row.tsx'
import { useLedgerSummary } from './ledger-summary.ts'
import { MigrationsBlock } from './migrations-block.tsx'
import { useTargetFindings } from './queries.ts'

/**
 * The body of the target overview (information-architecture.md §2.2; its
 * Refresh is in the page header): whether it is all right, health in incident order, open
 * findings, what changed lately, the migration head against the other environments, the health
 * history and what the target is.
 * Each block reads on its own and fails on its own; the target read the
 * layout started gates the page, so this body only renders once there is a
 * target to show.
 */
export function TargetOverviewBody(props: { readonly target: Target }): ReactNode {
  const scope = useTargetScope()
  // The clock renders the page again: reads that stopped coming grow old without any event.
  useResolvedNow()
  const health = useTargetHealth(scope.target.path)
  const findings = useTargetFindings(scope.target.path, (value) =>
    value.nextCursor === null ? undefined : [t('overview.findings.more')],
  )
  return (
    <div className="flex flex-col gap-10" data-page="target-overview">
      <TargetHero
        target={props.target}
        route={scope.target}
        health={health.readable}
        findings={findings.readable}
      />
      <HealthBlock health={health} />
      <FindingsBlock
        target={scope.target}
        read={findings}
        openCount={props.target.openFindingCount}
      />
      <OperationsBlock target={scope.target} />
      <MigrationsBlock target={scope.target} projectId={props.target.projectId} />
      <HistoryBlock path={scope.target.path} />
      <FactsBlock target={props.target} health={health} path={scope.target.path} />
    </div>
  )
}

/** What the target record says about where the target lives and how far its ledger is. */
function FactsBlock({
  target,
  health,
  path,
}: {
  readonly target: Target
  readonly health: TargetRead<TargetHealth>
  readonly path: string
}): ReactNode {
  const placement = target.placement
  const ledger = useLedgerSummary(target, path)
  const known = ledger.state === 'value' ? readSourceOf(ledger.source) : undefined
  const items: KeyValueItem[] =
    placement === null
      ? [
          {
            id: 'placement',
            label: t('overview.health.fact.placement'),
            value: t('overview.health.fact.noPlacement'),
          },
        ]
      : [
          {
            id: 'cluster',
            label: t('overview.health.fact.cluster'),
            value: (
              <UntrustedName
                name={placement.clusterName}
                label={t('overview.health.fact.cluster')}
              />
            ),
          },
          {
            id: 'since',
            label: t('overview.hero.since'),
            value: <ObservedTime observedAt={placement.since} withDate />,
          },
          {
            id: 'server',
            label: t('overview.health.fact.server'),
            value:
              placement.serverName === null ? (
                t('overview.health.fact.none')
              ) : (
                <UntrustedName
                  name={placement.serverName}
                  label={t('overview.health.fact.server')}
                />
              ),
          },
          {
            id: 'version',
            label: t('overview.health.fact.version'),
            value:
              placement.postgresVersion === null ? (
                t('overview.health.fact.none')
              ) : (
                <UntrustedName
                  name={placement.postgresVersion}
                  mono
                  label={t('overview.health.fact.version')}
                />
              ),
          },
          {
            id: 'mode',
            label: t('overview.health.fact.mode'),
            value: t(
              placement.managementMode === 'agent'
                ? 'project.infra.mode.agent'
                : 'project.infra.mode.external',
            ),
          },
          {
            id: 'host',
            label: t('overview.health.fact.host'),
            value: <HostValue placement={placement} health={health.readable} />,
          },
        ]
  items.push(
    {
      id: 'slots',
      label: t('overview.health.fact.slots'),
      value: <CapacityValue health={health.readable} />,
    },
    {
      id: 'ledger',
      label: t('overview.health.fact.ledger'),
      value:
        ledger.state === 'loading' ? (
          t('overview.ledger.reading')
        ) : ledger.state === 'failed' ? (
          t('overview.ledger.failed')
        ) : (
          <span className="inline-flex flex-wrap items-center gap-2">
            {ledger.lastAppliedAt === null ? (
              <>
                {t('overview.health.fact.ledgerCount', { count: ledger.appliedCount })}{' '}
                {t('overview.health.fact.ledgerNever')}
              </>
            ) : (
              <>
                {t('overview.health.fact.ledgerApplied', { count: ledger.appliedCount })}{' '}
                <ObservedTime observedAt={ledger.lastAppliedAt} />
              </>
            )}
            {known === undefined ? null : <SourceLabel source={known} />}
            <ObservedTime observedAt={ledger.observedAt} />
          </span>
        ),
    },
  )
  const numbers: KeyValueItem[] = [
    ...(placement === null
      ? []
      : [
          {
            id: 'placementGeneration',
            label: t('overview.health.fact.placementGeneration'),
            value: String(placement.generation),
          },
        ]),
    {
      id: 'generation',
      label: t('overview.health.fact.generation'),
      value: String(target.generation),
    },
  ]
  return (
    <Block id="facts" title={t('overview.health.facts.title')}>
      <KeyValueList items={items} />
      <details className="group text-sm" data-slot="numbers">
        <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm text-foreground-light hover:text-foreground focus-ring [&::-webkit-details-marker]:hidden">
          <ChevronRight
            aria-hidden="true"
            className="size-4 shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none"
          />
          {t('overview.health.facts.numbers')}
        </summary>
        <div className="flex flex-col gap-3 pt-3">
          <p className="m-0 text-foreground-light">{t('overview.health.facts.numbers.hint')}</p>
          <KeyValueList items={numbers} />
        </div>
      </details>
    </Block>
  )
}
