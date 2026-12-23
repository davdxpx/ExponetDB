import { appendAuditEvent } from '@exponetdb/audit'
import { EXDB_HASHED_LOCK_NAMESPACE, type Tx } from '@exponetdb/control-store'
import type { JsonObject } from '@exponetdb/kernel'
import {
  type ChangedBinding,
  type ExecutionContext,
  leaseHeld,
  noteSliceProgress,
  type OperationKind,
  openSliceRun,
  type PlanRecord,
  readSliceRun,
  type SliceOutcome,
  type SliceRun,
  unreadBinding,
  WORKER_ACTOR,
} from '@exponetdb/operations'
import {
  type CommittedSchema,
  changedCatalogs,
  insertVerification,
  LockUnavailable,
  readLedgerMeta,
  readLedgerRows,
  readMigrationEvents,
  TargetError,
  type TargetSession,
  takeTargetLock,
} from '@exponetdb/postgres'
import {
  type Connector,
  findTarget,
  isObserved,
  RegistryError,
  type TargetRecord,
} from '@exponetdb/registry'
import {
  type PlanContent,
  PlanContentInvalid,
  type PlanItem,
  planContent,
  type ResumeBinding,
} from './content.ts'
import { type MigrationKindDeps, projectRegistry } from './deps.ts'
import { discardedBindings } from './discard.ts'
import { MigrationError } from './errors.ts'
import { evidenceTrust, readEvidenceTarget } from './evidence.ts'
import { boundExceptionsHold, executionRolesFor } from './execution-roles.ts'
import { executionRolesChanged, runNontransactional, runTransactional } from './executor.ts'
import {
  endBetweenSlices,
  endIsOverdue,
  laterSlice,
  type PieceHost,
  type PieceResult,
} from './piece-runner.ts'
import {
  type Fence,
  fenced,
  LeaseLost,
  type Progress,
  readProgress,
  writeMirror,
  writeProgress,
  writeVerificationMirror,
} from './records.ts'
import { NOTHING_RAN } from './recovery.ts'
import { resumeLog, stoppedRunChanges } from './resume.ts'
import { conditionOf } from './sqlstate.ts'
import type { StepInput, StepResult } from './step.ts'
import { appliedElsewhere, readRevision, type StoredRevision } from './store.ts'
import { incompleteStarts, ledgerHashOf, readTargetState, schemaOfOthers } from './target.ts'
import { type VerificationRun, verifyMigration } from './verification.ts'

/**
 * `migration.apply` ([planning-and-apply.md §4](../../../exponetdb-docs/04-migrations/planning-and-apply.md#4-apply-algorithm)),
 * executed by the worker from the stored plan only.
 *
 * - **Bindings** (at acceptance and again under the Control Store locks):
 *   the registry still places the target where the plan saw it, at the same
 *   generation and cluster, the project maps the same execution roles, the
 *   observer reads the same ledger hash, fingerprint, server version and
 *   extensions, the mirror marks no divergence, and the evidence the plan
 *   bound still holds on the evidence target (live).
 * - **Execute**: the dedicated migrator session takes the target's schema
 *   lock (try with backoff, holders shown), re-checks the bindings on that
 *   session under the lock, and runs each migration (§4.3) followed by its
 *   verification; the first failure stops the rest. Every Control Store
 *   write is fenced by the lease; a lost lease stops before the next
 *   migration and before any `COMMIT`.
 * - **Verify**: pending verifications (after reconciliation) run now; the
 *   result is the aggregate of the per-migration outcomes.
 * - **Reconcile**: takes the schema lock (an old executor's session must
 *   have ended), reads the ledger: the row of this operation with the
 *   planned checksum is applied, its absence not applied. Nothing is
 *   executed again.
 */
function errorCodeOf(error: unknown): string {
  if (
    error instanceof MigrationError ||
    error instanceof TargetError ||
    error instanceof RegistryError
  ) {
    return error.code
  }
  return 'TARGET_UNAVAILABLE'
}

/** How long a later slice of a run tries for the schema lock of its target. */
const SLICE_LOCK_WAIT_MS = 1000

export class MigrationApplyKind implements OperationKind {
  readonly kind: 'migration.apply' | 'migration.resume'
  readonly version = 1
  readonly actionClass = 'high' as const
  readonly verifies = true
  readonly #deps: MigrationKindDeps

  /**
   * `migration.resume` is the same kind over a plan that also carries a
   * {@link ResumeBinding}: the original bundle continues where the event
   * log and the readback say, after an optional cleanup (resume.ts).
   */
  constructor(
    deps: MigrationKindDeps,
    kind: 'migration.apply' | 'migration.resume' = 'migration.apply',
  ) {
    this.#deps = deps
    this.kind = kind
  }

