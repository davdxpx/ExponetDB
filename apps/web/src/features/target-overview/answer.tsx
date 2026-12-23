import { cn } from '@exponetdb/ui'
import { ObservedTime, type Readable, useLinkComponent } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import type { Level } from '../fleet/verdict.ts'
import { LEVEL_ICON, SEAL } from '../fleet/verdict-card.tsx'
import type { TargetHealth } from '../target/queries.ts'
import { useTargetHref } from '../target-ops/links.ts'

/**
 * "Is this database all right?" in one sentence, at the top of its page. It says only what the
 * latest health sample and the count of open findings say: a sample that failed to load, is old,
 * partial or unknown never reads as good (C-28), and a healthy sample with open findings names them.
 */
export interface Answer {
  readonly level: Level
  readonly text: MessageKey
  /** When the sample was taken; absent when there is none to speak of. */
  readonly observedAt?: string
}

const BY_STATE: Readonly<Record<string, { level: Level; text: MessageKey }>> = {
  degraded: { level: 'attention', text: 'overview.answer.degraded' },
  unhealthy: { level: 'problem', text: 'overview.answer.unhealthy' },
  unreachable: { level: 'problem', text: 'overview.answer.unreachable' },
  suspended: { level: 'problem', text: 'overview.answer.suspended' },
}

export function answerOf(health: Readable<TargetHealth>, openFindings: number): Answer {
  switch (health.state) {
    case 'loading':
      return { level: 'loading', text: 'overview.answer.loading' }
    case 'failed':
      return { level: 'unknown', text: 'overview.answer.failed' }
    case 'stale':
      return {
        level: 'unknown',
        text: 'overview.answer.stale',
        observedAt: health.value.observedAt,
      }
    case 'partial':
    case 'ready': {
      const { state, observedAt } = health.value
      const known = Object.hasOwn(BY_STATE, state) ? BY_STATE[state] : undefined
      if (known !== undefined) return { ...known, observedAt }
      if (state !== 'healthy' || health.state === 'partial') {
        return { level: 'unknown', text: 'overview.answer.unknown', observedAt }
      }
      return openFindings > 0
        ? { level: 'attention', text: 'overview.answer.healthyFindings', observedAt }
        : { level: 'ok', text: 'overview.answer.healthy', observedAt }
    }
  }
}

export function TargetAnswer(props: {
  readonly health: Readable<TargetHealth>
  readonly openFindings: number
}): ReactNode {
  const Link = useLinkComponent()
  const href = useTargetHref()
  const answer = answerOf(props.health, props.openFindings)
  const Icon = LEVEL_ICON[answer.level]
  return (
    <div className="flex items-start gap-3" data-slot="answer" data-level={answer.level}>
      <span
        aria-hidden="true"
        className={cn(
          'flex size-9 shrink-0 items-center justify-center rounded-full',
          SEAL[answer.level],
        )}
      >
        <Icon
          className={cn(
            'size-5',
            answer.level === 'loading' && 'animate-spin motion-reduce:animate-none',
          )}
          strokeWidth={1.75}
        />
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="m-0 text-base font-medium">{t(answer.text)}</p>
        {answer.observedAt === undefined && props.openFindings === 0 ? null : (
          <p className="m-0 flex flex-wrap gap-x-3 text-sm text-foreground-light">
            {answer.observedAt === undefined ? null : (
              <span>
                {t('overview.answer.sampled')} <ObservedTime observedAt={answer.observedAt} />
              </span>
            )}
            {props.openFindings === 0 ? null : (
              <Link href={href('/findings')} className="rounded-sm underline focus-ring">
                {t('overview.answer.findings', { count: props.openFindings })}
              </Link>
            )}
          </p>
        )}
      </div>
    </div>
  )
}
