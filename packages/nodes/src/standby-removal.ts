import { appendAuditEvent } from '@exponetdb/audit'
import {
  NODE_CAPABILITIES,
  type NodeCapabilityKey,
  type StandbyCheckResult,
  StandbyCheckResultSchema,
  type StandbySourceCheckResult,
  StandbySourceCheckResultSchema,
  type StandbyUpstream,
} from '@exponetdb/contracts'
import { ControlStoreError, type Queryable, type Tx } from '@exponetdb/control-store'
import { isId, isJsonObject, type JsonObject } from '@exponetdb/kernel'
import {
  type ChangedBinding,
  createPlan,
  type ExecutionContext,
  type ExecutionOutcome,
  leaseHeld,
  type NotApplied,
  type OperationKind,
  type PlanRecord,
  type ReconcileOutcome,
  type VerificationResult,
  WORKER_ACTOR,
} from '@exponetdb/operations'
import {
  Body,
  ContentInvalid,
  evaluateRegistryPolicy,
  operationActor,
  type RegistryActor,
  type RegistryPolicyContext,
  replicationDomain,
  type StandbyStep,
  standbyGone,
  standbyMember,
  standbyStopped,
  takeEpoch,
} from '@exponetdb/registry'
import { nodePolicySubject } from './capability-plans.ts'
import { NodeError } from './errors.ts'
import { argsHashOf } from './jobs.ts'
import {
  clusterArg,
  mapCluster,
  requireCapabilities,
  type ServedNode,
  servedNode,
} from './mapping.ts'
import { latestObservation, OBSERVATION_MAX_AGE_MS } from './observations.ts'
import {
  APPLY_JOB_SECONDS,
  type JobEnd,
  judgedEnd,
  nodeFailureReason,
  outcomeOf,
  READ_JOB_SECONDS,
  type RunnerDeps,
  runJob,
  settleJob,
} from './runner.ts'
import { EPOCH_JUMP_MAX, type StandbyRefusal } from './standby-check.ts'

/**
 * Taking a standby away again, in two plans (ADR-0043 §7). `cluster.standby.stop` stops the
 * server, drops its slot and locks the role; the data stays and the server stays a member.
 * `cluster.standby.erase` deletes the data of a stopped one and ends the membership. A server that
 * is or may be a primary is touched by neither.
 */

type Removal = 'stop' | 'erase'

/** What each plan runs on each of the two servers. */
export const STANDBY_REMOVAL_RUNS = {
  stop: {
    primary: ['standby.source.check@1', 'standby.source.close@1', 'replication.inspect@1'],
    standby: ['standby.check@1', 'standby.stop@1'],
  },
  erase: {
    primary: ['standby.source.check@1'],
    standby: ['standby.check@1', 'standby.erase@1'],
  },
} as const satisfies Record<Removal, Record<string, readonly NodeCapabilityKey[]>>

/** The slot of the standby that is built in this epoch. */
export const standbySlot = (epoch: number) => `exponetdb_standby_${epoch}`
const STANDBY_SLOT = /^exponetdb_standby_[1-9][0-9]*$/

/** A cluster has one standby for now, so every slot of that name is its own. */
function standbySlots(inspected: JsonObject): string[] {
  const slots = Array.isArray(inspected['slots']) ? inspected['slots'] : []
  return slots
    .flatMap((s) => (isJsonObject(s) && typeof s['name'] === 'string' ? [s['name']] : []))
    .filter((name) => STANDBY_SLOT.test(name))
    .sort()
}

/** What both servers said of themselves; `standby` is null when no agent is left on its server. */
export interface RemovalFacts {
  readonly primary: StandbySourceCheckResult
  readonly standby: StandbyCheckResult | null
  /** `replication.inspect@1` of the primary; only a stop needs it. */
  readonly replication: JsonObject | null
}

/** The way out where the data in the place may be needed: nothing is lost by it. */
const BUILD_AGAIN =
  'Building the standby again keeps that data beside the new one until a later erasure.'

const REBUILD_HELPS: ReadonlySet<string> = new Set([
  'epoch_unexpected',
  'other_history',
  'place_open',
  'position_unknown',
  'ahead_of_primary',
  'step_unknown_to_host',
])

const NOT_A_STANDBY: Readonly<
  Record<Exclude<StandbyCheckResult['place'], 'empty' | 'standby'>, string>
> = {
  may_be_primary:
    'The data directory holds a server that is or was a primary. It can have the only copy of a row. Look at it on the host first.',
  other_cluster:
    'The data directory belongs to another cluster. Move it away on the host, or correct which server is the standby.',
  other_files:
    'The data directory holds files that are no standby. Look at them on the host and move them away.',
}

/** `X/Y`, as PostgreSQL writes a position. */
function lsnValue(lsn: string): bigint {
  const [high = '0', low = '0'] = lsn.split('/')
  return (BigInt(`0x${high}`) << 32n) | BigInt(`0x${low}`)
}

/** What the Control Store has on record about the standby. */
export interface RemovalRecord {
  /** The last epoch of the cluster; 0: none. */
  readonly lastEpoch: number
  /** The epoch of the last step that this server's host said it did; 0: none. */
  readonly hostEpoch: number
  /** The epochs of every step this server's host was given, however it ended. */
  readonly stepEpochs: readonly number[]
  /**
   * The last copy that should have taken its place is not proven to be there. The host records the
   * epoch and the timeline before it exchanges the directories, so its record says nothing then
   * about the data in the place: that can still be the standby from before.
   */
  readonly placeOpen: boolean
  readonly memberState: string
}

