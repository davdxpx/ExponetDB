import { ObservedTime, UntrustedName } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import {
  drillStateKey,
  formatSeconds,
  type Protection,
  protectionStateOf,
  type RepositorySummary,
  RPO_BASIS_KEYS,
  reasonKey,
  rpoWithinObjective,
  splitReasons,
  type WalCoverage,
} from './model.ts'
import { Fact, Facts, Missing, ProtectionBadge } from './parts.tsx'

function Reasons({
  codes,
  label,
}: {
  readonly codes: readonly string[]
  readonly label: string
}): ReactNode {
  if (codes.length === 0) return null
  return (
    <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-sm" aria-label={label}>
      {codes.map((code) => {
        const key = reasonKey(code)
        return (
          <li key={code} data-reason-code={code}>
            {key === undefined ? <UntrustedName name={code} mono /> : t(key)}
          </li>
        )
      })}
    </ul>
  )
}

/**
 * A cluster's protection as the server computed it from the catalog mirror
 * (C-30): the state, every reason it is not `protected`, and apart from them the proofs still missing; the recovery
 * point with its basis and uncertainty against the objective (unknown when
 * it was not measured); the recovery time only from the last passed drill;
 * the point-in-time window; the last verified backup; the drill state. Only
 * `protected` is drawn as good.
 */
export function ProtectionView({
  protection,
  repositories = [],
}: {
  readonly protection: Protection
  /** The repositories of the catalog: what a recovery can reach where nothing counts. */
  readonly repositories?: readonly RepositorySummary[]
}): ReactNode {
  const restorable = repositories.flatMap((r) =>
    r.recoverable == null ? [] : [{ id: r.id, ...r.recoverable }],
  )
  const state = protectionStateOf(protection.state)
  const { rpo, rto } = protection
  const reasons = splitReasons(protection.reasons)
  const within = rpoWithinObjective(rpo)
  return (
    <div className="flex flex-col gap-4" data-protection-view={state}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm font-medium">{t('wave9.protection.state')}</span>
        <ProtectionBadge state={state} />
      </div>
      <Reasons codes={reasons.wrong} label={t('wave9.protection.reasons')} />
      {reasons.unproven.length === 0 ? null : (
        <div className="flex flex-col gap-1 text-foreground-light" data-unproven="">
          <span className="text-sm font-medium">{t('wave9.protection.unproven')}</span>
          <Reasons codes={reasons.unproven} label={t('wave9.protection.unproven')} />
        </div>
      )}
      <Facts>
        <Fact label={t('wave9.protection.rpo')} data-fact="rpo">
          {rpo.achievableSeconds === null ? (
            <Missing>{t('wave9.protection.rpo.unknown')}</Missing>
          ) : (
            <span>
              {formatSeconds(rpo.achievableSeconds)}
              {rpo.uncertaintySeconds === null
                ? ` ${t('wave9.protection.rpo.uncertaintyUnknown')}`
                : ` ${t('wave9.protection.rpo.uncertainty', { value: formatSeconds(rpo.uncertaintySeconds) })}`}
            </span>
          )}
          <span className="block text-xs text-foreground-light">
            {t(RPO_BASIS_KEYS[rpo.basis])}
          </span>
          <span className="block text-xs text-foreground-light">
            {rpo.objectiveSeconds === null
              ? t('wave9.protection.objective.none')
              : t('wave9.protection.objective', { value: formatSeconds(rpo.objectiveSeconds) })}
            {within === undefined
              ? null
              : ` ${within ? t('wave9.protection.rpo.within') : t('wave9.protection.rpo.above')}`}
          </span>
        </Fact>
        <Fact label={t('wave9.protection.rto')} data-fact="rto">
          {rto.measuredSeconds === null ? (
            <Missing>{t('wave9.protection.rto.unknown')}</Missing>
          ) : (
            <span>
              {formatSeconds(rto.measuredSeconds)}{' '}
              <span className="block text-xs text-foreground-light">
                {t('wave9.protection.rto.fromDrill')}
                {rto.drillAt === null ? null : (
                  <>
                    {' '}
                    <ObservedTime observedAt={rto.drillAt} withDate />
                  </>
                )}
              </span>
            </span>
          )}
          <span className="block text-xs text-foreground-light">
            {rto.objectiveSeconds === null
              ? t('wave9.protection.objective.none')
              : t('wave9.protection.objective', { value: formatSeconds(rto.objectiveSeconds) })}
          </span>
        </Fact>
        <Fact label={t('wave9.protection.pitr')} data-fact="pitr">
          {protection.pitrWindow === null ? (
            <Missing>
              {t(
                restorable.length === 0
                  ? 'wave9.protection.pitr.none'
                  : 'wave9.protection.pitr.noneCounts',
              )}
            </Missing>
          ) : (
            <span>
              <ObservedTime observedAt={protection.pitrWindow.from} withDate /> –{' '}
              <ObservedTime observedAt={protection.pitrWindow.to} withDate />
            </span>
          )}
          {restorable.length === 0 ? null : (
            <span className="mt-1 block text-xs text-foreground-light">
              {t(
                protection.pitrWindow === null
                  ? 'wave9.protection.pitr.restorable'
                  : 'wave9.protection.pitr.byRepository',
              )}
            </span>
          )}
          {restorable.map((r) => (
            <span key={r.id} className="block" data-restorable={r.id}>
              <ObservedTime observedAt={r.from} withDate /> –{' '}
              <ObservedTime observedAt={r.to} withDate />
              <span className="block break-all font-mono text-xs text-foreground-light">
                {r.id}
              </span>
            </span>
          ))}
        </Fact>
        <Fact label={t('wave9.protection.lastVerified')} data-fact="verified">
          <LastChecked protection={protection} withDate />
        </Fact>
        <Fact label={t('wave9.protection.drill')} data-fact="drill">
          <span data-drill-state={protection.drill.state}>{t(drillStateKey(protection))}</span>
          {protection.drill.lastPassedAt === null ? null : (
            <span className="block text-xs text-foreground-light">
              {t('wave9.protection.drill.lastPassed')}{' '}
              <ObservedTime observedAt={protection.drill.lastPassedAt} withDate />
            </span>
          )}
          {protection.drill.cadenceDays === null ? null : (
            <span className="block text-xs text-foreground-light">
              {t('wave9.protection.drill.cadence', { days: protection.drill.cadenceDays })}
            </span>
          )}
        </Fact>
      </Facts>
    </div>
  )
}

