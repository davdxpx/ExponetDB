import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { inlineName } from '../consent/inline-name.ts'

/** What a kind of change is called in a list. */
const KINDS: Readonly<Record<string, MessageKey>> = {
  'migration.apply': 'kind.migration.apply',
  'migration.rollback': 'kind.migration.rollback',
  'migration.resume': 'kind.migration.resume',
  'migration.verify': 'kind.migration.verify',
  'migration.baseline': 'kind.migration.baseline',
  'ledger.reconcile': 'kind.ledger.reconcile',
  'drift.accept': 'kind.drift.accept',
  'operation.force_release': 'kind.operation.force_release',
  'connections.cancel': 'kind.connections.cancel',
  'connections.terminate': 'kind.connections.terminate',
  'postgres.restart': 'kind.postgres.restart',
  'postgres.reload': 'kind.postgres.reload',
  'postgres.config.apply': 'kind.postgres.config.apply',
  'postgres.roles.apply': 'kind.postgres.roles.apply',
  'postgres.roles.verifier.set': 'kind.postgres.roles.verifier.set',
  'postgres.extensions.apply': 'kind.postgres.extensions.apply',
  'postgres.hba.apply': 'kind.postgres.hba.apply',
  'postgres.tls.rotate': 'kind.postgres.tls.rotate',
  'credential.rotate': 'kind.credential.rotate',
  'target.register': 'kind.target.register',
  'target.suspend': 'kind.target.suspend',
  'target.resume': 'kind.target.resume',
  'target.decommission': 'kind.target.decommission',
  'node.enroll': 'kind.node.enroll',
  'node.revoke': 'kind.node.revoke',
  'node.decommission': 'kind.node.decommission',
  'node.inspect': 'kind.node.inspect',
  'backup.run': 'kind.backup.run',
  'backup.catalog.refresh': 'kind.backup.catalog.refresh',
  'backup.verify': 'kind.backup.verify',
  'backup.policy.set': 'kind.backup.policy.set',
  'backup.repository.adopt': 'kind.backup.repository.adopt',
  'restore.drill': 'kind.restore.drill',
  'access.role_binding.create': 'kind.access.role_binding.create',
  'access.role_binding.delete': 'kind.access.role_binding.delete',
}

/** Kinds without words of their own, by what they are about. */
const FAMILIES: Readonly<Record<string, MessageKey>> = {
  registry: 'kind.family.registry',
  access: 'kind.family.access',
  backup: 'kind.family.backup',
  restore: 'kind.family.restore',
  node: 'kind.family.node',
  policy: 'kind.family.policy',
}

/** A kind of change in words; one the page does not know is shown as the server named it. */
export function kindWords(kind: string): string {
  const own = Object.hasOwn(KINDS, kind) ? KINDS[kind] : undefined
  if (own !== undefined) return t(own)
  const first = kind.split('.')[0] ?? ''
  const family = Object.hasOwn(FAMILIES, first) ? FAMILIES[first] : undefined
  return family === undefined ? (inlineName(kind, 80) ?? '') : t(family)
}
