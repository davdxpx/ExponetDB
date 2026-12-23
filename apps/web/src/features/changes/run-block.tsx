import type { OperationRead } from '@exponetdb/sdk/operations'
import { Progress } from '@exponetdb/ui'
import { PlanBlock } from '@exponetdb/ui-data'
import {
  formatCount,
  formatUtc,
  ObservedTime,
  UntrustedName,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { describeError, type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { operationDetailQuery } from './keys.ts'
import { operationPath } from './model.ts'

/**
 * A data change that runs in pieces (ADR-0049 §7), on its operation page: how
 * far it is, why it rests, who paused it and until when, and which operations
 * wait for it. On the page of an operation that waits: the run it waits for,
 * since when, and how to free the database.
 */
export type OperationRun = NonNullable<OperationRead['run']>

const RUN_STATE: Readonly<Record<string, MessageKey>> = {
  running: 'changes.run.state.running',
  waiting: 'changes.run.state.waiting',
  pausing: 'changes.run.state.pausing',
  paused: 'changes.run.state.paused',
  stopping: 'changes.run.state.stopping',
}

const RUN_WAITS: Readonly<Record<string, MessageKey>> = {
  locks_refused: 'changes.run.waits.locks_refused',
  sessions_waiting: 'changes.run.waits.sessions_waiting',
  standby_behind: 'changes.run.waits.standby_behind',
  archiving_behind: 'changes.run.waits.archiving_behind',
  connections_used: 'changes.run.waits.connections_used',
  slower_than_before: 'changes.run.waits.slower_than_before',
  waiting_unknown: 'changes.run.waits.waiting_unknown',
  target_unavailable: 'changes.run.waits.target_unavailable',
  target_suspended: 'changes.run.waits.target_suspended',
  schema_locked: 'changes.run.waits.schema_locked',
}

const RUN_BLIND: Readonly<Record<string, MessageKey>> = {
  standbys: 'changes.run.blind.standbys',
  archiving: 'changes.run.blind.archiving',
  connections: 'changes.run.blind.connections',
}

/** A value of a list this Web App knows in words; an unknown one is shown as its own text. */
function wordOf(map: Readonly<Record<string, MessageKey>>, value: string): string {
  const key = Object.hasOwn(map, value) ? map[value] : undefined
  return key === undefined ? value : t(key)
}

/** The rows done, and of about how many: the estimate is the table's, so it is never exact. */
function rowsText(run: OperationRun): string {
  if (run.rows === null) return t('changes.run.rows.none')
  return run.estimatedRows === null
    ? t('changes.run.rows.done', { rows: formatCount(run.rows) })
    : t('changes.run.rows.of', {
        rows: formatCount(run.rows),
        estimate: formatCount(run.estimatedRows),
      })
}

function RunFacts({ run }: { readonly run: OperationRun }): ReactNode {
  return (
    <>
      <p className="m-0 text-sm font-medium" data-run-state={run.state}>
        {wordOf(RUN_STATE, run.state)}
      </p>
      <p className="m-0 text-sm tabular-nums">
        {rowsText(run)}{' '}
        <span className="text-foreground-light" data-run-as-of="">
          {t('changes.run.asOf')} <ObservedTime observedAt={run.updatedAt} withDate />
        </span>
      </p>
      {run.waitsFor.length === 0 ? null : (
        <div className="text-sm">
          <p className="m-0">{t('changes.run.waits.title')}</p>
          <ul className="list-disc pl-5">
            {run.waitsFor.map((reason) => (
              <li key={reason} data-run-waits={reason}>
                {wordOf(RUN_WAITS, reason)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {run.pause === null ? null : (
        <div className="flex flex-col gap-1 text-sm" data-run-pause={run.pause.reason}>
          <p className="m-0">
            {run.pause.reason === 'no_progress'
              ? t('changes.run.pause.noProgress')
              : run.pause.by === null
                ? t('changes.run.pause.person')
                : t('changes.run.pause.by', { who: run.pause.by })}{' '}
            <ObservedTime observedAt={run.pause.since} withDate />
          </p>
          <p className="m-0">
            {t('changes.run.pause.ends', { time: formatUtc(run.pause.endsAt) ?? run.pause.endsAt })}
          </p>
        </div>
      )}
    </>
  )
}

/** The run of this operation; nothing for an operation that does not run in pieces. */
export function RunBlock({ operation }: { readonly operation: OperationRead }): ReactNode {
  const Link = useLinkComponent()
  const run = operation.run
  if (run === undefined) return null
  const known = run.rows !== null && run.estimatedRows !== null && run.estimatedRows > 0
  return (
    <PlanBlock title={t('changes.run.title')} headingLevel={2} data-operation-block="run">
      {known ? (
        <Progress
          aria-label={t('changes.run.progress')}
          // The estimate can be too small: the bar is full only when the operation has ended.
          value={Math.min(run.rows ?? 0, (run.estimatedRows ?? 0) * 0.99)}
          max={run.estimatedRows ?? 0}
        />
      ) : null}
      <RunFacts run={run} />
      {run.notMeasured.length === 0 ? null : (
        <div className="text-sm text-foreground-light" data-run-blind="">
          <p className="m-0">{t('changes.run.blind')}</p>
          <ul className="list-disc pl-5">
            {run.notMeasured.map((name) => (
              <li key={name}>{wordOf(RUN_BLIND, name)}</li>
            ))}
          </ul>
        </div>
      )}
      <p className="m-0 text-sm text-foreground-light">{t('changes.run.mixture')}</p>
      {run.waiting.length === 0 ? null : (
        <div className="text-sm" data-run-waiting="">
          <p className="m-0 font-medium">{t('changes.run.waiting.title')}</p>
          <ul className="list-disc pl-5">
            {run.waiting.map((entry) => {
              const href = operationPath(entry.operationId)
              return (
                <li key={entry.operationId}>
                  {href === undefined ? (
                    <UntrustedName
                      name={entry.operationId}
                      mono
                      label={t('changes.run.waiting.title')}
                    />
                  ) : (
                    <Link href={href} className="font-mono text-xs break-all underline focus-ring">
                      {entry.operationId}
                    </Link>
                  )}{' '}
                  {t('changes.run.waiting.since')}{' '}
                  <ObservedTime observedAt={entry.since} withDate />
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </PlanBlock>
  )
}

/**
 * What a queued operation waits for. A run in pieces is told with its
 * migration, its progress and the way to free the database; any other
 * operation is linked. A read that failed says so: the wait itself is known.
 */
export function WaitsForBlock({ operationId }: { readonly operationId: string }): ReactNode {
  const { client } = useApi()
  const Link = useLinkComponent()
  const read = useQuery(operationDetailQuery(client, operationId))
  const href = operationPath(operationId)
  const blocker = read.data
  const run = blocker?.run
  return (
    <PlanBlock title={t('changes.waits.title')} headingLevel={2} data-operation-block="waits-for">
      <p className="m-0 text-sm">
        {t('changes.waits.for')}{' '}
        {href === undefined ? (
          <UntrustedName name={operationId} mono label={t('changes.facts.waitingFor')} />
        ) : (
          <Link href={href} className="font-mono text-xs break-all underline focus-ring">
            {operationId}
          </Link>
        )}
      </p>
      {read.isError ? (
        <p className="m-0 text-sm text-foreground-light" data-waits-failed="">
          {t(blocker === undefined ? 'changes.waits.failed' : 'changes.waits.stale', {
            reason: describeError(read.error),
          })}
        </p>
      ) : null}
      {blocker === undefined || run === undefined ? null : (
        <>
          {(blocker.migrations ?? []).map((migration) => (
            <p key={migration.migrationId} className="m-0 text-sm" data-waits-migration="">
              {t('changes.waits.runs')}{' '}
              <UntrustedName name={migration.name} mono label={t('changes.migrations.migration')} />
            </p>
          ))}
          <p className="m-0 text-sm">
            {t('changes.waits.since')} <ObservedTime observedAt={blocker.createdAt} withDate />
          </p>
          <RunFacts run={run} />
          <p className="m-0 text-sm">{t('changes.waits.free')}</p>
          <p className="m-0 text-sm text-foreground-light">{t('changes.waits.replan')}</p>
        </>
      )}
    </PlanBlock>
  )
}
