import type { ControlStore, Tx } from '@exponetdb/control-store'
import type { Clock, ProcessInstanceId } from '@exponetdb/kernel'
import { BINDING_CHECK_DEADLINE_MS } from './accept.ts'
import { WORKER_ACTOR } from './actors.ts'
import { approvedTooLongAgo, START_WINDOW_PASSED } from './approval-window.ts'
import { type ChangedBinding, OperationError, refusalOf } from './errors.ts'
import type { ExecutionContext, KindRegistry, OperationKind } from './kinds.ts'
import {
  type Claim,
  claimNextOperation,
  LEASE_MS,
  LEASE_RENEW_MS,
  releaseQueuedLease,
  renewLease,
  START_RETRY_MS,
} from './leases.ts'
import { acquireLocks, recordLockWait } from './locks.ts'
import { type PlanRecord, readPlan } from './plans.ts'
import { giveSliceBack } from './slices.ts'
import { closeSuperseded } from './supersede.ts'
import {
  appendDeferredAudit,
  type DeferredAudit,
  type OperationRecord,
  readOperation,
  transitionOperation,
} from './transitions.ts'

/**
 * The worker's execution loop for one operation (§4): claim, then, by state,
 *
 * - `queued`: take the exclusivity locks (or give the lease back and wait),
 *   re-check the plan's bindings under the locks (stale → `failed`, nothing
 *   executed), `running`, execute once, record the reported outcome;
 * - `running`, given back between two slices (slices.ts): execute the next one;
 * - `needs_reconciliation`: ask the kind what happened, never re-execute;
 * - `verifying`: verify (read-only, so a takeover may verify again).
 *
 * The lease is renewed while a step runs; when it is lost, the step's signal
 * aborts and no further transition is possible. An exception from
 * `execute` is an unknown outcome, never a failure.
 */
/** A catalog error code (the transition and its audit event store it). */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,63}$/

/**
 * What the composition checks before a queued operation starts, under the
 * locks and after the kind's own bindings: whether what authorized it still
 * holds (Wave 5 correction F2: the policy with the current facts and the
 * approvals the plan requires). A changed binding fails the operation as
 * `PLAN_STALE` before anything runs; the immutable plan is never rewritten.
 */
export type DispatchAdmission = (
  tx: Tx,
  plan: PlanRecord,
  operation: OperationRecord,
) => Promise<readonly ChangedBinding[]>

export interface DriverOptions {
  readonly workerId: ProcessInstanceId
  readonly kinds: KindRegistry
  readonly clock: Clock
  readonly leaseMs?: number
  readonly renewMs?: number
  /**
   * The dispatch admission. Consulted only for a `queued` operation: one
   * that already started is reconciled or verified, never started again.
   */
  readonly admit?: DispatchAdmission
  /**
   * Told about an exception a step threw. The step's outcome is then
   * `unknown` (execute, reconcile) or `error` (verify), so the operation is
   * reconciled or needs attention, never reported as succeeded. After an
   * exception outside the steps (`record`) an unfinished operation is claimed
   * again once its lease has run out. This hook only makes the cause visible to the
   * operator. It must not throw.
   */
  readonly onStepError?: (event: StepError) => void
  /**
   * How long the kind's binding check may take in the start (STB-01, default
   * {@link DISPATCH_DEADLINE_MS}). It is never shorter than accept's and stays below the Control Store's
   * `idle_in_transaction_session_timeout`, because the start transaction is open meanwhile.
   */
  readonly dispatchDeadlineMs?: number
  /** Failed starts after which the operation ends `failed`, `not_started` (STB-01/02, default {@link START_ATTEMPTS}). */
  readonly startAttempts?: number
  /** The first backoff after a failed start; it doubles per failure (default {@link START_RETRY_MS}). */
  readonly startRetryMs?: number
  /** Whether this worker is about to stop: an operation that runs in slices then ends its slice. */
  readonly stopping?: () => boolean
}

/**
 * The binding check of a start runs inside the start's Control Store transaction, under the
 * domain locks; past this the start is abandoned (`bindings_timeout`), rolled back and retried
 * later (STB-01). It equals accept's deadline (REV-STAB F1): a check that passed at acceptance is
 * never refused at dispatch for its length alone. The start renews its lease, so the lease does
 * not bound it; the Control Store's 60 s idle-in-transaction timeout does, and this stays below.
 */
