import {
  appendAuditEvent,
  type CheckpointExporter,
  checkpointExportState,
  createCheckpoint,
  ensureAuditPartitions,
  exportPendingCheckpoints,
  fileCheckpointExporter,
  s3CheckpointExporter,
  verifyAuditChain,
} from '@exponetdb/audit'
import { expireRoleBindings, oauth, pruneAuthState } from '@exponetdb/auth'
import { closeReleasedRuns, maintainDrillFindings } from '@exponetdb/backups'
import {
  type ControlStore,
  claimDueTask,
  databaseNowMs,
  finishTask,
  overdueTasks,
  pruneHeartbeats,
  registerTasks,
  releaseTasks,
  renewTask,
  taskStates,
} from '@exponetdb/control-store'
import type { InstallationId, ProcessInstanceId, SecretId } from '@exponetdb/kernel'
import { bindPendingNodes, judgeCompletions, sweepJobs } from '@exponetdb/nodes'
import {
  describeError,
  evaluateWatch,
  type Gauge,
  type HealthCheck,
  pass,
  WATCH_LIMITS,
  warn,
} from '@exponetdb/observability'
import {
  expireAwaitingApprovals,
  expirePlans,
  pruneIdempotencyKeys,
  WORKER_ACTOR,
} from '@exponetdb/operations'
import {
  applyAlertEvaluation,
  attemptDueDeliveries,
  callHeartbeats,
  channelWork,
  remindOfAlerts,
  runBreakGlassLifecycle,
  sendMail,
  sendWeekly,
  webhookFetch,
} from '@exponetdb/registry'
import { type Keyring, rewrapBatch } from '@exponetdb/secrets'
import type { AuditExportConfig } from '../config/env.ts'
import { type OperationalCounts, operationalGauges, readOperationalCounts } from './ops-metrics.ts'
import type { ObservationTasks } from './registry.ts'
import type { Runtime } from './runtime.ts'
import { readWatchFacts } from './self-watch.ts'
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
  readonly exporter: CheckpointExporter | undefined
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
  lastVerification: { readonly scope: 'incremental' | 'full'; readonly ok: boolean } | undefined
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
/** A worker that was killed must not keep the alarm path (below) for the full lease. */
const ALARM_LEASE_SECONDS = 90
const ALARM_RENEW_MS = 20_000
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

