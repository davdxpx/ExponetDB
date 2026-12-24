import type { Queryable, Tx } from '@exponetdb/control-store'
import type { JsonObject } from '@exponetdb/kernel'

/**
 * The records behind building, rebuilding, stopping and erasing a standby
 * (ADR-0043 §7, registry.md §4.7). They only write the Control Store; the steps
 * on the hosts are the node agent's. An operation may repeat the write it did
 * last. The Control Store's guards decide (`EXG06`, `EXG07`): a refusal is the
 * error the query throws.
 */

/** The exclusivity domain of every operation that changes the servers of a cluster. */
export const replicationDomain = (clusterId: string) => `cluster:${clusterId}:replication`

export type MemberState = 'building' | 'active' | 'stopped'
export type StandbyCopyState =
  | 'starting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'canceled'
  | 'lost'
  | 'unknown'

/** One step of one operation on the standby of a cluster. */
export interface StandbyStep {
  readonly operationId: string
  readonly clusterId: string
  readonly serverId: string
}

/**
 * The epoch of this operation: the one it has, or the next of the cluster. `above`
 * is the highest epoch a host recorded; after a restore of the Control Store it can
 * be ahead of the records here, and a host refuses every step that is not above it.
 */
export async function takeEpoch(
  tx: Tx,
  step: Pick<StandbyStep, 'operationId' | 'clusterId'>,
  above = 0,
): Promise<number> {
  // The guard's own lock: the number read after it is still the last one at the insert. Not
  // FOR UPDATE, which the foreign key check of a copy that is being opened would wait for.
  await tx.query(
    'registry.standby.lock_cluster',
    'SELECT 1 FROM registry.clusters WHERE cluster_id = $1 FOR NO KEY UPDATE',
    [step.clusterId],
  )
  const own = await tx.query(
    'registry.standby.own_epoch',
    'SELECT epoch FROM registry.cluster_epochs WHERE operation_id = $1 AND cluster_id = $2',
    [step.operationId, step.clusterId],
  )
  if (own.rows[0] !== undefined) return own.rows[0].int('epoch')
  const { rows } = await tx.query(
    'registry.standby.take_epoch',
    `INSERT INTO registry.cluster_epochs (cluster_id, epoch, operation_id)
     SELECT $1, GREATEST(COALESCE(max(epoch), 0), $3::bigint) + 1, $2
       FROM registry.cluster_epochs WHERE cluster_id = $1
     RETURNING epoch`,
    [step.clusterId, step.operationId, above],
  )
  const row = rows[0]
  if (row === undefined) throw new Error('an epoch was inserted without a row')
  return row.int('epoch')
}

/** Who holds the standby's place now, or undefined. */
export interface StandbyMember {
  readonly serverId: string
  readonly addedByOperationId: string
  readonly state: MemberState
  /** Null for a standby that a person recorded and ExponetDB did not build. */
  readonly epoch: number | null
  readonly stateOperationId: string | null
}

export async function standbyMember(
  q: Queryable,
  clusterId: string,
  serverId: string,
): Promise<StandbyMember | undefined> {
  const { rows } = await q.query(
    'registry.standby.member',
    `SELECT server_id, added_by_operation_id, state, epoch, state_operation_id
       FROM registry.cluster_members WHERE cluster_id = $1 AND server_id = $2 AND removed_at IS NULL`,
    [clusterId, serverId],
  )
  const row = rows[0]
  return row === undefined
    ? undefined
    : {
        serverId: row.text('server_id'),
        addedByOperationId: row.text('added_by_operation_id'),
        state: row.text('state') as MemberState,
        epoch: row.intOrNull('epoch'),
        stateOperationId: row.textOrNull('state_operation_id'),
      }
}

/**
 * Before anything is copied: the server becomes a member that is being built, and
 * counts as a holder of the cluster's data from here on. A new membership for
 * `cluster.standby.create`, the next epoch of the old one for `.rebuild`.
 */
