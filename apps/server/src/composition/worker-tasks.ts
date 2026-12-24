import {
  type AcceptedGap,
  type ArchiveVerification,
  appendAuditEvent,
  type CheckpointArchive,
  CheckpointExportError,
  checkpointExportState,
  createCheckpoint,
  ensureAuditPartitions,
  exportPendingCheckpoints,
  type FoundBreak,
  fileCheckpointExporter,
  firstCheckpointMismatch,
  inAcceptedGap,
  RECENT_COPIES,
  recordBreak,
  s3CheckpointExporter,
  settleChainBreaks,
  settleCopiesBreaks,
  standingBreaks,
  verifyAgainstArchive,
  verifyAuditChain,
} from '@exponetdb/audit'
import { expireRoleBindings, oauth, pruneAuthState } from '@exponetdb/auth'
import { closeReleasedRuns, maintainDrillFindings } from '@exponetdb/backups'
import {
  type ControlStore,
  claimDueTask,
  finishTask,
  makeTaskDue,
  overdueTasks,
  pruneHeartbeats,
  registerTasks,
  releaseTasks,
  renewTask,
  taskStates,
} from '@exponetdb/control-store'
import type { InstallationId, ProcessInstanceId, SecretId } from '@exponetdb/kernel'
import { bindPendingNodes, judgeCompletions, sweepJobs } from '@exponetdb/nodes'
import { describeError, type Gauge, type HealthCheck, pass, warn } from '@exponetdb/observability'
import {
  expireAwaitingApprovals,
  expirePlans,
  pruneIdempotencyKeys,
  WORKER_ACTOR,
} from '@exponetdb/operations'
import {
  attemptDueDeliveries,
  CREDENTIAL_ROUND_MS,
  NEW_CREDENTIAL_ROUND_MS,
  runBreakGlassLifecycle,
  webhookFetch,
} from '@exponetdb/registry'
import { type Keyring, rewrapBatch } from '@exponetdb/secrets'
import type { AuditExportConfig } from '../config/env.ts'
import { type OperationalCounts, operationalGauges, readOperationalCounts } from './ops-metrics.ts'
import type { ObservationTasks } from './registry.ts'
import type { Runtime } from './runtime.ts'
import { TaskFailure } from './task-failure.ts'

/**
 * The worker's background tasks ([data-retention.md §2](../../../../exponetdb-docs/02-control-plane/data-retention.md#2-mechanism),
 * [audit.md §4](../../../../exponetdb-docs/02-control-plane/audit.md#4-immutability-and-integrity),
 * [secrets.md §3](../../../../exponetdb-docs/08-auth-and-security/secrets.md#3-rotation)).
 * Each runs on one worker at a time under a maintenance lease, is bounded per
 * run, and is idempotent, so a repeated run after a lost lease is harmless.
 */
export interface TaskContext {
  readonly store: ControlStore
  readonly runtime: Runtime
  readonly keyring: Keyring
  readonly installationId: InstallationId
  readonly exporter: CheckpointArchive | undefined
  readonly acceptedGaps?: readonly AcceptedGap[]
  readonly state: WorkerTaskState
  /** Wave 4: credential verification, health sampling, scheduled drift checks, sample partitions. */
  readonly observation?: ObservationTasks
  /**
   * Aborted when the running task's lease was lost (REV-STAB F5): another worker may run the task
   * now, so a task that can stop part-way (the audit chain verification) stops at its next batch.
   */
  readonly signal?: AbortSignal
}

export interface WorkerTaskState {
  lastExportError: string | undefined
}

interface TaskDefinition {
  readonly name: string
  readonly intervalSeconds: number
  run(ctx: TaskContext): Promise<string | undefined>
}

const MINUTE = 60
const HOUR = 3600

/** The lease a maintenance task is claimed with, renewed while it runs (STB-08). */
export const TASK_LEASE_SECONDS = 300
const TASK_RENEW_MS = 60_000
/**
 * How long a task may run before readiness says it hangs (STB-08). A task is never abandoned or
 * run twice for running long: its lease is renewed while its worker lives, and the overrun is
 * reported (`maintenance_task_overdue`, `maintenance.task_overdue`,
 * `exdb_maintenance_task_running_seconds`).
 */
