import { NODE_PROTOCOL_LIMITS, type TargetHealthView } from '@exponetdb/contracts'
import { databaseNowMs, type Queryable, type Row } from '@exponetdb/control-store'

/**
 * Node reads ([control-plane.md §7](../../../exponetdb-docs/07-node-agent/control-plane.md#7-interfaces)):
 * the node's lifecycle state from the Control Store, and what its agent last
 * reported, with that report's source and time. An active node without a
 * heartbeat for four intervals reads `offline` (inferred, never assumed live).
 */

/** Four missed heartbeats. */
export const OFFLINE_AFTER_MS = 4 * NODE_PROTOCOL_LIMITS.heartbeatIntervalSeconds * 1000

const COLUMNS = `node_id, server_id, state, agent_version, protocol_major, capabilities, heartbeat,
  clusters, last_heartbeat_at, certificate_expires_at, state_changed_at,
  (SELECT d.last_seen_at FROM node_identity.duplicates d
    WHERE d.node_id = nodes.nodes.node_id AND nodes.nodes.state IN ('active', 'degraded')) AS duplicate_seen_at`

export interface NodeRead {
  readonly id: string
  readonly serverId: string
  readonly state: string
  readonly agentVersion: string | null
  readonly protocolMajor: number | null
  readonly lastHeartbeatAt: string | null
  readonly clockSkewMs: number | null
  readonly capabilities: { name: string; major: number }[]
  /** Only for a served node whose identity was seen twice (enrollment.md §6). */
  readonly duplicateIdentitySeenAt?: string
}

export interface NodeStatusRead extends NodeRead {
  readonly clusters: {
    clusterId: string | null
    localName: string
    running: boolean
    pendingRestart: boolean
    serverCertificateExpiresAt: string | null
  }[]
  readonly host: { loadAverage1m: number; memoryUsedBytes: number; diskUsedPercent: number } | null
  readonly nodeCertificateExpiresAt: string | null
  readonly source: 'agent_reported' | 'inferred'
  readonly observedAt: string
}

