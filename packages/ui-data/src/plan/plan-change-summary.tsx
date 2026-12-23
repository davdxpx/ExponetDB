import { type HeadingLevel, TierChip, UntrustedText } from '@exponetdb/ui-patterns'
import { Fragment, type ReactNode } from 'react'

import {
  type ApprovalRisk,
  type ApprovalWayBack,
  ApprovalWords,
  PlanFactValue,
  PlanSentence,
} from './approval-words.tsx'

/**
 * The change in words (`PlanRead.confirmation.summary`, maturation walkthroughs
 * UXT-2 F10, UXT-3 F-4d): ExponetDB's own sentence with `{name}` placeholders,
 * each filled with its fact. A fact the server marks untrusted (a person, a
 * target path, a value from the plan) is rendered as untrusted text, never
 * as markup; the raw stored change stays in the technical details. What can go
 * wrong and how it is undone follow the sentence; the single facts come after.
 */
export interface PlanSummaryFact {
  readonly name: string
  readonly label: string
  readonly value: string
  readonly untrusted: boolean
}

export interface PlanChangeSummaryProps {
  readonly sentence: string
  readonly facts: readonly PlanSummaryFact[]
  readonly title?: string
  readonly headingLevel?: HeadingLevel
  /** What can go wrong, the most severe first (`summary.risks`). */
  readonly risks?: readonly ApprovalRisk[] | undefined
  /** Whether and how it can be undone (`summary.wayBack`). */
  readonly wayBack?: ApprovalWayBack | undefined
  /**
   * Shows where the change happens before the sentence: the plan's tier, `null` when it is not
   * known (treated as production). Left out where the page already says it.
   */
  readonly tier?: string | null
}

const PEM = /^-----BEGIN [A-Z0-9 ]+-----\r?\n/

/** A CA bundle: the one fact with lines by its nature. Free text that only looks like one is not. */
const isCertificate = (fact: PlanSummaryFact): boolean =>
  fact.untrusted && fact.name === 'caBundle' && PEM.test(fact.value)

/**
 * A fact in the list. The line ends of a CA bundle are ordinary and end lines; everything else that
 * is not seen (a lone carriage return too) stays marked, and no line is folded away. In any other
 * value a line break is marked, so a value never looks like a second fact.
 */
function ListedValue({ fact }: { readonly fact: PlanSummaryFact }): ReactNode {
  if (!isCertificate(fact)) return <PlanFactValue fact={{ ...fact, data: fact.untrusted }} />
  // The server ends a value it shortened with an ellipsis, which no certificate contains.
  const shortened = fact.value.endsWith('…')
  return (
    <section
      aria-label={fact.label}
      className="rounded-md border border-default bg-surface-200 px-2 py-1"
    >
      <UntrustedText
        text={shortened ? fact.value.slice(0, -1) : fact.value}
        label={fact.label}
        mono
        markLoneCr
        maxLines={Number.POSITIVE_INFINITY}
      />
      {shortened ? (
        <p className="m-0 text-xs text-foreground-lighter">Only the beginning is shown.</p>
      ) : null}
    </section>
  )
}

export function PlanChangeSummary({
  sentence,
  facts,
  title = 'In words',
  headingLevel = 3,
  risks,
  wayBack,
  tier,
}: PlanChangeSummaryProps): ReactNode {
  const Heading = `h${headingLevel}` as 'h3'
  return (
    <section
      aria-label={title}
      data-plan-block="summary"
      className="@container flex min-w-0 flex-col gap-3 rounded-lg border border-default bg-surface-100 p-4 text-sm"
    >
      <Heading className="m-0 text-sm font-medium break-words">{title}</Heading>
      {tier === undefined ? null : tier === null ? (
        <p className="m-0 font-medium" data-tier="production">
          It is not known whether this is production. Treat it as production.
        </p>
      ) : (
        <p className="m-0">
          <TierChip tier={tier} />
        </p>
      )}
      <p className="m-0 text-base">
        <PlanSentence sentence={sentence} facts={facts.map((f) => ({ ...f, data: f.untrusted }))} />
      </p>
      <ApprovalWords
        risks={risks}
        wayBack={wayBack}
        headingLevel={headingLevel === 6 ? 6 : ((headingLevel + 1) as 4)}
      />
      {facts.length === 0 ? null : (
        // Two columns by the width of the card, not of the window: the card is narrow on every page.
        <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-1 @lg:grid-cols-[minmax(0,11rem)_minmax(0,1fr)] [&_dd]:pb-1.5 @lg:[&_dd]:pb-0">
          {facts.map((fact) => (
            <Fragment key={fact.name}>
              <dt className="text-foreground-lighter">{fact.label}</dt>
              <dd className="m-0 min-w-0">
                <ListedValue fact={fact} />
              </dd>
            </Fragment>
          ))}
        </dl>
      )}
    </section>
  )
}
