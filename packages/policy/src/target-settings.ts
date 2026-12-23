import { applies, type Rule } from './rules.ts'

/**
 * The operation kinds decided with a target in their subject, the only decisions a setting of one
 * target can reach (`SubjectScope.targetId`). Every other kind is decided for the installation, or
 * for a cluster or a node by its tier.
 *
 * Listed one by one on purpose: a kind that is missing here refuses a setting that would work, which
 * a person notices; one too many would accept a setting that changes nothing.
 */
const TARGET_KINDS = [
  'query.run',
  'query.explain',
  'connections.cancel',
  'connections.terminate',
  'drift.accept',
  'ledger.reconcile',
  'migration.apply',
  'migration.baseline',
  'migration.give_up',
  'migration.import.replay',
  'migration.resume',
  'migration.rollback',
  'migration.verify',
  // Only a recovery that names a registered target.
  'restore.execute',
  // Only a registration that was interrupted and goes on: its target exists.
  'target.register',
] as const

/** Whether a setting of one target can change what this rule decides. */
export function takesTargetSettings(rule: Pick<Rule, 'appliesTo'>): boolean {
  return TARGET_KINDS.some((kind) => rule.appliesTo.some((pattern) => applies(pattern, kind)))
}