  /** The plan's content for this kind: a resume plan carries its binding, an apply plan none. */
  #content(plan: Pick<PlanRecord, 'body'>): PlanContent {
    const content = planContent(plan)
    if ((this.kind === 'migration.resume') !== (content.resume !== undefined)) {
      throw new PlanContentInvalid('the plan content does not match its kind')
    }
    return content
  }

  exclusivity(plan: PlanRecord): readonly string[] {
    try {
      return [`target:${this.#content(plan).target.targetId}:schema`]
    } catch {
      return []
    }
  }

  /**
   * A resume continues what the operation that ran last for the bundle left
   * part-way; when that operation is in needs_attention it holds the target
   * and is closed by this one (TC-005). The plan already binds it, with the
   * event log it left.
   */
  supersedes(plan: PlanRecord): readonly string[] {
    try {
      const resume = this.#content(plan).resume
      return resume === undefined ? [] : [resume.originalOperationId]
    } catch {
      return []
    }
  }

  // ----- bindings -----

  async #registryBindings(
    content: PlanContent,
  ): Promise<{ target: TargetRecord | undefined; changed: ChangedBinding[] }> {
    const changed: ChangedBinding[] = []
    const target = await findTarget(this.#deps.store, content.target.targetId)
    // W10-4, the second guard after migration.observed-target: such a plan is never accepted. A
    // changed binding (not a throw): accept ends and audits the plan, the worker fails its operation.
    if (target !== undefined && isObserved(target)) {
      changed.push({ binding: 'target', actual: 'observed' })
      return { target, changed }
    }
    if (target === undefined || target.state !== 'active') {
      changed.push({ binding: 'target', actual: target?.state ?? 'missing' })
      return { target, changed }
    }
    if (target.generation !== content.target.generation) {
      changed.push({
        binding: 'generation',
        expected: String(content.target.generation),
        actual: String(target.generation),
      })
    }
    const placement = target.placement
    if (
      placement === null ||
      placement.systemIdentifier !== content.target.clusterSystemIdentifier ||
      (placement.databaseOid !== null && placement.databaseOid !== content.target.databaseOid)
    ) {
      changed.push({ binding: 'placement', actual: 'changed' })
    }
    // The roles of the target's environment and the exceptions the plan relied on (ADR-0034).
    const resolved = await executionRolesFor(this.#deps.store, target)
    for (const [alias, role] of Object.entries(content.expectedState.executionRoles)) {
      if (resolved.roles[alias] !== role) {
        changed.push({ binding: 'execution_roles', actual: 'changed' })
        break
      }
    }
    if (!boundExceptionsHold(content.expectedState.executionRoleExceptions, resolved.exceptions)) {
      changed.push({ binding: 'execution_role_exception', actual: 'changed' })
    }
    // The ledger itself is bound by its state hash, compared live under the lock.
    return { target, changed }
  }

  /** The fast staleness check with a fresh observer session (planning-and-apply.md §4.1 step 3). */
  async #liveBindings(
    content: PlanContent,
    target: TargetRecord,
    signal?: AbortSignal,
  ): Promise<ChangedBinding[]> {
    const project = await projectRegistry(this.#deps.store, content.projectId)
    let opened: Awaited<ReturnType<Connector['forTarget']>>
    try {
      opened = await this.#deps.connector.forTarget(
        target,
        'observer',
        `bindings/${target.targetId}`,
      )
    } catch (error) {
      return [unreadBinding(error)]
    }
    // The accept stopped waiting (its deadline): the read stops with it, the session closes.
    const stop = () => void opened.session.close().catch(() => undefined)
    if (signal?.aborted === true) stop()
    signal?.addEventListener('abort', stop, { once: true })
    try {
      const { state, digest } = await opened.session.readOnly(
        async (tx) => ({
          state: await readTargetState(
            tx,
            {
              installationId: this.#deps.installationId,
              targetId: content.target.targetId,
              generation: content.target.generation,
              systemIdentifier: content.target.clusterSystemIdentifier,
            },
            project.scope,
            { sizes: false },
          ),
          digest: await eventLogDigest(tx, content),
        }),
        { statementTimeoutMs: 60_000 },
      )
      const changed = stateChanges(content, state)
      if (content.resume !== undefined && digest !== content.resume.eventLogDigest) {
        changed.push({ binding: 'event_log', actual: 'changed' })
      }
      return changed
    } catch (error) {
      return [unreadBinding(error)]
    } finally {
      signal?.removeEventListener('abort', stop)
      await opened.session.close()
    }
  }

  /** The evidence the plan bound, read live from the evidence target. */
  async #evidenceBindings(content: PlanContent): Promise<ChangedBinding[]> {
    if (content.evidence === null) return []
    const evidence = await findTarget(this.#deps.store, content.evidence.targetId)
    if (
      evidence === undefined ||
      evidence.generation !== content.evidence.generation ||
      // Decommissioned since: there is nothing left to read.
      evidence.placement === null
    ) {
      return [{ binding: 'evidence', actual: 'evidence_target_changed' }]
    }
    try {
      const read = await readEvidenceTarget(
        this.#deps.connector,
        this.#deps.installationId,
        evidence,
        `evidence/${content.target.targetId}`,
      )
      const trust = await evidenceTrust(
        this.#deps.store,
        evidence.targetId,
        read,
        content.migrations,
      )
      for (const m of content.migrations) {
        const row = read.ledger.find((r) => r.migrationId === m.migrationId)
        const bound = content.evidence.verifications[m.migrationId]
        const latest = read.verifications
          .filter((v) => v.migrationId === m.migrationId)
          .sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : -1))[0]
        if (
          row === undefined ||
          row.checksum !== m.checksum ||
          row.revertedAt !== null ||
          latest === undefined ||
          latest.status !== 'passed' ||
          latest.verifyDigest !== m.verifyDigest ||
          bound === undefined ||
          // A newer verification of the staging run is fine when it passed; it must be one this
          // installation mirrored, as the bound one had to be (VC-079).
          !trust.rowTrusted(row) ||
          !trust.verificationTrusted(latest)
        ) {
          return [{ binding: 'evidence', actual: 'no_longer_present' }]
        }
      }
      return []
    } catch (error) {
      return [unreadBinding(error, 'evidence')]
    }
  }

  async checkBindings(
    plan: PlanRecord,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<readonly ChangedBinding[]> {
    let content: PlanContent
    try {
      content = this.#content(plan)
    } catch (error) {
      if (error instanceof PlanContentInvalid) return [{ binding: 'content', actual: 'invalid' }]
      throw error
    }
    const registry = await this.#registryBindings(content)
    if (registry.changed.length > 0 || registry.target === undefined) return registry.changed
    // Review REV-MIG P2-2: a revision discarded after planning is never applied.
    const discarded = await discardedBindings(this.#deps.store, content)
    if (discarded.length > 0) return discarded
    const live = await this.#liveBindings(content, registry.target, options.signal)
    if (live.length > 0) return live
    return this.#evidenceBindings(content)
  }

  // ----- execution -----

  async execute(ctx: ExecutionContext): Promise<SliceOutcome> {
    const startedAt = performance.now()
    // The next slice of a data change in pieces (ADR-0049 §5): the operation is under way, so what
    // belongs to its start is not repeated, and what cannot begin is never "not applied".
    const { slice } = ctx
    let content: PlanContent
    try {
      content = this.#content(ctx.plan)
    } catch {
      if (slice !== undefined) return 'unknown'
      return {
        outcome: 'not_applied',
        errorCode: 'PLAN_STALE',
        detail: { changedBindings: ['content'] },
      }
    }
    const fence: Fence = {
      store: this.#deps.store,
      operationId: ctx.operationId,
      leaseOwner: ctx.leaseOwner,
    }
    const target = await findTarget(this.#deps.store, content.target.targetId)
    if (target === undefined) {
      if (slice !== undefined) return 'unknown'
      return { outcome: 'not_applied', errorCode: 'TARGET_NOT_FOUND' }
    }
    // W10-4: nothing of an observed target's plan runs, not even its progress rows.
    if (isObserved(target)) {
      if (slice !== undefined) return 'unknown'
      return { outcome: 'not_applied', errorCode: 'TARGET_OBSERVED_ONLY' }
    }
    const project = await projectRegistry(this.#deps.store, content.projectId)
    // A run that is to end but cannot write so into the target ends as unknown after a while: from
    // there a person can release the database, also when the target never comes back.
    const later = (
      reason: 'target_unavailable' | 'target_suspended' | 'schema_locked',
      of: SliceRun,
    ): SliceOutcome =>
      endIsOverdue(of)
        ? 'unknown'
        : continued(laterSlice(of, reason, performance.now() - startedAt))
    // Progress rows first: the operation shows every planned migration from the start.
    // VC-080: the immutability of an applied id is checked here too, not only when the bundle was
    // stored. One id at a time (a Control Store lock held to the end of this transaction), so two
    // operations with other bytes under the same id cannot both pass: the second sees the progress
    // the first wrote, and nothing of it reaches a target.
    const begin = async (tx: Tx) => {
      for (const m of [...content.migrations].sort((a, b) =>
        a.migrationId < b.migrationId ? -1 : 1,
      )) {
        await tx.query(
          'migrations.kind.claim_lock',
          `SELECT pg_advisory_xact_lock(${EXDB_HASHED_LOCK_NAMESPACE}, hashtext($1))`,
          [`migration-claim/${content.projectId}/${m.migrationId}`],
        )
      }
      let found: { migrationId: string; checksum: string; targetId: string } | undefined
      for (const m of content.migrations) {
        const other = (await appliedElsewhere(tx, content.projectId, m.migrationId)).find(
          (a) => a.checksum !== m.checksum,
        )
        if (other !== undefined && found === undefined)
          found = { migrationId: m.migrationId, ...other }
      }
      // The operation shows every planned migration from the start, also when it ends here.
      for (const [position, m] of content.migrations.entries()) {
        await writeProgress(tx, ctx.operationId, {
          ...initial(position, m),
          ...(content.resume === undefined ? {} : { gate: NOTHING_RAN }),
        })
      }
      return found
    }
    const clash =
      slice === undefined ? await fenced(fence, 'migrations.kind.progress_init', begin) : undefined
    if (clash !== undefined) {
      return {
        outcome: 'not_applied',
        errorCode: 'MIGRATION_CHECKSUM_MISMATCH',
        detail: {
          migrationId: clash.migrationId,
          knownChecksum: clash.checksum,
          where: { kind: 'target_ledger', targetId: clash.targetId },
        },
      }
    }
    let opened: Awaited<ReturnType<Connector['forTarget']>>
    try {
      opened = await this.#deps.connector.forTarget(target, 'migrator', ctx.operationId)
    } catch (error) {
      const errorCode = errorCodeOf(error)
      if (slice === undefined) return { outcome: 'not_applied', errorCode }
      if (errorCode === 'TARGET_SUSPENDED') return later('target_suspended', slice)
      // A conflict in the registry too (an endpoint or a login is being replaced): nothing ran.
      return errorCode === 'TARGET_UNAVAILABLE' || errorCode === 'REGISTRY_CONFLICT'
        ? later('target_unavailable', slice)
        : 'unknown'
    }
    const session = opened.session
    let release: (() => Promise<void>) | undefined
    try {
      try {
        release = await takeTargetLock(session, target.targetId, 'schema', {
          // A later slice looks briefly and gives the worker back: others wait for it.
          deadlineMs:
            slice === undefined ? content.execution.lockWaitSeconds * 1000 : SLICE_LOCK_WAIT_MS,
          signal: ctx.signal,
          onWait: (holders) => {
            void this.#deps.store
              .query(
                'migrations.kind.waiting',
                `INSERT INTO operations.operation_events (operation_id, kind, detail)
                 VALUES ($1, 'step_started', jsonb_build_object('step', 'waiting_for_lock', 'holders', $2::jsonb))`,
                [ctx.operationId, JSON.stringify(holders.slice(0, 4))],
              )
              .catch(() => undefined)
          },
        })
      } catch (error) {
        if (error instanceof LockUnavailable) {
          return slice === undefined
            ? { outcome: 'not_applied', errorCode: 'MIGRATION_LOCK_TIMEOUT' }
            : later('schema_locked', slice)
        }
        throw error
      }
      // A change made outside since the last snapshot is told apart from this operation's own only
      // while the schema it starts from is known. Before the bindings: they see a change made since.
      if (slice === undefined) {
        await this.#deps.expected
          ?.observe?.({
            targetId: target.targetId,
            generation: content.target.generation,
            operationId: ctx.operationId,
            fingerprint: content.expectedState.schemaFingerprint,
          })
          .catch(() => undefined)
      }
      const readOthers = () =>
        schemaOfOthers(this.#deps.connector, target, opened, ctx.operationId, project.scope)
      let others: CommittedSchema | undefined
      try {
        others = slice === undefined ? await readOthers() : undefined
      } catch (error) {
        return { outcome: 'not_applied', errorCode: errorCodeOf(error) }
      }
      // Bindings again, on this session, under the lock (planning-and-apply.md §4.2 step 5).
      const state = await session.readOnly(
        (tx) =>
          readTargetState(
            tx,
            {
              installationId: this.#deps.installationId,
              targetId: content.target.targetId,
              generation: content.target.generation,
              systemIdentifier: content.target.clusterSystemIdentifier,
            },
            project.scope,
            { sizes: false },
          ),
        { statementTimeoutMs: 60_000 },
      )
      // Before any statement: a standby takes no writes (VC-073); the database binding below names a copy.
      if (state.inRecovery) {
        if (slice !== undefined) return 'unknown'
        return { outcome: 'not_applied', errorCode: 'TARGET_READ_ONLY' }
      }
      const changed = stateChanges(content, state)
      const roleChange = await executionRolesChanged(
        session,
        content,
        await executionRolesFor(this.#deps.store, target),
      )
      if (roleChange !== null) changed.push({ binding: roleChange, actual: 'changed' })
      if (changed.length === 0 && ctx.readmit !== undefined) {
        changed.push(
          ...(await this.#deps.store.transaction(
            'migrations.kind.readmit',
            (tx) => ctx.readmit?.(tx) ?? Promise.resolve([]),
          )),
        )
      }
      // Another plan of this migration, or of any other, may have stopped part-way since. The
      // ledger does not show that, nor does the fingerprint when only data was changed.
      if (
        slice === undefined &&
        content.resume === undefined &&
        (await session.readOnly(incompleteStarts)).length > 0
      ) {
        changed.push({ binding: 'event_log', actual: 'incomplete' })
      }
      if (slice === undefined && changed.length === 0 && content.resume !== undefined) {
        changed.push(
          ...(await stoppedRunChanges(
            this.#deps.store,
            ctx.operationId,
            session,
            content,
            content.resume,
            project.trustedExtensions,
          )),
        )
      }
      const refusal = refusalOf(changed)
      if (refusal !== undefined) {
        if (slice === undefined) return { outcome: 'not_applied', ...refusal }
        return await this.#endBetweenSlices(ctx, fence, content, session, slice, refusal)
      }
      return await this.#run(ctx, fence, content, target, project, session, {
        before: others,
        read: readOthers,
      })
    } catch (error) {
      if (error instanceof LeaseLost) return 'unknown'
      throw error
    } finally {
      await release?.().catch(() => undefined)
      await session.close()
    }
  }

  /** What a data change in pieces needs from its operation (ADR-0049). */
  #pieceHost(ctx: ExecutionContext, fence: Fence, target: TargetRecord): PieceHost {
    const { store } = this.#deps
    return {
      slice: ctx.slice,
      ...(this.#deps.pace === undefined ? {} : { pace: this.#deps.pace }),
      ending: () => ctx.signal.aborted || ctx.stopping?.() === true,
      observer: async () =>
        (await this.#deps.connector.forTarget(target, 'observer', `pieces/${ctx.operationId}`))
          .session,
      asked: () => readSliceRun(store, ctx.operationId),
      note: (progress) =>
        fenced(fence, 'migrations.kind.pieces', async (tx) => {
          await openSliceRun(tx, ctx.operationId)
          await noteSliceProgress(tx, ctx.operationId, progress)
        }),
    }
  }

  /** The next slice may not begin: what is done stays, and the run ends where it is. */
  async #endBetweenSlices(
    ctx: ExecutionContext,
    fence: Fence,
    content: PlanContent,
    session: TargetSession,
    slice: SliceRun,
    refusal: Refusal,
  ): Promise<SliceOutcome> {
    const item = content.migrations[0]
    if (item === undefined) return 'unknown'
    let ended: 'partially_applied' | 'not_applied' | 'unknown'
    try {
      ended = await endBetweenSlices(
        session,
        {
          installationId: this.#deps.installationId,
          targetId: content.target.targetId,
          generation: content.target.generation,
          systemIdentifier: content.target.clusterSystemIdentifier,
        },
        {
          migrationId: item.migrationId,
          operationId: ctx.operationId,
          revision: item.revision,
          resumes: content.resume?.originalOperationId,
        },
        slice,
        refusal.errorCode,
      )
    } catch (error) {
      // The target is no longer the one it was, or does not answer: a person looks.
      if (!(error instanceof TargetError)) throw error
      return 'unknown'
    }
    if (ended === 'unknown') return 'unknown'
    const { errorCode } = refusal
    await fenced(fence, 'migrations.kind.progress', async (tx) => {
      await writeProgress(tx, ctx.operationId, {
        ...initial(0, item),
        applyOutcome: ended,
        errorCode,
      })
      await this.#audit(tx, ctx, content, 'migration.failed', [item], {
        status: 'failed',
        errorCode,
        applyOutcome: ended,
      })
    })
    return ended === 'partially_applied' ? ended : { outcome: 'not_applied', ...refusal }
  }

  /**
   * The authority of the applying identity, asked again before a further migration starts (E27),
   * and the plan's break-glass grant (revoked or expired: break-glass.md §8.5); undefined while
   * both hold.
   */
  async #authorityRevoked(
    ctx: ExecutionContext,
  ): Promise<{ code: string; detail: Record<string, string> } | undefined> {
    if (ctx.readmit === undefined) return undefined
    const changed = await this.#deps.store.transaction('migrations.kind.authority', (tx) =>
      ctx.readmit === undefined ? Promise.resolve([]) : ctx.readmit(tx),
    )
    if (changed.some((b) => b.binding === 'authorization')) {
      return { code: 'GRANT_REVOKED', detail: {} }
    }
    const grant = changed.find((b) => b.binding === 'break_glass')
    return grant === undefined
      ? undefined
      : {
          code: 'BREAK_GLASS_GRANT_ENDED',
          detail: { grantId: String(grant.expected), state: String(grant.actual) },
        }
  }

  async #run(
    ctx: ExecutionContext,
    fence: Fence,
    content: PlanContent,
    target: TargetRecord,
    project: Awaited<ReturnType<typeof projectRegistry>>,
    session: TargetSession,
    others: {
      /** null in a later slice: only a transactional migration compares with it. */
      readonly before: CommittedSchema | undefined
      readonly read: () => Promise<CommittedSchema>
    },
  ): Promise<SliceOutcome> {
    let applied = 0
    const resume = content.resume
    let fingerprint: string | null =
      resume === undefined
        ? content.expectedState.schemaFingerprint
        : resume.fingerprintBeforeMigration
    let firstError: { code: string; detail: JsonObject } | null = null
    /** The target's own log says that nothing took effect. */
    let nothingRan = false
    let committed: CommittedSchema | undefined
    for (const [position, item] of content.migrations.entries()) {
      if (
        ctx.signal.aborted ||
        !(await leaseHeld(this.#deps.store, ctx.operationId, ctx.leaseOwner))
      ) {
        break
      }
      const stop = position > 0 ? await this.#authorityRevoked(ctx) : undefined
      if (stop !== undefined) {
        // E27 (and a break-glass grant revoked or expired, break-glass.md §8.5): what ran stays
        // applied; nothing further starts.
        await fenced(fence, 'migrations.kind.progress', (tx) =>
          writeProgress(tx, ctx.operationId, {
            ...initial(position, item),
            errorCode: stop.code,
          }),
        )
        firstError = { code: stop.code, detail: { migrationId: item.migrationId, ...stop.detail } }
        break
      }
      if (position > 0) {
        // A binding, a role or a declared exception changed (revoked, expired) while the plan
        // runs: what ran stays applied; nothing further starts (ADR-0034 §3).
        const roleChange = await executionRolesChanged(
          session,
          content,
          await executionRolesFor(this.#deps.store, target),
        )
        if (roleChange !== null) {
          await fenced(fence, 'migrations.kind.progress', (tx) =>
            writeProgress(tx, ctx.operationId, {
              ...initial(position, item),
              errorCode: 'PLAN_STALE',
            }),
          )
          firstError = { code: 'PLAN_STALE', detail: { changedBindings: [roleChange] } }
          break
        }
      }
      const revision = await readRevision(
        this.#deps.store,
        content.projectId,
        item.migrationId,
        item.revision,
      )
      if (
        revision === undefined ||
        revision.bundleDigest !== item.bundleDigest ||
        revision.checksum !== item.checksum
      ) {
        firstError = { code: 'PLAN_STALE', detail: { changedBindings: ['content'] } }
        break
      }
      let before = others.before
      if (position > 0 && item.transactional) {
        // What somebody changed since the one before it is not this one's.
        let errorCode: string | undefined
        try {
          before = await others.read()
          if (committed === undefined || changedCatalogs(committed, before).length > 0) {
            errorCode = 'PLAN_STALE'
          }
        } catch (error) {
          errorCode = errorCodeOf(error)
        }
        if (errorCode !== undefined) {
          const code = errorCode
          await fenced(fence, 'migrations.kind.progress', (tx) =>
            writeProgress(tx, ctx.operationId, {
              ...initial(position, item),
              errorCode: code,
            }),
          )
          firstError = {
            code,
            detail: code === 'PLAN_STALE' ? { changedBindings: ['fingerprint'] } : {},
          }
          break
        }
      }
      const input: StepInput = {
        session,
        content,
        item,
        revision,
        operationId: ctx.operationId,
        planId: ctx.plan.planId,
        actorRef: ctx.plan.actor.identityId,
        clientRef: ctx.plan.actor.clientId,
        installationId: this.#deps.installationId,
        engineVersion: this.#deps.engineVersion,
        scope: project.scope,
        trustedExtensions: project.trustedExtensions,
        fingerprintBefore: fingerprint,
        stillHolds: () => leaseHeld(this.#deps.store, ctx.operationId, ctx.leaseOwner),
        ...(before === undefined
          ? {}
          : {
              others: {
                before,
                read: others.read,
                followed: position + 1 < content.migrations.length,
              },
            }),
      }
      if (resume !== undefined && ctx.slice === undefined) {
        // From here on the resume may have done something to the target ({@link NOTHING_RAN}).
        await fenced(fence, 'migrations.kind.progress', (tx) =>
          writeProgress(tx, ctx.operationId, initial(position, item)),
        )
      }
      const pieces = this.#pieceHost(ctx, fence, target)
      const step: StepResult | PieceResult = item.transactional
        ? await runTransactional(input)
        : await runNontransactional(
            resume === undefined
              ? { ...input, pieces }
              : {
                  ...input,
                  pieces,
                  fromStatement: resume.fromStatement,
                  resume: {
                    of: resume.originalOperationId,
                    doneByReadback: resume.readback === 'present' ? resume.nextStatement : null,
                    cleanup: resume.cleanup,
                  },
                },
          )
      // Not the end: the operation stays `running` and goes on with its next slice.
      if (step.result === 'continue') return continued(step)
      if (step.result === 'unknown') {
        await fenced(fence, 'migrations.kind.progress', (tx) =>
          writeProgress(tx, ctx.operationId, {
            ...initial(position, item),
            applyOutcome: 'unknown',
          }),
        ).catch(() => undefined)
        return 'unknown'
      }
      if (step.result === 'failed') {
        const partial = 'partial' in step && step.partial
        await fenced(fence, 'migrations.kind.progress', async (tx) => {
          await writeProgress(tx, ctx.operationId, {
            ...initial(position, item),
            applyOutcome: partial ? 'partially_applied' : 'not_applied',
            verificationOutcome:
              step.gate !== null && step.errorCode === 'VERIFICATION_FAILED'
                ? 'failed'
                : 'not_applicable',
            statementIndex: step.statementIndex,
            sqlstate: step.sqlstate,
            errorCode: step.errorCode,
            gate: withStatementFailure(step.gate, step),
          })
          await this.#audit(tx, ctx, content, 'migration.failed', [item], {
            status: 'failed',
            errorCode: step.errorCode,
            applyOutcome: partial ? 'partially_applied' : 'not_applied',
          })
        })
        if (partial) {
          // Statements took effect: the target needs an explicit resume (the operation shows it).
          await this.#deps.expected
            ?.observe?.({
              targetId: target.targetId,
              generation: content.target.generation,
              operationId: ctx.operationId,
            })
            .catch(() => undefined)
          return 'partially_applied'
        }
        nothingRan = true
        firstError = {
          code: step.errorCode,
          detail: {
            migrationId: item.migrationId,
            ...(step.statementIndex === null ? {} : { statementIndex: step.statementIndex }),
            ...(step.sqlstate === null ? {} : { sqlstate: step.sqlstate }),
            ...(step.errorCode === 'PLAN_STALE' ? { changedBindings: ['fingerprint'] } : {}),
          },
        }
        break
      }
      applied += 1
      fingerprint = step.fingerprintAfter
      const { snapshot, committed: seen } = step as Extract<StepResult, { result: 'applied' }>
      committed = seen
      if (snapshot !== undefined) {
        // As its own transaction saw it: when somebody changes the schema right after, no later
        // read shows it any more.
        await this.#deps.expected
          ?.observe?.({
            targetId: target.targetId,
            generation: content.target.generation,
            operationId: ctx.operationId,
            fingerprint: snapshot.fingerprint,
            snapshot,
          })
          .catch(() => undefined)
      }
      // Mirror the ledger as it now is (read back on the migrator session).
      const rows = await session.readOnly((tx) => readLedgerRows(tx))
      const baseline = (await session.readOnly((tx) => readLedgerMeta(tx)))?.baselineId ?? null
      await fenced(fence, 'migrations.kind.applied', async (tx) => {
        await writeProgress(tx, ctx.operationId, {
          ...initial(position, item),
          applyOutcome: 'applied',
          verificationOutcome: 'pending',
        })
        await writeMirror(tx, {
          targetId: target.targetId,
          generation: content.target.generation,
          rows,
          ledgerStateHash: ledgerHashOf(rows, baseline),
          baselineId: baseline,
        })
        await this.#audit(tx, ctx, content, this.kind, [item], {
          status: 'succeeded',
          applyOutcome: 'applied',
        })
      })
      const run = await this.#verify(
        ctx,
        fence,
        content,
        target,
        project,
        session,
        position,
        item,
        revision,
        step.fingerprintAfter,
      )
      if (run.status !== 'passed') {
        // V1: dependent migrations are not started after a verification that did not pass.
        break
      }
    }
    if (applied === content.migrations.length) return 'applied'
    if (applied > 0) return 'partially_applied'
    // Some of the rows may be changed: a slice that did not run is no proof that nothing did.
    if (ctx.slice !== undefined && !nothingRan) return 'unknown'
    return {
      outcome: 'not_applied',
      errorCode: firstError?.code ?? 'OPERATION_CANCELLED',
      ...(firstError === null ? {} : { detail: firstError.detail }),
    }
  }

  async #verify(
    ctx: ExecutionContext,
    fence: Fence,
    content: PlanContent,
    target: TargetRecord,
    project: Awaited<ReturnType<typeof projectRegistry>>,
    session: TargetSession | null,
    position: number,
    item: PlanItem,
    revision: StoredRevision,
    fingerprintAfter: string | null,
  ): Promise<VerificationRun> {
    const run = await verifyMigration(this.#deps.connector, target, {
      operationId: ctx.operationId,
      item,
      revision,
      fingerprintAfter,
      scope: project.scope,
      trustedExtensions: project.trustedExtensions,
      extensions: null,
    })
    // STB-17: a worker that lost its lease writes nothing on the target either; its successor
    // verifies again, so the target's history never holds a row of a superseded attempt.
    if (!(await leaseHeld(this.#deps.store, ctx.operationId, ctx.leaseOwner))) {
      throw new LeaseLost('the operation lease is no longer held')
    }
    // The target's history first (append-only; the ledger row exists), then the mirror.
    const own =
      session ?? (await this.#deps.connector.forTarget(target, 'migrator', ctx.operationId)).session
    try {
      await own.transaction(() =>
        insertVerification(own, {
          verificationId: run.verificationId,
          migrationId: run.migrationId,
          operationId: ctx.operationId,
          verifyDigest: run.verifyDigest,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          status: run.status,
          structural: run.structural as unknown as JsonObject,
          runtime: run.runtime as unknown as JsonObject,
          engine: run.engine as unknown as JsonObject,
          fingerprint: run.fingerprint,
        }),
      )
    } finally {
      if (session === null) await own.close()
    }
    await fenced(fence, 'migrations.kind.verified', async (tx) => {
      await writeVerificationMirror(
        tx,
        {
          targetId: target.targetId,
          generation: content.target.generation,
          operationId: ctx.operationId,
        },
        run,
      )
      await writeProgress(tx, ctx.operationId, {
        ...initial(position, item),
        applyOutcome: 'applied',
        verificationOutcome: run.status,
        errorCode:
          run.status === 'passed'
            ? null
            : run.status === 'error'
              ? 'VERIFICATION_ERROR'
              : 'VERIFICATION_FAILED',
      })
      await this.#audit(tx, ctx, content, 'migration.verification', [item], {
        status: run.status === 'passed' ? 'succeeded' : 'failed',
        verificationOutcome: run.status,
        ...(run.status === 'passed'
          ? {}
          : { errorCode: run.status === 'error' ? 'VERIFICATION_ERROR' : 'VERIFICATION_FAILED' }),
      })
    })
    return run
  }

  async #audit(
    tx: Tx,
    ctx: ExecutionContext,
    content: PlanContent,
    action: string,
    items: readonly PlanItem[],
    result: JsonObject,
  ): Promise<void> {
    await appendAuditEvent(
      tx,
      {
        action,
        phase: 'completed',
        actor: { kind: 'system', identityId: null, label: WORKER_ACTOR.label },
        subject: {
          targetId: content.target.targetId,
          targetPath: content.target.path,
          tier: content.target.tier,
        } as never,
        refs: {
          operationId: ctx.operationId,
          planId: ctx.plan.planId,
          planHash: ctx.plan.planHash,
          migrationIds: items.map((m) => m.migrationId),
          checksums: items.map((m) => m.checksum),
        } as never,
        result: result as never,
      },
      { clock: this.#deps.clock },
    )
  }

  // ----- verification step of the driver -----

  async verify(ctx: ExecutionContext): Promise<'passed' | 'failed' | 'partial' | 'error'> {
    const content = this.#content(ctx.plan)
    const fence: Fence = {
      store: this.#deps.store,
      operationId: ctx.operationId,
      leaseOwner: ctx.leaseOwner,
    }
    let progress = await readProgress(this.#deps.store, ctx.operationId)
    if (ctx.verificationRetry === true) {
      // An operator asked to verify again (needs_attention to verifying): what
      // errored is pending again, so a takeover continues it. Verification is
      // read-only; up.sql never runs again.
      await fenced(fence, 'migrations.kind.retry_verification', async (tx) => {
        for (const p of progress) {
          if (p.applyOutcome === 'applied' && p.verificationOutcome === 'error') {
            await writeProgress(tx, ctx.operationId, {
              ...p,
              verificationOutcome: 'pending',
              errorCode: null,
            })
          }
        }
      })
      progress = await readProgress(this.#deps.store, ctx.operationId)
    }
    const pending = progress.filter(
      (p) => p.applyOutcome === 'applied' && p.verificationOutcome === 'pending',
    )
    if (pending.length > 0) {
      const target = await findTarget(this.#deps.store, content.target.targetId)
      if (target === undefined) return 'error'
      const project = await projectRegistry(this.#deps.store, content.projectId)
      for (const p of pending) {
        const item = content.migrations[p.position]
        if (item === undefined) return 'error'
        const revision = await readRevision(
          this.#deps.store,
          content.projectId,
          item.migrationId,
          item.revision,
        )
        if (revision === undefined) return 'error'
        const ledger = await this.#ledgerRow(target, item.migrationId)
        try {
          const run = await this.#verify(
            ctx,
            fence,
            content,
            target,
            project,
            null,
            p.position,
            item,
            revision,
            ledger?.fingerprintAfter ?? null,
          )
          if (run.status !== 'passed') break
        } catch {
          return 'error'
        }
      }
      progress = await readProgress(this.#deps.store, ctx.operationId)
    }
    const result = aggregate(progress, content.migrations.length)
    // VC-069: an operation that stopped part-way still leaves the verified prefix as the expected
    // schema; otherwise the next plan starts from a schema the baseline never saw and every later
    // verified bundle reads as drift. The snapshot must still equal that bundle's fingerprint, so a
    // bundle that changed the schema before it failed is not adopted.
    await this.#recordExpected(
      ctx,
      content,
      result === 'passed' ? content.migrations.length : verifiedPrefix(progress),
    )
    if (result !== 'passed') await this.#observeUnverified(ctx, content, progress)
    return result
  }

  /** Keeps the schema of the last applied migration when its verification did not pass. */
  async #observeUnverified(
    ctx: ExecutionContext,
    content: PlanContent,
    progress: Awaited<ReturnType<typeof readProgress>>,
  ): Promise<void> {
    const expected = this.#deps.expected
    const last = progress.findLast((p) => p.applyOutcome === 'applied')
    if (expected?.observe === undefined || last === undefined) return
    if (last.verificationOutcome === 'passed') return
    try {
      const target = await findTarget(this.#deps.store, content.target.targetId)
      const item = content.migrations[last.position]
      if (target === undefined || item === undefined) return
      const fingerprint = (await this.#ledgerRow(target, item.migrationId))?.fingerprintAfter
      if (fingerprint === null || fingerprint === undefined) return
      await expected.observe({
        targetId: target.targetId,
        generation: content.target.generation,
        operationId: ctx.operationId,
        fingerprint,
      })
    } catch {
      // Best effort: without it a later check cannot name every object of a deviation.
    }
  }

  /**
   * The schema the operation left, verified, becomes the target's expected
   * state for drift (drift-detection.md §7). Best effort: a snapshot that
   * fails or differs leaves the previous baseline, and the next drift check
   * says so; the operation's outcome stays what verification decided.
   */
  async #recordExpected(
    ctx: ExecutionContext,
    content: PlanContent,
    /** How many migrations from the start of the plan are verified; the last of them is recorded. */
    verified: number,
  ): Promise<void> {
    const expected = this.#deps.expected
    const last = verified === 0 ? undefined : content.migrations[verified - 1]
    if (expected === undefined || last === undefined) return
    try {
      const target = await findTarget(this.#deps.store, content.target.targetId)
      if (target === undefined) return
      const row = await this.#ledgerRow(target, last.migrationId)
      if (row?.fingerprintAfter === null || row?.fingerprintAfter === undefined) return
      // The schema the migration started from: a resume plan's own is the partial one, so it
      // names the original plan's. An expected state that was not the baseline's is drift.
      const preFingerprint =
        content.resume === undefined
          ? content.expectedState.schemaFingerprint
          : content.resume.fingerprintBeforeMigration
      await expected.record({
        targetId: target.targetId,
        generation: content.target.generation,
        operationId: ctx.operationId,
        fingerprint: row.fingerprintAfter,
        ...(preFingerprint === null ? {} : { preFingerprint }),
        ...(content.resume === undefined ? {} : { resumed: true }),
      })
    } catch {
      // The drift check reports what the baseline does not explain.
    }
  }

  async #ledgerRow(target: TargetRecord, migrationId: string) {
    const opened = await this.#deps.connector.forTarget(
      target,
      'observer',
      `ledger/${target.targetId}`,
    )
    try {
      const rows = await opened.session.readOnly((tx) => readLedgerRows(tx))
      return rows.find((r) => r.migrationId === migrationId)
    } finally {
      await opened.session.close()
    }
  }

  // ----- reconciliation -----

  async reconcile(
    ctx: ExecutionContext,
  ): Promise<'applied' | 'partially_applied' | 'not_applied' | 'unknown'> {
    const content = this.#content(ctx.plan)
    const fence: Fence = {
      store: this.#deps.store,
      operationId: ctx.operationId,
      leaseOwner: ctx.leaseOwner,
    }
    const target = await findTarget(this.#deps.store, content.target.targetId)
    if (target === undefined) return 'unknown'
    let opened: Awaited<ReturnType<Connector['forTarget']>>
    try {
      opened = await this.#deps.connector.forTarget(
        target,
        'migrator',
        `reconcile/${ctx.operationId}`,
      )
    } catch {
      return 'unknown'
    }
    const session = opened.session
    let release: (() => Promise<void>) | undefined
    try {
      // The schema lock is free only after an earlier executor's session ended:
      // a transaction still running there is never mistaken for "no row".
      release = await takeTargetLock(session, target.targetId, 'schema', {
        deadlineMs: 120_000,
        signal: ctx.signal,
      })
      const rows = await session.readOnly((tx) => readLedgerRows(tx))
      const progress = await readProgress(this.#deps.store, ctx.operationId)
      let anyApplied = false
      let appliedCount = 0
      let incomplete = false
      for (const [position, item] of content.migrations.entries()) {
        const row = rows.find((r) => r.migrationId === item.migrationId)
        const p = progress.find((x) => x.position === position)
        const mine =
          row !== undefined && row.operationId === ctx.operationId && row.checksum === item.checksum
        if (row !== undefined && !mine) {
          // Another operation recorded this id: not ours to claim.
          continue
        }
        if (mine) {
          anyApplied = true
          appliedCount += 1
          if (p?.applyOutcome !== 'applied') {
            await fenced(fence, 'migrations.kind.reconciled', async (tx) => {
              await writeProgress(tx, ctx.operationId, {
                ...initial(position, item),
                applyOutcome: 'applied',
                verificationOutcome: 'pending',
              })
              // STB-14: the change execute could not record is audited as execute would have
              // audited it, so an audit search by migration finds it.
              await this.#audit(tx, ctx, content, this.kind, [item], {
                status: 'succeeded',
                applyOutcome: 'applied',
              })
            })
          }
        } else if (p?.gate?.['ran'] === NOTHING_RAN.ran) {
          // A resume lost before it did anything: the start stays open, as it was before.
        } else if (
          !item.transactional &&
          resumeLog(
            await session.readOnly((tx) =>
              readMigrationEvents(tx, { migrationId: item.migrationId }),
            ),
          ) !== null
        ) {
          // Started in autocommit, never recorded, never closed: a missing done event
          // proves no missing effect. It stays incomplete until an explicit resume.
          incomplete = true
          await fenced(fence, 'migrations.kind.reconciled', (tx) =>
            writeProgress(tx, ctx.operationId, {
              ...initial(position, item),
              applyOutcome: 'unknown',
              errorCode: 'MIGRATION_INCOMPLETE',
            }),
          )
        } else if (p?.applyOutcome === 'unknown') {
          await fenced(fence, 'migrations.kind.reconciled', (tx) =>
            writeProgress(tx, ctx.operationId, {
              ...initial(position, item),
              applyOutcome: 'not_applied',
              errorCode: 'OUTCOME_UNKNOWN',
            }),
          )
        }
      }
      const baseline = (await session.readOnly((tx) => readLedgerMeta(tx)))?.baselineId ?? null
      await fenced(fence, 'migrations.kind.reconcile_mirror', (tx) =>
        writeMirror(tx, {
          targetId: target.targetId,
          generation: content.target.generation,
          rows,
          ledgerStateHash: ledgerHashOf(rows, baseline),
          baselineId: baseline,
        }),
      )
      if (incomplete) return 'unknown'
      // STB-13: a plan of several migrations of which only some are in the ledger was partially
      // applied, as execute would have reported it; the per-migration progress says which.
      if (!anyApplied) return 'not_applied'
      return appliedCount === content.migrations.length ? 'applied' : 'partially_applied'
    } catch {
      return 'unknown'
    } finally {
      await release?.().catch(() => undefined)
      await session.close()
    }
  }

  auditSummary(plan: PlanRecord): JsonObject {
    try {
      const c = this.#content(plan)
      return {
        migrations: c.migrations.length,
        mode: c.execution.mode,
        compatibility: c.facts.compatibility,
      }
    } catch {
      return {}
    }
  }
}

/** The digest of the incomplete start's event log a resume plan bound; null for an apply plan. */
async function eventLogDigest(
  reader: Parameters<typeof readMigrationEvents>[0],
  content: PlanContent,
): Promise<string | null> {
  const item = content.migrations[0]
  if (content.resume === undefined || item === undefined) return null
  return (
    resumeLog(await readMigrationEvents(reader, { migrationId: item.migrationId }))?.digest ?? null
  )
}

interface Refusal {
  readonly errorCode: string
  readonly detail?: JsonObject
}

/** Why an operation may not start, or go on, with these changed bindings. */
function refusalOf(changed: readonly ChangedBinding[]): Refusal | undefined {
  if (changed.length === 0) return undefined
  if (changed.some((b) => b.binding === 'authorization')) return { errorCode: 'GRANT_REVOKED' }
  const grant = changed.find((b) => b.binding === 'break_glass')
  return grant === undefined
    ? {
        errorCode: 'PLAN_STALE',
        detail: { changedBindings: changed.map((b) => b.binding) },
      }
    : {
        errorCode: 'BREAK_GLASS_GRANT_ENDED',
        detail: { grantId: String(grant.expected), state: String(grant.actual) },
      }
}

/** The end of a slice, as the driver takes it. */
function continued(slice: Extract<PieceResult, { result: 'continue' }>): SliceOutcome {
  const { afterMs, progress, pause } = slice
  return { outcome: 'continue', afterMs, progress, pause }
}

function initial(position: number, item: PlanItem): Progress {
  return {
    position,
    migrationId: item.migrationId,
    name: item.name,
    applyOutcome: 'not_started',
    verificationOutcome: 'not_applicable',
    statementIndex: null,
    sqlstate: null,
    errorCode: null,
    gate: null,
  }
}

/** What changed between the plan and the target now (ledger, fingerprint, version, extensions). */
export function stateChanges(
  content: PlanContent,
  state: {
    readonly ledgerStateHash: string
    readonly givenUpSeq: string | null
    readonly fingerprint: string
    readonly serverVersionNum: number
    readonly extensions: Readonly<Record<string, string>>
    readonly databaseOid: string
  },
): ChangedBinding[] {
  const changed: ChangedBinding[] = []
  if (state.ledgerStateHash !== content.expectedState.ledgerStateHash) {
    changed.push({
      binding: 'ledger',
      expected: content.expectedState.ledgerStateHash,
      actual: state.ledgerStateHash,
    })
  }
  if (state.givenUpSeq !== (content.expectedState.givenUpSeq ?? null)) {
    changed.push({ binding: 'event_log', actual: 'given_up' })
  }
  if (state.fingerprint !== content.expectedState.schemaFingerprint) {
    changed.push({
      binding: 'fingerprint',
      expected: content.expectedState.schemaFingerprint,
      actual: state.fingerprint,
    })
  }
  if (state.serverVersionNum !== content.target.serverVersionNum) {
    changed.push({
      binding: 'server_version',
      expected: String(content.target.serverVersionNum),
      actual: String(state.serverVersionNum),
    })
  }
  if (state.databaseOid !== content.target.databaseOid) {
    changed.push({ binding: 'database', actual: 'changed' })
  }
  const bound = content.expectedState.extensions
  const names = new Set([...Object.keys(bound), ...Object.keys(state.extensions)])
  for (const name of names) {
    if (bound[name] !== state.extensions[name]) {
      changed.push({ binding: 'extensions', actual: name.slice(0, 63) })
      break
    }
  }
  return changed
}

/** How many migrations from the start are applied and verified without a gap (VC-069). */
export function verifiedPrefix(progress: readonly Progress[]): number {
  const byPosition = [...progress].sort((a, b) => a.position - b.position)
  let n = 0
  for (const p of byPosition) {
    if (p.position !== n || p.applyOutcome !== 'applied' || p.verificationOutcome !== 'passed')
      break
    n++
  }
  return n
}

/** The operation's verification outcome from its per-migration rows. */
export function aggregate(
  progress: readonly Progress[],
  planned: number,
): 'passed' | 'failed' | 'partial' | 'error' {
  const applied = progress.filter((p) => p.applyOutcome === 'applied')
  if (applied.some((p) => p.verificationOutcome === 'error' || p.verificationOutcome === 'pending'))
    return 'error'
  if (applied.some((p) => p.verificationOutcome === 'failed')) return 'failed'
  if (applied.length < planned) return 'partial'
  return 'passed'
}

/**
 * The failed statement's explanation kept with the progress row (maturation F-09), in the row's
 * `gate` document under `failure` (no schema change): the SQLSTATE's condition name only.
 * PostgreSQL's message and hint are never read or kept: they can quote row values (an invalid
 * cast of existing data, a RAISE of a query result), and the operation is readable with
 * `targets.read`, which is not `data.read` (review REV-MIG P1-2).
 */
export function withStatementFailure(
  gate: JsonObject | null,
  step: { readonly sqlstate: string | null },
): JsonObject | null {
  const condition = conditionOf(step.sqlstate)
  if (condition === null) return gate
  return { ...(gate ?? {}), failure: { condition } }
}
