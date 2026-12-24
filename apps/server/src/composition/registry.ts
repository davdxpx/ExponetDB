import {
  backupBindings,
  backupRecordKinds,
  backupRunKinds,
  drillsScheduled,
  type ExecutionSettings,
  refreshCatalogsAsSystem,
  type ScheduledDrillPass,
  scheduleChecks,
  scheduleDrills,
} from '@exponetdb/backups'
import type { ControlStore } from '@exponetdb/control-store'
import {
  dueDriftTargets,
  ensureHistoryPartitions,
  maintainHistoryPartitions,
  maintainSamplePartitions,
  maintainStatementPartitions,
  pruneStatementDaily,
  RegistrationSnapshotStore,
  recordDriftFailure,
  recordLedgerWatch,
  recordMigrationFinding,
  rollupStatements,
  runDriftCheck,
  sampleActivity,
  sampleStatements,
  sampleStorage,
  sampleTarget,
  statementTargets,
  targetsToSample,
  WORKER_AUDIT_PARTY,
} from '@exponetdb/diagnostics'
import type { Clock } from '@exponetdb/kernel'
import {
  divergenceDetails,
  type EvidenceReads,
  type HotfixCheck,
  hotfixesWithoutEvidence,
  ledgerDivergenceOf,
} from '@exponetdb/migrations-engine'
import { rotationOwner } from '@exponetdb/nodes'
import { describeError, type Logger } from '@exponetdb/observability'
import { KindRegistry, type OperationKind, WORKER_ACTOR } from '@exponetdb/operations'
import { RuleRegistry } from '@exponetdb/policy'
import { CircuitBreaker, ConnectionBudget } from '@exponetdb/postgres'
import {
  type BackupBindingsPort,
  Connector,
  findTarget,
  isObserved,
  type RegistryAcceptContext,
  type RegistryPolicyContext,
  registryKinds,
  suspendForIdentityMismatch,
  type TargetRecord,
  verifyNewCredentials,
  verifyPendingCredentials,
} from '@exponetdb/registry'
import type { Keyring } from '@exponetdb/secrets'
import { TaskFailure } from './task-failure.ts'

/**
 * Wave 4 composition: the target registry and diagnostics for each process
 * role ([package-architecture.md](../../../../exponetdb-docs/01-architecture/package-architecture.md)).
 *
 * - Each process has one connection budget per cluster, shared by every
 *   connector it creates (operation sessions, observation reads and health
 *   probes alike): serve 3 and the worker 5, so the installation never
 *   holds more than the documented 8 connections on a cluster (G4 record
 *   §5, D4). Sessions that serve requests or execute operations also have
 *   a circuit breaker per endpoint; the health sampler's connector has
 *   none: it measures, so a failing path is reported, not skipped.
 * - `serve` reads observer secrets only; the worker reads every role's.
 * - The Control Store's own `system_identifier` is read from its login:
 *   a cluster that hosts it is never managed.
 */
export interface RegistryRuntime {
  readonly store: ControlStore
  readonly keyring: Keyring
  readonly clock: Clock
  readonly installationId: string
}

export function controlStoreSystemIdentifier(store: ControlStore): () => Promise<string> {
  let cached: string | undefined
  return async () => {
    if (cached !== undefined) return cached
    const { rows } = await store.query(
      'registry.control_store.system_identifier',
      'SELECT system_identifier::text AS s FROM pg_catalog.pg_control_system()',
    )
    const value = rows[0]?.text('s')
    if (value === undefined) throw new Error('the Control Store system identifier is unreadable')
    cached = value
    return value
  }
}

/** Connections per cluster of each process role; the sum is the installation's limit (8). */
export const CLUSTER_CONNECTIONS = { serve: 3, worker: 5 } as const

/** One budget per process, keyed by the process's own Control Store login. */
const budgets = new WeakMap<ControlStore, ConnectionBudget>()

export function processBudget(rt: RegistryRuntime, process: 'serve' | 'worker'): ConnectionBudget {
  let budget = budgets.get(rt.store)
  if (budget === undefined) {
    budget = new ConnectionBudget(CLUSTER_CONNECTIONS[process])
    budgets.set(rt.store, budget)
  } else if (budget.limit !== CLUSTER_CONNECTIONS[process]) {
    throw new Error('one Control Store login serves one process role')
  }
  return budget
}

export function connectorFor(
  rt: RegistryRuntime,
  process: 'serve' | 'worker',
  options: { readonly breaker: boolean },
): Connector {
  return new Connector(rt.store, {
    keyring: rt.keyring,
    process,
    installationId: rt.installationId,
    budget: processBudget(rt, process),
    ...(options.breaker ? { breaker: new CircuitBreaker() } : {}),
  })
}

