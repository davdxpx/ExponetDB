import { AlertTriangle, CircleCheck, Undo2 } from '@exponetdb/icons'
import { cn } from '@exponetdb/ui'
import { type HeadingLevel, UntrustedName } from '@exponetdb/ui-patterns'
import { Fragment, type ReactNode } from 'react'

/**
 * The approval words (design-system.md §4): what a plan does, what can go wrong and how it is
 * undone, as the server says it. They stand before hashes, classes and codes wherever a person
 * confirms a plan, and never replace them. The sentences are ExponetDB's own text; each `{name}`
 * is filled with its fact, and a fact the server marks as data is rendered as untrusted text at
 * full length, so a foreign value never looks like ExponetDB speaking.
 */
export interface ApprovalFact {
  readonly name: string
  readonly label: string
  readonly value: string
  /** The value comes from the plan, the registry or a person. */
  readonly data: boolean
}

export interface ApprovalSentence {
  readonly sentence: string
  readonly facts: readonly ApprovalFact[]
}

export interface ApprovalRisk extends ApprovalSentence {
  readonly severity: string
}

export interface ApprovalWayBack extends ApprovalSentence {
  readonly possible: string
}

export function PlanFactValue({ fact }: { readonly fact: ApprovalFact }): ReactNode {
  return fact.data ? (
    // Runs with the text: as a box of its own, a value of two lines pushes the full stop below it.
    <UntrustedName
      name={fact.value}
      label={fact.label}
      maxCodePoints={200}
      className="inline [&_button]:ml-1.5"
    />
  ) : (
    <span>{fact.value}</span>
  )
}

/** One sentence with its facts in place, inline; a fact that is missing is an ellipsis. */
export function PlanSentence({ sentence, facts }: ApprovalSentence): ReactNode {
  const byName = new Map(facts.map((f) => [f.name, f]))
  return (
    <span data-summary-sentence="">
      {sentence.split(/(\{[A-Za-z][A-Za-z0-9_]*\})/).map((part, i) => {
        const match = /^\{(.+)\}$/.exec(part)
        const fact = match === null ? undefined : byName.get(match[1] ?? '')
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed sentence
          <Fragment key={i}>
            {fact === undefined ? match === null ? part : '…' : <PlanFactValue fact={fact} />}
          </Fragment>
        )
      })}
    </span>
  )
}

/** The facts the sentence does not name, "Only in the full plan" among them; nothing when it names all. */
export function PlanOtherFacts({ sentence, facts }: ApprovalSentence): ReactNode {
  const others = facts.filter((f) => !sentence.includes(`{${f.name}}`))
  if (others.length === 0) return null
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm" data-other-facts="">
      {others.map((fact) => (
        <li key={fact.name} className="min-w-0 break-words">
          <span className="text-foreground-lighter">{fact.label}: </span>
          <PlanFactValue fact={fact} />
        </li>
      ))}
    </ul>
  )
}

const WAY_BACK: Readonly<Record<string, string>> = {
  yes: 'Can be undone.',
  partly: 'Can be undone only in part.',
  no: 'Cannot be undone.',
  not_needed: 'Nothing to undo.',
  unknown: 'Not known.',
}

/** Severities as words, for everybody: the icon and its color only repeat them. */
const SEVERITY: Readonly<Record<string, string>> = {
  danger: 'Danger: ',
  warning: 'Caution: ',
  info: 'Good to know: ',
}

export interface ApprovalWordsProps {
  readonly risks?: readonly ApprovalRisk[] | undefined
  readonly wayBack?: ApprovalWayBack | undefined
  readonly headingLevel?: HeadingLevel
}

/** "What can go wrong" and "How to undo it"; nothing where the server says neither. */
export function ApprovalWords({ risks, wayBack, headingLevel = 4 }: ApprovalWordsProps): ReactNode {
  const Heading = `h${headingLevel}` as 'h4'
  return (
    <>
      {risks === undefined || risks.length === 0 ? null : (
        <div className="flex flex-col gap-1.5" data-approval-words="risks">
          <Heading className="m-0 text-sm font-medium">What can go wrong</Heading>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-sm">
            {risks.map((risk, i) => {
              const known = Object.hasOwn(SEVERITY, risk.severity) ? risk.severity : 'danger'
              const Icon = known === 'info' ? CircleCheck : AlertTriangle
              return (
                <li
                  // biome-ignore lint/suspicious/noArrayIndexKey: the server's fixed order
                  key={i}
                  data-risk={known}
                  className={cn(
                    'flex items-start gap-2',
                    known === 'info' ? 'text-foreground-light' : 'text-foreground',
                  )}
                >
                  <Icon
                    aria-hidden="true"
                    className={cn(
                      'mt-0.5 size-4 shrink-0',
                      known === 'danger'
                        ? 'text-destructive'
                        : known === 'warning'
                          ? 'text-warning'
                          : 'text-foreground-lighter',
                    )}
                  />
                  <span className={cn('min-w-0', known === 'danger' && 'font-medium')}>
                    <span className="font-medium">{SEVERITY[known]}</span>
                    <PlanSentence sentence={risk.sentence} facts={risk.facts} />
                  </span>
                </li>
              )
            })}
          </ul>
        </div>
      )}
      {wayBack === undefined ? null : (
        <div className="flex flex-col gap-1.5" data-approval-words="way-back">
          <Heading className="m-0 text-sm font-medium">How to undo it</Heading>
          <p
            className="m-0 flex items-start gap-2 text-sm"
            data-way-back={Object.hasOwn(WAY_BACK, wayBack.possible) ? wayBack.possible : 'unknown'}
          >
            <Undo2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-foreground-lighter" />
            <span className="min-w-0">
              <strong className="font-medium">
                {Object.hasOwn(WAY_BACK, wayBack.possible)
                  ? WAY_BACK[wayBack.possible]
                  : WAY_BACK['unknown']}
              </strong>{' '}
              <PlanSentence sentence={wayBack.sentence} facts={wayBack.facts} />
            </span>
          </p>
        </div>
      )}
    </>
  )
}