/** Every reason against stopping or erasing this standby, judged before the plan and before each run. */
export function checkStandbyRemoval(
  how: Removal,
  { primary, standby, replication }: RemovalFacts,
  { lastEpoch, hostEpoch, stepEpochs, placeOpen, memberState }: RemovalRecord,
): readonly StandbyRefusal[] {
  const refusals: StandbyRefusal[] = []
  const refuse = (server: StandbyRefusal['server'], code: string, message: string) =>
    refusals.push({ server, code, message })

  // While nobody is proven to be the primary, the standby can be the only one that has the data.
  if (primary.role !== 'primary') {
    refuse('primary', 'not_primary', 'The server that is registered as the primary is a standby.')
  }
  if (!primary.timelineSettled) {
    refuse(
      'primary',
      'promotion_unfinished',
      'A promotion of the primary was cut short. That has to be settled on its host first.',
    )
  }
  if (how === 'stop') {
    const listed = Array.isArray(replication?.['slots']) ? replication['slots'].length : -1
    if (replication?.['slotsTotal'] !== listed) {
      refuse(
        'primary',
        'slots_not_listed',
        'The primary has more replication slots than its answer names, so nobody can tell which are left.',
      )
    }
  }
  const epochs = [['primary', primary.epoch] as const, ['standby', standby?.epoch ?? null] as const]
  for (const [server, epoch] of epochs) {
    // A stop may go on above what a restored Control Store forgot. An erasure follows a stop that is
    // on record, so a host that is ahead of the records did something nobody here knows of.
    const most = how === 'stop' ? lastEpoch + EPOCH_JUMP_MAX - 1 : lastEpoch
    if ((epoch ?? 0) > most) {
      refuse(
        server,
        'epoch_unexpected',
        `The host recorded epoch ${epoch}, and the last one of this cluster is ${lastEpoch}: a step ran there that is not on record here.`,
      )
    }
  }
  if (standby === null) return refusals

  if (standby.place !== 'empty' && standby.place !== 'standby') {
    refuse('standby', `place_${standby.place}`, NOT_A_STANDBY[standby.place])
  }
  if (standby.lastStep === 'promoted' || standby.lastStep === 'fenced') {
    refuse(
      'standby',
      'last_step_open',
      standby.lastStep === 'promoted'
        ? 'The server took over as the primary in the last step its host recorded, or nobody knows how that ended. It can have the only copy of a row, so its host has to settle that first.'
        : 'The server was the primary until its last recorded step fenced it. It can have rows no other server has. Look at it on its host first.',
    )
  }
  if (how === 'stop' && memberState === 'active' && standby.place === 'empty') {
    refuse(
      'standby',
      'place_empty',
      'A standby was built on this server, and its host finds no data directory of it. The standby can run elsewhere on the host: look for it there first.',
    )
  }
  // An earlier timeline is no proof that the primary has everything either: after the primary was
  // restored to an earlier point, the standby has the rows that were written after it.
  const known = standby.recordedTimeline
  const data = how === 'erase' && standby.place === 'standby' ? standby.data : undefined
  const lies =
    (known ?? 0) > primary.timeline
      ? known
      : data && data.timeline !== primary.timeline
        ? data.timeline
        : null
  if (lies !== null) {
    refuse(
      'standby',
      'other_history',
      `The server was on timeline ${lies}, and the primary is on ${primary.timeline}: the server can have rows the primary does not have.`,
    )
  }
  if (data === null && !standby.running) {
    refuse(
      'standby',
      'position_unknown',
      'The host cannot tell up to where the data of the server goes, so nobody knows whether the primary has all of it.',
    )
  }
  if (how === 'erase' && primary.role === 'primary' && primary.walLsn === null) {
    refuse(
      'primary',
      'position_unknown',
      'The primary did not say how far it has written, so nobody knows whether it has everything of the standby.',
    )
  }
  // On the same timeline only a primary that was put back can be behind a standby.
  if (data && primary.walLsn !== null && lsnValue(data.walLsn) > lsnValue(primary.walLsn)) {
    refuse(
      'standby',
      'ahead_of_primary',
      `The data of the server goes to ${data.walLsn}, and the primary is only at ${primary.walLsn}: the primary was put back to an earlier state, and the server has rows the primary does not have.`,
    )
  }
  // Also a step that no job of ours was: its epoch can be one that a restored Control Store gave twice.
  const unknownStep =
    standby.epoch !== null &&
    standby.epoch >= hostEpoch &&
    standby.epoch <= lastEpoch &&
    !stepEpochs.includes(standby.epoch)
  if (how === 'erase' && standby.place === 'standby' && (placeOpen || unknownStep)) {
    refuse(
      'standby',
      'place_open',
      `The last copy for this standby did not provably take its place, so nobody can tell which data lies there.`,
    )
  }
  if (how === 'erase' && standby.running) {
    refuse(
      'standby',
      'server_running',
      'The server runs. Only a stopped standby is erased. Stop it on its host first.',
    )
  }
  if (how === 'erase' && (standby.epoch ?? 0) < hostEpoch) {
    refuse(
      'standby',
      'step_unknown_to_host',
      `The host recorded ${standby.epoch === null ? 'no epoch' : `epoch ${standby.epoch}`}, and the last step of this standby had epoch ${hostEpoch}: this may be another machine, or an earlier state of it.`,
    )
  }
  // Only where the pre-check of a rebuild lets this server through (standby-check.ts).
  const rebuildable =
    primary.role === 'primary' &&
    primary.timelineSettled &&
    (standby.place === 'empty' || standby.place === 'standby') &&
    (standby.lastStep === 'none' || standby.lastStep === 'standby') &&
    (known ?? 0) <= primary.timeline &&
    Math.max(primary.epoch ?? 0, standby.epoch ?? 0) < lastEpoch + EPOCH_JUMP_MAX
  return refusals.map((r) =>
    rebuildable && REBUILD_HELPS.has(r.code) ? { ...r, message: `${r.message} ${BUILD_AGAIN}` } : r,
  )
}

