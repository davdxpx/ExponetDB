import type { PlanView } from '@exponetdb/sdk'

import { cleanLine } from './text.ts'

/**
 * What the plan does, what can go wrong and how it is undone, as the server says it
 * (`PlanRead.confirmation.summary`; design-system.md §4): the same words the Web App shows before a
 * person confirms. Only a plan read carries them. A value from the plan is quoted, so it never
 * reads as a sentence of ExponetDB, and cleaned like every remote string.
 */
interface Sentence {
  readonly sentence: string
  readonly facts: readonly {
    readonly name: string
    readonly label: string
    readonly value: string
    readonly data: boolean
  }[]
}

interface Words extends Sentence {
  readonly risks?: readonly (Sentence & { readonly severity: string })[]
  readonly wayBack?: Sentence & { readonly possible: string }
}

const RISK: Readonly<Record<string, string>> = {
  danger: 'Danger',
  warning: 'Caution',
  info: 'Good to know',
}

const WAY_BACK: Readonly<Record<string, string>> = {
  yes: 'Can be undone.',
  partly: 'Can be undone only in part.',
  no: 'Cannot be undone.',
  not_needed: 'Nothing to undo.',
  unknown: 'Not known.',
}

const word = (words: Readonly<Record<string, string>>, key: string, other: string): string =>
  (Object.hasOwn(words, key) ? words[key] : undefined) ?? other

function filled({ sentence, facts }: Sentence): string {
  const byName = new Map(facts.map((f) => [f.name, f]))
  return sentence.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const fact = byName.get(name)
    if (fact === undefined) return '…'
    return shown(fact)
  })
}

/**
 * A value from the plan in quotes, on one line, with every character that hides or reorders text
 * written as its code point: it is never dropped unseen, and never reads as ExponetDB's own words.
 */
function shown(fact: Sentence['facts'][number]): string {
  if (!fact.data) return cleanLine(fact.value)
  const visible = fact.value
    .replace(/["\\]/g, '\\$&')
    .replace(
      /(?! )[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}]/gu,
      (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`,
    )
  return `"${visible}"`
}

export function planWords(p: PlanView): string[] {
  const words = (p as PlanView & { confirmation?: { summary?: Words } }).confirmation?.summary
  if (words === undefined) return []
  return [
    `What happens: ${filled(words)}`,
    // What the sentence does not name, "Only in the full plan" among it.
    ...words.facts
      .filter((f) => !words.sentence.includes(`{${f.name}}`))
      .map((f) => `  ${cleanLine(f.label)}: ${shown(f)}`),
    ...(words.risks ?? []).map((r) => `${word(RISK, r.severity, 'Danger')}: ${filled(r)}`),
    ...(words.wayBack === undefined
      ? []
      : [
          `How to undo it: ${word(WAY_BACK, words.wayBack.possible, 'Not known.')} ${filled(words.wayBack)}`,
        ]),
  ]
}
