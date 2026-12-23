import { NODE_PROTOCOL_LIMITS } from '@exponetdb/contracts'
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
  clusters, last_heartbeat_at, certificate_expires_at, state_changed_at`

export interface NodeRead {
  readonly id: string
  readonly serverId: string
  readonly state: string
  readonly agentVersion: string | null
  readonly protocolMajor: number | null
  readonly lastHeartbeatAt: string | null
  readonly clockSkewMs: number | null
  readonly capabilities: { name: string; major: number }[]
}

export interface NodeStatusRead extends NodeRead {
  readonly clusters: {
    clusterId: string | null
    localName: string
    running: boolean
    serviceState: 'running' | 'stopped' | 'not_known'
    pendingRestart: boolean
    restart: 'pending' | 'none' | 'not_known'
    serverCertificateExpiresAt: string | null
  }[]
  readonly host: {
    loadAverage1m: number
    memoryUsedBytes: number
    diskUsedPercent: number
    diskInodesUsedPercent?: number
    notReported: ('load' | 'memory' | 'disk' | 'inodes')[]
  } | null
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

/** What a heartbeat's `serviceState` says; every other word (starting, stopping, unknown) does not say it. */
const SERVICE_STATES: ReadonlyMap<string | null, 'running' | 'stopped'> = new Map([
  ['running', 'running'],
  ['stopped', 'stopped'],
  ['failed', 'stopped'],
])

/** States in which the gateway takes a node's heartbeats: in any other one the last is history. */
const HEARD = new Set(['pending_binding', 'active', 'degraded'])

/**
 * The clusters a node serves (TC-016): those its hello lists (with the PostgreSQL system
 * identifier) and those its heartbeat lists. What the hello says about running is as old as the
 * session, so `serviceState` and `restart` come from the last heartbeat alone, while it is recent
 * (`current`), and are `not_known` otherwise: agents up to 0.9.0 list no cluster there. An agent
 * sends zeros for what it could not read; the WAL directory of a server is never empty, so without
 * its size nothing else was read either (protocol.md §3). `running` and `pendingRestart` stay as
 * released clients know them.
 */
function clustersOf(
  row: Row,
  registryIds: ReadonlyMap<string, string>,
  current: boolean,
): NodeStatusRead['clusters'] {
  const hello = entriesOf(row.json('clusters'))
  const beat = entriesOf(record(row.json('heartbeat'))['clusters'])
  return [...new Set([...hello.keys(), ...beat.keys()])].map((localName) => {
    const known = hello.get(localName)
    const reported = beat.get(localName)
    const systemIdentifier = str(known?.['systemIdentifier'])
    const read = (num(reported?.['walDirectoryBytes']) ?? 0) > 0
    return {
      clusterId: systemIdentifier === null ? null : (registryIds.get(systemIdentifier) ?? null),
      localName,
      running:
        reported === undefined
          ? known?.['running'] === true
          : reported['serviceState'] === 'running',
      serviceState:
        (current ? SERVICE_STATES.get(str(reported?.['serviceState'])) : undefined) ?? 'not_known',
      pendingRestart: reported?.['pendingRestart'] === true,
      restart:
        !current || !read
          ? 'not_known'
          : reported?.['pendingRestart'] === true
            ? 'pending'
            : 'none',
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
  const fullest = (percentOf: (mount: Readonly<Record<string, unknown>>) => number | null) => {
    const reported = mounts.map((m) => percentOf(record(m))).filter((p) => p !== null)
    return reported.length === 0
      ? null
      : Math.min(100, Math.floor(Math.max(0, ...reported) * 10) / 10)
  }
  // The agent sends 0 for what it could not read. No host uses no memory, and a filesystem that
  // counts no inodes reports 0 of them used; a load of 0 is real.
  const load = num(host['load1'])
  const memory = num(host['memoryUsedBytes']) || null
  const disk = fullest((m) => {
    const used = num(m['usedBytes'])
    const total = num(m['totalBytes'])
    return used !== null && total !== null && total > 0 ? (100 * used) / total : null
  })
  const inodes = fullest((m) => num(m['inodesUsedPercent']) || null)
  const current =
    HEARD.has(row.text('state')) && beat !== null && nowMs - beat.getTime() <= OFFLINE_AFTER_MS
  return {
    ...nodeRead(row, nowMs),
    clusters: clustersOf(row, registryIds, current),
    host:
      beat === null
        ? null
        : {
            loadAverage1m: load ?? 0,
            memoryUsedBytes: memory ?? 0,
            diskUsedPercent: disk ?? 0,
            ...(inodes === null ? {} : { diskInodesUsedPercent: inodes }),
            notReported: [
              ...(load === null ? (['load'] as const) : []),
              ...(memory === null ? (['memory'] as const) : []),
              ...(disk === null ? (['disk'] as const) : []),
              ...(inodes === null ? (['inodes'] as const) : []),
            ],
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