const STATES: Readonly<Record<string, string>> = {
  pending_binding: 'pending_enrollment',
  active: 'active',
  degraded: 'degraded',
  binding_failed: 'binding_failed',
  revoked: 'revoked',
  decommissioned: 'decommissioned',
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {}
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

function stateOf(row: Row, nowMs: number): string {
  const state = row.text('state')
  const beat = row.dateOrNull('last_heartbeat_at')
  if (
    (state === 'active' || state === 'degraded') &&
    (beat === null || nowMs - beat.getTime() > OFFLINE_AFTER_MS)
  ) {
    return 'offline'
  }
  return STATES[state] ?? 'unknown'
}

function nodeRead(row: Row, nowMs: number): NodeRead {
  const heartbeat = record(row.json('heartbeat'))
  const capabilities = Array.isArray(row.json('capabilities'))
    ? (row.json('capabilities') as unknown[])
    : []
  const duplicate = row.dateOrNull('duplicate_seen_at')
  return {
    id: row.text('node_id'),
    serverId: row.text('server_id'),
    state: stateOf(row, nowMs),
    agentVersion: row.textOrNull('agent_version'),
    protocolMajor: row.intOrNull('protocol_major'),
    lastHeartbeatAt: row.dateOrNull('last_heartbeat_at')?.toISOString() ?? null,
    clockSkewMs: num(heartbeat['clockSkewMs']),
    capabilities: capabilities.flatMap((c) => {
      const r = record(c)
      const name = str(r['name'])
      const major = num(r['major'])
      return name === null || major === null ? [] : [{ name, major }]
    }),
    ...(duplicate === null ? {} : { duplicateIdentitySeenAt: duplicate.toISOString() }),
  }
}

/** The cluster entries of a JSON array column (a hello's `clusters`, a heartbeat's), by local name. */
function entriesOf(value: unknown): Map<string, Readonly<Record<string, unknown>>> {
  const entries = new Map<string, Readonly<Record<string, unknown>>>()
  for (const c of Array.isArray(value) ? value : []) {
    const r = record(c)
    const localName = str(r['localName'])
    if (localName !== null) entries.set(localName, r)
  }
  return entries
}

/**
 * The clusters a node serves. The agent lists them in its hello (what runs, with the PostgreSQL
 * system identifier) and its heartbeat refines the state of each one it reports (service state,
 * pending restart, server certificate). The heartbeat alone was read before and the agent sends
 * none, so the view was always empty (TC-016). A cluster the node reports without a heartbeat
 * entry keeps the hello's running state; whether a restart is pending is then not reported and
 * reads `false` (the REST shape has no unknown), the certificate expiry reads `null`.
 */
function clustersOf(
  row: Row,
  registryIds: ReadonlyMap<string, string>,
): NodeStatusRead['clusters'] {
  const hello = entriesOf(row.json('clusters'))
  const beat = entriesOf(record(row.json('heartbeat'))['clusters'])
  return [...new Set([...hello.keys(), ...beat.keys()])].map((localName) => {
    const known = hello.get(localName)
    const reported = beat.get(localName)
    const systemIdentifier = str(known?.['systemIdentifier'])
    return {
      clusterId: systemIdentifier === null ? null : (registryIds.get(systemIdentifier) ?? null),
      localName,
      running:
        reported === undefined
          ? known?.['running'] === true
          : reported['serviceState'] === 'running',
      pendingRestart: reported?.['pendingRestart'] === true,
      serverCertificateExpiresAt: str(reported?.['serverCertificateExpiresAt']),
    }
  })
}

function statusRead(
  row: Row,
  nowMs: number,
  registryIds: ReadonlyMap<string, string>,
): NodeStatusRead {
  const heartbeat = record(row.json('heartbeat'))
  const beat = row.dateOrNull('last_heartbeat_at')
  const host = record(heartbeat['host'])
  const mounts = Array.isArray(host['mounts']) ? host['mounts'] : []
  const disk = mounts.reduce<number>((max, m) => {
    const r = record(m)
    const used = num(r['usedBytes'])
    const total = num(r['totalBytes'])
    return used !== null && total !== null && total > 0 ? Math.max(max, (100 * used) / total) : max
  }, 0)
  return {
    ...nodeRead(row, nowMs),
    clusters: clustersOf(row, registryIds),
    host:
      beat === null
        ? null
        : {
            loadAverage1m: num(host['load1']) ?? 0,
            memoryUsedBytes: num(host['memoryUsedBytes']) ?? 0,
            diskUsedPercent: Math.min(100, Math.round(disk * 10) / 10),
          },
    nodeCertificateExpiresAt: row.dateOrNull('certificate_expires_at')?.toISOString() ?? null,
    source: beat === null ? 'inferred' : 'agent_reported',
    observedAt: (beat ?? row.date('state_changed_at')).toISOString(),
  }
}

export interface NodePage {
  readonly items: readonly NodeRead[]
  readonly last: string | null
  readonly more: boolean
}

/** Nodes after `after` (keyset by id), at most `limit`. */
export async function listNodes(
  q: Queryable,
  request: { readonly after: string | null; readonly limit: number },
): Promise<NodePage> {
  const limit = Math.min(Math.max(1, Math.trunc(request.limit)), 1000)
  const { rows } = await q.query(
    'nodes.read.list',
    `SELECT ${COLUMNS} FROM nodes.nodes WHERE ($1::text IS NULL OR node_id > $1) ORDER BY node_id LIMIT $2`,
    [request.after, limit + 1],
  )
  // Offline is judged in database time: the heartbeat is written by the database's clock.
  const nowMs = await databaseNowMs(q)
  const items = rows.slice(0, limit).map((r) => nodeRead(r, nowMs))
  return { items, last: items[items.length - 1]?.id ?? null, more: rows.length > limit }
}

export async function getNode(q: Queryable, nodeId: string): Promise<NodeStatusRead | undefined> {
  const { rows } = await q.query(
    'nodes.read.get',
    `SELECT ${COLUMNS} FROM nodes.nodes WHERE node_id = $1`,
    [nodeId],
  )
  const row = rows[0]
  if (row === undefined) return undefined
  // The live registry cluster of each system identifier the node reported.
  const identifiers = [...entriesOf(row.json('clusters')).values()].flatMap((c) => {
    const id = str(c['systemIdentifier'])
    return id === null ? [] : [id]
  })
  const registry = await q.query(
    'nodes.read.registry_clusters',
    `SELECT cluster_id, system_identifier FROM registry.clusters
      WHERE system_identifier = ANY($1::text[]) AND state <> 'retired'`,
    [identifiers],
  )
  return statusRead(
    row,
    await databaseNowMs(q),
    new Map(registry.rows.map((r) => [r.text('system_identifier'), r.text('cluster_id')])),
  )
}

type NodeHealthState = NonNullable<TargetHealthView['node']>['state']

export interface NodeHealthRead {
  readonly nodeId: string
  readonly state: NodeHealthState
  readonly source: 'agent_reported' | 'inferred'
  readonly observedAt: string
}

/**
 * The state of the agent on a server: its live node, else the one that changed last (a revoked
 * node says so). A state the agent reported carries its last heartbeat; `offline` is inferred
 * from that heartbeat's age, and a state without a heartbeat is the registry's.
 */
export async function nodeHealthOfServer(
  q: Queryable,
  serverId: string,
): Promise<NodeHealthRead | undefined> {
  const { rows } = await q.query(
    'nodes.read.health_of_server',
    `SELECT node_id, state, last_heartbeat_at, state_changed_at FROM nodes.nodes
      WHERE server_id = $1
      ORDER BY (state IN ('active', 'degraded')) DESC, (state = 'pending_binding') DESC,
               state_changed_at DESC, node_id DESC LIMIT 1`,
    [serverId],
  )
  const row = rows[0]
  if (row === undefined) return undefined
  const state = stateOf(row, await databaseNowMs(q)) as NodeHealthState
  const reported = state === 'active' || state === 'degraded'
  const beat = reported || state === 'offline' ? row.dateOrNull('last_heartbeat_at') : null
  return {
    nodeId: row.text('node_id'),
    state,
    source: reported ? 'agent_reported' : 'inferred',
    observedAt: (beat ?? row.date('state_changed_at')).toISOString(),
  }
}