const TASK_BUDGET_SECONDS: Readonly<Record<string, number>> = {
  'audit.verify_full': 2 * HOUR,
  'audit.verify_incremental': 30 * MINUTE,
}
export function taskBudgetSeconds(task: string): number {
  return TASK_BUDGET_SECONDS[task] ?? 15 * MINUTE
}

export function checkpointExporter(config: AuditExportConfig): CheckpointArchive | undefined {
  switch (config.kind) {
    case 'none':
      return undefined
    case 'file':
      return fileCheckpointExporter(config.directory)
    case 's3':
      return s3CheckpointExporter({
        endpoint: config.endpoint,
        region: config.region,
        bucket: config.bucket,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        ...(config.prefix === undefined ? {} : { prefix: config.prefix }),
        ...(config.objectLock === undefined ? {} : { objectLock: config.objectLock }),
      })
  }
}

async function exportCheckpoints(ctx: TaskContext): Promise<string | undefined> {
  if (ctx.exporter === undefined) {
    return 'export_unconfigured'
  }
  const run = await exportPendingCheckpoints(
    ctx.store,
    ctx.installationId,
    ctx.exporter,
    undefined,
    ctx.acceptedGaps,
  )
  if (run.failed !== undefined) {
    ctx.state.lastExportError = 'export_failed'
    ctx.runtime.logger.warn('audit.checkpoint_export_failed', {
      seq: run.failed,
      count: run.exported.length,
    })
    throw new TaskFailure('export_failed')
  }
  ctx.state.lastExportError = undefined
  return undefined
}

async function verify(
  ctx: TaskContext,
  scope: 'incremental' | 'full',
): Promise<string | undefined> {
  const clock = await ctx.store.query('audit.verify.now', 'SELECT clock_timestamp() AS now')
  const startedAt = clock.rows[0]?.date('now') ?? new Date(0)
  let fromCheckpointSeq: number | undefined
  if (scope === 'incremental') {
    const { rows } = await ctx.store.query(
      'audit.verify.latest_checkpoint',
      'SELECT max(seq) AS seq FROM audit.audit_chain_checkpoints',
    )
    fromCheckpointSeq = rows[0]?.intOrNull('seq') ?? undefined
  }
  const result = await verifyAuditChain(ctx.store, {
    ...(fromCheckpointSeq === undefined ? {} : { fromCheckpointSeq }),
    ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
  })
  const record = (ok: boolean) => verifiedGauge(ctx).set({ scope }, ok ? 1 : 0)
  const chainBroken = async (seq: number, reason: ChainBreakReason): Promise<never> => {
    record(false)
    ctx.runtime.logger.error('audit.chain_verification_failed', { seq, reason, check: scope })
    await keepBreak(ctx, { scope: 'chain', foundBy: scope, reason, seq })
    throw new TaskFailure(reason)
  }
  if (!result.ok && result.reason !== 'empty_chain') {
    await chainBroken(result.firstFailingSeq, result.reason)
  }
  let walkedTo: number | undefined
  if (scope === 'full' && result.ok) {
    const seq = await firstCheckpointMismatch(ctx.store)
    if (seq !== undefined) await chainBroken(seq, 'checkpoint_mismatch')
    walkedTo = result.lastSeq
  }
  let copiesFailed: unknown
  if (ctx.exporter !== undefined) {
    try {
      await verifyCopies(ctx, ctx.exporter, scope, startedAt)
    } catch (error) {
      if (error instanceof TaskFailure && error.reason !== 'lease_lost') record(false)
      copiesFailed = error
    }
  }
  // After the copies: what they show is recorded before anything is settled.
  if (walkedTo !== undefined) await settleChainBreaks(ctx.store, walkedTo, startedAt)
  if (copiesFailed !== undefined) throw copiesFailed
  // This run met no break, but one that stands is not settled by that.
  const standing = await standingBreaks(ctx.store)
  for (const found of standing) {
    ctx.runtime.logger.warn('audit.break_stands', {
      reason: found.reason,
      check: found.foundBy,
      ...(found.seq === null ? {} : { seq: found.seq }),
    })
  }
  const newest = standing.reduce<Date | undefined>(
    (latest, b) => (latest === undefined || b.foundAt > latest ? b.foundAt : latest),
    undefined,
  )
  // The request made when it was found has no effect while a full check runs.
  if (scope === 'incremental' && newest !== undefined) await callFullCheck(ctx, newest)
  record(standing.length === 0)
  return undefined
}

