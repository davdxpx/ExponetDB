import type { MigrationStream } from '@exponetdb/sdk/operations'
import { Badge } from '@exponetdb/ui'
import { ObservedTime, TierChip, UntrustedName } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { shownState } from '../migrations/cell-state.ts'

type StreamEnvironment = MigrationStream['environments'][number]

/** How many of the listed migrations are in which state on one environment. */
export interface StepCounts {
  /** Failed, or not what the project holds: a person has to look. */
  readonly look: number
  readonly waiting: number
  /** The mirror holds nothing, or a state this version does not know. */
  readonly unknown: number
  readonly applied: number
  /** Applied, and checked by the run of the baseline that covers it. */
  readonly covered: number
  readonly reverted: number
  readonly verified: number
  /** Not applied and never to be. */
  readonly discarded: number
}

/** Counts every listed migration once; a missing cell is unknown, never "not applied". */
export function stepCounts(stream: MigrationStream, slug: string): StepCounts {
  const counts = {
    look: 0,
    waiting: 0,
    unknown: 0,
    applied: 0,
    covered: 0,
    reverted: 0,
    verified: 0,
    discarded: 0,
  }
  for (const bundle of stream.bundles) {
    const cell = bundle.states.find((state) => state.environment === slug)
    // Recorded with another checksum than the project holds: not this migration, whatever its state.
    if (cell?.checksumMatches === false && cell.state !== 'not_applied') {
      counts.look += 1
      continue
    }
    const state = cell === undefined ? undefined : shownState(bundle, cell)
    switch (state) {
      case 'failed':
      case 'divergent':
        counts.look += 1
        break
      case 'not_applied':
        counts.waiting += 1
        break
      case 'applied':
      case 'covered':
      case 'reverted':
      case 'verified':
      case 'discarded':
        counts[state] += 1
        break
      default:
        counts.unknown += 1
    }
  }
  return counts
}

interface Verdict {
  readonly tone: 'success' | 'warning' | 'destructive' | 'default'
  readonly text: string
}

/** The one thing to know about an environment: the worst first, "all verified" only when it is so. */
export function stepVerdict(
  stream: MigrationStream,
  environment: Pick<StreamEnvironment, 'target' | 'mirror'>,
  counts: StepCounts,
  /** `false`: the last read failed and this is an earlier one, so nothing is shown as good. */
  current = true,
): Verdict {
  if (environment.target === null) {
    return { tone: 'default', text: t('changes.promotion.step.noTarget') }
  }
  if (counts.look > 0) {
    return {
      tone: 'destructive',
      text: t('changes.promotion.step.look', { count: counts.look }),
    }
  }
  if (environment.mirror?.divergent === true) {
    return { tone: 'destructive', text: t('changes.promotion.step.divergent') }
  }
  if (counts.waiting > 0) {
    return { tone: 'warning', text: t('changes.promotion.step.waiting', { count: counts.waiting }) }
  }
  if (counts.unknown > 0) {
    return { tone: 'default', text: t('changes.promotion.step.unknown', { count: counts.unknown }) }
  }
  if (counts.applied > 0) {
    return { tone: 'default', text: t('changes.promotion.step.applied', { count: counts.applied }) }
  }
  if (counts.reverted > 0) {
    return {
      tone: 'default',
      text: t('changes.promotion.step.reverted', { count: counts.reverted }),
    }
  }
  // Good only for a complete, current read.
  const tone = current && !stream.truncated ? 'success' : 'default'
  if (counts.covered > 0) {
    return { tone, text: t('changes.promotion.step.covered', { count: counts.covered }) }
  }
  if (counts.verified === 0 && !stream.truncated) {
    return { tone: 'default', text: t('changes.promotion.step.nothing') }
  }
  return stream.truncated
    ? {
        tone: 'default',
        text: t(
          counts.verified === 0
            ? 'changes.promotion.step.shownNothing'
            : 'changes.promotion.step.shownVerified',
        ),
      }
    : {
        tone,
        text: t('changes.promotion.step.allVerified'),
      }
}

/**
 * The environments of a project as the steps a migration takes, in the server's evidence order: for each one
 * the thing to know (what waits, what needs a look, or that all are verified), how many are
 * verified, and when its record was written. From the Control Store mirror; the server reads the
 * target live when it plans.
 */
export function EnvironmentSteps({
  stream,
  current,
}: {
  readonly stream: MigrationStream
  readonly current: boolean
}): ReactNode {
  if (stream.bundles.length === 0 || stream.environments.length === 0) return null
  return (
    <ol
      aria-label={t('changes.promotion.steps')}
      className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-[repeat(auto-fit,minmax(15rem,1fr))]"
    >
      {stream.environments.map((environment) => {
        const counts = stepCounts(stream, environment.slug)
        const verdict = stepVerdict(stream, environment, counts, current)
        return (
          <li
            key={environment.slug}
            data-step={environment.slug}
            className="flex min-w-0 flex-col items-start gap-2 rounded-lg border border-default bg-surface-100 p-4 text-sm"
          >
            <div className="flex max-w-full flex-wrap items-center gap-x-3 gap-y-1">
              <UntrustedName
                name={environment.displayName}
                className="font-medium"
                label={t('changes.promotion.step.environment')}
              />
              <TierChip tier={environment.tier} />
            </div>
            <Badge variant={verdict.tone}>{verdict.text}</Badge>
            {environment.target === null ? null : (
              <p className="m-0 text-xs text-foreground-light">
                {t(
                  stream.truncated
                    ? 'changes.promotion.step.verifiedShown'
                    : 'changes.promotion.step.verified',
                  { verified: counts.verified, total: stream.bundles.length - counts.discarded },
                )}
                {environment.mirror === null ? null : (
                  <>
                    {' '}
                    {t('changes.promotion.step.recorded')}{' '}
                    <ObservedTime observedAt={environment.mirror.observedAt} />
                  </>
                )}
              </p>
            )}
            {counts.discarded === 0 ? null : (
              <p className="m-0 text-xs text-foreground-light">
                {t('changes.promotion.step.discarded', { count: counts.discarded })}
              </p>
            )}
            {(environment.mirror?.entriesOutsideStream ?? 0) === 0 ? null : (
              <p className="m-0 text-xs text-foreground-light">
                {t('changes.promotion.step.outside', {
                  count: environment.mirror?.entriesOutsideStream ?? 0,
                })}
              </p>
            )}
          </li>
        )
      })}
    </ol>
  )
}