/** What lies on the standby's host, as the plan names it and as the erasure is judged by. */
const holdings = (standby: StandbyCheckResult): JsonObject => ({
  place: standby.place,
  replacedEpochs: [...standby.replacedEpochs].sort((a, b) => a - b),
  unfinishedCopies: standby.unfinishedCopies.count,
})
const nothingLeft = (standby: StandbyCheckResult) =>
  standby.place === 'empty' &&
  !standby.running &&
  standby.replacedEpochs.length === 0 &&
  standby.unfinishedCopies.count === 0

/** What the person approved: another answer than this one makes the plan stale. */
function hostDigest(how: Removal, { primary, standby, replication }: RemovalFacts): string {
  return argsHashOf({
    timeline: primary.timeline,
    slots: replication === null ? null : standbySlots(replication),
    standby:
      standby === null
        ? null
        : {
            ...holdings(standby),
            // A standby that went down by itself is stopped all the same.
            running: how === 'erase' ? standby.running : null,
            epoch: standby.epoch,
            lastStep: standby.lastStep,
            recordedTimeline: standby.recordedTimeline,
            // A running server goes on, so only the position of a stopped one is bound.
            data: how === 'erase' ? standby.data : null,
          },
  })
}

const conflict = (reason: string, more: JsonObject = {}) =>
  new NodeError('REGISTRY_CONFLICT', { reason, ...more })

/** The live node of the standby's server; null when a person ended its last one (host gone for good). */
async function standbyNode(q: Queryable, serverId: string, nowMs: number) {
  try {
    return await servedNode(q, { serverId }, nowMs)
  } catch (error) {
    // A node that only does not answer now stays NODE_OFFLINE: its server can still run.
    const none =
      error instanceof NodeError &&
      (error.code === 'NODE_REVOKED' || error.details?.['reason'] === 'cluster_unmapped')
    if (none) return null
    throw error
  }
}

/** What the records say now; a plan binds all of it, and the worker reads it again before its first effect. */
async function records(
  q: Queryable,
  how: Removal,
  clusterId: string,
  serverId: string,
  nowMs: number,
) {
  const { mapping, node: primaryNode } = await mapCluster(q, clusterId, nowMs)
  if (serverId === mapping.serverId) throw conflict('member_is_primary')
  const member = await standbyMember(q, clusterId, serverId)
  if (member === undefined) throw conflict('member_not_found')
  if (how === 'erase' ? member.state !== 'stopped' : member.state === 'stopped') {
    throw conflict(how === 'erase' ? 'standby_not_stopped' : 'standby_stopped')
  }
  const { rows } = await q.query(
    'nodes.standby.copies',
    `SELECT COALESCE(bool_or(r.state IN ('starting', 'running', 'unknown')), false) AS open,
            COALESCE(bool_or(r.state = 'succeeded' AND n.server_id = m.server_id AND r.created_at >= m.added_at), false) AS ours
       FROM registry.cluster_members m
       JOIN registry.standby_copies r ON r.cluster_id = m.cluster_id
       JOIN nodes.nodes n ON n.node_id = r.node_id
      WHERE m.cluster_id = $1 AND m.server_id = $2 AND m.removed_at IS NULL`,
    [clusterId, serverId],
  )
  if (rows[0]?.bool('open') === true) throw conflict('standby_copy_open')
  // Somebody else made that standby, with a slot and a role ExponetDB does not know.
  if (member.state === 'active' && rows[0]?.bool('ours') !== true) {
    throw conflict('standby_not_built_here')
  }
  const node = await standbyNode(q, serverId, nowMs)
  // Nobody is left who could erase: the person ends the membership by record (registry.md §4.7).
  if (node === null && how === 'erase') throw new NodeError('NODE_REVOKED')
  requireCapabilities(primaryNode, STANDBY_REMOVAL_RUNS[how].primary)
  if (node !== null) requireCapabilities(node, STANDBY_REMOVAL_RUNS[how].standby)
  return {
    primaryNode,
    node,
    member,
    mapping,
    record: {
      lastEpoch: await lastEpochOf(q, clusterId),
      ...(await hostSteps(q, clusterId, serverId)),
      memberState: member.state,
    } satisfies RemovalRecord,
    bound: {
      primaryServerId: mapping.serverId,
      primaryNodeId: primaryNode.nodeId,
      nodeId: node?.nodeId ?? null,
      localName: mapping.localName,
      systemIdentifier: mapping.systemIdentifier,
      clusterTier: mapping.tier,
      memberAddedBy: member.addedByOperationId,
      memberState: member.state,
      memberEpoch: member.epoch,
      memberStateBy: member.stateOperationId,
    } satisfies JsonObject,
  }
}