type ChainBreakReason = Extract<FoundBreak, { scope: 'chain' }>['reason']

/**
 * Keeps a break beyond the outcome of this run, which the next one replaces. Only a full check
 * settles it, so what the incremental one finds makes the full one due, until one has started
 * since. If the break cannot be kept, the run still ends with it as its reason.
 */
async function keepBreak(ctx: TaskContext, found: FoundBreak): Promise<void> {
  let foundAt: Date
  try {
    foundAt = await recordBreak(ctx.store, found)
  } catch (error) {
    ctx.runtime.logger.warn('audit.break_not_kept', { ...describeError(error) })
    return
  }
  if (found.foundBy === 'incremental') await callFullCheck(ctx, foundAt)
}

async function callFullCheck(ctx: TaskContext, since: Date): Promise<void> {
  try {
    await makeTaskDue(ctx.store, 'audit.verify_full', since)
  } catch (error) {
    ctx.runtime.logger.warn('audit.full_check_not_due', { ...describeError(error) })
  }
}

/**
 * The chain against its checkpoint copies outside the database (audit.md §4.5): hourly the newest
 * ones, daily all. Copies that cannot be read prove nothing, so the check fails then too. The
 * daily check walks the whole chain first, so after a failure here it runs again hourly only.
 */
async function verifyCopies(
  ctx: TaskContext,
  archive: CheckpointArchive,
  scope: 'incremental' | 'full',
  startedAt: Date,
): Promise<void> {
  const retrySeconds = scope === 'full' ? HOUR : undefined
  const held = new Set<number>()
  let result: ArchiveVerification
  try {
    result = await verifyAgainstArchive(ctx.store, ctx.installationId, archive, {
      ...(scope === 'incremental' ? { newest: RECENT_COPIES } : {}),
      ...(ctx.acceptedGaps === undefined ? {} : { acceptedGaps: ctx.acceptedGaps }),
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      onHeld: (seq) => held.add(seq),
    })
  } catch (error) {
    if (!(error instanceof CheckpointExportError)) throw error
    ctx.runtime.logger.warn('audit.checkpoint_copies_unreadable', {
      reason: error.detailCode,
      check: scope,
    })
    throw new TaskFailure('checkpoint_copies_unreadable', retrySeconds)
  }
  if (!result.ok) {
    ctx.runtime.logger.error('audit.checkpoint_copies_differ', {
      seq: result.firstFailingSeq,
      reason: result.detail,
      check: scope,
    })
    // The hourly check only calls the full one, which names each place.
    for (const seq of scope === 'full' ? result.failingSeqs : [result.firstFailingSeq]) {
      await keepBreak(ctx, { scope: 'copies', foundBy: scope, reason: result.reason, seq })
    }
  }
  if (scope === 'full') {
    // Also when the comparison met another break, which is recorded by now.
    await settleCopiesBreaks(
      ctx.store,
      {
        sink: archive.sink,
        held: (seq) => held.has(seq),
        accepted: (seq) => inAcceptedGap(ctx.acceptedGaps ?? [], seq),
      },
      startedAt,
    )
  }
  if (!result.ok) throw new TaskFailure(result.reason, retrySeconds)
}

const operationalSetters = new WeakMap<
  Runtime,
  (counts: OperationalCounts, nowMs?: number) => void
>()

const gauges = new WeakMap<Runtime, Gauge<'scope'>>()
function verifiedGauge(ctx: TaskContext): Gauge<'scope'> {
  let gauge = gauges.get(ctx.runtime)
  if (gauge === undefined) {
    gauge = ctx.runtime.metrics.gauge<'scope'>(
      'exdb_audit_chain_verified',
      'Result of the last audit chain verification (1 verified, 0 failed).',
      {
        scope: { values: ['incremental', 'full'] },
      },
    )
    gauges.set(ctx.runtime, gauge)
  }
  return gauge
}

