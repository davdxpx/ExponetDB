import { appendAuditEvent } from '@exponetdb/audit'
import { NODE_CAPABILITIES, type NodeCapabilityKey } from '@exponetdb/contracts'
import { type ControlStore, ControlStoreError, type Tx } from '@exponetdb/control-store'
import { type Clock, isId, isJsonObject, type JsonObject, type JsonValue } from '@exponetdb/kernel'
import {
  APPLY_JOB_SECONDS,
  argsHashOf,
  clusterArg,
  type JobEnd,
  judgedEnd,
  mapCluster,
  NodeError,
  nodeFailureReason,
  offeredCapabilities,
  outcomeOf,
  READ_JOB_SECONDS,
  type RunnerDeps,
  recordObservation,
  requireCapabilities,
  runJob,
  settleJob,
} from '@exponetdb/nodes'
import {
  type ChangedBinding,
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
import { Body, ContentInvalid, RegistryKind, type RegistryKindDeps } from '@exponetdb/registry'
import {
  drillsScheduled,
  type ExecutionSettings,
  requireBackupExecution,
  requireRestoreExecution,
} from './activation.ts'
import {
  type ComparisonCheck,
  censusChecks,
  compareWithSource,
  type ExpectedDatabase,
} from './census.ts'
import { UNREAD } from './checks.ts'
import { mapDrill } from './drill-node.ts'
import { BackupError } from './errors.ts'
import { readListing } from './listing.ts'
import { PGBACKREST_LABEL, RUN_CAPABILITIES, SNAPSHOT_VERIFY_CAPABILITIES } from './plans.ts'
import { latestArchive, REPOSITORY_STATES, reconcileCatalog } from './reconcile.ts'
import { getRepository, listCoverage, segmentLsn } from './records.ts'
import { closeReleasedRuns, RUN_OPEN } from './released.ts'
import { beforeTimelineChange, highestTimeline } from './timelines.ts'

/**
 * Operation kinds of the backup domain ([operations-engine.md §2](../../../exponetdb-docs/02-control-plane/operations-engine.md#2-operation-kinds)).
 *
 * - Record kinds (`backup.repository.*`, `backup.policy.set`) write the
 *   Control Store in one transaction with their audit event, like registry
 *   kinds; the guards of bundle `backup-catalog` decide again.
 * - Run kinds (`backup.run`, `backup.verify`, `restore.drill`,
 *   `restore.execute`) start one supervised engine run on the node with a
 *   short signed job (ADR-0037), report `applied` once the node stated that
 *   the run started, and verify by observing the run with `run.status`
 *   jobs until it is over, then against the engine's own catalog (a backup)
 *   or the run's checks (a restore). An unknown start is reconciled from the
 *   node's run record, never by starting again; nothing irreversible is
 *   retried.
 */

// ----- record kinds -----

/** `backup.repository.adopt`: a repository record starts read-only observation. */
export class BackupRepositoryAdoptKind extends RegistryKind {
  readonly kind = 'backup.repository.adopt'
  readonly actionClass = 'standard'

  async bindings(_plan: PlanRecord, c: Body, expected: Body): Promise<ChangedBinding[]> {
    const { rows } = await this.deps.store.query(
      'backups.kind.adopt.bindings',
      `SELECT c.state, c.system_identifier,
              EXISTS (SELECT FROM backups.repositories r
                       WHERE r.cluster_id = c.cluster_id AND r.engine = $2 AND coalesce(r.stanza, '') = coalesce($3, '')
                         AND coalesce(r.repo_index, 0) = coalesce($4, 0)
                         AND coalesce(r.endpoint_host, '') = coalesce($5, '') AND coalesce(r.bucket, '') = coalesce($6, '')
                         AND r.prefix = $7 AND r.state <> 'retired') AS taken
         FROM registry.clusters c WHERE c.cluster_id = $1`,
      [
        c.text('clusterId'),
        c.text('engine'),
        c.textOrNull('stanza'),
        c.intOrNull('repoIndex'),
        c.textOrNull('endpointHost'),
        c.textOrNull('bucket'),
        c.text('prefix'),
      ],
    )
    const row = rows[0]
    const changed: ChangedBinding[] = []
    if (row === undefined || row.text('state') !== expected.text('clusterState')) {
      changed.push({
        binding: 'clusterState',
        expected: expected.text('clusterState'),
        actual: row?.text('state') ?? null,
      })
    }
    if (
      row !== undefined &&
      row.textOrNull('system_identifier') !== expected.text('systemIdentifier')
    ) {
      changed.push({ binding: 'systemIdentifier', actual: 'changed' })
    }
    if (row?.bool('taken') === true) changed.push({ binding: 'location', actual: 'taken' })
    return changed
  }

  async run(ctx: ExecutionContext, c: Body) {
    return this.effect(async (tx) => {
      await tx.query(
        'backups.kind.adopt.insert',
        `INSERT INTO backups.repositories (repository_id, cluster_id, layer, engine, provider, endpoint_host, region,
           bucket, prefix, stanza, repo_index, priority, purpose, ownership, secret_source, lock_mode, lock_capability,
           cipher, pinned_engine_version, state, revision, created_by_operation_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'adopted_observed', 'host_config', $14,
                 'unknown', $15, $16, 'observing', 1, $17)`,
        [
          c.id('bkr', 'repositoryId'),
          c.id('cls', 'clusterId'),
          c.text('layer'),
          c.text('engine'),
          c.text('provider'),
          c.textOrNull('endpointHost'),
          c.textOrNull('region'),
          c.textOrNull('bucket'),
          c.text('prefix'),
          c.textOrNull('stanza'),
          c.intOrNull('repoIndex'),
          c.int('priority'),
          c.text('purpose'),
          c.text('lockMode'),
          c.text('cipher'),
          c.textOrNull('pinnedEngineVersion'),
          ctx.operationId,
        ],
      )
      await this.audit(
        tx,
        ctx,
        {
          repositoryId: c.text('repositoryId'),
          layer: c.text('layer'),
          engine: c.text('engine'),
          provider: c.text('provider'),
          ownership: 'adopted_observed',
        },
        { clusterId: c.text('clusterId') },
      )
      return true
    })
  }

  check(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'backups.kind.adopt.verify',
      `SELECT 1 FROM backups.repositories WHERE repository_id = $1 AND created_by_operation_id = $2
          AND ownership = 'adopted_observed' AND secret_source = 'host_config'`,
      [c.text('repositoryId'), ctx.operationId],
    )
  }

  applied(ctx: ExecutionContext, c: Body) {
    return this.check(ctx, c)
  }
}

/** `backup.repository.ownership`: adopted_observed → adopted_runs, the revision raised. */
export class BackupRepositoryOwnershipKind extends RegistryKind {
  readonly kind = 'backup.repository.ownership'
  readonly actionClass = 'high'

  async bindings(_plan: PlanRecord, c: Body, expected: Body): Promise<ChangedBinding[]> {
    const r = await getRepository(this.deps.store, c.text('repositoryId'))
    if (r === undefined || r.state === 'retired')
      return [{ binding: 'repository', actual: 'retired' }]
    return r.revision === expected.int('revision') && r.ownership === expected.text('ownership')
      ? []
      : [{ binding: 'revision', expected: expected.int('revision'), actual: r.revision }]
  }

  async run(ctx: ExecutionContext, c: Body) {
    if (c.text('to') !== 'adopted_runs') return 'not_applied' as const
    return this.effect(async (tx) => {
      const { rowCount } = await tx.query(
        'backups.kind.ownership.update',
        `UPDATE backups.repositories SET ownership = 'adopted_runs', revision = revision + 1, changed_by_operation_id = $2
          WHERE repository_id = $1 AND ownership = 'adopted_observed' AND state <> 'retired'`,
        [c.id('bkr', 'repositoryId'), ctx.operationId],
      )
      if (rowCount !== 1) return false
      await this.audit(
        tx,
        ctx,
        { repositoryId: c.text('repositoryId'), from: 'adopted_observed', to: 'adopted_runs' },
        { clusterId: c.text('clusterId') },
      )
      return true
    })
  }

  check(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'backups.kind.ownership.verify',
      `SELECT 1 FROM backups.repositories WHERE repository_id = $1 AND changed_by_operation_id = $2
          AND ownership = 'adopted_runs'`,
      [c.text('repositoryId'), ctx.operationId],
    )
  }

  applied(ctx: ExecutionContext, c: Body) {
    return this.check(ctx, c)
  }
}

/** `backup.repository.retire`: the record leaves ExponetDB; nothing in storage is touched. */
export class BackupRepositoryRetireKind extends RegistryKind {
  readonly kind = 'backup.repository.retire'
  readonly actionClass = 'high'

  async bindings(_plan: PlanRecord, c: Body, expected: Body): Promise<ChangedBinding[]> {
    const r = await getRepository(this.deps.store, c.text('repositoryId'))
    if (r === undefined || r.state === 'retired')
      return [{ binding: 'repository', actual: 'retired' }]
    const { rows } = await this.deps.store.query(
      'backups.kind.retire.bindings',
      `SELECT (SELECT count(*) FROM backups.runs r WHERE r.repository_id = $1 AND ${RUN_OPEN})::int AS runs,
              (SELECT count(*) FROM backups.restores WHERE repository_id = $1 AND state NOT IN ('discarded', 'promoted'))::int AS restores`,
      [c.text('repositoryId')],
    )
    const changed: ChangedBinding[] = []
    if (r.revision !== expected.int('revision'))
      changed.push({ binding: 'revision', actual: r.revision })
    if ((rows[0]?.int('runs') ?? 1) > 0)
      changed.push({ binding: 'openRuns', actual: rows[0]?.int('runs') ?? null })
    if ((rows[0]?.int('restores') ?? 1) > 0) {
      changed.push({ binding: 'openRestores', actual: rows[0]?.int('restores') ?? null })
    }
    return changed
  }

  async run(ctx: ExecutionContext, c: Body) {
    return this.effect(async (tx) => {
      await closeReleasedRuns(tx, c.text('clusterId'))
      const { rowCount } = await tx.query(
        'backups.kind.retire.update',
        `UPDATE backups.repositories SET state = 'retired', revision = revision + 1, retired_at = clock_timestamp(),
                retired_by_operation_id = $2
          WHERE repository_id = $1 AND state <> 'retired'`,
        [c.id('bkr', 'repositoryId'), ctx.operationId],
      )
      if (rowCount !== 1) return false
      await this.audit(
        tx,
        ctx,
        {
          repositoryId: c.text('repositoryId'),
          storageTouched: false,
          reason: c.textOrNull('reason'),
        },
        { clusterId: c.text('clusterId') },
      )
      return true
    })
  }

  check(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'backups.kind.retire.verify',
      `SELECT 1 FROM backups.repositories WHERE repository_id = $1 AND retired_by_operation_id = $2 AND state = 'retired'`,
      [c.text('repositoryId'), ctx.operationId],
    )
  }

  applied(ctx: ExecutionContext, c: Body) {
    return this.check(ctx, c)
  }
}

/**
 * `backup.repository.attest_offline_key`: the time of a person's statement that an offline copy
 * of the key exists, with its operation; the statement and who made it are in the audit event.
 */
export class BackupOfflineKeyAttestKind extends RegistryKind {
  readonly kind = 'backup.repository.attest_offline_key'
  readonly actionClass = 'high'

  async bindings(_plan: PlanRecord, c: Body, expected: Body): Promise<ChangedBinding[]> {
    const r = await getRepository(this.deps.store, c.text('repositoryId'))
    if (r === undefined || r.state === 'retired')
      return [{ binding: 'repository', actual: 'retired' }]
    if ((r.observedCipher ?? r.cipher) === 'none') return [{ binding: 'cipher', actual: 'none' }]
    return r.revision === expected.int('revision')
      ? []
      : [{ binding: 'revision', expected: expected.int('revision'), actual: r.revision }]
  }