/** What the jobs on the server's nodes prove, those of an earlier membership too: jobs are never deleted. */
async function hostSteps(q: Queryable, clusterId: string, serverId: string) {
  const { rows } = await q.query(
    'nodes.standby.host_steps',
    `WITH steps AS (
       SELECT e.epoch, j.job_id, j.node_id, j.operation_id, j.created_at,
              j.capability = 'standby.place@1' AS place, j.capability = 'standby.stop@1' AS stop,
              COALESCE(j.outcome = 'succeeded' AND j.node_signature_valid, false) AS done
         FROM registry.cluster_epochs e
         JOIN nodes.jobs j ON j.operation_id = e.operation_id
         JOIN nodes.nodes n ON n.node_id = j.node_id
        WHERE e.cluster_id = $1 AND n.server_id = $2
          AND j.capability IN ('standby.place@1', 'standby.stop@1', 'standby.erase@1')
     ), placed AS (
       SELECT COALESCE(max(epoch) FILTER (WHERE done), 0) AS last,
              COALESCE(max(epoch) FILTER (WHERE NOT done), 0) AS open FROM steps WHERE place
     )
     SELECT (SELECT COALESCE(max(epoch), 0) FROM steps WHERE done) AS host_epoch,
            (SELECT COALESCE(jsonb_agg(DISTINCT epoch), '[]') FROM steps) AS epochs,
            p.open > p.last OR EXISTS (
              -- Epochs that are skipped were taken by steps a restored Control Store forgot.
              SELECT FROM registry.cluster_epochs e
               WHERE e.cluster_id = $1 AND e.epoch > p.last AND e.epoch > 1
                 AND NOT EXISTS (SELECT FROM registry.cluster_epochs b
                                  WHERE b.cluster_id = $1 AND b.epoch = e.epoch - 1)) OR EXISTS (
              -- A stop writes its own epoch over the one the host had. What it found right before it
              -- stays in the answer to its question, and counts for as long as that copy lies there.
              SELECT FROM steps s
               WHERE s.stop AND s.epoch > p.last AND NOT EXISTS (
                 SELECT FROM (
                   SELECT c.completion -> 'result' AS found FROM nodes.jobs c
                    WHERE c.operation_id = s.operation_id AND c.node_id = s.node_id
                      AND c.capability = 'standby.check@1' AND c.created_at <= s.created_at AND c.job_id <> s.job_id
                      AND c.outcome = 'succeeded' AND c.node_signature_valid
                    ORDER BY c.created_at DESC, c.job_id DESC LIMIT 1) l
                  WHERE (l.found ->> 'epoch')::bigint IN (SELECT k.epoch FROM steps k WHERE k.epoch < s.epoch))) AS place_open
       FROM placed p`,
    [clusterId, serverId],
  )
  const epochs = rows[0]?.json('epochs')
  return {
    hostEpoch: rows[0]?.int('host_epoch') ?? 0,
    stepEpochs: Array.isArray(epochs) ? epochs.filter((e) => typeof e === 'number') : [],
    placeOpen: rows[0]?.bool('place_open') !== false,
  }
}

async function lastEpochOf(q: Queryable, clusterId: string): Promise<number> {
  const { rows } = await q.query(
    'nodes.standby.removal_epoch',
    'SELECT COALESCE(max(epoch), 0) AS epoch FROM registry.cluster_epochs WHERE cluster_id = $1',
    [clusterId],
  )
  return rows[0]?.int('epoch') ?? 0
}

type Asked = 'standby.check@1' | 'standby.source.check@1' | 'replication.inspect@1'

/** The questions of a removal: the plan takes the last answers to exactly these, the worker asks them again. */
function questions(cluster: JsonObject, upstream: JsonObject): Readonly<Record<Asked, JsonObject>> {
  return {
    'standby.check@1': { cluster, upstream },
    // No address: whether the standby may log in is of no interest here.
    'standby.source.check@1': { cluster, standbyAddress: null },
    'replication.inspect@1': { cluster },
  }
}

export interface StandbyRemovalRequest {
  readonly clusterId: string
  readonly serverId: string
  /** The primary as the standby reaches it: its host answers for a connection to it in the same check. */
  readonly upstream: StandbyUpstream
}

export interface StandbyRemovalContext {
  readonly policy: RegistryPolicyContext
}

async function planRemoval(
  tx: Tx,
  context: StandbyRemovalContext,
  actor: RegistryActor,
  how: Removal,
  request: StandbyRemovalRequest,
): Promise<PlanRecord> {
  const { clusterId, serverId } = request
  const now = context.policy.clock.nowMs()
  const { bound, record, primaryNode, node, member, mapping } = await records(
    tx,
    how,
    clusterId,
    serverId,
    now,
  )
  const upstream: JsonObject = {
    ...request.upstream,
    certificateAuthorities: [...request.upstream.certificateAuthorities],
  }
  const asked = questions(clusterArg(mapping), upstream)
  const answer = async (of: ServedNode, capability: Asked) => {
    const observation = await latestObservation(tx, {
      nodeId: of.nodeId,
      clusterId,
      capability,
      argsHash: argsHashOf(asked[capability]),
      withinMs: OBSERVATION_MAX_AGE_MS,
    })
    if (observation === undefined) throw new NodeError('NODE_OBSERVATION_STALE', { capability })
    return observation
  }
  const source = await answer(primaryNode, 'standby.source.check@1')
  const own = node === null ? null : await answer(node, 'standby.check@1')
  const facts: RemovalFacts = {
    primary: StandbySourceCheckResultSchema.parse(source.result),
    standby: own === null ? null : StandbyCheckResultSchema.parse(own.result),
    replication:
      how === 'stop' ? (await answer(primaryNode, 'replication.inspect@1')).result : null,
  }
  const refusals = checkStandbyRemoval(how, facts, record)
  // An answer from before the stop says how far the primary was then, not that it was put back.
  if (
    own !== null &&
    source.observedAt < own.observedAt &&
    refusals.some((r) => r.code === 'ahead_of_primary')
  ) {
    throw new NodeError('NODE_OBSERVATION_STALE', { capability: 'standby.source.check@1' })
  }
  if (refusals.length > 0) {
    throw conflict('standby_removal_refused', { refusals: refusals.map((r) => ({ ...r })) })
  }
  const kind = `cluster.standby.${how}`
  const subject = { clusterId, serverId }
  const content = { ...subject, upstream }
  const policy = await evaluateRegistryPolicy(tx, context.policy, {
    kind,
    actor,
    subject: await nodePolicySubject(tx, subject),
    content,
  })
  // Without a rule the engine allows: a kind nobody wrote one for must not pass unasked.
  if (policy.rules.length === 0) throw new NodeError('INTERNAL')
  return createPlan(
    tx,
    {
      kind,
      kindVersion: 1,
      actionClass: how === 'erase' ? 'critical' : 'high',
      actor: operationActor(actor),
      subject: { ...subject, tier: mapping.tier },
      content,
      expectedState: { ...bound, hostDigest: hostDigest(how, facts) },
      analysis: {
        primaryServerId: mapping.serverId,
        standby: facts.standby === null ? null : holdings(facts.standby),
        ...(how === 'stop'
          ? stopAnalysis(facts, member.epoch)
          : eraseAnalysis(facts.standby?.replacedEpochs ?? [])),
      },
      policy,
    },
    { clock: context.policy.clock },
  )
}