/**
 * The backup engine's bindings of a server or cluster for retirements (registry.md §4.4): the one
 * instance every process gives the retirement preflight, the planners and the registry kinds.
 * Wave 9 Part B: the backup records of the Control Store (`unknown` when they cannot be read,
 * which blocks like `blocking`).
 */
export const BACKUP_BINDINGS: BackupBindingsPort = backupBindings

/** Both disabled: the default of an installation that did not turn engine runs on. */
const EXECUTION_OFF: ExecutionSettings = { backups: 'disabled', restores: 'disabled' }

/**
 * The backup kinds of a process (Wave 9 Part B, ADR-0036 to ADR-0038): the
 * record kinds with the registry's dependencies, and the run kinds that
 * start and observe engine runs on a node. serve uses them for acceptance
 * checks only; the worker executes.
 */
export function backupKindsFor(
  rt: RegistryRuntime,
  connector: Connector,
  execution: ExecutionSettings | undefined,
): readonly OperationKind[] {
  const settings = execution ?? EXECUTION_OFF
  return [
    ...backupRecordKinds({
      store: rt.store,
      clock: rt.clock,
      connector,
      installationId: rt.installationId,
      controlStoreSystemIdentifier: controlStoreSystemIdentifier(rt.store),
      snapshots: new RegistrationSnapshotStore({
        store: rt.store,
        connector,
        installationId: rt.installationId,
      }),
      backupBindings: BACKUP_BINDINGS,
    }),
    ...backupRunKinds({
      store: rt.store,
      keyring: rt.keyring,
      clock: rt.clock,
      installationId: rt.installationId,
      execution: () => settings,
    }),
  ]
}

/** The registry kinds of a process (serve: acceptance checks only; the worker executes). */
export function registryKindsFor(
  rt: RegistryRuntime,
  connector: Connector,
): readonly OperationKind[] {
  return registryKinds({
    store: rt.store,
    clock: rt.clock,
    connector,
    installationId: rt.installationId,
    controlStoreSystemIdentifier: controlStoreSystemIdentifier(rt.store),
    snapshots: new RegistrationSnapshotStore({
      store: rt.store,
      connector,
      installationId: rt.installationId,
    }),
    backupBindings: BACKUP_BINDINGS,
  })
}

export function registryPolicy(
  rules: RuleRegistry | ConstructorParameters<typeof RuleRegistry>[0],
  codeVersion: string,
  clock: Clock,
): RegistryPolicyContext {
  return {
    registry: rules instanceof RuleRegistry ? rules : new RuleRegistry(rules),
    codeVersion,
    clock,
  }
}

/** The worker's observation tasks (registered with the maintenance loop). */
export interface ObservationTasks {
  /** Verifies pending credentials by logging in with them. */
  verifyCredentials(): Promise<string | undefined>
  /** The first login with a role's first password entered just now. */
  verifyNewCredentials(): Promise<string | undefined>
  /** One health sample of every active or suspended target (bounded concurrency). */
  sampleHealth(): Promise<string | undefined>
  /** Scheduled drift checks of the targets that are due. */
  checkDrift(): Promise<string | undefined>
  /**
   * VC-022: every active or suspended target's ledger against its mirror; a finding while they differ.
   * W10-3 (E16): a production target's migrations against its evidence target's ledger.
   */
  watchLedgers(): Promise<string | undefined>
  /** Health sample partitions ahead and expired ones dropped. */
  partitions(): Promise<string | undefined>
  /** Wave 9 Part B: one statement sample of every active or suspended target (performance.md §2). */
  sampleStatements(): Promise<string | undefined>
  /** The daily statement aggregates of the finished days. */
  rollupStatements(): Promise<string | undefined>
  /**
   * Statement delta partitions ahead and expired ones dropped (30 days by default, 7 to 90),
   * and the daily aggregates older than 400 days removed.
   */
  statementPartitions(): Promise<string | undefined>
  /** One activity sample (connections, locks) of every active, suspended or observed target (performance.md §7). */
  sampleActivity(): Promise<string | undefined>
  /** One storage sample (tables, indexes) of the same targets. */
  sampleStorage(): Promise<string | undefined>
  /** The partitions of both histories: those ahead made, expired ones dropped. */
  historyPartitions(): Promise<string | undefined>
  /** OD-73: the system's own catalog refresh of every cluster with an observed repository. */
  refreshBackupCatalogs(): Promise<string | undefined>
  /** What the installation activated: checks run by themselves where backup runs may. */
  readonly backupExecution: ExecutionSettings['backups']
  /** The nightly check of the backups nobody has checked (architecture.md §6). */
  scheduleBackupChecks(): Promise<string | undefined>
  /** Whether the weekly drill runs by itself here (`EXPONETDB_RESTORE_DRILLS`). */
  readonly drillsScheduled: boolean
  /** The drill that runs by itself (restore.md §6). */
  scheduleDrills(): Promise<string | undefined>
}

