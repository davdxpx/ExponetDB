import type { Node, NodeStatus } from '@exponetdb/sdk/operations'
import { type Readable, readableValue } from '@exponetdb/ui-patterns'
import type { MessageKey } from '../../lib/i18n/i18n.ts'
import type { Level } from '../fleet/verdict.ts'
import {
  expiryState,
  NODE_CERT_WARNING_HOURS,
  nodeIsTerminal,
  skewBeyondTolerance,
} from './model.ts'

/**
 * "Is this server all right?" from what its node agent reports. Pure functions, no DOM. Good only
 * when the agent was read now, is active, and every value the answer speaks of was reported and is
 * fine (C-28); a server without an agent is unknown, never good.
 */

/** Fill of a filesystem in percent: the condition `disk_high` of health.md §3. */
export const DISK_WARNING_PERCENT = 80
export const DISK_CRITICAL_PERCENT = 90

/**
 * The host values of a report, each absent when it was not reported. The node read has no word for
 * "not reported" inside `host`: it answers 0. No running Linux host uses 0 bytes of memory, and a
 * mounted filesystem that holds PostgreSQL is not empty, so a zero there is a missing value; the
 * load may well be 0 and counts as missing only when the memory is.
 */
export interface HostValues {
  readonly load: number | undefined
  readonly memoryBytes: number | undefined
  readonly diskPercent: number | undefined
}

export function hostValues(host: NodeStatus['host']): HostValues {
  if (host === null) return { load: undefined, memoryBytes: undefined, diskPercent: undefined }
  const memoryBytes = host.memoryUsedBytes > 0 ? host.memoryUsedBytes : undefined
  return {
    load: memoryBytes === undefined ? undefined : host.loadAverage1m,
    memoryBytes,
    diskPercent: host.diskUsedPercent > 0 ? host.diskUsedPercent : undefined,
  }
}

export function diskLevel(percent: number): Level {
  if (percent >= DISK_CRITICAL_PERCENT) return 'problem'
  return percent >= DISK_WARNING_PERCENT ? 'attention' : 'ok'
}

/** The node that answers for a server, as the server itself picks it: the live one, else the one being bound. */
export function nodeOfServer<T extends Pick<Node, 'serverId' | 'state'>>(
  nodes: readonly T[],
  serverId: string,
): T | undefined {
  const own = nodes.filter((node) => node.serverId === serverId && !nodeIsTerminal(node.state))
  return own.find((node) => node.state !== 'pending_enrollment') ?? own[0]
}

export interface ServerAnswer {
  readonly level: Level
  readonly text: MessageKey
  /** Everything found that is not fine, the worst first; the sentence speaks of the first. */
  readonly causes: readonly Cause[]
}

export interface Cause {
  readonly level: 'problem' | 'attention'
  readonly text: MessageKey
}

function causesOf(node: NodeStatus, nowMs: number): Cause[] {
  const causes: Cause[] = []
  const disk = hostValues(node.host).diskPercent
  if (disk !== undefined) {
    const level = diskLevel(disk)
    if (level === 'problem') causes.push({ level, text: 'infra.server.cause.diskCritical' })
    if (level === 'attention') causes.push({ level, text: 'infra.server.cause.diskHigh' })
  }
  // The agent tells whether a cluster runs when it connects, not with every report, and it also
  // lists clusters nobody registered: a hint to look, not a verdict.
  if (node.clusters.some((cluster) => cluster.clusterId !== null && !cluster.running)) {
    causes.push({ level: 'attention', text: 'infra.server.cause.clusterStopped' })
  }
  if (node.state === 'degraded') {
    causes.push({ level: 'attention', text: 'infra.server.cause.degraded' })
  }
  if (skewBeyondTolerance(node.clockSkewMs)) {
    causes.push({ level: 'attention', text: 'infra.server.cause.clock' })
  }
  if (node.nodeCertificateExpiresAt !== null) {
    const state = expiryState(
      node.nodeCertificateExpiresAt,
      nowMs,
      NODE_CERT_WARNING_HOURS * 3_600_000,
    )
    if (state === 'expired' || state === 'soon') {
      causes.push({ level: 'attention', text: 'infra.server.cause.certificate' })
    }
  }
  return causes.sort((a, b) => Number(b.level === 'problem') - Number(a.level === 'problem'))
}

const unknown = (text: MessageKey): ServerAnswer => ({ level: 'unknown', text, causes: [] })
const LOADING: ServerAnswer = { level: 'loading', text: 'infra.server.answer.loading', causes: [] }

/**
 * The answer from two reads: the list that names the server's node (`GET /nodes`) and that node's
 * status (`GET /nodes/{id}`). `node` is only looked at once the list named one.
 */
export function serverAnswer(
  nodes: Readable<{ readonly items: readonly Node[] }>,
  node: Readable<NodeStatus>,
  serverId: string,
  nowMs: number,
): ServerAnswer {
  const listed = readableValue(nodes)
  if (listed === undefined) {
    return nodes.state === 'loading' ? LOADING : unknown('infra.server.answer.failed')
  }
  const own = nodeOfServer(listed.items, serverId)
  if (own === undefined) {
    // Only a complete list read now can say that there is no agent.
    return unknown(
      nodes.state === 'ready' ? 'infra.server.answer.noAgent' : 'infra.server.answer.failed',
    )
  }
  switch (node.state) {
    case 'loading':
      return LOADING
    case 'failed':
      return unknown('infra.server.answer.failed')
    default:
      return answerOfNode(node.value, node.state === 'ready', nowMs)
  }
}

function answerOfNode(node: NodeStatus, fresh: boolean, nowMs: number): ServerAnswer {
  // An agent that went silent: what it said last is no statement about the server now. The read
  // is old by its own time then, so this comes before the age.
  if (node.state === 'offline') {
    return { level: 'problem', text: 'infra.server.answer.offline', causes: [] }
  }
  if (node.state === 'pending_enrollment') return unknown('infra.server.answer.pending')
  if (node.state !== 'active' && node.state !== 'degraded') {
    return unknown('infra.server.answer.unknown')
  }
  if (!fresh) return unknown('infra.server.answer.stale')
  const causes = causesOf(node, nowMs)
  const worst = causes[0]
  if (worst !== undefined) {
    return {
      level: worst.level,
      text:
        worst.level === 'problem' ? 'infra.server.answer.problem' : 'infra.server.answer.attention',
      causes,
    }
  }
  return hostValues(node.host).diskPercent === undefined
    ? unknown('infra.server.answer.noDisk')
    : { level: 'ok', text: 'infra.server.answer.ok', causes: [] }
}