const stopAnalysis = (facts: RemovalFacts, epoch: number | null): JsonObject => ({
  slotsDropped: slotsToClose(facts.replication, epoch),
  data: 'stays on the server, which stays a member of the cluster',
  wayBack:
    'only a rebuild: without its slot the standby cannot go on from where it stopped, so starting it is not enough',
  serverStopped:
    facts.standby === null
      ? 'not proven: no agent is left on this server. If it still runs, it gets no more WAL but answers queries with old data'
      : 'proven by its host',
})

const eraseAnalysis = (replacedEpochs: readonly number[]): JsonObject => ({
  data: 'every directory with data of the cluster on this server is deleted, and the membership ends',
  wayBack: 'none',
  notChecked:
    'whether the primary was put back to an earlier state on the same timeline, for example from a snapshot of its machine, and has written past the position of this standby since. Then this standby can have the only copy of what was written before that',
  replacedDirectories:
    replacedEpochs.length === 0
      ? 'none'
      : 'data directories that were replaced earlier are deleted too, and can hold rows the primary never had',
})

/** The slots that are there; the member's own name when none is, because the same job locks the role. */
function slotsToClose(replication: JsonObject | null, epoch: number | null): string[] {
  const there = replication === null ? [] : standbySlots(replication)
  return there.length > 0 || epoch === null ? there : [standbySlot(epoch)]
}

/** `cluster.standby.stop`: the first of the two plans; everything but the running server stays. */
export function planStandbyStop(
  tx: Tx,
  context: StandbyRemovalContext,
  actor: RegistryActor,
  request: StandbyRemovalRequest,
): Promise<PlanRecord> {
  return planRemoval(tx, context, actor, 'stop', request)
}

/** `cluster.standby.erase`: the second plan, only for a standby that the first one stopped. */
export function planStandbyErase(
  tx: Tx,
  context: StandbyRemovalContext,
  actor: RegistryActor,
  request: StandbyRemovalRequest,
): Promise<PlanRecord> {
  return planRemoval(tx, context, actor, 'erase', request)
}

// ----- the worker's side -----

/** What both hosts said may not be old when the data goes: a host that does not take the job at once gets none. */
const WINDOW_SECONDS: Partial<Record<NodeCapabilityKey, number>> = { 'standby.erase@1': 60 }

type Answer<T> = { readonly value: T } | { readonly end: JobEnd }

abstract class StandbyRemovalKind implements OperationKind {
  abstract readonly kind: string
  abstract readonly actionClass: 'high' | 'critical'
  readonly version = 1
  readonly verifies = true
  protected abstract readonly how: Removal
  protected readonly d: RunnerDeps

  constructor(deps: RunnerDeps) {
    this.d = deps
  }

  exclusivity(plan: PlanRecord): readonly string[] {
    return [replicationDomain(Body.content(plan).text('clusterId'))]
  }

  async checkBindings(plan: PlanRecord): Promise<readonly ChangedBinding[]> {
    const now = await this.recordsNow(plan)
    return 'changed' in now ? now.changed : []
  }

  /** What is on record now, or what of it is no longer what the plan bound. */
  private async recordsNow(
    plan: PlanRecord,
  ): Promise<{ readonly record: RemovalRecord } | { readonly changed: readonly ChangedBinding[] }> {
    const { store, clock } = this.d
    try {
      const { clusterId, serverId } = this.step(plan)
      const expected = Body.expected(plan)
      const { bound, record } = await records(store, this.how, clusterId, serverId, clock.nowMs())
      const changed = Object.entries(bound).flatMap(([binding, actual]) => {
        const planned = expected.raw(binding)
        const known = typeof planned === 'object' || planned === undefined ? null : planned
        return known === actual ? [] : [{ binding, expected: known, actual }]
      })
      return changed.length > 0 ? { changed } : { record }
    } catch (error) {
      if (error instanceof ContentInvalid)
        return { changed: [{ binding: 'content', actual: 'invalid' }] }
      if (error instanceof NodeError) {
        const reason = error.details?.['reason']
        const actual = typeof reason === 'string' ? reason : error.code.toLowerCase()
        return { changed: [{ binding: 'standby', actual }] }
      }
      throw error
    }
  }

