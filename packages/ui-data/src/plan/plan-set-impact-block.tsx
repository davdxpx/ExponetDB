import { AlertTriangle } from '@exponetdb/icons'
import { type HeadingLevel, UntrustedName } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'

import type { ApprovalRisk, ApprovalWayBack } from './approval-words.tsx'
import { PlanChangeSummary } from './plan-change-summary.tsx'
import { FullCode } from './shared.tsx'

/**
 * The combined impact of a set of stored plans (maturation P7): what one
 * decision on several plans affects, as the server derived it from the
 * stored plan bodies (`PlanSetImpact`). Everything that comes from the
 * plans is rendered as untrusted text (paths, kinds, ids); the block shows
 * the server's answer and never computes whether the set is alike. A person
 * reads each plan in words first; the counts, classes, digests and hashes of
 * the set follow and are never left out.
 */
export interface PlanSetImpactItemView {
  readonly planId: string
  readonly planHash: string
  readonly operationId: string | null
  readonly kind: string
  readonly class: string
  readonly tier: string | null
  readonly actor: {
    readonly identityId: string | null
    readonly kind: string
    readonly via: string
  }
  readonly clientId: string | null
  readonly targetPath: string | null
  readonly lockSeverity: string | null
  /** `true`, `false` or `null` (not stated); anything else is not stated. */
  readonly destructive?: unknown
  /** The plan in one sentence with its facts, where the server gives it (REV-APR P1-1). */
  readonly summary?: {
    readonly sentence: string
    readonly facts: readonly {
      readonly name: string
      readonly label: string
      readonly value: string
      readonly data: boolean
    }[]
    readonly risks?: readonly ApprovalRisk[] | undefined
    readonly wayBack?: ApprovalWayBack | undefined
  }
  /** The plan's state now, where the server gives it (REV-APR R2-P3-3); only `active` can be applied. */
  readonly state?: string
}

export interface PlanSetImpactView {
  readonly count: number
  readonly digest: string
  readonly items: readonly PlanSetImpactItemView[]
  readonly targets: readonly { readonly id: string; readonly path: string | null }[]
  readonly clusters: readonly string[]
  readonly nodes: readonly string[]
  readonly classes: Readonly<Record<string, number>>
  readonly tiers: { readonly prod: number; readonly nonprod: number; readonly unknown: number }
  readonly kinds: readonly { readonly kind: string; readonly count: number }[]
  readonly lockSeverities: Readonly<Record<string, number>>
  readonly destructive: { readonly yes: number; readonly no: number; readonly unknown: number }
  readonly evidence: Readonly<Record<string, number>>
  readonly actors: readonly {
    readonly actor: {
      readonly identityId: string | null
      readonly kind: string
      readonly via: string
    }
    readonly clientId: string | null
    readonly count: number
  }[]
  readonly alike: { readonly ok: boolean; readonly reasons: readonly string[] }
}

const REASONS: Readonly<Record<string, string>> = {
  critical_plan: 'A critical plan is approved on its own page, never in a batch.',
  kind_families_differ: 'The plans are of different kinds of change.',
  classes_differ: 'The plans have different action classes.',
  tiers_differ: 'The plans are on different tiers.',
  not_awaiting_approval: 'An operation no longer waits for approval.',
  too_many: 'A batch holds at most 25 operations.',
  policy_change: 'A policy change is never covered by an authorization window.',
}

const VIA: Readonly<Record<string, string>> = {
  web: 'the Web App',
  cli: 'the CLI',
  mcp: 'an agent (MCP)',
  rest: 'the REST API',
  ci: 'a service account',
  system: 'ExponetDB itself',
}

function counts(record: Readonly<Record<string, number>>): [string, number][] {
  return Object.entries(record).filter(([, n]) => n > 0)
}

const counted = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