/**
 * A credential the round could not decide stays pending and never holds up
 * the others, but is not hidden: each is logged (codes only) and the task
 * fails, so it is counted and retried sooner (correction review, round 2).
 */
export function settleCredentialRound(
  round: readonly {
    readonly credentialId: string
    readonly state: string
    readonly error?: unknown
  }[],
  logger: Pick<Logger, 'warn'>,
): void {
  const failed = round.filter((r) => r.state === 'error')
  for (const r of failed) {
    logger.warn('registry.credential_verification_failed', {
      credentialId: r.credentialId,
      ...describeError(r.error),
    })
  }
  if (failed.length > 0) {
    throw new TaskFailure('credential_verification_failed')
  }
}

/**
 * What one E16 comparison does to the production target's finding: compared, it names what the
 * evidence target lacks (or that its ledger diverges) and clears when nothing is left; with no
 * evidence target to compare with it is resolved `superseded`; while the evidence target cannot be
 * read it stays as it is and the round is not failed (planning calls that `unreachable` too).
 */
async function recordHotfixCheck(
  rt: RegistryRuntime,
  targetId: string,
  check: HotfixCheck | undefined,
): Promise<void> {
  if (check === undefined || check.kind === 'unreachable') return
  await rt.store.transaction('ledger.hotfix_without_evidence.record', (tx) =>
    check.kind === 'not_comparable'
      ? recordMigrationFinding(
          tx,
          rt.clock,
          targetId,
          'hotfix_without_evidence',
          null,
          WORKER_AUDIT_PARTY,
          'superseded',
        )
      : recordMigrationFinding(
          tx,
          rt.clock,
          targetId,
          'hotfix_without_evidence',
          {
            migrations: check.items.map((i) => ({
              migrationId: i.migrationId,
              name: i.name,
              evidence: i.evidence,
              operationId: i.operationId,
              planId: i.planId,
            })),
            details: { evidenceTargetId: check.evidenceTargetId },
            ...(check.evidenceDivergent ? { cause: 'evidence_divergent' as const } : {}),
          },
          WORKER_AUDIT_PARTY,
        ),
  )
}

