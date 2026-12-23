import { inSentence } from '@exponetdb/ui-patterns'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'

/**
 * A catalog message that a pattern composes into its own sentence after a
 * verb: "Could not read target", "Loading target health", "You do not have
 * access to this page". The catalog keeps every message in sentence case, so
 * the phrase is written as it reads inside a sentence, where names such as
 * PostgreSQL keep their capitals.
 */
export function nounPhrase(key: MessageKey): string {
  return inSentence(t(key))
}