export const DISPATCH_DEADLINE_MS = BINDING_CHECK_DEADLINE_MS
/** A start that failed this many times ends the operation (`failed`, nothing started). */
export const START_ATTEMPTS = 5

export interface StepError {
  readonly operationId: string
  readonly kind: string
  /** `record`: thrown outside the steps themselves, usually because the Control Store failed. */
  readonly step: 'start' | 'execute' | 'reconcile' | 'verify' | 'record'
  readonly error: unknown
}

export type DriverResult =
  | { readonly status: 'idle' }
  | {
      readonly status: 'waiting'
      readonly operationId: string
      readonly blockingOperationId: string
    }
  | { readonly status: 'lease_lost'; readonly operationId: string }
  /**
   * The start threw, timed out or lost its lease before it committed (STB-01/02): nothing ran,
   * the lease was given back, and the claim backs off; at the cap the operation `ended` failed.
   */
  | {
      readonly status: 'start_failed'
      readonly operationId: string
      readonly code: string
      readonly failures: number
      readonly ended: boolean
    }
  /** One slice ended; the operation stays `running` and goes on later. */
  | { readonly status: 'continued'; readonly operationId: string }
  | { readonly status: 'done'; readonly operation: OperationRecord; readonly takenOver: boolean }

/** Exported for its test. */
export async function withLease<T>(
  store: ControlStore,
  claim: Claim,
  options: DriverOptions,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const leaseMs = options.leaseMs ?? LEASE_MS
  // A failed renewal does not lose the lease: it is lost when the store says
  // another worker holds it, or when it ran out without a renewal (a margin
  // of one renewal interval before its end).
  // The belief is kept on the monotonic clock: a wall clock stepped by NTP or by hand must neither
  // keep an expired lease alive nor end a healthy one (VC-040). The store judges in database time.
  let heldUntil = performance.now() + leaseMs
  const renewMs = options.renewMs ?? LEASE_RENEW_MS
  const timer = setInterval(() => {
    const attempt = performance.now()
    renewLease(store, claim.operation.operationId, options.workerId, leaseMs)
      .then((held) => {
        if (!held) {
          controller.abort()
        } else {
          heldUntil = attempt + leaseMs
        }
      })
      .catch(() => {
        if (performance.now() >= heldUntil - renewMs) {
          controller.abort()
        }
      })
  }, renewMs)
  try {
    return await fn(controller.signal)
  } finally {
    clearInterval(timer)
  }
}

async function step(
  store: Pick<ControlStore, 'query'>,
  operationId: string,
  name: string,
  phase: 'step_started' | 'step_finished',
  outcome?: string,
): Promise<void> {
  await store.query(
    'operations.event.step',
    `INSERT INTO operations.operation_events (operation_id, kind, detail)
     VALUES ($1, $2, jsonb_strip_nulls(jsonb_build_object('step', $3::text, 'outcome', $4::text)))`,
    [operationId, phase, name, outcome ?? null],
  )
}

/**
 * STB-12: the `step_finished` event of a step is written in the transaction of the transition that
 * records its outcome, so a Control Store blip between the two can no longer turn a known outcome
 * into a reconciliation: both are written, or neither and the takeover reconciles.
 */
function finishStep<T>(
  store: ControlStore,
  label: string,
  operationId: string,
  name: string | undefined,
  outcome: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return store.transaction(label, async (tx) => {
    if (name !== undefined) await step(tx, operationId, name, 'step_finished', outcome)
    return fn(tx)
  })
}