  async run(ctx: ExecutionContext, c: Body) {
    const repositoryId = c.id('bkr', 'repositoryId')
    const attestation = {
      repositoryId,
      attestedBy: c.id('idn', 'attestedBy'),
      statement: c.text('statement'),
    }
    const subject = { clusterId: c.id('cls', 'clusterId') }
    return this.effect(async (tx) => {
      // The guard sets the time to the database's and refuses anything but this one change.
      const { rows } = await tx.query(
        'backups.kind.attest_offline_key.update',
        `UPDATE backups.repositories SET offline_copy_confirmed_at = clock_timestamp(),
                offline_copy_attested_by_operation_id = $2, revision = revision + 1
          WHERE repository_id = $1 AND state <> 'retired'
          RETURNING offline_copy_confirmed_at`,
        [repositoryId, ctx.operationId],
      )
      const at =
        rows.length === 1 ? (rows[0]?.dateOrNull('offline_copy_confirmed_at') ?? null) : null
      if (at === null) return false
      await this.audit(
        tx,
        ctx,
        { ...attestation, offlineCopyConfirmedAt: at.toISOString(), keyRead: false },
        subject,
      )
      return true
    })
  }

  check(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'backups.kind.attest_offline_key.verify',
      `SELECT 1 FROM backups.repositories WHERE repository_id = $1
          AND offline_copy_attested_by_operation_id = $2 AND offline_copy_confirmed_at IS NOT NULL`,
      [c.text('repositoryId'), ctx.operationId],
    )
  }

  applied(ctx: ExecutionContext, c: Body) {
    return this.check(ctx, c)
  }
}

/** `backup.repository.record_check`: one appended record of what a person checked by hand. */
export class BackupRepositoryCheckKind extends RegistryKind {
  readonly kind = 'backup.repository.record_check'
  readonly actionClass = 'high'

  async bindings(_plan: PlanRecord, c: Body, expected: Body): Promise<ChangedBinding[]> {
    const r = await getRepository(this.deps.store, c.text('repositoryId'))
    if (r === undefined || r.state === 'retired')
      return [{ binding: 'repository', actual: 'retired' }]
    const cipher = r.observedCipher ?? r.cipher
    if (cipher !== expected.text('cipher')) return [{ binding: 'cipher', actual: cipher }]
    // As at planning: with such an engine a passed check of the sub-keys would not last.
    return c.text('check') === 'encryption_subkeys' &&
      c.text('outcome') === 'passed' &&
      (r.engineAdvisory === 'below_floor' || r.engineAdvisory === 'unknown')
      ? [{ binding: 'engine', actual: r.engineAdvisory }]
      : []
  }

  async run(ctx: ExecutionContext, c: Body) {
    const record = {
      repositoryId: c.id('bkr', 'repositoryId'),
      check: c.text('check'),
      outcome: c.text('outcome'),
      observed: c.text('observed'),
      checkedAt: c.text('checkedAt'),
      recordedBy: c.id('idn', 'recordedBy'),
    }
    return this.effect(async (tx) => {
      await tx.query(
        'backups.kind.record_check.insert',
        `INSERT INTO backups.repository_checks
           (operation_id, repository_id, subject, outcome, observed, checked_at, recorded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          ctx.operationId,
          record.repositoryId,
          record.check,
          record.outcome,
          record.observed,
          record.checkedAt,
          record.recordedBy,
        ],
      )
      await this.audit(
        tx,
        ctx,
        { ...record, keyRead: false },
        { clusterId: c.id('cls', 'clusterId') },
      )
      return true
    })
  }

  check(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'backups.kind.record_check.verify',
      `SELECT 1 FROM backups.repository_checks
        WHERE operation_id = $1 AND repository_id = $2 AND subject = $3 AND outcome = $4`,
      [ctx.operationId, c.text('repositoryId'), c.text('check'), c.text('outcome')],
    )
  }

  applied(ctx: ExecutionContext, c: Body) {
    return this.check(ctx, c)
  }
}

/** `backup.policy.set`: a new policy revision supersedes the active one. */
export class BackupPolicySetKind extends RegistryKind {
  readonly kind = 'backup.policy.set'
  readonly actionClass = 'high'

  async bindings(_plan: PlanRecord, c: Body, expected: Body): Promise<ChangedBinding[]> {
    const { rows } = await this.deps.store.query(
      'backups.kind.policy.bindings',
      `SELECT coalesce(max(revision) FILTER (WHERE state = 'active'), 0)::int AS current
         FROM backups.policies WHERE cluster_id = $1`,
      [c.text('clusterId')],
    )
    const current = rows[0]?.int('current') ?? 0
    return current === expected.int('currentRevision')
      ? []
      : [{ binding: 'policyRevision', expected: expected.int('currentRevision'), actual: current }]
  }

  async run(ctx: ExecutionContext, c: Body) {
    const body = c.raw('body')
    if (!isJsonObject(body)) return 'not_applied' as const
    return this.effect(async (tx) => {
      await tx.query(
        'backups.kind.policy.supersede',
        `UPDATE backups.policies SET state = 'superseded' WHERE cluster_id = $1 AND state = 'active'`,
        [c.id('cls', 'clusterId')],
      )
      await tx.query(
        'backups.kind.policy.insert',
        `INSERT INTO backups.policies (policy_id, cluster_id, revision, state, body, operation_id)
         VALUES ($1, $2, $3, 'active', $4, $5)`,
        [
          c.id('bpl', 'policyId'),
          c.text('clusterId'),
          c.int('revision'),
          JSON.stringify(body),
          ctx.operationId,
        ],
      )
      await this.audit(
        tx,
        ctx,
        { policyId: c.text('policyId'), revision: c.int('revision') },
        { clusterId: c.text('clusterId') },
      )
      return true
    })
  }

  check(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'backups.kind.policy.verify',
      `SELECT 1 FROM backups.policies WHERE policy_id = $1 AND operation_id = $2 AND state = 'active'`,
      [c.text('policyId'), ctx.operationId],
    )
  }

  applied(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'backups.kind.policy.applied',
      'SELECT 1 FROM backups.policies WHERE policy_id = $1 AND operation_id = $2',
      [c.text('policyId'), ctx.operationId],
    )
  }
}

export function backupRecordKinds(deps: RegistryKindDeps): OperationKind[] {
  return [
    new BackupRepositoryAdoptKind(deps),
    new BackupRepositoryOwnershipKind(deps),
    new BackupRepositoryRetireKind(deps),
    new BackupOfflineKeyAttestKind(deps),
    new BackupRepositoryCheckKind(deps),
    new BackupPolicySetKind(deps),
  ]
}

// ----- run kinds -----

export interface BackupRunKindDeps extends RunnerDeps {
  readonly store: ControlStore
  readonly clock: Clock
  /** The installation's activation, read again when a run would start (an operator may turn it off). */
  readonly execution: () => ExecutionSettings
  /** Pause between two `run.status@1` reads (default 30 s, growing to 5 min). */
  readonly statusPollMs?: number
  /** How long a run is observed at most after its start (default its RuntimeMaxSec plus ten minutes). */
  readonly observeLimitMs?: (purpose: string) => number
}

const RUNTIME_MAX_MS: Readonly<Record<string, number>> = {
  backup: 12 * 3_600_000,
  verify: 12 * 3_600_000,
  restore: 24 * 3_600_000,
  reverify: 3_600_000,
}

/** A failure that passes by itself; a refused or wrong statement does not. */
function isOutage(error: unknown): boolean {
  return (
    error instanceof ControlStoreError &&
    [
      'control_store_unavailable',
      'control_store_serialization_failure',
      'control_store_timeout',
    ].includes(error.code)
  )
}

/**
 * Repeats a verification that a Control Store failure interrupted. A verification that ends in an
 * error waits for a person and holds the cluster meanwhile; these only read, record and discard
 * again, so nothing is lost by repeating them. Four minutes of pauses, then the error stands. When
 * the whole store is away the lease ends first, and the next worker verifies.
 */
export async function throughOutage<T>(
  ctx: Pick<ExecutionContext, 'signal'>,
  verify: () => Promise<T>,
  pauseMs = 1000,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await verify()
    } catch (error) {
      if (!isOutage(error) || attempt >= 9 || ctx.signal.aborted) throw error
      await sleep(Math.min(pauseMs * 2 ** attempt, 60 * pauseMs), ctx.signal)
      if (ctx.signal.aborted) throw error
    }
  }
}

/** A drill nobody watches: other checks and drills wait for it, and it shares the host. */
export const SCHEDULED_DRILL_MAX_MS = 3 * 3_600_000

/** SQL: the queued operation `q` waits for another one that still holds what it needs, not for the lane. */
export const HELD_BACK = `EXISTS (
  SELECT 1 FROM operations.operation_events w JOIN operations.operation_locks l
      ON l.domain_key = w.detail ->> 'domain' AND l.operation_id = w.detail ->> 'blockingOperationId'
   WHERE w.kind = 'locks_waiting'
     AND w.event_id = (SELECT max(e.event_id) FROM operations.operation_events e
                        WHERE e.operation_id = q.operation_id AND e.kind IN ('locks_waiting', 'locks_acquired')))`

/**
 * SQL: a restore of this cluster that a person or client has planned, or that waits for its
 * approval or its start. Its plan is bound to what is known of its backup, so a check that ends now would make
 * it stale.
 */
export function restoreComing(cluster: string): string {
  const of = (alias: string) =>
    `(replace(${alias}.body, '\\u0000', '\\ufffd')::jsonb #>> '{content,clusterId}') = ${cluster}`
  return `SELECT true AS own FROM operations.plans rp JOIN operations.plan_bodies rb ON rb.plan_id = rp.plan_id
            WHERE rp.state = 'active' AND rp.expires_at > clock_timestamp()
              AND rp.kind IN ('restore.drill', 'restore.execute') AND rp.actor_kind <> 'system' AND ${of('rb')}
           UNION ALL
           SELECT true AS own FROM operations.operations ro JOIN operations.plan_bodies rb ON rb.plan_id = ro.plan_id
            WHERE ro.state IN ('queued', 'awaiting_approval') AND ro.actor_kind <> 'system'
              AND ro.kind IN ('restore.drill', 'restore.execute') AND ${of('rb')}`
}

const TERMINAL = new Set(['succeeded', 'failed', 'canceled', 'lost', 'not_found'])

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(t)
      resolve()
    })
  })
}

function obj(v: JsonValue | undefined): JsonObject {
  return isJsonObject(v) ? v : {}
}

/** The audit event a run kind writes when a run ends (the operations engine audits the operation itself). */
async function auditRun(
  tx: Tx,
  clock: Clock,
  ctx: ExecutionContext,
  kind: string,
  changes: JsonObject,
  clusterId: string,
): Promise<void> {
  if (!isId('op', ctx.operationId)) throw new BackupError('INTERNAL')
  await appendAuditEvent(
    tx,
    {
      action: kind,
      phase: 'completed',
      actor: { kind: 'system', identityId: null, label: WORKER_ACTOR.label },
      subject: { clusterId } as never,
      refs: { operationId: ctx.operationId, planId: ctx.plan.planId, planHash: ctx.plan.planHash },
      changes: { ...changes },
      result: { status: 'succeeded', applyOutcome: 'applied' },
    },
    { clock },
  )
}

abstract class RunKind implements OperationKind {
  abstract readonly kind: 'backup.run' | 'backup.verify' | 'restore.drill' | 'restore.execute'
  readonly version = 1
  abstract readonly actionClass: 'low' | 'standard' | 'high' | 'critical'
  readonly verifies = true
  protected readonly d: BackupRunKindDeps

  constructor(deps: BackupRunKindDeps) {
    this.d = deps
  }

  /** One engine activity per cluster at a time, backups and restores alike (ADR-0037 §3). */
  exclusivity(plan: PlanRecord): readonly string[] {
    return [`cluster:${Body.content(plan).text('clusterId')}:backup`]
  }

  /** The start capability and the purpose the run has. */
  protected abstract start(c: Body): {
    readonly capability: NodeCapabilityKey
    readonly purpose: string
  }
  /** The status read that answers everything this run reports. */
  protected status(_c: Body): 'run.status@1' | 'run.status@2' {
    return 'run.status@1'
  }

  /** Kind-specific bindings beyond the node mapping and the capabilities. */
  protected abstract more(plan: PlanRecord, c: Body, e: Body): Promise<ChangedBinding[]>
  /** Refuses the start when the installation has not activated it (throws `BackupError`). */
  protected abstract activated(c: Body, plan: PlanRecord): void