function Tally({
  record,
  label,
}: {
  readonly record: Readonly<Record<string, number>>
  readonly label: string
}): ReactNode {
  const entries = counts(record)
  if (entries.length === 0) return <span className="text-foreground-light">none stated</span>
  return (
    <ul className="m-0 flex list-none flex-wrap gap-2 p-0" aria-label={label}>
      {entries.map(([key, n]) => (
        <li
          key={key}
          className="min-w-0 max-w-full rounded-sm border border-default px-1.5 text-xs break-words"
        >
          <UntrustedName name={key} mono maxCodePoints={40} label={label} />: {n}
        </li>
      ))}
    </ul>
  )
}

export interface PlanSetImpactBlockProps {
  readonly impact: PlanSetImpactView
  readonly headingLevel?: HeadingLevel
  /** Shown above the summary (the purpose of the set: a batch approval, a window). */
  readonly title?: string
  /**
   * Whether to show the set digest (default yes). A single plan confirmed on its own has no set
   * (REV-APR R2-P3-5); its hash is listed with the plan.
   */
  readonly showDigest?: boolean
}

const STATES: Readonly<Record<string, string>> = {
  consumed: 'This plan was already applied; it cannot be applied again.',
  expired: 'This plan expired and can no longer be applied.',
  invalidated: 'This plan was invalidated and can no longer be applied.',
  denied: 'Policy denies this plan; it can never be applied.',
  withdrawn: 'This plan was withdrawn and can no longer be applied.',
}

