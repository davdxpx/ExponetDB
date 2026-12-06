import { type HeadingLevel, UntrustedName } from '@exponetdb/ui-patterns'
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
                <FactValue fact={fact} />
              </dd>
            </Fragment>
          ))}
        </dl>
      )}
    </section>
  )
}