  async checkBindings(plan: PlanRecord): Promise<readonly ChangedBinding[]> {
    let c: Body
    let e: Body
    try {
      c = Body.content(plan)
      e = Body.expected(plan)
    } catch (error) {
      if (error instanceof ContentInvalid) return [{ binding: 'content', actual: 'invalid' }]
      throw error
    }
    try {
      const { mapping, node } = await this.place(c.text('clusterId'), e.text('nodeId'))
      const changed: ChangedBinding[] = []
      for (const key of ['localName', 'systemIdentifier'] as const) {
        if (mapping[key] !== e.text(key))
          changed.push({ binding: key, expected: e.text(key), actual: mapping[key] })
      }
      requireCapabilities(node, this.needed(c))
      return [...changed, ...(await this.more(plan, c, e))]
    } catch (error) {
      // A policy that names another node for drills by now is a refusal of the backup domain.
      if (error instanceof NodeError || error instanceof BackupError)
        return [{ binding: 'node', actual: error.code.toLowerCase() }]
      if (error instanceof ContentInvalid) return [{ binding: 'content', actual: 'invalid' }]
      throw error
    }
  }

  /** The cluster on the node the plan names. */
  protected place(clusterId: string, nodeId: string): ReturnType<typeof mapCluster> {
    return mapCluster(this.d.store, clusterId, this.d.clock.nowMs(), { nodeId })
  }

  protected cluster(c: Body): JsonObject {
    return { localName: c.text('localName'), systemIdentifier: c.text('systemIdentifier') }
  }

  protected job(
    ctx: ExecutionContext,
    capability: NodeCapabilityKey,
    args: JsonObject,
    /** Another node than the plan's; reads only. */
    readFrom?: string,
  ): Promise<JobEnd> {
    const c = Body.content(ctx.plan)
    const apply = NODE_CAPABILITIES[capability].kind === 'apply'
    if (apply && readFrom !== undefined) throw new BackupError('INTERNAL')
    return runJob(
      this.d,
      {
        nodeId: readFrom ?? c.text('nodeId'),
        operationId: ctx.operationId,
        capability,
        args: () => args,
        windowSeconds: apply ? APPLY_JOB_SECONDS : READ_JOB_SECONDS,
      },
      ctx.signal,
      ctx.leaseOwner,
      apply ? ctx.readmit : undefined,
    )
  }

  /** What the node must accept for this plan (checked again at acceptance). */
  protected needed(_c: Body): readonly NodeCapabilityKey[] {
    return RUN_CAPABILITIES[this.kind] ?? []
  }

  /** The start job's arguments; `prepared` is what `prepare` found for this one operation. */
  protected abstract startArgs(c: Body, prepared: JsonObject): JsonObject

  /** Inserts the run (and what goes with it) before the start job, in one transaction. */
  protected async begin(
    _tx: Tx,
    _ctx: ExecutionContext,
    _c: Body,
    _prepared: JsonObject,
  ): Promise<void> {}

  async execute(ctx: ExecutionContext): Promise<ExecutionOutcome> {
    let c: Body
    try {
      c = Body.content(ctx.plan)
    } catch {
      return 'not_applied'
    }
    try {
      this.activated(c, ctx.plan)
    } catch (error) {
      if (error instanceof BackupError) {
        return {
          outcome: 'not_applied',
          errorCode: error.code,
          ...(error.details === undefined ? {} : { detail: error.details }),
        }
      }
      throw error
    }
    const { capability, purpose } = this.start(c)
    // Per operation, never on the kind (one instance serves every operation of the worker).
    const prepared = await this.prepare(ctx, c)
    if ('refused' in prepared) return prepared.refused
    try {
      await this.d.store.transaction(`backups.kind.${this.kind}.begin`, async (tx) => {
        // One open run per cluster: a row nobody can finish any more must not refuse this one.
        await closeReleasedRuns(tx, c.text('clusterId'))
        await tx.query(
          'backups.kind.run.insert',
          `INSERT INTO backups.runs (run_id, cluster_id, repository_id, node_id, purpose, kind, operation_id, state)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'starting')`,
          [
            c.id('run', 'runId'),
            c.id('cls', 'clusterId'),
            c.textOrNull('repositoryId'),
            c.id('nod', 'nodeId'),
            purpose,
            purpose === 'backup' ? c.text('kind') : null,
            ctx.operationId,
          ],
        )
        await this.begin(tx, ctx, c, prepared.facts)
      })
    } catch (error) {
      if (error instanceof ControlStoreError && error.sqlstate === '23505') {
        return {
          outcome: 'not_applied',
          errorCode: 'REGISTRY_CONFLICT',
          detail: { reason: 'run_active' },
        }
      }
      if (error instanceof ControlStoreError && error.sqlstate?.startsWith('EX'))
        return 'not_applied'
      throw error
    }
    const args = this.startArgs(c, prepared.facts)
    const end = await this.job(ctx, capability, args)
    const runId = c.text('runId')
    if (end.end === 'succeeded') {
      await this.d.store.query(
        'backups.kind.run.started',
        `UPDATE backups.runs SET state = 'running', start_job_id = $2, start_args_hash = $3, started_at = $4,
                last_status_at = clock_timestamp()
          WHERE run_id = $1 AND state = 'starting'`,
        [
          runId,
          end.jobId,
          argsHashOf(args),
          String(end.result['startedAt'] ?? new Date(this.d.clock.nowMs()).toISOString()),
        ],
      )
      return 'applied'
    }
    const outcome = repositoryOutcome(outcomeOf(end, capability) ?? 'unknown')
    // A start whose effect may have begun is not known to have failed: the run stays `unknown`, never retried.
    await this.d.store.query(
      'backups.kind.run.not_started',
      `UPDATE backups.runs SET state = $2, start_job_id = nullif($3, ''), start_args_hash = $4,
              finished_at = CASE WHEN $2 = 'failed' THEN clock_timestamp() END, error_code = $5
        WHERE run_id = $1 AND state = 'starting'`,
      [
        runId,
        outcome === 'unknown' ? 'unknown' : 'failed',
        end.jobId,
        end.jobId === '' ? null : argsHashOf(args),
        typeof outcome === 'object'
          ? outcome.errorCode
          : outcome === 'unknown'
            ? null
            : 'NODE_CAPABILITY_FAILED',
      ],
    )
    await this.failed(c, outcome)
    return outcome
  }

  /** A check before anything starts (restores: `restore.prepare@1`): refused, or the facts the start needs. */
  protected async prepare(
    _ctx: ExecutionContext,
    _c: Body,
  ): Promise<{ readonly refused: ExecutionOutcome } | { readonly facts: JsonObject }> {
    return { facts: {} }
  }

  /** Records what a refused or unknown start means for the kind's own rows. */
  protected async failed(_c: Body, _outcome: ExecutionOutcome): Promise<void> {}

  /**
   * Observes the run until it is over: one `run.status@1` job per look,
   * bound to the job that started it, with growing pauses. The terminal
   * statement is node-signed; the run row records it.
   */
  protected async observe(
    ctx: ExecutionContext,
    c: Body,
    limit: number = this.observeLimit(ctx, c),
    /** What the system started by itself gives way to what somebody asked for. */
    yields: boolean = ctx.plan.actor.kind === 'system',
  ): Promise<JsonObject | 'aborted' | 'gone' | 'wanted'> {
    const runId = c.text('runId')
    const { rows } = await this.d.store.query(
      'backups.kind.run.read',
      'SELECT start_job_id, start_args_hash, started_at, state FROM backups.runs WHERE run_id = $1',
      [runId],
    )
    const row = rows[0]
    const startJobId = row?.textOrNull('start_job_id') ?? null
    const startArgsHash = row?.textOrNull('start_args_hash') ?? null
    if (startJobId === null || startArgsHash === null) return 'gone'
    const startedAt = row?.dateOrNull('started_at')?.getTime() ?? this.d.clock.nowMs()
    let pause = this.d.statusPollMs ?? 30_000
    for (;;) {
      if (ctx.signal.aborted) return 'aborted'
      const status = await this.statusOnce(ctx, runId, startJobId, startArgsHash)
      if (status !== undefined && TERMINAL.has(String(status['state']))) return status
      if (this.d.clock.nowMs() - startedAt > limit) return 'gone'
      // The node is asked ever less often; whether somebody waits is looked up all the time.
      for (let left = pause; left > 0 && !ctx.signal.aborted; left -= 30_000) {
        if (
          yields &&
          (this.#untilPassed(c) || this.scheduleOff(ctx.plan) || (await this.#othersWait(ctx, c)))
        )
          return 'wanted'
        await sleep(Math.min(left, 30_000), ctx.signal)
      }
      pause = Math.min(pause * 2, 5 * 60_000)
    }
  }

  /** A run of the schedule that waited too long would run into the host's other work. */
  protected startPassed(plan: PlanRecord): boolean {
    return (
      plan.actor.kind === 'system' &&
      this.d.clock.nowMs() - Date.parse(String(plan.body['createdAt'])) > SCHEDULED_START_MS
    )
  }

  /** A drill of the schedule that was switched off: it does not start, and one that runs is stopped. */
  protected scheduleOff(plan: PlanRecord): boolean {
    return (
      this.kind === 'restore.drill' &&
      plan.actor.kind === 'system' &&
      !drillsScheduled(this.d.execution())
    )
  }

  /** The time by which a run of the schedule is over, because the host then has other work. */
  #untilPassed(c: Body): boolean {
    const until = c.textOrNull('until')
    return until !== null && this.d.clock.nowMs() >= Date.parse(until)
  }