export function PlanSetImpactBlock({
  impact,
  headingLevel = 3,
  title = 'Combined impact',
  showDigest = true,
}: PlanSetImpactBlockProps): ReactNode {
  const Heading = `h${headingLevel}` as 'h3'
  return (
    <section
      className="@container flex min-w-0 flex-col gap-3 text-sm"
      aria-label={title}
      data-plan-set={impact.digest}
    >
      <Heading className="text-sm font-medium">{title}</Heading>
      {impact.alike.ok ? null : (
        <div role="alert" className="flex flex-col gap-1 rounded-md border border-warning p-2">
          <p className="m-0 inline-flex items-center gap-1 font-medium">
            <AlertTriangle aria-hidden="true" className="size-3.5" />
            These operations cannot be approved together:
          </p>
          <ul className="m-0 pl-5">
            {impact.alike.reasons.map((reason) => (
              <li key={reason}>
                {Object.hasOwn(REASONS, reason) ? REASONS[reason] : 'Not alike.'}
              </li>
            ))}
          </ul>
        </div>
      )}
      {impact.items.some((item) => item.summary !== undefined) ? (
        <ol className="m-0 flex list-none flex-col gap-2 p-0" aria-label="the plans in words">
          {impact.items.map((item, i) => (
            <li key={item.planId} data-plan={item.planId} className="flex min-w-0 flex-col gap-1">
              {item.summary === undefined ? (
                <UntrustedName name={item.kind} mono label="kind" />
              ) : (
                <PlanChangeSummary
                  sentence={item.summary.sentence}
                  facts={item.summary.facts.map((f) => ({ ...f, untrusted: f.data }))}
                  title={
                    impact.items.length === 1
                      ? 'What happens'
                      : `Plan ${i + 1} of ${impact.items.length}`
                  }
                  headingLevel={headingLevel === 6 ? 6 : ((headingLevel + 1) as 4)}
                  risks={item.summary.risks}
                  wayBack={item.summary.wayBack}
                  tier={item.tier}
                />
              )}
              <p className="m-0 text-xs text-foreground-light">
                Plan <UntrustedName name={item.planId} mono label="plan" />, class{' '}
                <UntrustedName name={item.class} mono label="class" />, tier{' '}
                {item.tier ?? 'not known (treated as production)'}
              </p>
              {item.state === undefined || item.state === 'active' ? null : (
                // Never listed like an active plan: it can no longer be applied (REV-APR R2-P3-3).
                <p className="m-0 inline-flex items-center gap-1 text-xs font-medium text-warning">
                  <AlertTriangle aria-hidden="true" className="size-3.5" />
                  {Object.hasOwn(STATES, item.state)
                    ? STATES[item.state]
                    : 'This plan is no longer active and can no longer be applied.'}
                </p>
              )}
            </li>
          ))}
        </ol>
      ) : null}
      <dl className="grid grid-cols-1 gap-x-4 gap-y-1 @lg:grid-cols-[minmax(0,11rem)_minmax(0,1fr)] [&_dd]:pb-1.5 @lg:[&_dd]:pb-0">
        {showDigest ? (
          <>
            <dt className="text-foreground-lighter">Set digest</dt>
            <dd className="m-0">
              <FullCode text={impact.digest} />
            </dd>
          </>
        ) : null}
        <dt className="text-foreground-lighter">Plans</dt>
        <dd className="m-0">{impact.count}</dd>
        <dt className="text-foreground-lighter">Tiers</dt>
        <dd className="m-0">
          {impact.tiers.prod} production, {impact.tiers.nonprod} non-production
          {impact.tiers.unknown > 0
            ? `, ${impact.tiers.unknown} unknown (treated as production)`
            : ''}
        </dd>
        <dt className="text-foreground-lighter">Kinds</dt>
        <dd className="m-0">
          <Tally
            record={Object.fromEntries(impact.kinds.map((k) => [k.kind, k.count]))}
            label="kind"
          />
        </dd>
        <dt className="text-foreground-lighter">Classes</dt>
        <dd className="m-0">
          <Tally record={impact.classes} label="class" />
        </dd>
        <dt className="text-foreground-lighter">Targets</dt>
        <dd className="m-0">
          {impact.targets.length === 0 ? (
            <span className="text-foreground-light">none named</span>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="targets">
              {impact.targets.map((target) => (
                <li key={target.id}>
                  <UntrustedName name={target.path ?? target.id} mono label="target" />
                </li>
              ))}
            </ul>
          )}
        </dd>
        {impact.clusters.length + impact.nodes.length > 0 ? (
          <>
            <dt className="text-foreground-lighter">Clusters and nodes</dt>
            <dd className="m-0">
              {counted(impact.clusters.length, 'cluster')}, {counted(impact.nodes.length, 'node')}
            </dd>
          </>
        ) : null}
        <dt className="text-foreground-lighter">Lock severities</dt>
        <dd className="m-0">
          <Tally record={impact.lockSeverities} label="lock severity" />
        </dd>
        <dt className="text-foreground-lighter">Destructive</dt>
        <dd className="m-0">
          {impact.destructive.yes > 0 ? (
            <strong className="text-destructive">
              {impact.destructive.yes} delete data or objects
            </strong>
          ) : (
            `${impact.destructive.no} without destructive changes`
          )}
          {impact.destructive.unknown > 0 ? `, ${impact.destructive.unknown} not stated` : ''}
        </dd>
        <dt className="text-foreground-lighter">Evidence</dt>
        <dd className="m-0">
          <Tally record={impact.evidence} label="evidence" />
        </dd>
        <dt className="text-foreground-lighter">Requested by</dt>
        <dd className="m-0">
          <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="requesting actors">
            {impact.actors.map((a) => (
              <li
                key={`${a.actor.kind}/${a.actor.identityId ?? ''}/${a.actor.via}/${a.clientId ?? ''}`}
              >
                <UntrustedName name={a.actor.identityId ?? a.actor.kind} mono label="identity" />{' '}
                through {Object.hasOwn(VIA, a.actor.via) ? VIA[a.actor.via] : 'an unknown client'}
                {a.clientId === null ? null : (
                  <>
                    {' '}
                    (<UntrustedName name={a.clientId} mono label="client" />)
                  </>
                )}
                : {a.count}
              </li>
            ))}
          </ul>
        </dd>
      </dl>
      <details>
        <summary className="cursor-pointer">
          {impact.count === 1 ? 'The plan hash' : `The ${impact.count} plan hashes`}
        </summary>
        <ul className="m-0 flex list-none flex-col gap-1 p-0 pt-2" aria-label="plan hashes">
          {impact.items.map((item) => (
            <li key={item.planId} className="flex min-w-0 flex-col">
              <UntrustedName name={item.planId} mono label="plan" />
              <FullCode text={item.planHash} />
            </li>
          ))}
        </ul>
      </details>
    </section>
  )
}