export function checkpointExporter(config: AuditExportConfig): CheckpointExporter | undefined {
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
  const run = await exportPendingCheckpoints(ctx.store, ctx.installationId, ctx.exporter)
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
  const ok = result.ok || (!result.ok && result.reason === 'empty_chain')
  ctx.state.lastVerification = { scope, ok }
  verifiedGauge(ctx).set({ scope }, ok ? 1 : 0)
  if (!ok && !result.ok) {
    ctx.runtime.logger.error('audit.chain_verification_failed', {
      seq: result.firstFailingSeq,
      reason: result.reason,
      check: scope,
    })
    throw new TaskFailure(result.reason)
  }
  return undefined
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

/** A watch that did not run for this long starts over: what it finds is judged after it settled. */
const WATCH_GAP_MS = 60_000
const WATCHING_SINCE = /^watching_since_([1-9][0-9]{12})$/
/** The all-clear of an alert and some rounds. */
const WATCH_SETTLE_SECONDS = 180
/** How long the end of a gap matters: until a list that was not read since is called stale. */
const GAP_REMEMBERED_MS = WATCH_LIMITS.listStaleMs + 5 * 60_000

/**
 * Since when the watch runs without a gap, in database time (no worker ran, or the Control Store was
 * away: every heartbeat is old then, and nothing is gone). While it matters, the task's reason
 * carries the end of the gap, so another worker that takes the next round knows it too.
 */
async function watchingSince(ctx: TaskContext, nowMs: number): Promise<number> {
  const last = (await taskStates(ctx.store)).find((t) => t.task === SELF_WATCH)
  const finished = last?.lastFinishedAt?.getTime()
  if (finished === undefined || nowMs - finished > WATCH_GAP_MS || last?.lastOutcome === 'failed') {
    return nowMs
  }
  return Number(WATCHING_SINCE.exec(last?.lastReason ?? '')?.[1] ?? 0)
}

/**
 * Whether the watch has had time to end what was over during a gap (a restart, an outage), so that
 * nobody is reminded of it. A watch that no longer works does not hold the reminders back.
 */
async function watchSettled(ctx: TaskContext): Promise<boolean> {
  if (process.uptime() < WATCH_SETTLE_SECONDS) return false
  const reason = (await taskStates(ctx.store)).find((t) => t.task === SELF_WATCH)?.lastReason
  const sinceMs = Number(WATCHING_SINCE.exec(reason ?? '')?.[1] ?? 0)
  return (await databaseNowMs(ctx.store)) - sinceMs >= WATCH_SETTLE_SECONDS * 1000
}

async function selfWatch(ctx: TaskContext): Promise<string | undefined> {
  const nowMs = await databaseNowMs(ctx.store)
  const watchingSinceMs = await watchingSince(ctx, nowMs)
  const facts = await readWatchFacts(ctx.store, {
    watchingSinceMs,
    processNowMs: () => ctx.runtime.clock.nowMs(),
    tasks: WORKER_TASKS.map((t) => ({
      name: t.name,
      intervalSeconds: t.intervalSeconds,
      budgetSeconds: taskBudgetSeconds(t.name),
    })),
  })
  const round = await applyAlertEvaluation(ctx.store, ctx.runtime.clock, evaluateWatch(facts))
  if (round.opened + round.escalated + round.resolved > 0) {
    ctx.runtime.logger.warn('self_watch.alerts_changed', {
      count: round.opened + round.escalated + round.resolved,
    })
  }
  return nowMs - watchingSinceMs < GAP_REMEMBERED_MS
    ? `watching_since_${Math.round(watchingSinceMs)}`
    : undefined
}

const SELF_WATCH = 'self.watch'
const DELIVERY = 'notify.deliver'
/**
 * The tasks of the alarm path, each in a lane of its own in the maintenance loop; the other tasks
 * run one after the other. A task that hangs, a receiver that does not answer or an audit check of
 * an hour must not keep a failure from being read, found or sent.
 */
const ALARM_PATH: readonly string[] = [
  SELF_WATCH,
  DELIVERY,
  'notify.heartbeat',
  'notify.reminders',
  'backups.catalog_refresh',
]

/**
 * Whether failures were looked for and sent within the last two minutes, by the clock of the
 * Control Store, and at least one message channel works, if there is any: only then ExponetDB
 * calls itself alive to a watcher outside.
 */
export async function alarmPathWorks(store: ControlStore): Promise<boolean> {
  const { rows } = await store.query(
    'self_watch.alarm_path',
    `SELECT count(*)::int AS n FROM control.maintenance_tasks
      WHERE task = ANY ($1::text[]) AND last_outcome <> 'failed'
        AND last_finished_at > clock_timestamp() - interval '2 minutes'`,
    [[SELF_WATCH, DELIVERY]],
  )
  if (rows[0]?.int('n') !== 2) return false
  const messages = (await channelWork(store)).filter((c) => c.kind !== 'heartbeat')
  return messages.length === 0 || messages.some((c) => c.failing === null)
}

export const WORKER_TASKS: readonly TaskDefinition[] = [
  {
    // Self-monitoring (2026-12): what fails silently becomes an alert (self-observability.md §8).
    name: SELF_WATCH,
    intervalSeconds: 15,
    run: selfWatch,
  },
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
        await maintainDrillFindings(tx, ctx.runtime.clock.nowMs())
      })
      return undefined
    },
  },
  {
    // OD-73: the catalog mirror is refreshed by the system every 4 minutes, so it stays inside
    // the 10-minute window the backup policy hooks read and the 30-minute protection window, and
    // a storage that can no longer be read is alerted within 5 minutes (self-observability.md §8).
    name: 'backups.catalog_refresh',
    intervalSeconds: 4 * MINUTE,
    run: (ctx) => ctx.observation?.refreshBackupCatalogs() ?? Promise.resolve('observation_off'),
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
  // ----- break-glass v2 (maturation BG; break-glass.md §8.4, §8.8) -----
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
    name: DELIVERY,
    intervalSeconds: 15,
    run: async (ctx) => {
      const run = await attemptDueDeliveries(ctx.store, ctx.keyring, {
        // Resolved, checked and pinned to a public address (REV-BG F-5).
        fetch: webhookFetch,
        mail: sendMail,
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
  {
    // The sign of life to a watcher outside, which alarms when it stops (self-observability.md §8.4).
    name: 'notify.heartbeat',
    intervalSeconds: 45,
    run: async (ctx) => {
      if (!(await alarmPathWorks(ctx.store))) {
        return 'alarm_path_not_working'
      }
      const run = await callHeartbeats(ctx.store, ctx.keyring, { fetch: webhookFetch })
      if (run.failed > 0) {
        ctx.runtime.logger.warn('notify.heartbeat_failed', { failed: run.failed })
      }
      return undefined
    },
  },
  {
    // Reminders of critical alerts nobody acknowledged, and the weekly message (§8.3): it says that
    // the watch and the delivery work, so it waits while they do not.
    name: 'notify.reminders',
    intervalSeconds: MINUTE,
    run: async (ctx) => {
      if (await watchSettled(ctx)) await remindOfAlerts(ctx.store, ctx.runtime.clock)
      if (!(await alarmPathWorks(ctx.store))) return 'alarm_path_not_working'
      await sendWeekly(ctx.store, ctx.runtime.clock)
      return undefined
    },
  },
  // ----- Wave 4: observation of registered targets -----
  {
    name: 'registry.credentials.verify',
    intervalSeconds: 30,
    run: (ctx) => ctx.observation?.verifyCredentials() ?? Promise.resolve('observation_off'),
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

/**
 * The maintenance loop: two lanes, the alarm path and everything else; each claims one due task at
 * a time, runs it and records the outcome.
 */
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
  let stopped = false

  async function tick(names: readonly string[]): Promise<void> {
    if (stopped) {
      return
    }
    try {
      await registerTasks(ctx.store, names)
      for (;;) {
        if (stopped) {
          return
        }
        const alarm = names.every((n) => ALARM_PATH.includes(n))
        const leaseSeconds = alarm ? ALARM_LEASE_SECONDS : TASK_LEASE_SECONDS
        const name = await claimDueTask(ctx.store, workerId, names, leaseSeconds)
        const task = WORKER_TASKS.find((t) => t.name === name)
        if (task === undefined) {
          return
        }
        let outcome: 'succeeded' | 'failed' | 'skipped' = 'succeeded'
        let reason: string | null = null
        // STB-08: the lease is renewed while the task runs, so no other worker runs it a second
        // time; past its budget the overrun is logged once (readiness reports it as well).
        const started = performance.now()
        let overdueLogged = false
        // REV-STAB F5: a renewal the store refuses means the lease is gone (another worker may
        // run the task now): the task is told through its signal and stops where it can.
        const lease = new AbortController()
        const renewal = setInterval(
          () => {
            void renewTask(ctx.store, task.name, workerId, leaseSeconds)
              .catch(() => true)
              .then((held) => {
                if (!held && !lease.signal.aborted) {
                  ctx.runtime.logger.warn('maintenance.lease_lost', { task: task.name })
                  lease.abort(new TaskFailure('lease_lost'))
                }
              })
            if (
              !overdueLogged &&
              performance.now() - started > taskBudgetSeconds(task.name) * 1000
            ) {
              overdueLogged = true
              ctx.runtime.logger.warn('maintenance.task_overdue', {
                task: task.name,
                durationMs: Math.round(performance.now() - started),
              })
            }
          },
          alarm ? ALARM_RENEW_MS : TASK_RENEW_MS,
        )
        try {
          const skipped = await task.run({ ...ctx, signal: lease.signal })
          if (skipped !== undefined) {
            outcome = 'skipped'
            reason = skipped
          }
        } catch (error) {
          outcome = 'failed'
          reason = error instanceof TaskFailure ? error.reason : 'task_failed'
          ctx.runtime.logger.warn('maintenance.task_failed', { task: task.name, reason })
        } finally {
          clearInterval(renewal)
        }
        runs.inc({ task: task.name, outcome })
        const next =
          outcome === 'failed' ? Math.min(task.intervalSeconds, 5 * MINUTE) : task.intervalSeconds
        await finishTask(ctx.store, task.name, workerId, outcome, reason, next)
      }
    } catch (error) {
      ctx.runtime.logger.warn('maintenance.loop_failed', { ...describeError(error) })
    }
  }

  const lanes = [
    ...ALARM_PATH.map((name) => [name]),
    names.filter((name) => !ALARM_PATH.includes(name)),
  ].map((own) => {
    let timer: NodeJS.Timeout | undefined
    let running: Promise<void> = Promise.resolve()
    const loop = () => {
      running = tick(own).finally(() => {
        if (!stopped) {
          timer = setTimeout(loop, pollMs)
        }
      })
    }
    return {
      start: loop,
      async stop() {
        clearTimeout(timer)
        await running
      },
    }
  })

  return {
    start() {
      for (const lane of lanes) lane.start()
    },
    async stop() {
      stopped = true
      await Promise.all(lanes.map((lane) => lane.stop()))
      await releaseTasks(ctx.store, workerId).catch(() => 0)
    },
  }
}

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
      run: async () =>
        ctx.state.lastVerification?.ok === false ? warn('audit_chain_unverified') : pass(),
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