async function rewrap(ctx: TaskContext): Promise<string | undefined> {
  let after: { secretId: SecretId; version: number } | undefined
  let unreadable = 0
  for (let batch = 0; batch < 20; batch++) {
    const result = await ctx.store.transaction('secrets.rewrap.batch', async (tx) => {
      const r = await rewrapBatch(tx, ctx.keyring, {
        limit: 500,
        ...(after === undefined ? {} : { after }),
      })
      if (r.rewrapped > 0) {
        await appendAuditEvent(
          tx,
          {
            action: 'secrets.rewrapped',
            phase: 'completed',
            actor: { kind: 'system', identityId: null, label: WORKER_ACTOR.label },
            refs: { keyIds: [...r.fromKeyIds, ctx.keyring.activeKeyId].slice(0, 32) },
            result: { status: 'succeeded' },
            changes: { rewrapped: r.rewrapped, toKey: ctx.keyring.activeKeyId },
          },
          { clock: ctx.runtime.clock },
        )
      }
      return r
    })
    unreadable += result.unreadable.length
    if (result.next === undefined) {
      break
    }
    after = result.next
  }
  if (unreadable > 0) {
    ctx.runtime.logger.error('secrets.rewrap_unreadable', { count: unreadable })
    throw new TaskFailure('unreadable_data_keys')
  }
  return undefined
}