  protected step(plan: PlanRecord): Omit<StandbyStep, 'operationId'> {
    const c = Body.content(plan)
    return { clusterId: c.id('cls', 'clusterId'), serverId: c.id('srv', 'serverId') }
  }

  protected node(ctx: ExecutionContext, which: 'primaryNodeId' | 'nodeId'): string | null {
    return Body.expected(ctx.plan).textOrNull(which)
  }

  protected cluster(ctx: ExecutionContext): JsonObject {
    const e = Body.expected(ctx.plan)
    return clusterArg({
      localName: e.text('localName'),
      systemIdentifier: e.text('systemIdentifier'),
    })
  }

  protected async job(
    ctx: ExecutionContext,
    nodeId: string,
    capability: NodeCapabilityKey,
    args: JsonObject,
  ): Promise<JobEnd> {
    const apply = NODE_CAPABILITIES[capability].kind === 'apply'
    try {
      return await runJob(
        this.d,
        {
          nodeId,
          operationId: ctx.operationId,
          capability,
          args: () => args,
          windowSeconds:
            WINDOW_SECONDS[capability] ?? (apply ? APPLY_JOB_SECONDS : READ_JOB_SECONDS),
        },
        ctx.signal,
        ctx.leaseOwner,
        apply ? ctx.readmit : undefined,
      )
    } catch (error) {
      // Only a node that is no longer in service refuses with this code (createJob).
      if (error instanceof NodeError && error.code === 'CONFLICT') {
        return { end: 'canceled', jobId: '', revoked: true }
      }
      throw error
    }
  }

  protected async ask(
    ctx: ExecutionContext,
    nodeId: string,
    capability: Asked,
  ): Promise<Answer<JsonObject>> {
    const upstream = Body.content(ctx.plan).raw('upstream')
    if (!isJsonObject(upstream)) throw new ContentInvalid('content.upstream')
    const end = await this.job(
      ctx,
      nodeId,
      capability,
      questions(this.cluster(ctx), upstream)[capability],
    )
    return end.end === 'succeeded' ? { value: end.result } : { end }
  }

  protected async standbyNow(ctx: ExecutionContext): Promise<Answer<StandbyCheckResult> | null> {
    const nodeId = this.node(ctx, 'nodeId')
    if (nodeId === null) return null
    const read = await this.ask(ctx, nodeId, 'standby.check@1')
    return 'end' in read ? read : { value: StandbyCheckResultSchema.parse(read.value) }
  }

  /** Both servers asked again: what the plan was made from has to hold right before the effect. */
  protected async fresh(
    ctx: ExecutionContext,
  ): Promise<{ readonly facts: RemovalFacts } | { readonly outcome: ExecutionOutcome }> {
    const primaryNodeId = Body.expected(ctx.plan).text('primaryNodeId')
    const failed = (end: JobEnd, capability: NodeCapabilityKey) => ({
      outcome: this.unchanged(end, capability),
    })
    const standby = await this.standbyNow(ctx)
    if (standby !== null && 'end' in standby) return failed(standby.end, 'standby.check@1')
    const primary = await this.ask(ctx, primaryNodeId, 'standby.source.check@1')
    if ('end' in primary) return failed(primary.end, 'standby.source.check@1')
    let replication: JsonObject | null = null
    if (this.how === 'stop') {
      const read = await this.ask(ctx, primaryNodeId, 'replication.inspect@1')
      if ('end' in read) return failed(read.end, 'replication.inspect@1')
      replication = read.value
    }
    const facts: RemovalFacts = {
      primary: StandbySourceCheckResultSchema.parse(primary.value),
      standby: standby?.value ?? null,
      replication,
    }
    const stale = (changedBindings: string[]) => ({
      outcome: {
        outcome: 'not_applied' as const,
        errorCode: 'PLAN_STALE',
        detail: { changedBindings },
      },
    })
    // The hosts were asked after the start, so the records are read once more after them.
    const now = await this.recordsNow(ctx.plan)
    if ('changed' in now) return stale(now.changed.map((c) => c.binding))
    return checkStandbyRemoval(this.how, facts, now.record).length > 0 ||
      hostDigest(this.how, facts) !== Body.expected(ctx.plan).text('hostDigest')
      ? stale(['host_state'])
      : { facts }
  }

  /** The epoch of this operation, above every one a host recorded; undefined when it may not take one. */
  protected takeEpoch(ctx: ExecutionContext, facts: RemovalFacts): Promise<number | undefined> {
    const above = Math.max(facts.primary.epoch ?? 0, facts.standby?.epoch ?? 0)
    const { clusterId } = this.step(ctx.plan)
    return this.write(ctx, (tx) =>
      takeEpoch(tx, { operationId: ctx.operationId, clusterId }, above),
    )
  }

  /** A write by the holder of the lease; undefined when the lease is lost or a guard refuses it. */
  private async write<T>(ctx: ExecutionContext, fn: (tx: Tx) => Promise<T>) {
    try {
      return await this.d.store.transaction(`nodes.kind.standby_${this.how}`, async (tx) =>
        (await leaseHeld(tx, ctx.operationId, ctx.leaseOwner)) ? fn(tx) : undefined,
      )
    } catch (error) {
      if (error instanceof ControlStoreError && error.sqlstate?.startsWith('EXG') === true) {
        return undefined
      }
      throw error
    }
  }