  /**
   * Whether something somebody asked for waits for this one: an operation on the cluster's backups, a
   * check or a drill anywhere (they share one lane of the worker, so nothing records that it waits),
   * or a restore.
   */
  async #othersWait(ctx: ExecutionContext, c: Body): Promise<boolean> {
    const { rows } = await this.d.store.query(
      'backups.kind.run.others_wait',
      `SELECT 1 AS one FROM operations.operations o
         JOIN operations.operation_events w
           ON w.event_id = (SELECT max(e.event_id) FROM operations.operation_events e
                             WHERE e.operation_id = o.operation_id AND e.kind IN ('locks_waiting', 'locks_acquired'))
        WHERE o.state = 'queued' AND o.actor_kind <> 'system'
          AND w.kind = 'locks_waiting' AND w.detail ->> 'blockingOperationId' = $1
       UNION ALL
       SELECT 1 FROM operations.operations q
        WHERE q.kind IN ('backup.verify', 'restore.drill') AND q.actor_kind <> 'system'
          AND (q.state = 'queued' AND NOT ${HELD_BACK}
               -- Somebody asked for its verification again.
               OR q.state = 'needs_attention' AND EXISTS (
                 SELECT 1 FROM recovery.verification_retries v
                  WHERE v.operation_id = q.operation_id AND v.started_at IS NULL))
       UNION ALL
       SELECT 1 FROM (${restoreComing('$2')}) coming
        LIMIT 1`,
      [ctx.operationId, c.text('clusterId')],
    )
    return rows.length > 0
  }

  /**
   * Cancels the run and waits for its end; the engine gets 90 seconds, then its unit is killed. While
   * no cancel arrives the run goes on and keeps the cluster's backups, so it is asked again.
   */
  protected async cancelRun(
    ctx: ExecutionContext,
    c: Body,
  ): Promise<JsonObject | 'aborted' | 'gone'> {
    for (;;) {
      const canceled = await this.job(ctx, 'run.cancel@1', { runId: c.text('runId') })
      if (ctx.signal.aborted) return 'aborted'
      const { rows } = await this.d.store.query(
        'backups.kind.run.running_for',
        `SELECT (extract(epoch FROM clock_timestamp() - started_at) * 1000)::float8 AS ms FROM backups.runs WHERE run_id = $1`,
        [c.text('runId')],
      )
      const ms = Number(rows[0]?.json('ms') ?? 0)
      const stopped = canceled.end === 'succeeded'
      // Without an answer one more look: the run may have ended, by the cancel or by itself.
      const end = await this.observe(ctx, c, stopped ? ms + 5 * 60_000 : -1, false)
      if (end !== 'gone') return end === 'wanted' ? 'gone' : end
      if (stopped || ms > this.observeLimit(ctx, c)) return 'gone'
      await sleep(this.d.statusPollMs ?? 30_000, ctx.signal)
    }
  }

  /**
   * Whether this operation asked its own run to stop before its limit, for something that waited:
   * how the run ended then says nothing about the backup. A cancel whose answer was lost
   * counts, because it may have stopped the run; one the node never got or refused did not, so a
   * run that ended as failed beside it failed by itself. Read from the records, so that a worker that
   * takes the verification over sees it too. The engine reports such a run as failed.
   */
  protected async gaveWay(
    ctx: ExecutionContext,
    c: Body,
    status: JsonObject | 'gone',
  ): Promise<boolean> {
    if (ctx.plan.actor.kind !== 'system') return false
    if (status !== 'gone' && status['state'] === 'succeeded') return false
    const { rows } = await this.d.store.query(
      'backups.kind.run.gave_way',
      `SELECT j.job_id, j.first_dispatched_at IS NOT NULL AS sent FROM nodes.jobs j JOIN backups.runs r ON r.run_id = $2
        WHERE j.operation_id = $1 AND j.capability = 'run.cancel@1'
          AND j.created_at < r.started_at + $3::float8 * interval '1 millisecond'
        ORDER BY j.created_at`,
      [ctx.operationId, c.text('runId'), this.observeLimit(ctx, c)],
    )
    // Nobody saw the run end: it was stopped only if the node took the order.
    if (status === 'gone') {
      for (const row of rows) {
        const end = await judgedEnd(this.d, row.text('job_id'), 'run.cancel@1')
        if (end?.end === 'succeeded') return true
      }
      return false
    }
    // The first one that may have reached the run decides: a later one finds it ended by the first.
    for (const row of rows) {
      if (!row.bool('sent')) continue
      const end = await judgedEnd(this.d, row.text('job_id'), 'run.cancel@1')
      if (end?.end === 'rejected') continue
      return !(
        end?.end === 'succeeded' &&
        ['already_finished', 'not_found'].includes(String(end.result['state']))
      )
    }
    return false
  }

  protected observeLimit(_ctx: ExecutionContext, c: Body): number {
    const { purpose } = this.start(c)
    return this.d.observeLimitMs?.(purpose) ?? (RUNTIME_MAX_MS[purpose] ?? 3_600_000) + 10 * 60_000
  }

  /** One status read; undefined when the node could not be asked. */
  protected async statusOnce(
    ctx: ExecutionContext,
    runId: string,
    startJobId: string,
    startArgsHash: string,
  ): Promise<JsonObject | undefined> {
    const end = await this.job(ctx, this.status(Body.content(ctx.plan)), {
      runId,
      startJobId,
      startArgsHash,
    })
    return end.end === 'succeeded' ? this.recordStatus(runId, end) : undefined
  }

  /** Records a status answer in the run row (node-signed): state, exit code, progress, outcome. */
  protected async recordStatus(
    runId: string,
    end: { readonly result: JsonObject },
  ): Promise<JsonObject> {
    const status = end.result
    const state = String(status['state'])
    await this.d.store.query(
      'backups.kind.run.status',
      `UPDATE backups.runs
          SET state = CASE WHEN $2 IN ('succeeded', 'failed', 'canceled', 'lost') THEN $2
                           WHEN $2 = 'not_found' THEN 'lost' ELSE 'running' END,
              finished_at = CASE WHEN $2 IN ('succeeded', 'failed', 'canceled', 'lost', 'not_found')
                                 THEN coalesce($3::timestamptz, clock_timestamp()) END,
              last_status_at = clock_timestamp(), exit_code = $4, progress = $5, outcome = $6
        WHERE run_id = $1 AND state IN ('starting', 'running', 'unknown')`,
      [
        runId,
        state,
        typeof status['finishedAt'] === 'string' ? status['finishedAt'] : null,
        typeof status['exitCode'] === 'number' ? status['exitCode'] : null,
        status['progress'] === null || status['progress'] === undefined
          ? null
          : JSON.stringify(status['progress']),
        status['outcome'] === null || status['outcome'] === undefined
          ? null
          : JSON.stringify(status['outcome']),
      ],
    )
    return status
  }

  abstract verify(ctx: ExecutionContext): Promise<VerificationResult>

  /**
   * After a lost worker: the start job's own statement decides; an unknown
   * start is settled and the node's run record is asked (`run.status@1`
   * with no record means it never started). Never starts the run again.
   */
  async reconcile(ctx: ExecutionContext): Promise<ReconcileOutcome> {
    const { capability } = this.start(Body.content(ctx.plan))
    const runId = Body.content(ctx.plan).text('runId')
    const { rows } = await this.d.store.query(
      'backups.kind.run.own_job',
      `SELECT job_id, args_hash FROM nodes.jobs WHERE operation_id = $1 AND capability = $2
        ORDER BY created_at DESC LIMIT 1`,
      [ctx.operationId, capability],
    )
    const job = rows[0]
    if (job === undefined) {
      // No start job was ever created: the run never started, and its row must not stay open
      // (one open run blocks every later run of the cluster: review finding C-4).
      await this.settleRow(runId, 'failed', 'NOT_STARTED')
      await this.failed(Body.content(ctx.plan), 'not_applied')
      return 'not_applied'
    }
    const jobId = job.text('job_id')
    const argsHash = job.text('args_hash')
    // Bind the row to its start job, so status reads find the run on the node.
    await this.d.store.query(
      'backups.kind.run.bind_start',
      `UPDATE backups.runs SET start_job_id = coalesce(start_job_id, $2), start_args_hash = coalesce(start_args_hash, $3)
        WHERE run_id = $1 AND state IN ('starting', 'unknown')`,
      [runId, jobId, argsHash],
    )
    const end = await settleJob(this.d, jobId, capability, ctx.signal)
    if (ctx.signal.aborted) return 'unknown'
    if (end.end === 'succeeded') {
      await this.d.store.query(
        'backups.kind.run.reconciled_started',
        `UPDATE backups.runs SET state = 'running',
                started_at = coalesce(started_at, $2::timestamptz, clock_timestamp()), last_status_at = clock_timestamp()
          WHERE run_id = $1 AND state IN ('starting', 'unknown')`,
        [runId, typeof end.result['startedAt'] === 'string' ? end.result['startedAt'] : null],
      )
      return 'applied'
    }
    const outcome = outcomeOf(end, capability)
    if (outcome !== 'unknown') {
      await this.settleRow(runId, 'failed', 'NODE_CAPABILITY_FAILED')
      await this.failed(Body.content(ctx.plan), 'not_applied')
      return notStarted(end, capability)
    }
    // The start's own statement is lost: the node's run record decides (never a second start).
    const asked = await this.job(ctx, this.status(Body.content(ctx.plan)), {
      runId,
      startJobId: jobId,
      startArgsHash: argsHash,
    })
    // What has to be repaired before the node can be asked again.
    if (asked.end !== 'succeeded') return { outcome: 'unknown', reason: nodeFailureReason(asked) }
    const status = await this.recordStatus(runId, asked)
    if (status['state'] === 'not_found') {
      await this.failed(Body.content(ctx.plan), 'not_applied')
      return notStarted(end, capability)
    }
    return 'applied'
  }

  /** Ends a run row that never started or whose start was refused. */
  protected async settleRow(runId: string, state: 'failed', errorCode: string): Promise<void> {
    await this.d.store.query(
      'backups.kind.run.settle',
      `UPDATE backups.runs SET state = $2, finished_at = clock_timestamp(), error_code = $3
        WHERE run_id = $1 AND state IN ('starting', 'unknown')`,
      [runId, state, errorCode],
    )
  }
}

/** `backup.run`: a supervised backup run into one repository. */
export class BackupRunKind extends RunKind {
  readonly kind = 'backup.run'
  readonly actionClass = 'standard'

  protected start() {
    return { capability: 'backup.run@1' as const, purpose: 'backup' }
  }

  protected activated(_c: Body, plan: PlanRecord): void {
    requireBackupExecution(this.d.execution(), tierOf(plan))
  }

  protected async more(_plan: PlanRecord, c: Body, e: Body): Promise<ChangedBinding[]> {
    const r = await getRepository(this.d.store, c.text('repositoryId'))
    if (r === undefined || r.state === 'retired')
      return [{ binding: 'repository', actual: 'retired' }]
    const changed: ChangedBinding[] = []
    if (r.revision !== e.int('repositoryRevision'))
      changed.push({ binding: 'repositoryRevision', actual: r.revision })
    if (r.ownership !== e.text('ownership'))
      changed.push({ binding: 'ownership', actual: r.ownership })
    return changed
  }

  protected startArgs(c: Body): JsonObject {
    return {
      cluster: this.cluster(c),
      repository: repositoryArg(c),
      runId: c.text('runId'),
      kind: c.text('kind'),
      databases: (c.raw('databases') as JsonValue[] | undefined) ?? [],
    }
  }

  /** The node-signed end of a run whose row says it succeeded. */
  private async succeeded(runId: string): Promise<JsonObject | undefined> {
    const { rows } = await this.d.store.query(
      'backups.kind.run.succeeded',
      `SELECT outcome FROM backups.runs WHERE run_id = $1 AND state = 'succeeded' AND outcome IS NOT NULL`,
      [runId],
    )
    const outcome = rows[0]?.json('outcome') as JsonValue | undefined
    return outcome === undefined ? undefined : { state: 'succeeded', outcome: obj(outcome) }
  }

  verify(ctx: ExecutionContext): Promise<VerificationResult> {
    return throughOutage(ctx, () => this.#verified(ctx))
  }

  async #verified(ctx: ExecutionContext): Promise<VerificationResult> {
    const c = Body.content(ctx.plan)
    // A run already recorded as succeeded is not asked for again: a retry days later must not
    // fail a good backup because the node is silent or no longer holds the run's record.
    // A backup never gives way, whoever started it.
    const seen =
      (await this.succeeded(c.text('runId'))) ?? (await this.observe(ctx, c, undefined, false))
    const status: JsonObject | 'aborted' | 'gone' = seen === 'wanted' ? 'gone' : seen
    if (status === 'aborted') return 'error'
    // On a retry the time to observe is long over: a silent node proves nothing about the run.
    if (status === 'gone') return ctx.verificationRetry === true ? 'error' : 'failed'
    if (status['state'] !== 'succeeded') return 'failed'
    const label = obj(status['outcome'])['label']
    if (typeof label !== 'string') return 'failed'
    // A run that exited 0 is not a backup: the engine's catalog must list it (architecture.md §6).
    const listed = await refreshRepository(this.d, ctx, c, (cap, args) => this.job(ctx, cap, args))
    if (listed !== 'ok') return { outcome: 'error', reason: 'backup_list_not_read' }
    const { rows } = await this.d.store.query(
      'backups.kind.run.listed',
      `SELECT c.size_bytes, c.kind,
              (SELECT p.size_bytes FROM backups.catalog p
                WHERE p.repository_id = c.repository_id AND p.kind = c.kind AND p.state = 'succeeded'
                  AND p.engine_label <> c.engine_label AND p.started_at < c.started_at
                ORDER BY p.started_at DESC LIMIT 1) AS previous
         FROM backups.catalog c
        WHERE c.repository_id = $1 AND c.engine_label = $2 AND c.state = 'succeeded' AND c.divergence = 'none'
          -- The label the node names must be new: first mirrored after this run's row existed, so an
          -- older backup (or engine-user state naming one) never passes for this run.
          AND c.first_seen_at >= (SELECT r.created_at FROM backups.runs r WHERE r.run_id = $3)`,
      [c.text('repositoryId'), label, c.text('runId')],
    )
    const row = rows[0]
    if (row === undefined) return 'failed'
    const size = row.intOrNull('size_bytes')
    const previous = row.intOrNull('previous')
    const floor = await sizeFloorPercent(this.d.store, c.text('clusterId'))
    if (size !== null && previous !== null && previous > 0 && size * 100 < previous * floor)
      return 'failed'
    await this.d.store.transaction('backups.kind.run.audit', (tx) =>
      auditRun(
        tx,
        this.d.clock,
        ctx,
        'backup.run',
        { runId: c.text('runId'), label, sizeBytes: size },
        c.text('clusterId'),
      ),
    )
    return 'passed'
  }
}