export const WORKER_TASKS: readonly TaskDefinition[] = [
  {
    name: 'audit.partitions',
    intervalSeconds: 6 * HOUR,
    run: async (ctx) => {
      await ensureAuditPartitions(ctx.store, 3)
      return undefined
    },
  },
  {
    name: 'audit.checkpoint',
    intervalSeconds: HOUR,
    run: async (ctx) => {
      await createCheckpoint(ctx.store, 'scheduled')
      return exportCheckpoints(ctx)
    },
  },
  { name: 'audit.export', intervalSeconds: 5 * MINUTE, run: exportCheckpoints },
  {
    // VC-037: the gauges an alert needs (operations waiting, nodes by state, the soonest node
    // certificate, targets by health) are read from the Control Store, not recorded by a request.
    name: 'metrics.refresh',
    intervalSeconds: 30,
    run: async (ctx) => {
      let set = operationalSetters.get(ctx.runtime)
      if (set === undefined) {
        set = operationalGauges(ctx.runtime.metrics)
        operationalSetters.set(ctx.runtime, set)
      }
      set(await readOperationalCounts(ctx.store), ctx.runtime.clock.nowMs())
      return undefined
    },
  },
  {
    // VC-038: backup_drill_never_run|overdue|failed and restore_scratch_left are computed here;
    // nothing ran the generator before, so a failed drill left no finding.
    name: 'backups.findings',
    intervalSeconds: 5 * MINUTE,
    run: async (ctx) => {
      await ctx.store.transaction('backups.findings.maintain', async (tx) => {
        await closeReleasedRuns(tx, null)
        await maintainDrillFindings(
          tx,
          ctx.runtime.clock.nowMs(),
          ctx.observation?.backupExecution ?? 'disabled',
          ctx.observation?.drillsScheduled ?? false,
        )
      })
      return undefined
    },
  },
  {
    // OD-73: the catalog mirror is refreshed by the system every 5 minutes, so it stays inside
    // the 10-minute window the backup policy hooks read and the 30-minute protection window.
    name: 'backups.catalog_refresh',
    intervalSeconds: 5 * MINUTE,
    run: (ctx) => ctx.observation?.refreshBackupCatalogs() ?? Promise.resolve('observation_off'),
  },
  {
    // architecture.md §6: at night, the files of the backups nobody has checked, one backup at a time.
    name: 'backups.scheduled_checks',
    intervalSeconds: 10 * MINUTE,
    run: (ctx) => ctx.observation?.scheduleBackupChecks() ?? Promise.resolve('observation_off'),
  },
  {
    // restore.md §6: once a week, at night, each cluster is restored, counted, compared and discarded.
    name: 'backups.scheduled_drills',
    intervalSeconds: 10 * MINUTE,
    run: (ctx) => ctx.observation?.scheduleDrills() ?? Promise.resolve('observation_off'),
  },
  {
    name: 'audit.verify_incremental',
    intervalSeconds: HOUR,
    run: (ctx) => verify(ctx, 'incremental'),
  },
  { name: 'audit.verify_full', intervalSeconds: 24 * HOUR, run: (ctx) => verify(ctx, 'full') },
  {
    name: 'plans.expire',
    intervalSeconds: MINUTE,
    run: async (ctx) => {
      await ctx.store.transaction('plans.expire.batch', (tx) =>
        expirePlans(tx, WORKER_ACTOR, { clock: ctx.runtime.clock, limit: 1000 }),
      )
      return undefined
    },
  },
  {
    // VC-057, OD-64: an apply request waits for an approval at most the approval window.
    name: 'operations.approvals_expire',
    intervalSeconds: MINUTE,
    run: async (ctx) => {
      await ctx.store.transaction('operations.approvals.expire', (tx) =>
        expireAwaitingApprovals(tx, WORKER_ACTOR, { clock: ctx.runtime.clock, limit: 1000 }),
      )
      return undefined
    },
  },
  {
    // Maturation F-2 (authorization.md §3.2): a lapsed binding already grants nothing;
    // the sweep marks it revoked (reason expired) and audits it.
    name: 'access.bindings_expire',
    intervalSeconds: MINUTE,
    run: async (ctx) => {
      await expireRoleBindings(ctx.store, ctx.runtime.clock, { limit: 500 })
      return undefined
    },
  },
  {
    name: 'idempotency.prune',
    intervalSeconds: HOUR,
    run: async (ctx) => {
      await pruneIdempotencyKeys(ctx.store)
      return undefined
    },
  },
  {
    name: 'auth.prune',
    intervalSeconds: HOUR,
    run: async (ctx) => {
      await pruneAuthState(ctx.store)
      return undefined
    },
  },
  {
    name: 'oauth.prune',
    intervalSeconds: 15 * MINUTE,
    run: async (ctx) => {
      await oauth.pruneOAuthState(ctx.store)
      return undefined
    },
  },
  {
    name: 'heartbeats.prune',
    intervalSeconds: HOUR,
    run: async (ctx) => {
      await pruneHeartbeats(ctx.store)
      return undefined
    },
  },
  { name: 'secrets.rewrap', intervalSeconds: 10 * MINUTE, run: rewrap },
  // ----- break-glass v2 (maturation BG; break-glass.md §8.5, §8.8) -----
  {
    name: 'breakglass.lifecycle',
    intervalSeconds: MINUTE,
    run: async (ctx) => {
      const run = await runBreakGlassLifecycle(ctx.store, ctx.runtime.clock)
      if (run.escalated > 0 || run.reviewsOverdue > 0) {
        ctx.runtime.logger.warn('breakglass.lifecycle.attention', { ...run })
      }
      return undefined
    },
  },
  {
    // The notification outbox: external deliveries are attempted here only, retried with backoff.
    name: 'notify.deliver',
    intervalSeconds: 15,
    run: async (ctx) => {
      const run = await attemptDueDeliveries(ctx.store, ctx.keyring, {
        // Resolved, checked and pinned to a public address (REV-BG F-5).
        fetch: webhookFetch,
        clock: ctx.runtime.clock,
      })
      if (run.failed > 0 || run.abandoned.length > 0) {
        ctx.runtime.logger.warn('notify.deliveries_failed', {
          failed: run.failed,
          abandoned: run.abandoned.length,
        })
      }
      return undefined
    },
  },
  // ----- Wave 4: observation of registered targets -----
  {
    name: 'registry.credentials.verify',
    intervalSeconds: CREDENTIAL_ROUND_MS / 1000,
    run: (ctx) => ctx.observation?.verifyCredentials() ?? Promise.resolve('observation_off'),
  },
  {
    // A person waits for this one. The serve role may only read this table, so an entry cannot
    // make a task due; the loop looks every 5 s anyway.
    name: 'registry.credentials.verify_new',
    intervalSeconds: NEW_CREDENTIAL_ROUND_MS / 1000,
    run: (ctx) => ctx.observation?.verifyNewCredentials() ?? Promise.resolve('observation_off'),
  },
  {
    name: 'health.sample',
    intervalSeconds: 15,
    run: (ctx) => ctx.observation?.sampleHealth() ?? Promise.resolve('observation_off'),
  },
  {
    name: 'drift.schedule',
    intervalSeconds: MINUTE,
    run: (ctx) => ctx.observation?.checkDrift() ?? Promise.resolve('observation_off'),
  },
  {
    name: 'ledger.watch',
    intervalSeconds: 10 * MINUTE,
    run: (ctx) => ctx.observation?.watchLedgers() ?? Promise.resolve('observation_off'),
  },
  {
    name: 'health.partitions',
    intervalSeconds: 6 * HOUR,
    run: (ctx) => ctx.observation?.partitions() ?? Promise.resolve('observation_off'),
  },
  // ----- Wave 9 Part B: statement statistics (performance.md §2) -----
  {
    name: 'statements.sample',
    intervalSeconds: 5 * MINUTE,
    run: (ctx) => ctx.observation?.sampleStatements() ?? Promise.resolve('observation_off'),
  },
  {
    name: 'statements.rollup',
    intervalSeconds: 24 * HOUR,
    run: (ctx) => ctx.observation?.rollupStatements() ?? Promise.resolve('observation_off'),
  },
  {
    name: 'statements.partitions',
    intervalSeconds: 6 * HOUR,
    run: (ctx) => ctx.observation?.statementPartitions() ?? Promise.resolve('observation_off'),
  },
  // ----- the history of activity and growth (performance.md §7) -----
  {
    name: 'activity.sample',
    intervalSeconds: 5 * MINUTE,
    run: (ctx) => ctx.observation?.sampleActivity() ?? Promise.resolve('observation_off'),
  },
  {
    name: 'storage.sample',
    intervalSeconds: 6 * HOUR,
    run: (ctx) => ctx.observation?.sampleStorage() ?? Promise.resolve('observation_off'),
  },
  {
    name: 'history.partitions',
    intervalSeconds: 6 * HOUR,
    run: (ctx) => ctx.observation?.historyPartitions() ?? Promise.resolve('observation_off'),
  },
  // ----- Wave 5: the node agent's control plane (control-plane.md §6) -----
  {
    name: 'nodes.bind',
    intervalSeconds: 5,
    run: async (ctx) => {
      const report = await bindPendingNodes(
        ctx.store,
        ctx.keyring,
        ctx.runtime.clock,
        ctx.installationId,
      )
      if (report.undecided > 0) {
        ctx.runtime.logger.warn('nodes.bind.undecided', { nodes: report.undecided })
      }
      return undefined
    },
  },
  {
    name: 'nodes.judge',
    intervalSeconds: 5,
    run: async (ctx) => {
      await judgeCompletions(ctx.store, ctx.installationId)
      return undefined
    },
  },
  {
    name: 'nodes.sweep',
    intervalSeconds: 15,
    run: async (ctx) => {
      await sweepJobs(ctx.store)
      return undefined
    },
  },
]