  protected abstract settleRecord(tx: Tx, step: StandbyStep): Promise<void>
  /** Whether this operation already wrote its end. */
  protected abstract recorded(ctx: ExecutionContext): Promise<boolean>

  /** The hosts are done: the records follow, with the audit of it in the same transaction. */
  protected async finish(ctx: ExecutionContext): Promise<'applied' | 'partially_applied'> {
    if (await this.recorded(ctx)) return 'applied'
    const { clusterId, serverId } = this.step(ctx.plan)
    const { operationId } = ctx
    const written = await this.write(ctx, async (tx) => {
      await this.settleRecord(tx, { operationId, clusterId, serverId })
      if (!isId('op', operationId)) throw new NodeError('INTERNAL')
      await appendAuditEvent(
        tx,
        {
          action: this.kind,
          phase: 'completed',
          actor: { kind: 'system', identityId: null, label: WORKER_ACTOR.label },
          subject: { clusterId: clusterId as never, serverId: serverId as never },
          refs: { operationId, planId: ctx.plan.planId, planHash: ctx.plan.planHash },
          changes: { standby: this.how === 'stop' ? 'stopped' : 'erased' },
          result: { status: 'succeeded', applyOutcome: 'applied' },
        },
        { clock: this.d.clock },
      )
      return true
    })
    return written === true ? 'applied' : 'partially_applied'
  }

  /** Why a job that provably changed nothing did not succeed. */
  protected unchanged(end: JobEnd, capability: NodeCapabilityKey): NotApplied {
    const outcome = failureOf(end, capability)
    return typeof outcome === 'object'
      ? outcome
      : {
          outcome: 'not_applied',
          errorCode: 'NODE_CAPABILITY_FAILED',
          detail: { capability, jobId: end.jobId, reason: nodeFailureReason(end) },
        }
  }

  /** This operation's jobs of one capability, settled: none of them can still change its host. */
  protected async settled(ctx: ExecutionContext, capability: NodeCapabilityKey): Promise<JobEnd[]> {
    const { rows } = await this.d.store.query(
      'nodes.kind.standby_jobs',
      'SELECT job_id FROM nodes.jobs WHERE operation_id = $1 AND capability = $2 ORDER BY created_at',
      [ctx.operationId, capability],
    )
    const ends: JobEnd[] = []
    for (const row of rows) {
      const jobId = row.text('job_id')
      const end = await judgedEnd(this.d, jobId, capability)
      ends.push(
        end?.end === 'succeeded' ? end : await settleJob(this.d, jobId, capability, ctx.signal),
      )
    }
    return ends
  }

  abstract execute(ctx: ExecutionContext): Promise<ExecutionOutcome>
  abstract verify(ctx: ExecutionContext): Promise<VerificationResult>
  abstract reconcile(ctx: ExecutionContext): Promise<ReconcileOutcome>
}

/** `outcomeOf`, without the id of a job that was never created. */
function failureOf(end: JobEnd, capability: NodeCapabilityKey): ExecutionOutcome | undefined {
  const outcome = outcomeOf(end, capability)
  if (end.jobId !== '' || typeof outcome !== 'object') return outcome
  const detail = Object.entries(outcome.detail ?? {}).filter(([name]) => name !== 'jobId')
  return { ...outcome, detail: Object.fromEntries(detail) }
}

const unknown = (end: JobEnd): ReconcileOutcome => ({
  outcome: 'unknown',
  reason: nodeFailureReason(end),
})

export class StandbyStopKind extends StandbyRemovalKind {
  readonly kind = 'cluster.standby.stop'
  readonly actionClass = 'high'
  protected readonly how = 'stop'

  async execute(ctx: ExecutionContext): Promise<ExecutionOutcome> {
    const fresh = await this.fresh(ctx)
    if ('outcome' in fresh) return fresh.outcome
    const epoch = await this.takeEpoch(ctx, fresh.facts)
    if (epoch === undefined) return 'not_applied'
    const cluster = this.cluster(ctx)
    const nodeId = this.node(ctx, 'nodeId')
    // The server first: a running standby would take its slot again.
    let changed = false
    if (nodeId !== null) {
      const end = await this.job(ctx, nodeId, 'standby.stop@1', { cluster, epoch })
      const failed = failureOf(end, 'standby.stop@1')
      if (failed !== undefined) return failed
      changed = true
    }
    const memberEpoch = Body.expected(ctx.plan).intOrNull('memberEpoch')
    let locked = false
    for (const slot of slotsToClose(fresh.facts.replication, memberEpoch)) {
      const end = await this.job(
        ctx,
        Body.expected(ctx.plan).text('primaryNodeId'),
        'standby.source.close@1',
        { cluster, epoch, slot, lockRole: true },
      )
      const failed = failureOf(end, 'standby.source.close@1')
      if (failed === 'unknown') return failed
      if (failed !== undefined) return changed ? 'partially_applied' : failed
      changed = true
      locked = end.end === 'succeeded' && end.result['roleLocked'] === true
    }
    // With a role that can still log in, the copy could begin again: that is no stopped standby.
    return locked ? this.finish(ctx) : 'partially_applied'
  }

  protected settleRecord(tx: Tx, step: StandbyStep) {
    return standbyStopped(tx, step)
  }

  protected async recorded(ctx: ExecutionContext) {
    const { clusterId, serverId } = this.step(ctx.plan)
    const member = await standbyMember(this.d.store, clusterId, serverId)
    return member?.state === 'stopped' && member.stateOperationId === ctx.operationId
  }