/** A check the system planned starts within this time, or not at all. */
const SCHEDULED_START_MS = 30 * 60_000

/** `backup.verify`: the engine's verify command over one backup; the catalog records the result. */
export class BackupVerifyKind extends RunKind {
  readonly kind = 'backup.verify'
  readonly actionClass = 'low'

  protected start(c: Body) {
    return {
      capability: isSnapshot(c) ? ('backup.verify@2' as const) : ('backup.verify@1' as const),
      purpose: 'verify',
    }
  }

  protected override needed(c: Body): readonly NodeCapabilityKey[] {
    return isSnapshot(c) ? SNAPSHOT_VERIFY_CAPABILITIES : super.needed(c)
  }

  protected activated(_c: Body, plan: PlanRecord): void {
    requireBackupExecution(this.d.execution(), tierOf(plan))
  }

  protected async more(plan: PlanRecord, c: Body): Promise<ChangedBinding[]> {
    if (this.startPassed(plan)) return [{ binding: 'schedule', actual: 'start_time_passed' }]
    const { rows } = await this.d.store.query(
      'backups.kind.verify.bindings',
      `SELECT c.divergence, r.state FROM backups.catalog c JOIN backups.repositories r USING (repository_id)
        WHERE c.backup_id = $1`,
      [c.text('backupId')],
    )
    const row = rows[0]
    if (row === undefined || row.text('state') === 'retired')
      return [{ binding: 'backup', actual: 'gone' }]
    return row.text('divergence') === 'none'
      ? []
      : [{ binding: 'backup', actual: 'missing_in_engine' }]
  }

  protected startArgs(c: Body): JsonObject {
    return {
      cluster: this.cluster(c),
      repository: repositoryArg(c),
      runId: c.text('runId'),
      ...(isSnapshot(c)
        ? { snapshot: c.text('snapshot') }
        : { label: c.textOrNull('label'), snapshot: null }),
    }
  }

  verify(ctx: ExecutionContext): Promise<VerificationResult> {
    return throughOutage(ctx, () => this.#verified(ctx))
  }

  async #verified(ctx: ExecutionContext): Promise<VerificationResult> {
    const c = Body.content(ctx.plan)
    const seen = await this.observe(ctx, c)
    const status: JsonObject | 'aborted' | 'gone' =
      seen === 'wanted' ? await this.cancelRun(ctx, c) : seen
    if (status === 'aborted') return 'error'
    if (await this.gaveWay(ctx, c, status)) return { outcome: 'failed', reason: 'gave_way' }
    const errors = status === 'gone' ? null : obj(status['outcome'])['verifyErrors']
    const passed = status !== 'gone' && status['state'] === 'succeeded' && errors === 0
    const finished =
      status !== 'gone' && (status['state'] === 'succeeded' || status['state'] === 'failed')
    if (finished) {
      await this.d.store.transaction('backups.kind.verify.record', async (tx) => {
        // Recorded once: a repeated verification finds its run there already. What a check found
        // stays when a later one could not read the backup.
        const { rows: recorded } = await tx.query(
          'backups.kind.verify.catalog',
          `UPDATE backups.catalog b SET verification_state = $2, verified_at = clock_timestamp(), verification_run_id = $3
            WHERE b.backup_id = $1 AND b.verification_run_id IS DISTINCT FROM $3
              AND ($4::boolean OR b.verification_state <> 'failed' OR ${UNREAD})
          RETURNING b.backup_id`,
          [
            c.text('backupId'),
            passed ? 'passed' : 'failed',
            c.text('runId'),
            typeof errors === 'number',
          ],
        )
        if (recorded.length === 0) return
        await auditRun(
          tx,
          this.d.clock,
          ctx,
          'backup.verify',
          {
            backupId: c.text('backupId'),
            runId: c.text('runId'),
            verification: passed ? 'passed' : 'failed',
          },
          c.text('clusterId'),
        )
      })
    }
    if (passed) return 'passed'
    const found = typeof errors === 'number' && errors > 0
    // pgBackRest's count holds more than damaged files: gaps of the archive, an unlisted archive.
    const damaged = isSnapshot(c) ? 'backup_damaged' : 'backup_check_failed'
    return { outcome: 'failed', reason: found ? damaged : 'backup_not_read' }
  }
}

/** Whether a verification reads a restic snapshot; the plan then names no pgBackRest label. */
function isSnapshot(c: Body): boolean {
  return c.textOrNull('snapshot') !== null
}

/** A run the node proves was never started: not applied, and why. */
function notStarted(end: JobEnd, capability: NodeCapabilityKey): NotApplied | 'not_applied' {
  const outcome = repositoryOutcome(outcomeOf(end, capability) ?? 'unknown')
  return typeof outcome === 'object' || outcome === 'not_applied'
    ? outcome
    : {
        outcome: 'not_applied',
        errorCode: 'NODE_CAPABILITY_FAILED',
        detail: { capability, jobId: end.jobId, reason: nodeFailureReason(end) },
      }
}

/** A node failure that names the repository's state is the repository's code (VC-061). */
function repositoryOutcome(outcome: ExecutionOutcome): ExecutionOutcome {
  if (typeof outcome !== 'object' || outcome.errorCode !== 'NODE_CAPABILITY_FAILED') return outcome
  const reason = outcome.detail?.['reason']
  return typeof reason === 'string' && REPOSITORY_STATES.has(reason)
    ? { ...outcome, errorCode: 'BACKUP_REPOSITORY_UNAVAILABLE' }
    : outcome
}

/** The tier the plan bound in its subject; a missing tier is unknown and the activation check treats it as production. */
function tierOf(plan: PlanRecord): 'prod' | 'nonprod' | undefined {
  const subject = plan.body['subject']
  const t = isJsonObject(subject) ? subject['tier'] : undefined
  return t === 'prod' || t === 'nonprod' ? t : undefined
}

function repositoryArg(c: Body): JsonObject {
  const r = obj(c.raw('repository'))
  return {
    repositoryId: String(r['repositoryId']),
    engine: String(r['engine']),
    stanza: typeof r['stanza'] === 'string' ? r['stanza'] : null,
    repoIndex: typeof r['repoIndex'] === 'number' ? r['repoIndex'] : null,
  }
}

async function sizeFloorPercent(store: ControlStore, clusterId: string): Promise<number> {
  const { rows } = await store.query(
    'backups.kind.size_floor',
    `SELECT (body ->> 'sizeFloorPercent')::int AS floor FROM backups.policies WHERE cluster_id = $1 AND state = 'active'`,
    [clusterId],
  )
  const floor = rows[0]?.intOrNull('floor') ?? null
  return floor === null || floor < 1 || floor > 100 ? 50 : floor
}

/** Reads one repository's engine catalog through the node and reconciles the mirror. */
export async function refreshRepository(
  d: Pick<BackupRunKindDeps, 'store' | 'clock'>,
  ctx: ExecutionContext,
  c: Body,
  job: (capability: NodeCapabilityKey, args: JsonObject) => Promise<JobEnd>,
): Promise<RefreshOutcome> {
  const repositoryId = c.text('repositoryId')
  const repo = await getRepository(d.store, repositoryId)
  if (repo === undefined || repo.state === 'retired')
    return { repositoryId, errorCode: 'BACKUP_REPOSITORY_UNAVAILABLE', reason: 'retired' }
  const args = {
    cluster: { localName: c.text('localName'), systemIdentifier: c.text('systemIdentifier') },
    repository: {
      repositoryId,
      engine: repo.engine,
      stanza: repo.stanza,
      repoIndex: repo.repoIndex,
    },
  }
  // By the last hello, also while the node is silent: an agent that pages is never read as one that caps.
  const offered = await offeredCapabilities(d.store, c.text('nodeId'))
  const listing = await readListing(job, args, offered.has('backup.list@2'))
  if (!listing.ok) {
    const { end } = listing
    const outcome = repositoryOutcome(outcomeOf(end, listing.capability) ?? 'unknown')
    const failure = {
      errorCode: typeof outcome === 'object' ? outcome.errorCode : 'NODE_CAPABILITY_FAILED',
      reason: nodeFailureReason(end),
    }
    await d.store.transaction('backups.kind.refresh.failed', (tx) =>
      reconcileCatalog(tx, {
        repositoryId,
        clusterId: repo.clusterId,
        engine: repo.engine,
        clusterSystemIdentifier: c.text('systemIdentifier'),
        jobId: end.jobId === '' ? null : end.jobId,
        result: {
          engineVersion: null,
          stanza: { status: 'error', message: '', systemIdentifier: null, cipher: 'unknown' },
          backups: [],
          archive: [],
          truncated: false,
        },
        failure,
        archive: null,
        nowMs: d.clock.nowMs(),
      }),
    )
    return { repositoryId, ...failure }
  }
  const archive = await latestArchive(d.store, repo.clusterId)
  const outcome = await d.store.transaction('backups.kind.refresh.reconcile', async (tx) => {
    for (const read of listing.jobs) {
      await recordObservation(tx, {
        jobId: read.jobId,
        nodeId: c.text('nodeId'),
        clusterId: repo.clusterId,
        capability: read.capability,
        argsHash: argsHashOf(read.args),
        operationId: ctx.operationId,
        result: read.result,
      })
    }
    return reconcileCatalog(tx, {
      repositoryId,
      clusterId: repo.clusterId,
      engine: repo.engine,
      clusterSystemIdentifier: c.text('systemIdentifier'),
      jobId: listing.jobs[listing.jobs.length - 1]?.jobId ?? null,
      result: listing.result,
      archive,
      nowMs: d.clock.nowMs(),
    })
  })
  return outcome.outcome === 'failed'
    ? {
        repositoryId,
        errorCode: outcome.errorCode ?? 'BACKUP_REPOSITORY_UNAVAILABLE',
        reason: outcome.reason ?? 'not_mirrored',
      }
    : 'ok'
}

/** One repository's refresh: `ok`, or why it was not mirrored (VC-061: a refresh names it). */
export type RefreshOutcome =
  | 'ok'
  | { readonly repositoryId: string; readonly errorCode: string; readonly reason: string }

/** `backup.catalog.refresh` (inline, low): reads every observed repository of the cluster. */
export class CatalogRefreshKind implements OperationKind {
  readonly kind = 'backup.catalog.refresh'
  readonly version = 1
  readonly actionClass = 'low'
  readonly verifies = true
  readonly #d: BackupRunKindDeps

  constructor(deps: BackupRunKindDeps) {
    this.#d = deps
  }

  exclusivity(): readonly string[] {
    return []
  }