export async function processNextOperation(
  store: ControlStore,
  options: DriverOptions,
): Promise<DriverResult> {
  const claim = await claimNextOperation(store, {
    workerId: options.workerId,
    kinds: options.kinds.names(),
    clock: options.clock,
    ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
    startRetryMs: options.startRetryMs ?? START_RETRY_MS,
  })
  if (claim === undefined) {
    return { status: 'idle' }
  }
  // Whether the start's transaction committed (or gave the lease back while waiting). Until then
  // every way out, a throw included, gives the queued lease back and counts a failed start
  // (STB-02, STB-19): an operation is never left queued with a lease nobody renews.
  const progress = { started: claim.next !== 'start' }
  try {
    const kind = options.kinds.get(claim.operation.kind)
    const plan =
      claim.operation.planId === null ? undefined : await readPlan(store, claim.operation.planId)
    if (kind === undefined || plan === undefined) {
      throw new OperationError('operation_kind_unknown')
    }
    return await drive(store, claim, kind, plan, options, progress)
  } catch (error) {
    // Another transaction moved the operation meanwhile (a recovery or a cancel closed it).
    if (error instanceof OperationError && error.code === 'operation_state_changed') {
      return { status: 'lease_lost', operationId: claim.operation.operationId }
    }
    if (!progress.started) {
      if (claim.next === 'start') {
        report(options, claim.operation, 'start', error)
      }
      return startFailed(store, claim, options, error)
    }
    if (error instanceof OperationError && error.code === 'operation_lease_lost') {
      return { status: 'lease_lost', operationId: claim.operation.operationId }
    }
    // The caller learns only that something failed; the operation it concerns is named here.
    report(options, claim.operation, 'record', error)
    throw error
  }
}

/** A stable, secret-free name for why a start failed: a code the error carries, or its class. */
function startFailureCode(error: unknown): string {
  if (error instanceof StartDeadline) return 'bindings_timeout'
  const code = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
  if (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{1,63}$/.test(code)) return code
  return 'start_error'
}

/**
 * Records a failed start in its own transaction (STB-01, STB-02): a `step_finished` event of the
 * step `start` with the failure's code, and the lease given back so the claim's backoff decides
 * when it is tried again. At the cap the operation ends `failed` with `not_started`: nothing was
 * executed, so nothing is re-executed or rolled back (C-12, C-16); the person plans again.
 */
async function startFailed(
  store: ControlStore,
  claim: Claim,
  options: DriverOptions,
  error: unknown,
): Promise<DriverResult> {
  const id = claim.operation.operationId
  const code = startFailureCode(error)
  const cap = Math.max(1, options.startAttempts ?? START_ATTEMPTS)
  const leaseMs = options.leaseMs ?? LEASE_MS
  const result = await store.transaction('operations.driver.start_failed', async (tx) => {
    const { rows } = await tx.query(
      'operations.start_failed.current',
      `SELECT state, lease_owner,
              (lease_owner IS NOT NULL AND lease_owner <> $2 AND lease_expires_at > clock_timestamp()) AS held_by_other
         FROM operations.operations WHERE operation_id = $1 FOR UPDATE`,
      [id, options.workerId],
    )
    const row = rows[0]
    // Moved on meanwhile (canceled, started by a takeover): nothing of this attempt is recorded.
    if (row === undefined || row.text('state') !== 'queued' || row.bool('held_by_other')) {
      return undefined
    }
    await tx.query(
      'operations.event.start_failed',
      `INSERT INTO operations.operation_events (operation_id, kind, from_state, to_state, detail)
       VALUES ($1, 'step_finished', 'queued', 'queued',
               jsonb_build_object('step', 'start', 'outcome', 'failed', 'code', $2::text, 'worker', $3::text))`,
      [id, code, options.workerId],
    )
    const counted = await tx.query(
      'operations.start_failed.count',
      `SELECT count(*)::int AS n FROM operations.operation_events
        WHERE operation_id = $1 AND kind = 'step_finished' AND detail ->> 'step' = 'start'`,
      [id],
    )
    const failures = counted.rows[0]?.int('n') ?? 1
    if (failures < cap) {
      await tx.query(
        'operations.lease.release_failed_start',
        `UPDATE operations.operations SET lease_owner = NULL, lease_expires_at = NULL
          WHERE operation_id = $1 AND state = 'queued' AND lease_owner IS NOT NULL`,
        [id],
      )
      return { failures, ended: false }
    }
    // The cap: take the lease again (it may have run out during a slow check) and end it.
    await tx.query(
      'operations.lease.retake_failed_start',
      `UPDATE operations.operations
          SET lease_owner = $2, lease_expires_at = clock_timestamp() + make_interval(secs => $3::double precision / 1000)
        WHERE operation_id = $1 AND state = 'queued'`,
      [id, options.workerId, leaseMs],
    )
    await transitionOperation(
      tx,
      {
        operationId: id,
        from: 'queued',
        to: 'failed',
        verificationOutcome: 'not_applicable',
        lease: { owner: options.workerId },
        actor: WORKER_ACTOR,
        errorCode: code === 'bindings_timeout' ? 'TARGET_UNAVAILABLE' : 'INTERNAL',
        detail: { reason: 'start_attempts_exhausted', attempts: failures, lastFailure: code },
      },
      { clock: options.clock },
    )
    return { failures, ended: true }
  })
  if (result === undefined) {
    return { status: 'lease_lost', operationId: id }
  }
  return { status: 'start_failed', operationId: id, code, ...result }
}

