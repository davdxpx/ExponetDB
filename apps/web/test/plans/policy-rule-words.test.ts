import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { policyRuleWords } from '../../src/features/plans/policy-rule-words.ts'
import { policyRuleMessages } from '../../src/lib/i18n/messages/policy-rules.ts'

/** The rules of the policy engine, read from its catalog: this package does not depend on it. */
const CATALOG = resolve(import.meta.dirname, '../../../../packages/policy/src/catalog')

function ruleIds(): string[] {
  return readdirSync(CATALOG)
    .filter((file) => file.endsWith('.ts'))
    .flatMap((file) => [
      ...readFileSync(resolve(CATALOG, file), 'utf8').matchAll(
        /^ {2}id: '([a-z.-]+)',$|requirementRule\(\s*'([a-z.-]+)'/gm,
      ),
    ])
    .map((match) => (match[1] ?? match[2]) as string)
}

describe('the policy rules in plain words', () => {
  it('has words for exactly the rules of the catalog', () => {
    const ids = ruleIds()
    expect(ids.length).toBeGreaterThan(50)
    const worded = Object.keys(policyRuleMessages)
      .filter((key) => key.endsWith('.wants'))
      .map((key) => key.replace(/^policyRule\.|\.wants$/g, ''))
    expect(worded.sort()).toEqual([...ids].sort())
    expect(ids.filter((id) => policyRuleWords(id) === undefined)).toEqual([])
  })

  it('says it in whole sentences, without the words of the code', () => {
    for (const id of ruleIds()) {
      const words = policyRuleWords(id)
      for (const text of [words?.wants, words?.here]) {
        expect(text, id).toMatch(/^[A-Z].*\.$/)
        expect(text, id).not.toMatch(/\b(failed|requires?|severity|fingerprint|digest|tier)\b|_/)
      }
    }
  })

  it('has none for a rule it does not know', () => {
    expect(policyRuleWords('some.new-rule')).toBeUndefined()
    expect(policyRuleWords('')).toBeUndefined()
  })
})