  async checkBindings(plan: PlanRecord): Promise<readonly ChangedBinding[]> {
    try {
      const c = Body.content(plan)
      const { node } = await mapCluster(this.#d.store, c.text('clusterId'), this.#d.clock.nowMs(), {
        nodeId: c.text('nodeId'),
      })
      requireCapabilities(node, RUN_CAPABILITIES['backup.catalog.refresh'] ?? [])
      return []
    } catch (error) {
      if (error instanceof NodeError) return [{ binding: 'node', actual: error.code.toLowerCase() }]
      if (error instanceof ContentInvalid) return [{ binding: 'content', actual: 'invalid' }]
      throw error
    }
  }

  async execute(ctx: ExecutionContext): Promise<ExecutionOutcome> {
    const c = Body.content(ctx.plan)
    const { rows } = await this.#d.store.query(
      'backups.kind.refresh.repositories',
      `SELECT repository_id FROM backups.repositories
        WHERE cluster_id = $1 AND state <> 'retired' AND ownership <> 'external' ORDER BY priority, repository_id`,
      [c.text('clusterId')],
    )
    await this.#archiveStatus(ctx, c)
    let ok = 0
    const failures: JsonObject[] = []
    for (const row of rows) {
      const body = new Body({
        ...(ctx.plan.body['content'] as JsonObject),
        repositoryId: row.text('repository_id'),
      })
      const outcome = await refreshRepository(this.#d, ctx, body, (capability, args) =>
        runJob(
          this.#d,
          {
            nodeId: c.text('nodeId'),
            operationId: ctx.operationId,
            capability,
            args: () => args,
            windowSeconds: READ_JOB_SECONDS,
          },
          ctx.signal,
          ctx.leaseOwner,
        ),
      )
      if (outcome === 'ok') ok++
      else failures.push({ ...outcome })
    }
    if (rows.length === 0) return 'not_applied'
    if (ok === rows.length) return 'applied'
    if (ok > 0) return 'partially_applied'
    // No repository was read: the first one's code names the operation's failure.
    return {
      outcome: 'not_applied',
      errorCode: String(failures[0]?.['errorCode']),
      // Its reason too: the operation shows the next step of that reason.
      detail: { reason: String(failures[0]?.['reason']), repositories: failures },
    }
  }

  /**
   * VC-062: the archive's time comes from the node's `wal.archive_status@1` observation, which
   * only an inspection recorded; without it no point in time was ever offered. The refresh reads
   * it first, so the listing that follows holds the archiver's last segment. A node that cannot
   * answer leaves the time unknown (the selection then says `archive_time_unknown`).
   */
  async #archiveStatus(ctx: ExecutionContext, c: Body): Promise<void> {
    const args = {
      cluster: { localName: c.text('localName'), systemIdentifier: c.text('systemIdentifier') },
    }
    const end = await runJob(
      this.#d,
      {
        nodeId: c.text('nodeId'),
        operationId: ctx.operationId,
        capability: 'wal.archive_status@1',
        args: () => args,
        windowSeconds: READ_JOB_SECONDS,
      },
      ctx.signal,
      ctx.leaseOwner,
    )
    if (end.end !== 'succeeded') return
    await this.#d.store.transaction('backups.kind.refresh.archive', (tx) =>
      recordObservation(tx, {
        jobId: end.jobId,
        nodeId: c.text('nodeId'),
        clusterId: c.text('clusterId'),
        capability: 'wal.archive_status@1',
        argsHash: argsHashOf(args),
        operationId: ctx.operationId,
        result: end.result,
      }),
    )
  }

  async verify(ctx: ExecutionContext): Promise<VerificationResult> {
    const { rows } = await this.#d.store.query(
      'backups.kind.refresh.verify',
      `SELECT x.outcome,
              CASE WHEN r.observed ->> 'reconciliationId' = x.reconciliation_id
                   THEN r.observed ->> 'reason' ELSE 'read_again_since' END AS reason
         FROM backups.reconciliations x
         JOIN nodes.jobs j ON j.job_id = x.job_id
         JOIN backups.repositories r ON r.repository_id = x.repository_id
        WHERE j.operation_id = $1 ORDER BY (x.outcome = 'failed') DESC, r.priority, r.repository_id`,
      [ctx.operationId],
    )
    const read = rows.filter((row) => row.text('outcome') === 'ok').length
    if (rows.length > 0 && read === rows.length) return 'passed'
    // The first repository that was not read, or not completely, names the reason.
    const reason = rows.find((row) => row.text('outcome') !== 'ok')?.textOrNull('reason') ?? null
    const outcome = read > 0 ? 'partial' : 'failed'
    return reason === null ? outcome : { outcome, reason }
  }

  async reconcile(): Promise<ReconcileOutcome> {
    // A read changes nothing on the host; what it recorded is in the mirror. A worker that
    // stopped before the end (a restart, or an error it reported) comes here.
    return {
      outcome: 'not_applied',
      errorCode: 'NODE_CAPABILITY_FAILED',
      detail: { reason: 'worker_interrupted' },
    }
  }
}

// ----- restores -----

function restoreTarget(c: Body): JsonObject {
  const s = obj(c.raw('source'))
  const pit = typeof s['pointInTime'] === 'string' ? s['pointInTime'] : null
  // The planner refuses a label the node cannot take (PGBACKREST_LABEL); a missing one here is content damage.
  if (typeof s['label'] !== 'string' || !PGBACKREST_LABEL.test(s['label'])) {
    throw new ContentInvalid('source.label')
  }
  return {
    label: s['label'],
    time: pit,
    lsn: null,
    timeline: typeof s['timeline'] === 'number' ? s['timeline'] : null,
  }
}

abstract class RestoreRunKind extends RunKind {
  protected abstract purpose(): 'drill' | 'recovery'