export function observationTasks(
  rt: RegistryRuntime,
  accept: RegistryAcceptContext,
  logger: Pick<Logger, 'warn'>,
  options: {
    readonly sampleConcurrency?: number
    readonly retentionDays?: number
    readonly statementRetentionDays?: number
    /** What the installation activated; without it nothing is checked or restored. */
    readonly execution?: ExecutionSettings
  } = {},
): ObservationTasks {
  const scheduled = {
    plan: { policy: accept.policy, execution: options.execution ?? EXECUTION_OFF },
    accept,
  }
  const operations = connectorFor(rt, 'worker', { breaker: true })
  const probes = connectorFor(rt, 'worker', { breaker: false })
  const deps = { store: rt.store, connector: operations, installationId: rt.installationId }
  const credentialDeps = {
    store: rt.store,
    connector: operations,
    clock: rt.clock,
    owned: rotationOwner,
  }
  const tried = new Set<string>()
  /**
   * One sample of every target, at most four at a time. A target that cannot be read is recorded
   * as a failed sample; only a failure to record is an error here, and it never stops the others.
   */
  const eachTarget = async (
    event: string,
    failure: string,
    sample: (target: TargetRecord) => Promise<unknown>,
  ): Promise<string | undefined> => {
    const ids = await statementTargets(rt.store)
    const limit = Math.max(1, Math.min(4, options.sampleConcurrency ?? 4))
    let next = 0
    let failed = 0
    const worker = async () => {
      for (;;) {
        const id = ids[next++]
        if (id === undefined) return
        const target = await findTarget(rt.store, id)
        if (target === undefined) continue
        await sample(target).catch((error: unknown) => {
          failed++
          logger.warn(event, { targetId: id, ...describeError(error) })
        })
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, ids.length) }, worker))
    if (failed > 0) throw new TaskFailure(failure)
    return ids.length === 0 ? 'no_targets' : undefined
  }
  // Partitions reach two days ahead, so a round goes on when this fails: a sample that finds none
  // fails by itself.
  const partitionsAhead = () =>
    ensureHistoryPartitions(rt.store).catch((error: unknown) => {
      logger.warn('history.partitions_failed', { ...describeError(error) })
    })
  return {
    async verifyNewCredentials() {
      settleCredentialRound(await verifyNewCredentials(credentialDeps, tried), logger)
      return undefined
    },
    async verifyCredentials() {
      // A credential a rotation set through the node is the rotation's to
      // decide: activated only in place of the approved one, never failed
      // on a login that proves nothing (Wave 5 correction F4).
      settleCredentialRound(await verifyPendingCredentials(credentialDeps), logger)
      return undefined
    },
    async sampleHealth() {
      const ids = await targetsToSample(rt.store)
      const limit = Math.max(1, options.sampleConcurrency ?? 8)
      let next = 0
      const worker = async () => {
        for (;;) {
          const id = ids[next++]
          if (id === undefined) return
          const target = await findTarget(rt.store, id)
          if (target === undefined) continue
          await sampleTarget(
            {
              store: rt.store,
              connector: probes,
              installationId: rt.installationId,
              suspend: (targetId, observed) =>
                suspendForIdentityMismatch(rt.store, accept, targetId, observed),
            },
            target,
          ).catch((error: unknown) => {
            // One target's failure never stops the others; the next sample tries again.
            logger.warn('health.sample_failed', { targetId: id, ...describeError(error) })
          })
        }
      }
      await Promise.all(Array.from({ length: Math.min(limit, ids.length) }, worker))
      return ids.length === 0 ? 'no_targets' : undefined
    },
    async checkDrift() {
      const due = await dueDriftTargets(rt.store, 10)
      for (const id of due) {
        const target = await findTarget(rt.store, id)
        if (target === undefined) continue
        await runDriftCheck(deps, target, 'schedule').catch(async (error: unknown) => {
          // One target's failure never stops the others: it is recorded as a failed
          // check (never left looking clean) and moves to the back of the schedule.
          logger.warn('drift.check_failed', { targetId: id, ...describeError(error) })
          await recordDriftFailure(deps, target, 'schedule', error).catch((again: unknown) => {
            logger.warn('drift.check_failure_unrecorded', { targetId: id, ...describeError(again) })
          })
        })
      }
      return due.length === 0 ? 'none_due' : undefined
    },
    async watchLedgers() {
      const ids = await targetsToSample(rt.store)
      // One live read per evidence target in this round, shared by its production targets (L1).
      const evidenceReads: EvidenceReads = new Map()
      let failed = 0
      for (const id of ids) {
        const target = await findTarget(rt.store, id)
        // An observed target has no ExponetDB ledger to watch (ADR-0039).
        if (target === undefined || target.placement === null || isObserved(target)) continue
        try {
          const divergence = await ledgerDivergenceOf(
            { store: rt.store, connector: probes },
            target,
          )
          await recordLedgerWatch(
            rt.store,
            rt.clock,
            target.targetId,
            divergence === null
              ? null
              : {
                  counts: {
                    missing: divergence.missing.length,
                    checksumDiffers: divergence.checksumDiffers.length,
                    unrecorded: divergence.unrecorded.length,
                  },
                  details: divergenceDetails(divergence),
                },
          )
        } catch (error) {
          // A target that cannot be read is the health sample's to say; the watch never reads it as agreeing.
          failed++
          logger.warn('ledger.watch_failed', { targetId: id, ...describeError(error) })
        }
        // E16 (W10-3), on its own: an unreadable production ledger never skips it (review L3).
        if (target.tier !== 'prod') continue
        try {
          await recordHotfixCheck(
            rt,
            target.targetId,
            await hotfixesWithoutEvidence(
              {
                store: rt.store,
                connector: probes,
                installationId: rt.installationId,
                evidenceReads,
              },
              target,
            ),
          )
        } catch (error) {
          failed++
          logger.warn('ledger.hotfix_watch_failed', { targetId: id, ...describeError(error) })
        }
      }
      if (failed > 0) throw new TaskFailure('ledger_watch_incomplete')
      return ids.length === 0 ? 'no_targets' : undefined
    },
    async partitions() {
      await maintainSamplePartitions(rt.store, options.retentionDays ?? 14)
      return undefined
    },
    async sampleStatements() {
      // Today's and tomorrow's delta partitions exist before any sample writes into them.
      await maintainStatementPartitions(rt.store, options.statementRetentionDays ?? 30)
      return eachTarget('statements.sample_failed', 'statement_samples_unrecorded', (target) =>
        sampleStatements(deps, target),
      )
    },
    async sampleActivity() {
      await partitionsAhead()
      return eachTarget('activity.sample_failed', 'activity_samples_unrecorded', (target) =>
        sampleActivity(deps, target),
      )
    },
    async sampleStorage() {
      await partitionsAhead()
      return eachTarget('storage.sample_failed', 'storage_samples_unrecorded', (target) =>
        sampleStorage(deps, target),
      )
    },
    async historyPartitions() {
      await maintainHistoryPartitions(rt.store).catch((error: unknown) => {
        logger.warn('history.partitions_failed', { ...describeError(error) })
        throw new TaskFailure('history_partitions_unmaintained')
      })
      return undefined
    },
    async rollupStatements() {
      await rollupStatements(rt.store, 3)
      return undefined
    },
    async statementPartitions() {
      // Neither half waits for the other: a table that cannot be dropped now stops no pruning.
      const halves = await Promise.allSettled([
        maintainStatementPartitions(rt.store, options.statementRetentionDays ?? 30),
        pruneStatementDaily(rt.store),
      ])
      for (const [i, half] of halves.entries()) {
        if (half.status === 'rejected') {
          const event = i === 0 ? 'statements.partitions_failed' : 'statements.prune_failed'
          logger.warn(event, { ...describeError(half.reason) })
        }
      }
      if (halves.some((half) => half.status === 'rejected')) {
        throw new TaskFailure('statement_retention_unmaintained')
      }
      return undefined
    },
    async refreshBackupCatalogs() {
      const pass = await refreshCatalogsAsSystem(rt.store, {
        plan: { policy: accept.policy },
        accept,
      })
      for (const skipped of pass.unreachable) {
        logger.warn('backups.system_refresh_unreachable', skipped)
      }
      for (const { clusterId, error } of pass.failed) {
        logger.warn('backups.system_refresh_failed', { clusterId, ...describeError(error) })
      }
      if (pass.failed.length > 0) throw new TaskFailure('catalog_refresh_failed')
      return pass.planned.length === 0 ? 'none_due' : undefined
    },
    backupExecution: (options.execution ?? EXECUTION_OFF).backups,
    async scheduleBackupChecks() {
      // A drill that is due goes first: there is one a week, and checks fill a night. Its own task reports.
      await scheduleDrills(rt.store, scheduled).catch(() => undefined)
      const pass = await scheduleChecks(rt.store, scheduled)
      reportScheduled(logger, 'check', pass)
      if (pass.failed.length > 0) throw new TaskFailure('scheduled_check_failed')
      if (pass.started.length > 0) return undefined
      return pass.refused.length > 0 ? 'refused' : 'none_due'
    },
    drillsScheduled: drillsScheduled(options.execution ?? EXECUTION_OFF),
    async scheduleDrills() {
      const pass = await scheduleDrills(rt.store, scheduled)
      reportScheduled(logger, 'drill', pass)
      if (pass.failed.length > 0) throw new TaskFailure('scheduled_drill_failed')
      if (pass.clearing.length + pass.drills.length > 0) return undefined
      return pass.refused.length > 0 ? 'refused' : 'none_due'
    },
  }
}