  /** The names of the slots that are left; an answer that does not name all of them is no proof. */
  private async slotsLeft(ctx: ExecutionContext): Promise<Answer<number>> {
    const nodeId = Body.expected(ctx.plan).text('primaryNodeId')
    const read = await this.ask(ctx, nodeId, 'replication.inspect@1')
    if ('end' in read) return read
    const { slots, slotsTotal } = read.value
    return Array.isArray(slots) && slots.length === slotsTotal
      ? { value: standbySlots(read.value).length }
      : { end: { end: 'unproven', jobId: '', why: 'schema' } }
  }

  async verify(ctx: ExecutionContext): Promise<VerificationResult> {
    const standby = await this.standbyNow(ctx)
    if (standby !== null && 'end' in standby) return 'error'
    const slots = await this.slotsLeft(ctx)
    if ('end' in slots) return 'error'
    // Without an agent on its server nobody saw that it is down: the plan said so before.
    const down = standby !== null && !standby.value.running
    return down && slots.value === 0 && (await this.recorded(ctx)) ? 'passed' : 'partial'
  }

  async reconcile(ctx: ExecutionContext): Promise<ReconcileOutcome> {
    if (await this.recorded(ctx)) return 'applied'
    const stops = await this.settled(ctx, 'standby.stop@1')
    const closes = await this.settled(ctx, 'standby.source.close@1')
    if (ctx.signal.aborted) return 'unknown'
    const jobs = [
      ...stops.map((end) => ({ end, capability: 'standby.stop@1' as const })),
      ...closes.map((end) => ({ end, capability: 'standby.source.close@1' as const })),
    ]
    const [first] = jobs
    if (first === undefined) return 'not_applied'
    const didNothing = jobs.every(({ end, capability }) => {
      const outcome = failureOf(end, capability)
      return outcome !== undefined && outcome !== 'unknown'
    })
    if (didNothing) return this.unchanged(first.end, first.capability)
    const standby = await this.standbyNow(ctx)
    if (standby !== null && 'end' in standby) return unknown(standby.end)
    if (standby?.value.running === true) {
      const [stop] = stops
      return stop === undefined || stop.end === 'succeeded' || closes.length > 0
        ? 'partially_applied'
        : this.unchanged(stop, 'standby.stop@1')
    }
    const slots = await this.slotsLeft(ctx)
    if ('end' in slots) return unknown(slots.end)
    // Only a job's own statement says that the role is locked: no answer of the primary shows it.
    const locked = closes.some((e) => e.end === 'succeeded' && e.result['roleLocked'] === true)
    return slots.value === 0 && locked ? this.finish(ctx) : 'partially_applied'
  }
}

export class StandbyEraseKind extends StandbyRemovalKind {
  readonly kind = 'cluster.standby.erase'
  readonly actionClass = 'critical'
  protected readonly how = 'erase'

  async execute(ctx: ExecutionContext): Promise<ExecutionOutcome> {
    const fresh = await this.fresh(ctx)
    if ('outcome' in fresh) return fresh.outcome
    const epoch = await this.takeEpoch(ctx, fresh.facts)
    if (epoch === undefined) return 'not_applied'
    const end = await this.job(ctx, Body.expected(ctx.plan).text('nodeId'), 'standby.erase@1', {
      cluster: this.cluster(ctx),
      epoch,
    })
    const failed = failureOf(end, 'standby.erase@1')
    if (failed !== undefined) return failed
    // While one directory is left, the server holds the data and stays a member. The end of the
    // membership cannot be taken back, so the host is asked once more before it is written.
    if (end.end !== 'succeeded' || end.result['remaining'] !== 0) return 'partially_applied'
    const standby = await this.standbyNow(ctx)
    if (standby === null || 'end' in standby) return 'unknown'
    return nothingLeft(standby.value) ? this.finish(ctx) : 'partially_applied'
  }

  protected settleRecord(tx: Tx, step: StandbyStep) {
    return standbyGone(tx, step)
  }

  protected async recorded(ctx: ExecutionContext) {
    const { rows } = await this.d.store.query(
      'nodes.kind.standby_erased',
      'SELECT 1 FROM registry.cluster_members WHERE removed_by_operation_id = $1',
      [ctx.operationId],
    )
    return rows.length > 0
  }

  async verify(ctx: ExecutionContext): Promise<VerificationResult> {
    const standby = await this.standbyNow(ctx)
    if (standby === null || 'end' in standby) return 'error'
    return nothingLeft(standby.value) && (await this.recorded(ctx)) ? 'passed' : 'partial'
  }

  async reconcile(ctx: ExecutionContext): Promise<ReconcileOutcome> {
    if (await this.recorded(ctx)) return 'applied'
    const [end] = await this.settled(ctx, 'standby.erase@1')
    const left = end?.end === 'succeeded' && end.result['remaining'] !== 0
    if (ctx.signal.aborted) return 'unknown'
    if (end === undefined) return 'not_applied'
    if (failureOf(end, 'standby.erase@1') !== 'unknown' && end.end !== 'succeeded') {
      return this.unchanged(end, 'standby.erase@1')
    }
    const standby = await this.standbyNow(ctx)
    if (standby === null) return 'unknown'
    if ('end' in standby) return unknown(standby.end)
    return nothingLeft(standby.value) && !left ? this.finish(ctx) : 'partially_applied'
  }
}

/** The two kinds, for the worker's registry once an agent has the capabilities. */
export function standbyRemovalKinds(deps: RunnerDeps): OperationKind[] {
  return [new StandbyStopKind(deps), new StandbyEraseKind(deps)]
}