  /** A drill counts; a recovery, and a drill that started before the count existed, do not. */
  #counted(c: Body): boolean {
    return ((c.raw('checks') as JsonValue[] | undefined) ?? []).includes('census')
  }

  protected start(c: Body) {
    return {
      capability: this.#counted(c)
        ? ('restore.execute@2' as const)
        : ('restore.execute@1' as const),
      purpose: 'restore',
    }
  }

  protected override status(c: Body) {
    return this.#counted(c) ? ('run.status@2' as const) : ('run.status@1' as const)
  }

  protected activated(): void {
    requireRestoreExecution(this.d.execution(), this.purpose())
  }

  protected async more(plan: PlanRecord, c: Body, e: Body): Promise<ChangedBinding[]> {
    if (this.scheduleOff(plan)) return [{ binding: 'schedule', actual: 'switched_off' }]
    if (this.startPassed(plan)) return [{ binding: 'schedule', actual: 'start_time_passed' }]
    const r = await getRepository(this.d.store, c.text('repositoryId'))
    if (r === undefined || r.state === 'retired')
      return [{ binding: 'repository', actual: 'retired' }]
    const changed: ChangedBinding[] = []
    // A drill planned before the count existed would restore everything and prove nothing.
    if (this.purpose() === 'drill' && !this.#counted(c))
      changed.push({ binding: 'checks', actual: 'census' })
    if (r.revision !== e.int('repositoryRevision'))
      changed.push({ binding: 'repositoryRevision', actual: r.revision })
    const { rows } = await this.d.store.query(
      'backups.kind.restore.source',
      `SELECT verification_state, verified_at, divergence FROM backups.catalog WHERE backup_id = $1`,
      [e.text('backupId')],
    )
    const b = rows[0]
    if (b === undefined || b.text('divergence') !== 'none')
      changed.push({ binding: 'backup', actual: 'missing' })
    // The WAL the plan counted on must still be listed (review finding C-6): the coverage of the
    // source's timeline in this repository reaches the bound end, and a point in time is still
    // inside the archived window.
    const source = obj(c.raw('source'))
    const walTo = typeof source['walTo'] === 'string' ? source['walTo'] : null
    // The archive went on under a new timeline since: the history the plan meant is not today's.
    const coverage = await listCoverage(this.d.store, c.text('clusterId'))
    const planned = typeof source['timeline'] === 'number' ? source['timeline'] : null
    if (beforeTimelineChange(planned, coverage)) {
      changed.push({ binding: 'timeline', expected: planned, actual: highestTimeline(coverage) })
    }
    const pit = typeof source['pointInTime'] === 'string' ? Date.parse(source['pointInTime']) : null
    if (walTo !== null || pit !== null) {
      const timeline = planned ?? 1
      const range = coverage.find(
        (r) => r.repositoryId === c.text('repositoryId') && r.timeline === timeline,
      )
      const max = range?.maxSegment ?? null
      if (walTo !== null && (max === null || lsnValue(segmentLsn(max)) < lsnValue(walTo))) {
        changed.push({
          binding: 'walTo',
          expected: walTo,
          actual: max === null ? null : segmentLsn(max),
        })
      }
      const archivedAt = range?.maxArchivedAt?.getTime() ?? null
      if (pit !== null && (archivedAt === null || archivedAt < pit)) {
        changed.push({ binding: 'pointInTime', actual: 'outside_window' })
      }
    }
    // A recovery is bound to the target's placement and generation at planning (review C-9).
    const targetId = c.textOrNull('targetId')
    if (targetId !== null && e.raw('targetGeneration') !== undefined) {
      const { rows: t } = await this.d.store.query(
        'backups.kind.restore.placement',
        `SELECT t.generation, p.placement_id FROM registry.targets t
           LEFT JOIN registry.placements p ON p.target_id = t.target_id AND p.valid_to IS NULL
          WHERE t.target_id = $1`,
        [targetId],
      )
      if (
        t[0]?.int('generation') !== e.int('targetGeneration') ||
        t[0]?.textOrNull('placement_id') !== e.text('placementId')
      ) {
        changed.push({
          binding: 'targetPlacement',
          actual: t[0]?.textOrNull('placement_id') ?? null,
        })
      }
    }
    if (
      b !== undefined &&
      b.text('divergence') === 'none' &&
      (b.text('verification_state') !== e.text('verification') ||
        (b.dateOrNull('verified_at')?.toISOString() ?? null) !== e.textOrNull('verificationAt'))
    ) {
      changed.push({
        binding: 'verification',
        expected: e.text('verification'),
        actual: b.text('verification_state'),
      })
    }
    return changed
  }

  protected override async prepare(
    ctx: ExecutionContext,
    c: Body,
  ): Promise<{ readonly refused: ExecutionOutcome } | { readonly facts: JsonObject }> {
    let target: JsonObject
    try {
      target = restoreTarget(c)
    } catch (error) {
      if (!(error instanceof ContentInvalid)) throw error
      return { refused: { outcome: 'not_applied', errorCode: 'RESTORE_SOURCE_INVALID' } }
    }
    const end = await this.job(ctx, 'restore.prepare@1', {
      cluster: this.cluster(c),
      repository: repositoryArg(c),
      runId: c.text('runId'),
      purpose: this.purpose(),
      target,
    })
    if (end.end !== 'succeeded') {
      const o = outcomeOf(end, 'restore.prepare@1')
      return {
        refused:
          o === undefined || o === 'unknown' || o === 'applied' || o === 'partially_applied'
            ? {
                outcome: 'not_applied',
                errorCode: 'NODE_CAPABILITY_FAILED',
                detail: { capability: 'restore.prepare@1', reason: nodeFailureReason(end) },
              }
            : o,
      }
    }
    const p = end.result
    const refusals = Array.isArray(p['refusals']) ? p['refusals'].map(String) : []
    if (
      refusals.length > 0 ||
      p['scratchFree'] !== true ||
      p['engineCanRead'] !== true ||
      typeof p['port'] !== 'number'
    ) {
      return {
        refused: {
          outcome: 'not_applied',
          errorCode: refusals.includes('repository_missing')
            ? 'BACKUP_REPOSITORY_UNAVAILABLE'
            : refusals.includes('system_identifier_mismatch')
              ? 'RESTORE_TARGET_MISMATCH'
              : 'RESTORE_SOURCE_INVALID',
          detail: { refusals },
        },
      }
    }
    if (p['walContinuous'] === false) {
      return {
        refused: {
          outcome: 'not_applied',
          errorCode: 'RESTORE_SOURCE_INVALID',
          detail: { refusals: ['wal_not_continuous'] },
        },
      }
    }
    if (ctx.plan.actor.kind === 'system' && !(await this.#roomToSpare(c, p))) {
      return {
        refused: {
          outcome: 'not_applied',
          errorCode: 'RESTORE_SOURCE_INVALID',
          detail: { refusals: ['space_insufficient'] },
        },
      }
    }
    return { facts: { port: p['port'] } }
  }

  /**
   * A drill nobody watches starts only with twice the cluster's size free. The node asks for the
   * chosen backup and a tenth; the replay grows an old backup to today's size, and the running
   * cluster may live on the same volume. Without a known size it does not start.
   */
  async #roomToSpare(c: Body, prepared: JsonObject): Promise<boolean> {
    const { rows } = await this.d.store.query(
      'backups.kind.drill.size',
      `SELECT max(size_bytes) AS size FROM backups.catalog
        WHERE repository_id = $1 AND state = 'succeeded' AND divergence = 'none'`,
      [c.text('repositoryId')],
    )
    const required = prepared['spaceRequiredBytes']
    const size = Math.max(
      rows[0]?.intOrNull('size') ?? 0,
      typeof required === 'number' ? required : 0,
    )
    const available = prepared['spaceAvailableBytes']
    return size > 0 && typeof available === 'number' && available >= 2 * size
  }

  protected override async begin(
    tx: Tx,
    ctx: ExecutionContext,
    c: Body,
    prepared: JsonObject,
  ): Promise<void> {
    const s = obj(c.raw('source'))
    await tx.query(
      'backups.kind.restore.insert',
      `INSERT INTO backups.restores (restore_id, cluster_id, target_id, purpose, state, repository_id, backup_id,
         point_in_time, timeline, wal_from, wal_to, destination_kind, node_id, run_id, port, plan_id, operation_id)
       VALUES ($1, $2, $3, $4, 'planned', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
        c.id('rst', 'restoreId'),
        c.text('clusterId'),
        c.textOrNull('targetId'),
        this.purpose(),
        c.text('repositoryId'),
        typeof s['backupId'] === 'string' ? s['backupId'] : null,
        typeof s['pointInTime'] === 'string' ? s['pointInTime'] : null,
        typeof s['timeline'] === 'number' ? s['timeline'] : null,
        typeof s['walFrom'] === 'string' ? s['walFrom'] : null,
        typeof s['walTo'] === 'string' ? s['walTo'] : null,
        this.purpose() === 'drill' ? 'scratch' : 'new_cluster',
        c.text('nodeId'),
        c.text('runId'),
        typeof prepared['port'] === 'number' ? prepared['port'] : null,
        ctx.plan.planId,
        ctx.operationId,
      ],
    )
    await tx.query(
      'backups.kind.restore.preparing',
      `UPDATE backups.restores SET state = 'restoring', phases = $2 WHERE restore_id = $1`,
      [
        c.text('restoreId'),
        JSON.stringify([
          {
            name: 'prepare',
            startedAt: new Date(this.d.clock.nowMs()).toISOString(),
            finishedAt: new Date(this.d.clock.nowMs()).toISOString(),
            outcome: 'passed',
          },
        ]),
      ],
    )
    if (this.purpose() === 'drill') {
      await tx.query(
        'backups.kind.drill.insert',
        `INSERT INTO backups.drills (drill_id, cluster_id, restore_id, repository_id, selection, mode, outcome, started_at)
         VALUES ($1, $2, $3, $4, $5, 'control_plane', 'pending', clock_timestamp())`,
        [
          c.id('drl', 'drillId'),
          c.text('clusterId'),
          c.text('restoreId'),
          c.text('repositoryId'),
          c.text('selection'),
        ],
      )
    }
  }

  protected startArgs(c: Body, prepared: JsonObject): JsonObject {
    const checks = (c.raw('checks') as JsonValue[] | undefined) ?? []
    return {
      cluster: this.cluster(c),
      repository: repositoryArg(c),
      runId: c.text('runId'),
      purpose: this.purpose(),
      target: restoreTarget(c),
      // prepare refuses without a port, so the start always names the one the node chose.
      port: prepared['port'] as number,
      checks: checks.filter((x) => typeof x === 'string'),
      // The data check the plan carries (VC-004); a plan from before it has none.
      rowCounts: (c.raw('rowCounts') as JsonValue[] | undefined) ?? [],
    }
  }

  protected override observeLimit(ctx: ExecutionContext, c: Body): number {
    const limit = super.observeLimit(ctx, c)
    return ctx.plan.actor.kind === 'system' ? Math.min(limit, SCHEDULED_DRILL_MAX_MS) : limit
  }

  /**
   * The end of the run. A drill past its limit is canceled, so that its copy can be discarded, and
   * so is one of the schedule for which somebody's operation waits.
   */
  async #ended(ctx: ExecutionContext, c: Body): Promise<JsonObject | 'aborted' | 'gone'> {
    const status = await this.observe(ctx, c)
    if (status === 'wanted') return this.cancelRun(ctx, c)
    if (status !== 'gone' || this.purpose() !== 'drill') return status
    return this.cancelRun(ctx, c)
  }

  protected override async failed(c: Body, outcome: ExecutionOutcome): Promise<void> {
    await this.d.store.query(
      'backups.kind.restore.failed',
      `UPDATE backups.restores SET state = $2, finished_at = clock_timestamp() WHERE restore_id = $1 AND state NOT IN ('discarded', 'promoted')`,
      [c.text('restoreId'), outcome === 'unknown' ? 'needs_attention' : 'failed'],
    )
    if (this.purpose() === 'drill') {
      await this.d.store.query(
        'backups.kind.drill.aborted',
        `UPDATE backups.drills SET outcome = 'aborted', finished_at = clock_timestamp() WHERE drill_id = $1 AND outcome = 'pending'`,
        [c.text('drillId')],
      )
    }
  }

  /** Why the run was over before it said anything about the backup; undefined: it failed by itself. */
  async #cutShort(
    ctx: ExecutionContext,
    c: Body,
    status: JsonObject | 'gone',
  ): Promise<'gave_way' | 'time_limit' | 'space_reserve' | 'run_lost' | undefined> {
    if (status !== 'gone' && status['state'] === 'succeeded') return undefined
    if (await this.gaveWay(ctx, c, status)) return 'gave_way'
    const { rows } = await this.d.store.query(
      'backups.kind.drill.time_limit',
      `SELECT r.finished_at >= r.started_at + ($3::float8 - 60000) * interval '1 millisecond' AS full_time,
              EXISTS (SELECT 1 FROM nodes.jobs j WHERE j.operation_id = $1 AND j.capability = 'run.cancel@1'
                         AND j.created_at >= r.started_at + $3::float8 * interval '1 millisecond') AS canceled
         FROM backups.runs r WHERE r.run_id = $2`,
      // The host's own limit comes before the one of the observation.
      [
        ctx.operationId,
        c.text('runId'),
        Math.min(this.observeLimit(ctx, c), RUNTIME_MAX_MS['restore'] ?? 0),
      ],
    )
    const lost = status === 'gone' || ['lost', 'not_found'].includes(String(status['state']))
    if (lost) return rows[0]?.json('canceled') === true ? 'time_limit' : 'run_lost'
    // The texts of the node (space.go, engine.go, ops_backup.go).
    const excerpt = String(status['excerpt'])
    if (excerpt.includes("fell below the drill's reserve")) return 'space_reserve'
    const stopped =
      status['state'] === 'canceled' ||
      /stopped on a cancel request|ended without an outcome/.test(excerpt)
    // One that failed by itself failed, however long it ran.
    if (!stopped) return undefined
    return rows[0]?.json('full_time') === true ? 'time_limit' : 'run_lost'
  }

  /** The restored cluster against the running one, read through the source cluster's own node. */
  async #compared(
    ctx: ExecutionContext,
    c: Body,
    census: JsonValue | undefined,
  ): Promise<ComparisonCheck> {
    const at = () => new Date(this.d.clock.nowMs()).toISOString()
    const ended = isJsonObject(census ?? null) ? obj(census)['nextTransactionId'] : undefined
    const { rows } = await this.d.store.query(
      'backups.kind.drill.host',
      `SELECT n.server_id = c.server_id AS source, r.provider
         FROM nodes.nodes n, registry.clusters c, backups.repositories r
        WHERE n.node_id = $1 AND c.cluster_id = $2 AND r.repository_id = $3`,
      [c.text('nodeId'), c.text('clusterId'), c.text('repositoryId')],
    )
    // Never "another machine" without knowing it.
    const host = rows[0]?.json('source') === false ? 'other' : 'source'
    // A posix repository is a directory on some host, and an S3 service of one's own can run on the
    // cluster's server: only a storage provider's is elsewhere for certain.
    const provesServerLoss =
      host === 'other' && !['posix', 's3_compatible'].includes(rows[0]?.text('provider') ?? 'posix')
    try {
      const { mapping, node } = await mapCluster(
        this.d.store,
        c.text('clusterId'),
        this.d.clock.nowMs(),
      )
      if (typeof ended !== 'number')
        return compareWithSource(census, undefined, { host, provesServerLoss, observedAt: at() })
      requireCapabilities(node, ['postgres.census@1'])
      const end = await this.job(
        ctx,
        'postgres.census@1',
        { cluster: { ...clusterArg(mapping) }, beforeTransactionId: ended },
        node.nodeId,
      )
      return compareWithSource(census, end.end === 'succeeded' ? end.result : undefined, {
        host,
        provesServerLoss,
        pointInTime: obj(c.raw('source'))['pointInTime'] != null,
        observedAt: at(),
        unread: `the source cluster could not be counted (${nodeFailureReason(end) ?? 'node_failed'})`,
      })
    } catch (error) {
      // Not about the source: the verification is repeated.
      if (isOutage(error)) throw error
      // Whatever kept the source from being read, the restored copy is still judged by its own
      // count and still discarded.
      const code = error instanceof NodeError ? error.code.toLowerCase() : 'internal_error'
      const reason = error instanceof NodeError ? error.details?.['reason'] : undefined
      return compareWithSource(census, undefined, {
        host,
        provesServerLoss,
        observedAt: at(),
        unread:
          reason === 'capability_unsupported'
            ? 'the node agent of the source cluster cannot count it; update the agent'
            : `the source cluster could not be asked (${typeof reason === 'string' ? reason : code})`,
      })
    }
  }

  verify(ctx: ExecutionContext): Promise<VerificationResult> {
    return throughOutage(ctx, () => this.#verified(ctx))
  }

  async #verified(ctx: ExecutionContext): Promise<VerificationResult> {
    const c = Body.content(ctx.plan)
    const status = await this.#ended(ctx, c)
    if (status === 'aborted') return 'error'
    const out = status === 'gone' ? {} : obj(status['outcome'])
    const nodeChecks = (Array.isArray(out['checks']) ? out['checks'] : []).filter(isJsonObject)
    const phases = (Array.isArray(out['phases']) ? out['phases'] : []).filter(isJsonObject)
    const succeeded = status !== 'gone' && status['state'] === 'succeeded'
    const configured = ((c.raw('checks') as JsonValue[] | undefined) ?? []).map(String)
    // A restore to the end of the archive stops early, silently, at a hole in the WAL: the replay
    // must reach the end of the WAL the plan counted on (review finding A-4).
    const source = obj(c.raw('source'))
    const walTo = typeof source['walTo'] === 'string' ? source['walTo'] : null
    const reached = typeof out['recoveryReachedLsn'] === 'string' ? out['recoveryReachedLsn'] : null
    // walTo is the START of the newest archived segment: a replay that reached no further never
    // read that segment (deleted or unreadable), so committed data may be missing (VC-004).
    const replayShort =
      source['pointInTime'] == null &&
      walTo !== null &&
      (reached === null || lsnValue(reached) <= lsnValue(walTo))
    // RB-08 asks for amcheck "where installed": the node reports `not_run`, never `passed`, when a
    // database of the restored cluster lacks the extension (a template, an application database, a
    // backup older than the extension). That is reduced assurance, not a failed restore (TC-010,
    // D-02): the check keeps its outcome and detail in the record and a `failed` or `error` one
    // still fails the drill. Whether it should be strict is OD-60.
    const advisory = new Set(['amcheck'])
    const counted = this.#counted(c)
    const expected = (c.raw('expectedDatabases') ?? []) as unknown as readonly ExpectedDatabase[]
    const census = counted
      ? censusChecks(
          nodeChecks.find((k) => k['check'] === 'census'),
          out['census'],
          expected,
        )
      : []
    const comparison = counted && succeeded ? [await this.#compared(ctx, c, out['census'])] : []
    // A worker that lost the operation records nothing; the next one observes the run again.
    if (ctx.signal.aborted) return 'error'
    const allPassed =
      succeeded &&
      !replayShort &&
      // A source that could not be read says nothing about the backup; the record says so.
      comparison.every((k) => k.outcome === 'passed' || k.outcome === 'not_run') &&
      census.every((k) => k.outcome === 'passed') &&
      configured.every((name) =>
        nodeChecks.some(
          (k) =>
            k['check'] === name &&
            (k['outcome'] === 'passed' || (advisory.has(name) && k['outcome'] === 'not_run')),
        ),
      )
    // The fingerprint and the ledger head need a Control Plane read of the scratch cluster, which V1 does not have.
    const checks = [
      ...nodeChecks
        .filter((k) => k['check'] !== 'census')
        .map((k) => ({
          check: k['check'],
          outcome:
            replayShort && k['check'] === 'recovery_target_reached' ? 'failed' : k['outcome'],
          detail:
            replayShort && k['check'] === 'recovery_target_reached'
              ? `replay reached ${reached ?? 'unknown'}, the archive the plan counted on ends at ${walTo}`
              : (k['detail'] ?? null),
        })),
      ...census,
      ...comparison,
      {
        check: 'fingerprint',
        outcome: 'not_run',
        detail: 'needs a Control Plane read of the scratch cluster (not in V1)',
      },
      {
        check: 'ledger_head',
        outcome: 'not_run',
        detail: 'needs a Control Plane read of the scratch cluster (not in V1)',
      },
    ]
    const ms = (p: JsonObject) => {
      const a = Date.parse(String(p['startedAt']))
      const b = Date.parse(String(p['finishedAt']))
      return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : 0
    }
    const rtoSeconds = Math.round(phases.reduce((sum, p) => sum + ms(p), 0) / 1000)
    await this.d.store.query(
      'backups.kind.restore.result',
      `UPDATE backups.restores SET state = $2, checks = $3, finished_at = clock_timestamp(),
              -- Once, however often the verification is repeated.
              phases = CASE WHEN phases @> $4::jsonb THEN phases ELSE phases || $4::jsonb END
        WHERE restore_id = $1 AND state NOT IN ('discarded', 'promoted')`,
      [
        c.text('restoreId'),
        allPassed ? 'ready' : status === 'gone' ? 'needs_attention' : 'failed',
        JSON.stringify(checks),
        JSON.stringify(
          phases.map((p) => ({
            name: p['name'] === 'stop' ? 'verify' : p['name'],
            startedAt: p['startedAt'],
            finishedAt: p['finishedAt'],
            outcome: p['outcome'] === 'running' ? 'failed' : p['outcome'],
          })),
        ),
      ],
    )
    if (this.purpose() !== 'drill') {
      return allPassed ? 'passed' : 'failed'
    }
    // A drill is passed only after its scratch cluster is discarded (restore.md §6).
    const discard = await this.job(ctx, 'restore.discard@1', { runId: c.text('runId') })
    // A worker that lost the operation meanwhile does not know how the discard ended.
    if (ctx.signal.aborted || (discard.end === 'unproven' && discard.why === 'lease_lost')) {
      return 'error'
    }
    const discarded = discard.end === 'succeeded'
    if (discarded) {
      await this.d.store.query(
        'backups.kind.drill.discarded',
        `UPDATE backups.restores SET state = 'discarded', phases = phases || $2::jsonb WHERE restore_id = $1 AND state <> 'discarded'`,
        [
          c.text('restoreId'),
          JSON.stringify([
            {
              name: 'discard',
              startedAt: new Date(this.d.clock.nowMs()).toISOString(),
              finishedAt: new Date(this.d.clock.nowMs()).toISOString(),
              outcome: 'passed',
            },
          ]),
        ],
      )
    }
    const passed = allPassed && discarded
    // What a finished check found stays found.
    const found =
      (replayShort && reached !== null) ||
      // The count was complete, and something is missing in it.
      (nodeChecks.some((k) => k['check'] === 'census' && k['outcome'] === 'passed') &&
        census.some((k) => k.outcome === 'failed')) ||
      nodeChecks.some(
        (k) =>
          ['recovery_target_reached', 'amcheck', 'row_counts', 'census'].includes(
            String(k['check']),
          ) && k['outcome'] === 'failed',
      )
    const cut = found ? undefined : await this.#cutShort(ctx, c, status)
    const outcome = passed ? 'passed' : cut === undefined ? 'failed' : 'aborted'
    const recorded = await this.d.store.transaction('backups.kind.drill.outcome', async (tx) => {
      if (!(await leaseHeld(tx, ctx.operationId, ctx.leaseOwner))) return false
      await tx.query(
        'backups.kind.drill.outcome',
        `UPDATE backups.drills SET outcome = $2, measured_rto_seconds = $3, finished_at = clock_timestamp()
          WHERE drill_id = $1 AND outcome = 'pending'`,
        [c.text('drillId'), outcome, passed ? rtoSeconds : null],
      )
      await auditRun(
        tx,
        this.d.clock,
        ctx,
        'restore.drill',
        {
          drillId: c.text('drillId'),
          restoreId: c.text('restoreId'),
          outcome,
          discarded,
        },
        c.text('clusterId'),
      )
      return true
    })
    if (!recorded) return 'error'
    if (cut !== undefined) return { outcome: 'failed', reason: cut }
    return passed ? 'passed' : 'failed'
  }
}

/** `restore.drill`: a restore into scratch, checked and discarded. */
export class RestoreDrillKind extends RestoreRunKind {
  readonly kind = 'restore.drill'
  readonly actionClass = 'standard'
  protected purpose() {
    return 'drill' as const
  }

  protected override place(clusterId: string, nodeId: string) {
    return mapDrill(this.d.store, clusterId, this.d.clock.nowMs(), nodeId)
  }
}

/** `restore.execute`: a recovery into a new cluster directory; never in place, never promoted here. */
export class RestoreExecuteKind extends RestoreRunKind {
  readonly kind = 'restore.execute'
  readonly actionClass = 'critical'
  protected purpose() {
    return 'recovery' as const
  }

  /** The cluster's engine activity and, as the action declares, the target's maintenance (review C-11). */
  override exclusivity(plan: PlanRecord): readonly string[] {
    const targetId = Body.content(plan).textOrNull('targetId')
    return [
      ...super.exclusivity(plan),
      ...(targetId === null ? [] : [`target:${targetId}:maintenance`]),
    ]
  }
}

/** `restore.discard`: stops a scratch cluster and removes its directory. */
export class RestoreDiscardKind implements OperationKind {
  readonly kind = 'restore.discard'
  readonly version = 1
  readonly actionClass = 'standard'
  readonly verifies = true
  readonly #d: BackupRunKindDeps

  constructor(deps: BackupRunKindDeps) {
    this.#d = deps
  }

  exclusivity(plan: PlanRecord): readonly string[] {
    return [`cluster:${Body.content(plan).text('clusterId')}:backup`]
  }

  /** The system's own drill whose verification ended in an error, and which holds the cluster. */
  supersedes(plan: PlanRecord): readonly string[] {
    const stuck = Body.content(plan).textOrNull('supersedes')
    return stuck === null ? [] : [stuck]
  }

  async checkBindings(plan: PlanRecord): Promise<readonly ChangedBinding[]> {
    const c = Body.content(plan)
    const e = Body.expected(plan)
    const { rows } = await this.#d.store.query(
      'backups.kind.discard.bindings',
      'SELECT state FROM backups.restores WHERE restore_id = $1',
      [c.text('restoreId')],
    )
    const state = rows[0]?.text('state') ?? null
    return state === e.text('state')
      ? []
      : [{ binding: 'restoreState', expected: e.text('state'), actual: state }]
  }

  async execute(ctx: ExecutionContext): Promise<ExecutionOutcome> {
    const c = Body.content(ctx.plan)
    // A drill's copy is removed also where restores were switched off since: only a recovered
    // cluster needs their activation.
    if (c.text('purpose') !== 'drill') {
      try {
        requireRestoreExecution(this.#d.execution(), 'recovery')
      } catch (error) {
        if (error instanceof BackupError) return { outcome: 'not_applied', errorCode: error.code }
        throw error
      }
    }
    if (ctx.plan.actor.kind === 'system') {
      const running = await this.#stopRun(ctx, c)
      if (running !== undefined) return running
    }
    const end = await runJob(
      this.#d,
      {
        nodeId: c.text('nodeId'),
        operationId: ctx.operationId,
        capability: 'restore.discard@1',
        args: () => ({ runId: c.text('runId') }),
        windowSeconds: APPLY_JOB_SECONDS,
      },
      ctx.signal,
      ctx.leaseOwner,
      ctx.readmit,
    )
    if (end.end !== 'succeeded') return discardOutcome(end)
    await this.#record(c)
    return 'applied'
  }

  /** The engine run of a drill nobody observes any more ends first: its directory is in use until then. */
  async #stopRun(ctx: ExecutionContext, c: Body): Promise<ExecutionOutcome | undefined> {
    for (let look = 0; look < 12; look++) {
      const end = await runJob(
        this.#d,
        {
          nodeId: c.text('nodeId'),
          operationId: ctx.operationId,
          capability: 'run.cancel@1',
          args: () => ({ runId: c.text('runId') }),
          windowSeconds: APPLY_JOB_SECONDS,
        },
        ctx.signal,
        ctx.leaseOwner,
        ctx.readmit,
      )
      if (end.end !== 'succeeded') {
        const outcome = outcomeOf(end, 'run.cancel@1') ?? 'unknown'
        return outcome === 'unknown' && !ctx.signal.aborted ? 'partially_applied' : outcome
      }
      if (end.result['state'] !== 'stopping') return undefined
      await sleep(this.#d.statusPollMs ?? 15_000, ctx.signal)
      if (ctx.signal.aborted) return 'unknown'
    }
    return {
      outcome: 'not_applied',
      errorCode: 'REGISTRY_CONFLICT',
      detail: { reason: 'run_active' },
    }
  }

  async #record(c: Body): Promise<void> {
    // Closes the rows a superseded drill left open.
    await closeReleasedRuns(this.#d.store, c.text('clusterId'))
    await this.#d.store.query(
      'backups.kind.discard.record',
      `UPDATE backups.restores SET state = 'discarded' WHERE restore_id = $1 AND state NOT IN ('discarded', 'promoted')`,
      [c.text('restoreId')],
    )
  }

  async verify(ctx: ExecutionContext): Promise<VerificationResult> {
    const c = Body.content(ctx.plan)
    const { rows } = await throughOutage(ctx, () =>
      this.#d.store.query(
        'backups.kind.discard.verify',
        'SELECT state FROM backups.restores WHERE restore_id = $1',
        [c.text('restoreId')],
      ),
    )
    return rows[0]?.text('state') === 'discarded' ? 'passed' : 'failed'
  }

  async reconcile(ctx: ExecutionContext): Promise<ReconcileOutcome> {
    const { rows } = await this.#d.store.query(
      'backups.kind.discard.own_job',
      `SELECT job_id FROM nodes.jobs WHERE operation_id = $1 AND capability = 'restore.discard@1' ORDER BY created_at DESC LIMIT 1`,
      [ctx.operationId],
    )
    const jobId = rows[0]?.text('job_id')
    if (jobId === undefined) return 'not_applied'
    const end =
      (await judgedEnd(this.#d, jobId, 'restore.discard@1')) ??
      (await settleJob(this.#d, jobId, 'restore.discard@1', ctx.signal))
    if (ctx.signal.aborted) return 'unknown'
    if (end.end !== 'succeeded') return discardOutcome(end)
    await this.#record(Body.content(ctx.plan))
    return 'applied'
  }
}

/**
 * A discard that did not succeed is over, even when it may have removed a part or was never
 * answered: the capability is idempotent, so the next discard finishes it, and this one must not
 * hold the cluster until a person looks.
 */
function discardOutcome(end: JobEnd): ExecutionOutcome {
  if (end.end === 'unproven' && end.why === 'lease_lost') return 'unknown'
  if (end.end === 'failed' && end.cause === 'copy_in_use') {
    // The one refusal that says itself that nothing was removed, and what a person can do.
    return {
      outcome: 'not_applied',
      errorCode: 'NODE_CAPABILITY_FAILED',
      detail: { capability: 'restore.discard@1', jobId: end.jobId, reason: 'copy_in_use' },
    }
  }
  const outcome = outcomeOf(end, 'restore.discard@1') ?? 'unknown'
  return outcome === 'unknown' ? 'partially_applied' : outcome
}

export function backupRunKinds(deps: BackupRunKindDeps): OperationKind[] {
  return [
    new CatalogRefreshKind(deps),
    new BackupRunKind(deps),
    new BackupVerifyKind(deps),
    new RestoreDrillKind(deps),
    new RestoreExecuteKind(deps),
    new RestoreDiscardKind(deps),
  ]
}

export { settleJob }

/** An LSN (`X/Y`) as a number for comparison; an invalid one is 0 (it never satisfies a bound). */
function lsnValue(lsn: string): bigint {
  const m = /^([0-9A-Fa-f]{1,8})\/([0-9A-Fa-f]{1,8})$/.exec(lsn)
  if (m === null) return 0n
  return (BigInt(`0x${m[1]}`) << 32n) + BigInt(`0x${m[2]}`)
}