/** The maintenance loop: claims one due task at a time, runs it, records the outcome. */
export function maintenanceLoop(ctx: TaskContext, workerId: ProcessInstanceId, pollMs = 5000) {
  const names = WORKER_TASKS.map((t) => t.name)
  const runs = ctx.runtime.metrics.counter<'task' | 'outcome'>(
    'exdb_maintenance_task_runs_total',
    'Worker maintenance task runs.',
    {
      task: { values: names },
      outcome: { values: ['succeeded', 'failed', 'skipped'] },
    },
  )
  let timer: NodeJS.Timeout | undefined
  let stopped = false
  let running: Promise<void> = Promise.resolve()

  async function tick(): Promise<void> {
    if (stopped) {
      return
    }
    try {
      await registerTasks(ctx.store, names)
      for (;;) {
        if (stopped) {
          return
        }
        const name = await claimDueTask(ctx.store, workerId, names, TASK_LEASE_SECONDS)
        const task = WORKER_TASKS.find((t) => t.name === name)
        if (task === undefined) {
          return
        }
        let outcome: 'succeeded' | 'failed' | 'skipped' = 'succeeded'
        let reason: string | null = null
        let retrySeconds: number | undefined
        // STB-08: the lease is renewed while the task runs, so no other worker runs it a second
        // time; past its budget the overrun is logged once (readiness reports it as well).
        const started = performance.now()
        let overdueLogged = false
        // REV-STAB F5: a renewal the store refuses means the lease is gone (another worker may
        // run the task now): the task is told through its signal and stops where it can.
        const lease = new AbortController()
        const renewal = setInterval(() => {
          void renewTask(ctx.store, task.name, workerId, TASK_LEASE_SECONDS)
            .catch(() => true)
            .then((held) => {
              if (!held && !lease.signal.aborted) {
                ctx.runtime.logger.warn('maintenance.lease_lost', { task: task.name })
                lease.abort(new TaskFailure('lease_lost'))
              }
            })
          if (!overdueLogged && performance.now() - started > taskBudgetSeconds(task.name) * 1000) {
            overdueLogged = true
            ctx.runtime.logger.warn('maintenance.task_overdue', {
              task: task.name,
              durationMs: Math.round(performance.now() - started),
            })
          }
        }, TASK_RENEW_MS)
        try {
          const skipped = await task.run({ ...ctx, signal: lease.signal })
          if (skipped !== undefined) {
            outcome = 'skipped'
            reason = skipped
          }
        } catch (error) {
          outcome = 'failed'
          reason = error instanceof TaskFailure ? error.reason : 'task_failed'
          retrySeconds = error instanceof TaskFailure ? error.retrySeconds : undefined
          ctx.runtime.logger.warn('maintenance.task_failed', { task: task.name, reason })
        } finally {
          clearInterval(renewal)
        }
        runs.inc({ task: task.name, outcome })
        const next =
          outcome === 'failed'
            ? Math.min(task.intervalSeconds, retrySeconds ?? 5 * MINUTE)
            : task.intervalSeconds
        await finishTask(ctx.store, task.name, workerId, outcome, reason, next)
      }
    } catch (error) {
      ctx.runtime.logger.warn('maintenance.loop_failed', { ...describeError(error) })
    }
  }

  return {
    start() {
      const loop = () => {
        running = tick().finally(() => {
          if (!stopped) {
            timer = setTimeout(loop, pollMs)
          }
        })
      }
      loop()
    },
    async stop() {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
      }
      await running
      await releaseTasks(ctx.store, workerId).catch(() => 0)
    },
  }
}

