import { computeProtection, protectionFacts } from '@exponetdb/backups'
import { ControlStoreError } from '@exponetdb/control-store'
import type { HealthCompanions } from '@exponetdb/diagnostics'
import { nodeHealthOfServer } from '@exponetdb/nodes'
import { brand, getCluster, type TargetRecord } from '@exponetdb/registry'
import type { CallerLike, RegistryHost } from './registry.ts'

/**
 * The node and the backup protection beside a target's health (health.md §9), from what the
 * Control Store holds: no read of the database. Each part needs its own permission, asked as the
 * node's and the backups' own reads ask it. A part that is not there says why (`missing`), so that
 * silence never reads as "all right"; what the caller may not read is `not_permitted`, whether or
 * not it exists. A part the Control Store fails to answer (`read_failed`) does not take the health
 * of the database with it: that sample was read, and it is what a person needs in an incident.
 */

type Host = Pick<RegistryHost, 'store' | 'clock' | 'allowed'>
type Placement = NonNullable<TargetRecord['placement']>
type Missing = NonNullable<HealthCompanions['missing']>

export async function healthCompanions(
  host: Host,
  caller: CallerLike,
  placement: Placement | null,
): Promise<HealthCompanions> {
  if (placement === null) {
    return { node: null, backups: null, missing: { node: 'not_placed', backups: 'not_placed' } }
  }
  const [node, backups] = await Promise.all([
    nodePart(host, caller, placement).catch((error: unknown) => failedRead(error)),
    backupPart(host, caller, placement.clusterId).catch((error: unknown) => ({
      value: null,
      why: failedRead(error),
    })),
  ])
  const missing: Missing = {
    ...(typeof node === 'string' ? { node } : {}),
    ...(backups.why === undefined ? {} : { backups: backups.why }),
  }
  return {
    node: typeof node === 'string' ? null : node,
    backups: backups.value,
    ...(Object.keys(missing).length === 0 ? {} : { missing }),
  }
}

/** Only a store that did not answer is a missing part; anything else is a defect and stays an error. */
function failedRead(error: unknown): 'read_failed' {
  if (error instanceof ControlStoreError) return 'read_failed'
  throw error
}

async function nodePart(
  host: Host,
  caller: CallerLike,
  placement: Placement,
): Promise<NonNullable<HealthCompanions['node']> | NonNullable<Missing['node']>> {
  if (placement.managementMode === 'external') return 'external'
  const serverId = (await getCluster(host.store, placement.clusterId))?.serverId ?? null
  if (serverId === null) return 'no_node'
  if (!(await host.allowed(host.store, 'node.get', caller, { kind: 'server', serverId }))) {
    return 'not_permitted'
  }
  const node = await nodeHealthOfServer(host.store, serverId)
  if (node === undefined) return 'no_node'
  return { ...node, nodeId: brand('nod', node.nodeId) }
}

async function backupPart(
  host: Host,
  caller: CallerLike,
  clusterId: string,
): Promise<{ readonly value: HealthCompanions['backups']; readonly why?: Missing['backups'] }> {
  if (!(await host.allowed(host.store, 'backup.list', caller, { kind: 'cluster', clusterId }))) {
    return { value: null, why: 'not_permitted' }
  }
  const nowMs = host.clock.nowMs()
  const { state, reasons } = computeProtection(await protectionFacts(host.store, clusterId, nowMs))
  return {
    value: { state, source: 'inferred', observedAt: new Date(nowMs).toISOString() },
    // Without a repository the state is unknown as well: only this tells "none set up" from it.
    ...(reasons.includes('no_repository') ? { why: 'no_repository' as const } : {}),
  }
}