export async function beginStandby(
  tx: Tx,
  step: StandbyStep,
  how: 'create' | 'rebuild',
  above = 0,
): Promise<number> {
  const epoch = await takeEpoch(tx, step, above)
  const now = await standbyMember(tx, step.clusterId, step.serverId)
  if (now?.stateOperationId === step.operationId) return epoch
  if (how === 'create') {
    await tx.query(
      'registry.standby.create',
      `INSERT INTO registry.cluster_members
         (added_by_operation_id, cluster_id, server_id, added_at, state, epoch, state_operation_id)
       VALUES ($1, $2, $3, clock_timestamp(), 'building', $4, $1)`,
      [step.operationId, step.clusterId, step.serverId, epoch],
    )
  } else {
    await changeMember(tx, step, 'building', epoch)
  }
  return epoch
}

/** The copy took its place and the server follows. */
export async function standbyBuilt(tx: Tx, step: StandbyStep): Promise<void> {
  // The guard would take "active" for the old standby of a rebuild (`standbyKept`).
  if ((await standbyCopy(tx, step.operationId))?.state !== 'succeeded') {
    throw new Error('no copy of this operation succeeded')
  }
  await changeMember(tx, step, 'active', await takeEpoch(tx, step))
}

/**
 * A rebuild failed, and the host said what is in the place: a standby that runs (`active`) or
 * one that is down and has no slot (`stopped`). Not from the records: an earlier rebuild may
 * have placed its copy and died before it wrote that down.
 */
export async function standbyKept(
  tx: Tx,
  step: StandbyStep,
  found: 'active' | 'stopped',
): Promise<void> {
  await changeMember(tx, step, found, await takeEpoch(tx, step))
}

/** The server is down and has no slot any more; its data is still there, so it stays a member. */
export async function standbyStopped(tx: Tx, step: StandbyStep): Promise<void> {
  await changeMember(tx, step, 'stopped', await takeEpoch(tx, step))
}

async function changeMember(tx: Tx, step: StandbyStep, state: MemberState, epoch: number) {
  const now = await standbyMember(tx, step.clusterId, step.serverId)
  if (now?.state === state && now.stateOperationId === step.operationId) return
  const { rowCount } = await tx.query(
    'registry.standby.state',
    `UPDATE registry.cluster_members SET state = $4, epoch = $5, state_operation_id = $1
      WHERE cluster_id = $2 AND server_id = $3 AND removed_at IS NULL`,
    [step.operationId, step.clusterId, step.serverId, state, epoch],
  )
  if (rowCount !== 1) throw new Error('the server is no member of the cluster now')
}

/**
 * The host confirmed that no data of the cluster is left: after an erasure, or after
 * a creation that failed and cleaned up. The membership ends and stays as history.
 */
export async function standbyGone(tx: Tx, step: StandbyStep): Promise<void> {
  // Asked first: the server may be a member again since.
  const before = await tx.query(
    'registry.standby.gone_before',
    'SELECT 1 FROM registry.cluster_members WHERE removed_by_operation_id = $1',
    [step.operationId],
  )
  if (before.rows.length > 0) return
  const { rowCount } = await tx.query(
    'registry.standby.gone',
    `UPDATE registry.cluster_members SET removed_at = clock_timestamp(), removed_by_operation_id = $1
      WHERE cluster_id = $2 AND server_id = $3 AND removed_at IS NULL`,
    [step.operationId, step.clusterId, step.serverId],
  )
  if (rowCount !== 1) throw new Error('the server is no member of the cluster now')
}

export interface StandbyCopy {
  readonly runId: string
  readonly clusterId: string
  readonly epoch: number
  readonly nodeId: string
  readonly operationId: string
  readonly startJobId: string | null
  readonly state: StandbyCopyState
  readonly errorCode: string | null
}

