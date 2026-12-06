import type { PlanSummary } from '@exponetdb/sdk/operations'
import { UntrustedName } from '@exponetdb/ui-patterns'
import { Fragment, type ReactNode } from 'react'

/**
 * What the plan changes in one sentence (UXT-5 N3): ExponetDB's own text with each `{fact}`
 * rendered inert (names, paths and migration names are data the server marks untrusted).
 */
export function SummarySentence({ summary }: { readonly summary: PlanSummary }): ReactNode {
  const byName = new Map(summary.facts.map((f) => [f.name, f]))
  const parts = summary.sentence.split(/(\{[A-Za-z][A-Za-z0-9_]*\})/)
  return (
    <p className="m-0 text-sm" data-summary-sentence="">
      {parts.map((part, i) => {
        const match = /^\{(.+)\}$/.exec(part)
        const fact = match === null ? undefined : byName.get(match[1] ?? '')
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed sentence
          <Fragment key={i}>
            {fact === undefined ? (
              match === null ? (
                part
              ) : (
                '…'
              )
            ) : fact.data ? (
              <UntrustedName name={fact.value} label={fact.label} maxCodePoints={200} />
            ) : (
              fact.value
            )}
          </Fragment>
        )
      })}
    </p>
  )
}