async function drive(
  store: ControlStore,
  claim: Claim,
  kind: OperationKind,
  plan: PlanRecord,
  options: DriverOptions,
  progress: { started: boolean },
): Promise<DriverResult> {
  const lease = { owner: options.workerId }
  const id = claim.operation.operationId
  const clock = { clock: options.clock }
  let operation = claim.operation

  if (claim.next === 'start') {
    const deadlineMs = options.dispatchDeadlineMs ?? DISPATCH_DEADLINE_MS
    // The lease is renewed from the claim on (STB-01): a start that takes a while keeps it, and
    // one that lost it learns so at its transition and gives up.
    const started = await withLease(store, claim, options, (leaseSignal) =>
      store.transaction('operations.driver.start', async (tx) => {
        // The worker's sweep may not have run: a worker that was away for days starts here first.
        if (await approvedTooLongAgo(tx, id)) {
          return transitionOperation(
            tx,
            { ...START_WINDOW_PASSED, operationId: id, lease, actor: WORKER_ACTOR },
            clock,
          )
        }
        // The close of a superseded operation frees the domain this one takes, so it comes first;
        // it holds only if the locks, the bindings and the admission pass too (VC-044): a refusal
        // or a wait rolls back to the savepoint and the named operation keeps its state and lock.
        const gate = await tx
          .savepoint(async (sp) => {
            // STB-03, STB-04: the close's audit event is appended last, after the domains are
            // taken and the target was read, so the chain lock is never held during target I/O
            // and never taken before a domain row (one lock order: domain rows, then the chain).
            // STB-11: a plan accepted under another version of its kind (an upgrade meanwhile) is
            // stale here as at acceptance; the new code never runs an old plan.
            if (kind.version !== plan.kindVersion) {
              throw new StartRefused([{ binding: 'kindVersion', actual: String(kind.version) }])
            }
            const deferred: DeferredAudit = []
            await closeSuperseded(sp, id, kind, plan, { ...clock, deferAudit: deferred })
            const locks = await acquireLocks(sp, id, kind.exclusivity(plan))
            if (!locks.acquired) throw new StartRefused(locks)
            const checked = await withDeadline(
              (signal) =>
                kind.checkBindings(plan, { signal: AbortSignal.any([signal, leaseSignal]) }),
              deadlineMs,
            )
            if (checked === DEADLINE) throw new StartDeadline()
            let found = checked
            if (found.length === 0 && options.admit !== undefined) {
              found = await options.admit(sp, plan, operation)
            }
            if (found.length > 0) throw new StartRefused(found)
            await appendDeferredAudit(sp, deferred, clock)
            return undefined
          })
          .catch((error: unknown) => {
            if (error instanceof StartRefused) return error.outcome
            throw error
          })
        if (gate !== undefined && 'acquired' in gate) {
          // The savepoint took the wait's event with it.
          await recordLockWait(tx, id, gate.domain, gate.blockingOperationId)
          return gate
        }
        const changed = gate ?? []
        if (changed.length > 0) {
          // The applying identity no longer holds the plan's authority (E27): that is the reason, not staleness.
          const revoked = changed.some((b) => b.binding === 'authorization')
          // The plan's break-glass grant was revoked or expired (break-glass.md §8.5).
          const grantEnded = changed.find((b) => b.binding === 'break_glass')
          // The target could not be read: its cause, not a plan that no longer fits it.
          const refusal = refusalOf(changed)
          return transitionOperation(
            tx,
            {
              operationId: id,
              from: 'queued',
              to: 'failed',
              verificationOutcome: 'not_applicable',
              lease,
              actor: WORKER_ACTOR,
              ...(revoked
                ? { errorCode: 'GRANT_REVOKED' }
                : grantEnded !== undefined
                  ? {
                      errorCode: 'BREAK_GLASS_GRANT_ENDED',
                      detail: {
                        grantId: String(grantEnded.expected),
                        state: String(grantEnded.actual),
                      },
                    }
                  : 'unread' in refusal
                    ? { errorCode: refusal.unread }
                    : {
                        errorCode: 'PLAN_STALE',
                        detail: { changedBindings: refusal.changed.map((b) => b.binding) },
                      }),
            },
            clock,
          )
        }
        return transitionOperation(
          tx,
          { operationId: id, from: 'queued', to: 'running', lease, actor: WORKER_ACTOR },
          clock,
        )
      }),
    )
    progress.started = true
    if ('acquired' in started) {
      await releaseQueuedLease(store, id, options.workerId)
      return {
        status: 'waiting',
        operationId: id,
        blockingOperationId: started.blockingOperationId,
      }
    }
    operation = started
    if (operation.state === 'failed' || operation.state === 'canceled') {
      return { status: 'done', operation, takenOver: claim.takenOver }
    }
  }
  if (operation.state === 'running') {
    const executeStep = /^[a-z][a-z0-9_.]{0,63}$/.test(kind.executeStep ?? '')
      ? (kind.executeStep as string)
      : 'execute'
    if (claim.next === 'start') await step(store, id, executeStep, 'step_started')
    const { admit } = options
    // STB-11 between two slices too: a newer version of the kind does not go on with an old plan.
    const outdated: readonly ChangedBinding[] =
      kind.version === plan.kindVersion
        ? []
        : [{ binding: 'kindVersion', actual: String(kind.version) }]
    const readmit =
      outdated.length > 0
        ? () => Promise.resolve(outdated)
        : admit === undefined
          ? undefined
          : (tx: Tx) => admit(tx, plan, operation)
    const reported = await withLease(store, claim, options, (signal) =>
      kind
        .execute({
          ...context(plan, id, signal, options.workerId, readmit),
          ...(claim.slice === undefined ? {} : { slice: claim.slice }),
          ...(options.stopping === undefined ? {} : { stopping: options.stopping }),
        })
        .catch((error: unknown) => {
          report(options, operation, 'execute', error)
          return 'unknown' as const
        }),
    )
    if (typeof reported === 'object' && reported.outcome === 'continue') {
      await store.transaction('operations.driver.slice_ended', (tx) =>
        giveSliceBack(tx, {
          operationId: id,
          workerId: options.workerId,
          afterMs: reported.afterMs,
          progress: reported.progress,
          pause: reported.pause === true,
        }),
      )
      return { status: 'continued', operationId: id }
    }
    const outcome = typeof reported === 'string' ? reported : reported.outcome
    const refusal =
      typeof reported === 'string' || !ERROR_CODE.test(reported.errorCode)
        ? undefined
        : { errorCode: reported.errorCode, detail: reported.detail }
    operation = await finishStep(
      store,
      'operations.driver.executed',
      id,
      executeStep,
      outcome,
      (tx) =>
        outcome === 'applied' || outcome === 'partially_applied'
          ? transitionOperation(
              tx,
              {
                operationId: id,
                from: 'running',
                to: 'verifying',
                applyOutcome: outcome,
                verificationOutcome: 'pending',
                lease,
                actor: WORKER_ACTOR,
              },
              clock,
            )
          : outcome === 'not_applied'
            ? transitionOperation(
                tx,
                {
                  operationId: id,
                  from: 'running',
                  to: 'failed',
                  applyOutcome: 'not_applied',
                  verificationOutcome: 'not_applicable',
                  lease,
                  actor: WORKER_ACTOR,
                  ...(refusal === undefined
                    ? {}
                    : {
                        errorCode: refusal.errorCode,
                        ...(refusal.detail === undefined ? {} : { detail: refusal.detail }),
                      }),
                },
                clock,
              )
            : transitionOperation(
                tx,
                {
                  operationId: id,
                  from: 'running',
                  to: 'needs_reconciliation',
                  applyOutcome: 'unknown',
                  lease,
                  actor: WORKER_ACTOR,
                  errorCode: 'OUTCOME_UNKNOWN',
                },
                clock,
              ),
    )
  }

  if (operation.state === 'needs_attention' && claim.next === 'reconcile') {
    // VC-058: an outcome that was unknown is reconciled again; nothing runs again.
    await step(store, id, 'reconcile', 'step_started')
    const found = await withLease(store, claim, options, (signal) =>
      kind.reconcile(context(plan, id, signal, options.workerId)).catch((error: unknown) => {
        report(options, operation, 'reconcile', error)
        return 'unknown' as const
      }),
    )
    const outcome = typeof found === 'object' ? found.outcome : found
    const refusal = typeof found === 'object' && found.outcome === 'not_applied' ? found : undefined
    if (outcome === 'unknown') {
      await step(store, id, 'reconcile', 'step_finished', outcome)
      await store.query(
        'operations.lease.drop_attention',
        `UPDATE operations.operations SET lease_owner = NULL, lease_expires_at = NULL
          WHERE operation_id = $1 AND lease_owner = $2 AND state = 'needs_attention'`,
        [id, options.workerId],
      )
      return {
        status: 'done',
        operation: (await readOperation(store, id)) ?? operation,
        takenOver: claim.takenOver,
      }
    }
    operation = await finishStep(
      store,
      'operations.driver.reconciled_again',
      id,
      'reconcile',
      outcome,
      (tx) =>
        transitionOperation(
          tx,
          outcome === 'applied' || outcome === 'partially_applied'
            ? {
                operationId: id,
                from: 'needs_attention',
                to: 'verifying',
                applyOutcome: outcome,
                verificationOutcome: 'pending',
                lease,
                actor: WORKER_ACTOR,
                detail: { reason: 'reconciled_again' },
              }
            : {
                operationId: id,
                from: 'needs_attention',
                to: 'failed',
                applyOutcome: 'not_applied',
                verificationOutcome: 'not_applicable',
                lease,
                actor: WORKER_ACTOR,
                ...(refusal === undefined ? {} : { errorCode: refusal.errorCode }),
                detail: {
                  reason: 'reconciled_again',
                  ...refusal?.detail,
                },
              },
          clock,
        ),
    )
  }

  if (operation.state === 'needs_reconciliation') {
    await step(store, id, 'reconcile', 'step_started')
    const found = await withLease(store, claim, options, (signal) =>
      kind.reconcile(context(plan, id, signal, options.workerId)).catch((error: unknown) => {
        report(options, operation, 'reconcile', error)
        return 'unknown' as const
      }),
    )
    const outcome = typeof found === 'object' ? found.outcome : found
    const refusal = typeof found === 'object' && found.outcome === 'not_applied' ? found : undefined
    operation = await finishStep(
      store,
      'operations.driver.reconciled',
      id,
      'reconcile',
      outcome,
      (tx) =>
        outcome === 'applied' || outcome === 'partially_applied'
          ? transitionOperation(
              tx,
              {
                operationId: id,
                from: 'needs_reconciliation',
                to: 'verifying',
                applyOutcome: outcome,
                verificationOutcome: 'pending',
                lease,
                actor: WORKER_ACTOR,
              },
              clock,
            )
          : outcome === 'not_applied'
            ? transitionOperation(
                tx,
                {
                  operationId: id,
                  from: 'needs_reconciliation',
                  to: 'failed',
                  applyOutcome: 'not_applied',
                  verificationOutcome: 'not_applicable',
                  lease,
                  actor: WORKER_ACTOR,
                  ...(refusal === undefined
                    ? {}
                    : {
                        errorCode: refusal.errorCode,
                        ...(refusal.detail === undefined ? {} : { detail: refusal.detail }),
                      }),
                },
                clock,
              )
            : transitionOperation(
                tx,
                {
                  operationId: id,
                  from: 'needs_reconciliation',
                  to: 'needs_attention',
                  verificationOutcome: 'pending',
                  lease,
                  actor: WORKER_ACTOR,
                  errorCode: 'OUTCOME_UNKNOWN',
                  ...(typeof found === 'object' && found.outcome === 'unknown'
                    ? { detail: { reason: found.reason } }
                    : {}),
                },
                clock,
              ),
    )
    if (operation.state === 'needs_attention') {
      await store.query(
        'operations.lease.drop_attention',
        `UPDATE operations.operations SET lease_owner = NULL, lease_expires_at = NULL
          WHERE operation_id = $1 AND lease_owner = $2 AND state = 'needs_attention'`,
        [id, options.workerId],
      )
    }
  }

  if (operation.state === 'verifying') {
    let verification: 'passed' | 'failed' | 'partial' | 'error' | 'not_applicable' =
      'not_applicable'
    let reason: string | undefined
    if (kind.verifies) {
      await step(store, id, 'verify', 'step_started')
      const found = await withLease(store, claim, options, (signal) =>
        kind
          .verify({
            ...context(plan, id, signal, options.workerId),
            ...(claim.retried ? { verificationRetry: true } : {}),
          })
          .catch((error: unknown) => {
            report(options, operation, 'verify', error)
            return 'error' as const
          }),
      )
      verification = typeof found === 'object' ? found.outcome : found
      reason = typeof found === 'object' ? found.reason : undefined
    }
    operation = await finishStep(
      store,
      'operations.driver.verified',
      id,
      kind.verifies ? 'verify' : undefined,
      verification,
      (tx) =>
        verification === 'passed' || verification === 'not_applicable'
          ? transitionOperation(
              tx,
              {
                operationId: id,
                from: 'verifying',
                to: 'succeeded',
                verificationOutcome: verification,
                lease,
                actor: WORKER_ACTOR,
              },
              clock,
            )
          : verification === 'error'
            ? transitionOperation(
                tx,
                {
                  operationId: id,
                  from: 'verifying',
                  to: 'needs_attention',
                  verificationOutcome: 'error',
                  lease,
                  actor: WORKER_ACTOR,
                  errorCode: 'VERIFICATION_ERROR',
                  ...(reason === undefined ? {} : { detail: { reason } }),
                },
                clock,
              )
            : transitionOperation(
                tx,
                {
                  operationId: id,
                  from: 'verifying',
                  to: 'verification_failed',
                  verificationOutcome: verification,
                  lease,
                  actor: WORKER_ACTOR,
                  errorCode: 'VERIFICATION_FAILED',
                  ...(reason === undefined ? {} : { detail: { reason } }),
                },
                clock,
              ),
    )
    if (operation.state === 'needs_attention') {
      await store.query(
        'operations.lease.drop_attention',
        `UPDATE operations.operations SET lease_owner = NULL, lease_expires_at = NULL
          WHERE operation_id = $1 AND lease_owner = $2 AND state = 'needs_attention'`,
        [id, options.workerId],
      )
    }
  }

  const final = (await readOperation(store, id)) ?? operation
  return { status: 'done', operation: final, takenOver: claim.takenOver }
}

