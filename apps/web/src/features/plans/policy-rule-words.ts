import type { PolicyRuleWords } from '@exponetdb/ui-data'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'

/**
 * A policy rule in plain words: what it wants and why it applies to a plan; `undefined` for a
 * rule this Web App has no words for, which then shows its own message only.
 */
export function policyRuleWords(id: string): PolicyRuleWords | undefined {
  const wants = t(`policyRule.${id}.wants` as MessageKey)
  const here = t(`policyRule.${id}.here` as MessageKey)
  // `t` answers with the key itself where the catalog has no such text.
  return wants.startsWith('policyRule.') || here.startsWith('policyRule.')
    ? undefined
    : { wants, here }
}