const VERIFY_TASKS: readonly string[] = ['audit.verify_incremental', 'audit.verify_full']

/** Worker readiness: degraded while checkpoints are not exported or verification failed. */
export function workerChecks(ctx: TaskContext): readonly HealthCheck[] {
  return [
    {
      name: 'audit_export',
      severity: 'degrading',
      run: async () => {
        if (ctx.exporter === undefined) {
          return warn('audit_export_unconfigured')
        }
        if (ctx.state.lastExportError !== undefined) {
          return warn('audit_export_failing')
        }
        const state = await checkpointExportState(ctx.store, ctx.exporter.sink)
        return state.unexported > 2 ? warn('audit_export_lagging') : pass()
      },
    },
    {
      name: 'audit_chain',
      severity: 'degrading',
      // From the recorded outcomes: neither a passing hourly check nor a restart of the worker
      // hides a failed full one, and a break stands until a full check settles it.
      run: async () =>
        (await standingBreaks(ctx.store)).length > 0 ||
        (await taskStates(ctx.store)).some(
          (t) => VERIFY_TASKS.includes(t.task) && t.lastOutcome === 'failed',
        )
          ? warn('audit_chain_unverified')
          : pass(),
    },
    {
      name: 'maintenance',
      severity: 'degrading',
      run: async () => {
        const failing = (await taskStates(ctx.store)).filter((t) => t.consecutiveFailures >= 3)
        if (failing.length > 0) return warn('maintenance_failing')
        // STB-08: a task that hangs is not a failure until it ends; it is visible here meanwhile.
        const overdue = await overdueTasks(ctx.store, taskBudgetSeconds)
        return overdue.length > 0 ? warn('maintenance_task_overdue') : pass()
      },
    },
  ]
}