/** Logs why a scheduled check or drill did not start; the caller fails the task for `failed`. */
function reportScheduled(
  logger: Pick<Logger, 'warn'>,
  what: 'check' | 'drill',
  pass: Pick<ScheduledDrillPass, 'refused' | 'failed'>,
): void {
  for (const refused of pass.refused) {
    // Other work on the backups and the time of the next one are the plan, not a fault.
    if (refused.reason === 'cluster_busy' || refused.reason === 'backup_time_near') continue
    logger.warn(`backups.scheduled_${what}_refused`, { ...refused })
  }
  for (const { clusterId, error } of pass.failed) {
    logger.warn(`backups.scheduled_${what}_failed`, { clusterId, ...describeError(error) })
  }
}

/** The worker's observation tasks with the system's acceptance context (its own kinds and the policy rules). */
export function workerObservation(
  rt: RegistryRuntime,
  kinds: readonly OperationKind[],
  rules: ConstructorParameters<typeof RuleRegistry>[0],
  codeVersion: string,
  logger: Pick<Logger, 'warn'>,
  execution?: ExecutionSettings,
): ObservationTasks {
  return observationTasks(
    rt,
    {
      policy: registryPolicy(rules, codeVersion, rt.clock),
      kinds: new KindRegistry(kinds),
      systemActor: WORKER_ACTOR,
    },
    logger,
    execution === undefined ? {} : { execution },
  )
}
