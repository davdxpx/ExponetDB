import type { Finding } from '@exponetdb/sdk/operations'
import { cn } from '@exponetdb/ui'
import {
  ObservedTime,
  type Readable,
  readableValue,
  UntrustedName,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { type Level, PROTECTION_LEVEL } from '../fleet/verdict.ts'
import { INK, LEVEL_ICON, SEAL } from '../fleet/verdict-card.tsx'
import type { TargetHealth } from '../target/queries.ts'
import { useTargetHref } from '../target-ops/links.ts'
import { protectionStateOf } from '../wave9/model.ts'
import { conditionKey, incidentGroups, seriousConditions } from './health-model.ts'
import type { Findings } from './queries.ts'

/**
 * "Is this database all right?" in one sentence, at the top of its page, from two reads: the
 * latest health sample and the open findings. It is good only when both were read in full and now,
 * the sample is healthy and no finding is a warning or worse (C-28). A database that was never
 * sampled says so: the server stamps that answer with the time of asking, which is no sample.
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

export function answerOf(health: Readable<TargetHealth>, findings: Readable<Findings>): Answer {
  if (readableValue(health)?.unknownBecause === 'never_sampled') {
    return { level: 'unknown', text: 'overview.answer.neverSampled' }
  }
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
      if (known !== undefined) {
        // A critical finding weighs the same beside a limited sample as beside a healthy one.
        return known.level === 'attention' && hasCritical(findings)
          ? { level: 'problem', text: 'overview.answer.critical', observedAt }
          : { ...known, observedAt }
      }
      const verdicts = incidentGroups(health.value).map((group) => group.verdict)
      if (state !== 'healthy' || health.state === 'partial' || !verdicts.includes('ok')) {
        return { level: 'unknown', text: 'overview.answer.unknown', observedAt }
      }
      return { ...healthyWith(findings, verdicts.includes('problem')), observedAt }
    }
  }
}

/** The answer for a healthy sample: the findings decide, and what is not known of them. */
function healthyWith(findings: Readable<Findings>, trouble: boolean): Answer {
  if (findings.state === 'loading') return { level: 'loading', text: 'overview.answer.loading' }
  if (hasCritical(findings)) {
    return { level: 'problem', text: 'overview.answer.critical' }
  }
  if (trouble || openOf(findings).some((finding) => finding.severity !== 'info')) {
    return { level: 'attention', text: 'overview.answer.healthyFindings' }
  }
  return findings.state === 'ready'
    ? { level: 'ok', text: 'overview.answer.healthy' }
    : { level: 'unknown', text: 'overview.answer.findingsUnknown' }
}

function hasCritical(findings: Readable<Findings>): boolean {
  return openOf(findings).some((finding) => finding.severity === 'critical')
}

function openOf(findings: Readable<Findings>): readonly Finding[] {
  return (readableValue(findings)?.items ?? []).filter((finding) => finding.state === 'open')
}

const PROTECTION_TEXT = {
  unprotected: 'overview.answer.backups.unprotected',
  at_risk: 'overview.answer.backups.atRisk',
  unproven: 'overview.answer.backups.unproven',
  unknown: 'overview.answer.backups.unknown',
} as const satisfies Readonly<Record<string, MessageKey>>

/**
 * What the sentence leaves out: a healthy database can stand without a backup. Nothing to say only
 * when the protection was read and is good; the weight is the one the start page gives it.
 */
export function backupNote(health: TargetHealth): Answer | undefined {
  if (health.backups === null && health.missing?.backups === 'not_permitted') {
    return { level: 'unknown', text: 'overview.answer.backups.notPermitted' }
  }
  const state = protectionStateOf(health.backups?.state)
  if (state === 'unknown' && health.missing?.backups === 'no_repository') {
    return { level: PROTECTION_LEVEL.unknown, text: 'overview.answer.backups.none' }
  }
  return state === 'protected'
    ? undefined
    : { level: PROTECTION_LEVEL[state], text: PROTECTION_TEXT[state] }
}

function BackupNote({ health }: { readonly health: TargetHealth }): ReactNode {
  const Link = useLinkComponent()
  const href = useTargetHref()
  const note = backupNote(health)
  if (note === undefined) return null
  const Icon = LEVEL_ICON[note.level]
  const line = (
    <>
      <Icon
        aria-hidden="true"
        className={cn('mt-0.5 size-4 shrink-0', INK[note.level])}
        strokeWidth={2}
      />
      {t(note.text)}
    </>
  )
  // The backups page would refuse a person who may not see the protection: no way there.
  return (
    <p className="m-0 text-sm" data-slot="backup-note" data-level={note.level}>
      {health.missing?.backups === 'not_permitted' ? (
        <span className="inline-flex items-start gap-1.5">{line}</span>
      ) : (
        <Link
          href={href('/backups')}
          className="inline-flex items-start gap-1.5 rounded-sm hover:underline focus-ring"
        >
          {line}
        </Link>
      )}
    </p>
  )
}

/** Why it is not all right, from the same sample: at most two causes, then how many more. */
const SHOWN_CAUSES = 2

function Causes({ health }: { readonly health: TargetHealth }): ReactNode {
  const causes = seriousConditions(health)
  if (causes.length === 0) return null
  return (
    <ul
      aria-label={t('overview.answer.causes')}
      className="m-0 flex list-none flex-col gap-0.5 p-0 text-sm"
    >
      {causes.slice(0, SHOWN_CAUSES).map((condition) => {
        const key = conditionKey(condition)
        return (
          <li key={condition.condition}>
            {key === undefined ? (
              <UntrustedName
                name={condition.condition}
                mono
                label={t('overview.health.conditions')}
              />
            ) : (
              t(key)
            )}
          </li>
        )
      })}
      {causes.length <= SHOWN_CAUSES ? null : (
        <li className="text-foreground-light">
          {t('overview.answer.moreCauses', { count: causes.length - SHOWN_CAUSES })}
        </li>
      )}
    </ul>
  )
}

/** How many findings are open, when one read holds them all; else nobody knows from here. */
export function openCount(findings: Readable<Findings>): number | undefined {
  return findings.state === 'ready' ? openOf(findings).length : undefined
}

/** What the link to the open findings says: a number only from a read that has them all. */
function findingsWords(findings: Readable<Findings>): string | undefined {
  const count = openOf(findings).length
  if (count === 0) return undefined
  if (findings.state === 'ready') return t('overview.answer.findings', { count })
  return findings.state === 'partial'
    ? t('overview.answer.findingsMore', { count })
    : t('overview.answer.findingsEarlier')
}

export function TargetAnswer(props: {
  readonly health: Readable<TargetHealth>
  readonly findings: Readable<Findings>
}): ReactNode {
  const Link = useLinkComponent()
  const href = useTargetHref()
  const { health } = props
  const answer = answerOf(health, props.findings)
  const open = findingsWords(props.findings)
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
        <p aria-live="polite" className="m-0 text-base font-medium">
          {t(answer.text)}
        </p>
        {health.state === 'ready' || health.state === 'partial' ? (
          <>
            <Causes health={health.value} />
            <BackupNote health={health.value} />
          </>
        ) : null}
        {answer.observedAt === undefined && open === undefined ? null : (
          <p className="m-0 flex flex-wrap gap-x-3 text-sm text-foreground-light">
            {answer.observedAt === undefined ? null : (
              <span>
                {t('overview.answer.sampled')} <ObservedTime observedAt={answer.observedAt} />
              </span>
            )}
            {open === undefined ? null : (
              <Link href={href('/findings')} className="rounded-sm underline focus-ring">
                {open}
              </Link>
            )}
          </p>
        )}
      </div>
    </div>
  )
}
