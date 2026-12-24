import { describe, expect, it } from 'vitest'
import {
  ACCESS_RULES,
  BACKUP_RULES,
  BREAKGLASS_RULES,
  CONNECTION_RULES,
  DATA_RULES,
  MIGRATION_RULES,
  NODE_RULES,
  REGISTRY_RULES,
  type Rule,
  takesTargetSettings,
} from '../src/index.ts'

/** Every rule with a parameter, by hand: a new one must say here whether a target can set it. */
const PER_TARGET = [
  'connections.prod-terminate-approval',
  'data.read',
  'drift.accept-prod',
  'migration.agent-procedural',
  'migration.agent-production',
  'migration.baseline-production',
  'migration.compatibility',
  'migration.fingerprint-lineage',
  'migration.give-up-production',
  'migration.ledger-reconcile-production',
  'migration.lock-risk',
  'migration.nontransactional',
  'migration.rollback-production',
  'migration.verify-consumer-code',
  'migration.verify-supersedes-production',
  'restore.recovery-approval',
  'target.register-prod-approval',
]
const INSTALLATION_ONLY = [
  'access.erase-approval',
  'approval.batch-limits',
  'approval.self-approval',
  'authorization.window-limits',
  'backup.change-prod-approval',
  'backup.run-agent-prod-approval',
  'breakglass.notification-minimum',
  'breakglass.one-active',
  'breakglass.rate',
  'breakglass.review-backlog',
  'breakglass.scope',
  'node.lifecycle-reauth',
  'node.prod-apply-approval',
  'registry.cluster-adopt-agent-approval',
  'registry.cluster-member-approval',
  'registry.execution-role-exception-production',
  'restore.recovery-discard-approval',
]

describe('settings of one target', () => {
  const rules: Rule[] = [
    ...ACCESS_RULES,
    ...BACKUP_RULES,
    ...BREAKGLASS_RULES,
    ...CONNECTION_RULES,
    ...DATA_RULES,
    ...MIGRATION_RULES,
    ...NODE_RULES,
    ...REGISTRY_RULES,
  ].filter((r) => Object.keys(r.defaults).length > 0)
  const named = (takes: boolean) =>
    rules
      .filter((r) => takesTargetSettings(r) === takes)
      .map((r) => r.id)
      .sort()

  it('reach the rules that are decided with a target, and no other', () => {
    expect(named(true)).toEqual(PER_TARGET)
    expect(named(false)).toEqual(INSTALLATION_ONLY)
  })

  it('reach a rule for a whole domain that holds such a kind', () => {
    expect(takesTargetSettings({ appliesTo: ['migration.*'] })).toBe(true)
    expect(takesTargetSettings({ appliesTo: ['access.*'] })).toBe(false)
  })
})
