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
  'target.identity.stamp': 'kind.target.identity.stamp',
  'ledger.initialize': 'kind.ledger.initialize',
  'migration.import.replay': 'kind.migration.import.replay',
  'migration.rebaseline': 'kind.migration.rebaseline',
  'migration.give_up': 'kind.migration.give_up',
  'migration.revisions.purge': 'kind.migration.revisions.purge',
  'restore.execute': 'kind.restore.execute',
  'restore.discard': 'kind.restore.discard',
  'node.agent.update': 'kind.node.agent.update',
  'node.config.update': 'kind.node.config.update',
  'packages.apply_update': 'kind.packages.apply_update',
  'access.policy_settings.update': 'kind.access.policy_settings.update',
  'access.identity.enable': 'kind.access.identity.enable',
  'access.identity.erase': 'kind.access.identity.erase',
  'notify.channel.create': 'kind.notify.channel.create',
  'notify.channel.change': 'kind.notify.channel.change',
  'registry.product.create': 'kind.registry.product.create',
  'registry.project.create': 'kind.registry.project.create',
  'registry.project.update': 'kind.registry.project.update',
  'registry.environment.create': 'kind.registry.environment.create',
  'registry.environment.update': 'kind.registry.environment.update',
  'registry.execution_role_binding.set': 'kind.registry.execution_role_binding.set',
  'registry.execution_role_exception.declare': 'kind.registry.execution_role_exception.declare',
  'registry.execution_role_exception.revoke': 'kind.registry.execution_role_exception.revoke',
  'registry.server.create': 'kind.registry.server.create',
  'registry.server.retire': 'kind.registry.server.retire',
  'registry.cluster.register': 'kind.registry.cluster.register',
  'registry.cluster.confirm': 'kind.registry.cluster.confirm',
  'registry.cluster.retire': 'kind.registry.cluster.retire',
  'registry.cluster.declare_tier': 'kind.registry.cluster.declare_tier',
  'registry.cluster.declare_memory_limit': 'kind.registry.cluster.declare_memory_limit',
  'registry.cluster.adopt_agent': 'kind.registry.cluster.adopt_agent',
  'registry.endpoint.add': 'kind.registry.endpoint.add',
  'registry.endpoint.retire': 'kind.registry.endpoint.retire',
  'registry.database.register': 'kind.registry.database.register',
  'registry.database.retire': 'kind.registry.database.retire',
  'backup.repository.ownership': 'kind.backup.repository.ownership',
  'backup.repository.retire': 'kind.backup.repository.retire',
  'backup.repository.attest_offline_key': 'kind.backup.repository.attest_offline_key',
  'backup.repository.record_check': 'kind.backup.repository.record_check',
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

/** The kinds that have words of their own, by those words: the choices of a filter. */
export function knownKinds(): readonly { readonly kind: string; readonly words: string }[] {
  return Object.entries(KINDS)
    .map(([kind, key]) => ({ kind, words: t(key) }))
    .sort((a, b) => a.words.localeCompare(b.words, 'en'))
}

/** The words of a kind that has its own, else nothing. */
export function ownKindWords(kind: string): string | undefined {
  const own = Object.hasOwn(KINDS, kind) ? KINDS[kind] : undefined
  return own === undefined ? undefined : t(own)
}

/** A kind of change in words; one the page does not know is shown as the server named it. */
export function kindWords(kind: string): string {
  const own = ownKindWords(kind)
  if (own !== undefined) return own
  const first = kind.split('.')[0] ?? ''
  const family = Object.hasOwn(FAMILIES, first) ? FAMILIES[first] : undefined
  return family === undefined ? (inlineName(kind, 80) ?? '') : t(family)
}