/** The copy of this operation, or undefined. An operation has one epoch, and an epoch one copy. */
export async function standbyCopy(
  q: Queryable,
  operationId: string,
): Promise<StandbyCopy | undefined> {
  const { rows } = await q.query(
    'registry.standby.copy',
    `SELECT run_id, cluster_id, epoch, node_id, operation_id, start_job_id, state, error_code
       FROM registry.standby_copies WHERE operation_id = $1`,
    [operationId],
  )
  const row = rows[0]
  return row === undefined
    ? undefined
    : {
        runId: row.text('run_id'),
        clusterId: row.text('cluster_id'),
        epoch: row.int('epoch'),
        nodeId: row.text('node_id'),
        operationId: row.text('operation_id'),
        startJobId: row.textOrNull('start_job_id'),
        state: row.text('state') as StandbyCopyState,
        errorCode: row.textOrNull('error_code'),
      }
}

/** Written before the job is dispatched, so a crash in between leaves a copy to ask about. */
export async function openStandbyCopy(
  tx: Tx,
  copy: Pick<StandbyCopy, 'runId' | 'clusterId' | 'epoch' | 'nodeId' | 'operationId'>,
): Promise<StandbyCopy> {
  await tx.query(
    'registry.standby.open_copy',
    `INSERT INTO registry.standby_copies (run_id, cluster_id, epoch, node_id, operation_id, state)
     SELECT $1, $2, $3, $4, $5, 'starting'
      WHERE NOT EXISTS (SELECT 1 FROM registry.standby_copies WHERE operation_id = $5)`,
    [copy.runId, copy.clusterId, copy.epoch, copy.nodeId, copy.operationId],
  )
  const written = await standbyCopy(tx, copy.operationId)
  if (written === undefined) throw new Error('a copy was opened without a row')
  return written
}

/** The job that starts the copy; a copy keeps the first one. */
export async function bindStandbyCopyJob(
  tx: Tx,
  runId: string,
  job: { readonly jobId: string; readonly argsHash: string },
): Promise<void> {
  const bound = await tx.query(
    'registry.standby.copy_bound',
    `SELECT 1 FROM registry.standby_copies
      WHERE run_id = $1 AND start_job_id = $2 AND start_args_hash = $3`,
    [runId, job.jobId, job.argsHash],
  )
  if (bound.rows.length > 0) return
  const { rowCount } = await tx.query(
    'registry.standby.copy_job',
    'UPDATE registry.standby_copies SET start_job_id = $2, start_args_hash = $3 WHERE run_id = $1',
    [runId, job.jobId, job.argsHash],
  )
  if (rowCount !== 1) throw new Error('no such copy')
}

export interface StandbyCopyStatus {
  readonly state: Exclude<StandbyCopyState, 'starting'>
  readonly startedAt?: string
  readonly progress?: JsonObject
  readonly outcome?: JsonObject
  /** Why it ended; required for `failed`, `canceled` and `lost`. A slot that lost its WAL is `STANDBY_SLOT_LOST`. */
  readonly errorCode?: string
}

/** What was last learned about an open copy; an answer about a finished one changes nothing. */
export async function recordStandbyCopy(
  tx: Tx,
  runId: string,
  status: StandbyCopyStatus,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    'registry.standby.copy_status',
    `UPDATE registry.standby_copies
        SET state = $2, started_at = COALESCE(started_at, $3::timestamptz), last_status_at = clock_timestamp(),
            progress = COALESCE($4::jsonb, progress), outcome = COALESCE($5::jsonb, outcome), error_code = $6
      WHERE run_id = $1 AND state IN ('starting', 'running', 'unknown')`,
    [
      runId,
      status.state,
      status.startedAt ?? null,
      status.progress === undefined ? null : JSON.stringify(status.progress),
      status.outcome === undefined ? null : JSON.stringify(status.outcome),
      status.errorCode ?? null,
    ],
  )
  return rowCount === 1
}
