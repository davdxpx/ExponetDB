import { type HeadingLevel, UntrustedName, UntrustedText } from '@exponetdb/ui-patterns'
import { Fragment, type ReactNode } from 'react'

/**
 * The change in words (`PlanRead.confirmation.summary`, maturation walkthroughs
 * UXT-2 F10, UXT-3 F-4d): ExponetDB's own sentence with `{name}` placeholders,
 * each filled with its fact. A fact the server marks untrusted (a person, a
 * target path, a value from the plan) is rendered as untrusted text, never
 * as markup; the raw stored change stays in the technical details.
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
}

function FactValue({ fact }: { readonly fact: PlanSummaryFact }): ReactNode {
  return fact.untrusted ? (
    <UntrustedName name={fact.value} label={fact.label} maxCodePoints={200} />
  ) : (
    <span>{fact.value}</span>
  )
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
  if (!isCertificate(fact)) return <FactValue fact={fact} />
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
}: PlanChangeSummaryProps): ReactNode {
  const Heading = `h${headingLevel}` as 'h3'
  const byName = new Map(facts.map((f) => [f.name, f]))
  const parts = sentence.split(/(\{[A-Za-z][A-Za-z0-9_]*\})/)
  return (
    <section
      aria-label={title}
      data-plan-block="summary"
      className="flex flex-col gap-2 rounded-lg border border-default bg-surface-100 p-4 text-sm"
    >
      <Heading className="m-0 text-sm font-medium">{title}</Heading>
      <p className="m-0 text-base" data-summary-sentence="">
        {parts.map((part, i) => {
          const match = /^\{(.+)\}$/.exec(part)
          const fact = match === null ? undefined : byName.get(match[1] ?? '')
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed sentence
            <Fragment key={i}>
              {fact === undefined ? match === null ? part : '…' : <FactValue fact={fact} />}
            </Fragment>
          )
        })}
      </p>
      {facts.length === 0 ? null : (
        <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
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