function report(
  options: DriverOptions,
  operation: OperationRecord,
  step: StepError['step'],
  error: unknown,
): void {
  try {
    options.onStepError?.({ operationId: operation.operationId, kind: operation.kind, step, error })
  } catch {
    // A failing report never changes the step's outcome.
  }
}

function context(
  plan: PlanRecord,
  operationId: string,
  signal: AbortSignal,
  leaseOwner: string,
  readmit?: ExecutionContext['readmit'],
): ExecutionContext {
  return { plan, operationId, signal, leaseOwner, ...(readmit === undefined ? {} : { readmit }) }
}

/** The start's binding check ran past its deadline (STB-01). */
class StartDeadline extends Error {
  constructor() {
    super('the binding check ran past its deadline')
  }
}

const DEADLINE = Symbol('dispatch deadline')

/** Runs a check with an abort signal and a deadline; an abandoned check's later failure is ignored. */
async function withDeadline<T>(
  start: (signal: AbortSignal) => Promise<T>,
  ms: number,
): Promise<T | typeof DEADLINE> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const controller = new AbortController()
  const work = start(controller.signal)
  try {
    return await Promise.race([
      work,
      new Promise<typeof DEADLINE>((resolve) => {
        timer = setTimeout(() => {
          controller.abort()
          resolve(DEADLINE)
        }, ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    work.catch(() => undefined)
  }
}

/** A start the locks or the bindings refused: carried out of the savepoint it rolls back. */
class StartRefused extends Error {
  readonly outcome:
    | Extract<Awaited<ReturnType<typeof acquireLocks>>, { acquired: false }>
    | Awaited<ReturnType<OperationKind['checkBindings']>>
  constructor(outcome: StartRefused['outcome']) {
    super('the start was refused')
    this.outcome = outcome
  }
}