/** When the newest backup that counts was checked; a check that passed and does not count is no "none". */
export function LastChecked({
  protection,
  withDate = false,
}: {
  readonly protection: Protection
  readonly withDate?: boolean
}): ReactNode {
  if (protection.lastVerifiedBackupAt !== null)
    return <ObservedTime observedAt={protection.lastVerifiedBackupAt} withDate={withDate} />
  return (
    <Missing>
      {protection.reasons.some((code) => code.startsWith('checked_'))
        ? t('wave9.protection.lastVerified.noneCounts')
        : t('wave9.protection.lastVerified.none')}
    </Missing>
  )
}

const LSN = /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/

/** An LSN as the server sent it when it has the LSN grammar, else a marker (the text is never shown raw). */
function lsn(value: string): string {
  return LSN.test(value) ? value : t('wave9.wal.badLsn')
}

/** The archived WAL each repository covers, with every gap named (a gap breaks recovery across it). */
export function WalCoverageList({
  coverage,
}: {
  readonly coverage: readonly WalCoverage[]
}): ReactNode {
  if (coverage.length === 0) {
    return (
      <p className="m-0 text-sm text-foreground-light" data-wal="none">
        {t('wave9.wal.none')}
      </p>
    )
  }
  return (
    <ul className="m-0 flex flex-col gap-2 pl-0 text-sm">
      {coverage.map((range) => (
        <li
          key={`${range.repositoryId}-${String(range.timeline)}`}
          className="list-none"
          data-wal={range.repositoryId}
        >
          <span>
            {t('wave9.wal.range', {
              timeline: range.timeline,
              from: lsn(range.from.lsn),
              to: lsn(range.to.lsn),
              repository: range.repositoryId,
            })}
          </span>{' '}
          <span className="text-xs text-foreground-light">
            {t('wave9.wal.observed')} <ObservedTime observedAt={range.observedAt} />
          </span>
          {range.gaps.length === 0 ? null : (
            <WalGaps gaps={range.gaps} count={range.gapCount ?? range.gaps.length} />
          )}
        </li>
      ))}
    </ul>
  )
}

/** The gaps of one repository's archive; the server names the newest when there are many. */
function WalGaps(props: { readonly gaps: WalCoverage['gaps']; readonly count: number }): ReactNode {
  const shown = props.gaps.length
  const list = props.gaps.map((gap) => `${lsn(gap.fromLsn)}–${lsn(gap.toLsn)}`).join(', ')
  return (
    <span className="block text-xs text-warning-600" data-wal-gaps={String(props.count)}>
      {props.count > shown
        ? t('wave9.wal.gapsNewest', { count: props.count, shown, list })
        : t('wave9.wal.gaps', { count: shown, list })}
    </span>
  )
}
