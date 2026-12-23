import { appendAuditEvent } from '@exponetdb/audit'
import type { Tx } from '@exponetdb/control-store'
import type { JsonObject } from '@exponetdb/kernel'
import {
  type ChangedBinding,
  createPlan,
  type ExecutionContext,
  type ExecutionOutcome,
  leaseHeld,
  type OperationKind,
  type PlanRecord,
  unreadBinding,
  WORKER_ACTOR,
} from '@exponetdb/operations'
import {
  executionRoleFacts,
  insertMigrationEvent,
  LockUnavailable,
  lockMarker,
  readIndexByOid,
  readLedgerRows,
  readMigrationEvents,
  sql,
  TargetError,
  type TargetSession,
  takeTargetLock,
} from '@exponetdb/postgres'
import type { StatementFacts } from '@exponetdb/postgres/parser'
import {
  evaluateRegistryPolicy,
  findTarget,
  isObserved,
  operationActor,
  type RegistryActor,
  RegistryError,
  type TargetRecord,
} from '@exponetdb/registry'
import { statementKind } from './analysis.ts'
import {
  GIVE_UP_SHOWN,
  type GiveUpBinding,
  type GiveUpContent,
  giveUpContent,
  type PlanItem,
} from './content.ts'
import { type MigrationKindDeps, projectRegistry } from './deps.ts'
import { MigrationError } from './errors.ts'
import { executionRolesFor, roleUnder } from './execution-roles.ts'
import { dropInvalidIndex, executionRolesChanged } from './executor.ts'
import type { MigrationPlanContext } from './planner.ts'
import { type Fence, fenced, LeaseLost, readProgress, writeProgress } from './records.ts'
import { GIVEN_UP } from './recovery.ts'
import { fingerprintBefore, readStoppedRun, resumeLog, stoppedRunChanges } from './resume.ts'
import { assertWritable, readTargetState, type TargetState } from './target.ts'

/**
 * `migration.give_up` ([failure-and-recovery.md §2](../../../exponetdb-docs/04-migrations/failure-and-recovery.md#2-non-transactional-migrations)):
 * the other way out of a non-transactional migration that stopped part-way,
 * for one that shall not be completed. The migration stays not applied: no
 * ledger row, no `applied` event, nothing in the mirror. The operation
 *
 * - removes only the INVALID index the stopped `CREATE INDEX CONCURRENTLY`
 *   left, by the OID the plan saw, as the execution role, and only when the
 *   event log proves that the statement made it and the request does not
 *   ask to keep it;
 * - closes the start with a `ledger_reconciled` event (`given_up`), so the
 *   target takes migrations again, the bundle can be planned anew, revised
 *   or discarded, and a resume planned earlier is void.
 *
 * Statements that finished stay: the plan names them, and what it cannot
 * prove it says. It binds what a resume binds (event log, last attempt,
 * readback, ledger, fingerprint) and reads all of it again under the target
 * lock.
 */
const LOCK_WAIT_SECONDS = 30

const invalid = (path: string, code: string, message: string) =>
  new RegistryError('VALIDATION_FAILED', { errors: [{ path, code, message }] })

/** Statements that leave nothing in the catalog when they stop, although they ran outside a transaction. */
const LEAVES_NOTHING: ReadonlySet<string> = new Set(['IndexStmt', 'DropStmt', 'VacuumStmt'])

/** What the plan shows a person: what stays, what goes and what nobody can prove. */
function leftBehind(
  statements: readonly StatementFacts[] | null,
  next: number,
  back: Awaited<ReturnType<typeof readStoppedRun>>['back'],
  keepIndex: boolean,
): Pick<
  GiveUpBinding,
  'finished' | 'finishedCount' | 'stopped' | 'cleanup' | 'readback' | 'nextStatement'
> {
  const named = (index: number) => {
    const s = statements?.find((x) => x.index === index)
    return s === undefined ? 'unknown' : statementKind(s)
  }
  const done = back.state === 'present' ? next + 1 : next
  const statement = statements?.find((x) => x.index === next)
  const index = back.index
  const removes = back.state === 'invalid_index' && back.unproven !== true && !keepIndex
  return {
    nextStatement: next,
    readback: back.state,
    finished: Array.from({ length: Math.min(done, GIVE_UP_SHOWN) }, (_, i) => ({
      statementIndex: i,
      kind: named(i),
    })),
    finishedCount: done,
    cleanup:
      removes && index !== null
        ? { indexOid: index.oid, schema: index.schema, name: index.name }
        : null,
    stopped:
      back.state === 'present' || back.state === 'all_done'
        ? null
        : {
            statementIndex: next,
            kind: named(next),
            nothingElseLeft:
              back.state !== 'ambiguous' &&
              back.state !== 'unreadable' &&
              // REINDEX CONCURRENTLY, for one, leaves an INVALID copy that no expectation names.
              statement?.procedural !== true &&
              (statement?.autocommitOnly !== true || LEAVES_NOTHING.has(statement.type)),
            // One that a DROP INDEX CONCURRENTLY left, or one that this give-up leaves alone.
            invalidIndex:
              !removes && index !== null && !index.valid
                ? { schema: index.schema, name: index.name }
                : null,
          },
  }
}

/** The plan of giving up a migration that stopped part-way. */
export async function planMigrationGiveUp(
  tx: Tx,
  ctx: MigrationPlanContext,
  actor: RegistryActor,
  targetRef: string,
  migrationId: string,
  request: { readonly keepIndex?: boolean | undefined } = {},
): Promise<PlanRecord> {
  const target = await findTarget(tx, targetRef)
  if (target === undefined) throw new MigrationError('TARGET_NOT_FOUND')
  // ADR-0039 §3: an observed target is never written to, and has no ExponetDB ledger.
  if (isObserved(target)) throw new MigrationError('TARGET_OBSERVED_ONLY')
  if (target.state !== 'active') {
    throw new MigrationError('TARGET_SUSPENDED', { reason: target.stateReason ?? 'administrator' })
  }
  if (target.placement === null) throw new MigrationError('TARGET_UNAVAILABLE')
  const project = await projectRegistry(tx, target.projectId)
  const opened = await ctx.connector.forTarget(
    target,
    'observer',
    `give-up-plan/${target.targetId}`,
  )
  try {
    const { state, log, continues, before, item, statements, back } = await readStoppedRun(
      tx,
      ctx,
      target,
      project,
      migrationId,
      opened.session,
    )
    const left = leftBehind(statements, log.next, back, request.keepIndex === true)
    const roles =
      left.cleanup === null
        ? { executionRoles: {} }
        : await cleanupRole(tx, opened.session, target, before.expectedState.executionRoles, item)
    const content: GiveUpContent = {
      projectId: target.projectId,
      migrations: [item],
      target: {
        targetId: target.targetId,
        path: target.path,
        tier: target.tier,
        generation: target.generation,
        clusterSystemIdentifier: state.systemIdentifier,
        databaseOid: state.databaseOid,
        serverVersionNum: state.serverVersionNum,
      },
      expectedState: {
        schemaFingerprint: state.fingerprint,
        ledgerStateHash: state.ledgerStateHash,
        ...roles,
      },
      giveUp: {
        originalOperationId: continues,
        startedSeq: log.startedSeq,
        eventLogDigest: log.digest,
        statements: Math.max(statements?.length ?? 0, log.next, 1),
        fingerprintBeforeMigration: fingerprintBefore(before),
        ...left,
      },
    }
    const subject = {
      productId: target.productId,
      projectId: target.projectId,
      environmentId: target.environmentId,
      targetId: target.targetId,
      tier: target.tier,
    }
    const policy = await evaluateRegistryPolicy(tx, ctx.policy, {
      kind: 'migration.give_up',
      actor,
      subject,
      content: content as unknown as JsonObject,
    })
    return await createPlan(
      tx,
      {
        kind: 'migration.give_up',
        kindVersion: 1,
        actionClass: 'high',
        actor: operationActor(actor),
        subject: {
          ...subject,
          targetPath: target.path,
          generation: target.generation,
          clusterId: target.placement.clusterId,
        },
        content: content as unknown as JsonObject,
        analysis: {
          migrationId,
          finished: left.finishedCount,
          statements: content.giveUp.statements,
          readback: left.readback,
          cleanup: left.cleanup === null ? null : `${left.cleanup.schema}.${left.cleanup.name}`,
        },
        policy,
      },
      { clock: ctx.policy.clock },
    )
  } finally {
    await opened.session.close()
  }
}

/** The execution role that drops the index: mapped as it was, and usable now (ADR-0034). */
async function cleanupRole(
  tx: Tx,
  session: TargetSession,
  target: TargetRecord,
  bound: Readonly<Record<string, string>>,
  item: PlanItem,
): Promise<Pick<GiveUpContent['expectedState'], 'executionRoles' | 'executionRoleExceptions'>> {
  const resolved = await executionRolesFor(tx, target)
  const executionRoles = Object.fromEntries(
    Object.entries(bound).filter(([, role]) => role === item.executionRole),
  )
  const facts = await session.readOnly((rtx) =>
    executionRoleFacts(rtx, [item.executionRole], 'exponetdb_migrator'),
  )
  const checks = facts.map((f) => roleUnder(f, resolved.exceptions))
  const usable =
    Object.keys(executionRoles).length > 0 &&
    Object.entries(executionRoles).every(([alias, role]) => resolved.roles[alias] === role) &&
    checks.every((c) => c.problem === null || c.problem === 'declared_exception')
  if (!usable) {
    throw invalid(
      '/migrationId',
      'execution_role_unusable',
      `The stopped statement left an INVALID index, which only the execution role ${item.executionRole} may drop, and that role cannot be used now. Correct the role, or plan giving up with cleanup false to leave the index.`,
    )
  }
  const exceptions = Object.fromEntries(
    checks.flatMap((c, i) =>
      c.binding === null ? [] : [[facts[i]?.role ?? '', c.binding] as const],
    ),
  )
  return {
    executionRoles,
    ...(Object.keys(exceptions).length === 0 ? {} : { executionRoleExceptions: exceptions }),
  }
}

type Project = Awaited<ReturnType<typeof projectRegistry>>

export class MigrationGiveUpKind implements OperationKind {
  readonly kind = 'migration.give_up'
  readonly version = 1
  readonly actionClass = 'high' as const
  readonly verifies = true
  readonly #deps: MigrationKindDeps

  constructor(deps: MigrationKindDeps) {
    this.#deps = deps
  }

  exclusivity(plan: PlanRecord): readonly string[] {
    try {
      return [`target:${giveUpContent(plan).target.targetId}:schema`]
    } catch {
      return []
    }
  }

  /** The operation that ran last for the migration, when it still holds the target (TC-005). */
  supersedes(plan: PlanRecord): readonly string[] {
    try {
      return [giveUpContent(plan).giveUp.originalOperationId]
    } catch {
      return []
    }
  }

  async #state(session: TargetSession, c: GiveUpContent, project: Project): Promise<TargetState> {
    return session.readOnly(
      (tx) =>
        readTargetState(
          tx,
          {
            installationId: this.#deps.installationId,
            targetId: c.target.targetId,
            generation: c.target.generation,
            systemIdentifier: c.target.clusterSystemIdentifier,
          },
          project.scope,
          { sizes: false },
        ),
      { statementTimeoutMs: 60_000 },
    )
  }

  /** The target as the plan saw it, or what is different about it in the registry. */
  async #target(
    c: GiveUpContent,
  ): Promise<{ target: TargetRecord; changed: null } | { changed: ChangedBinding }> {
    const target = await findTarget(this.#deps.store, c.target.targetId)
    if (target === undefined || target.state !== 'active') {
      return { changed: { binding: 'target', actual: target?.state ?? 'missing' } }
    }
    if (isObserved(target)) return { changed: { binding: 'target', actual: 'observed' } }
    if (target.generation !== c.target.generation) {
      return { changed: { binding: 'generation', actual: String(target.generation) } }
    }
    const placement = target.placement
    if (
      placement === null ||
      placement.systemIdentifier !== c.target.clusterSystemIdentifier ||
      (placement.databaseOid !== null && placement.databaseOid !== c.target.databaseOid)
    ) {
      return { changed: { binding: 'placement', actual: 'changed' } }
    }
    return { target, changed: null }
  }

  /** Everything the plan bound of the target, read on `session`. */
  async #changes(
    session: TargetSession,
    c: GiveUpContent,
    project: Project,
    state: TargetState,
    operationId: string,
  ): Promise<ChangedBinding[]> {
    const changed: ChangedBinding[] = []
    if (state.ledgerStateHash !== c.expectedState.ledgerStateHash) {
      changed.push({ binding: 'ledger', actual: 'changed' })
    }
    if (state.fingerprint !== c.expectedState.schemaFingerprint) {
      changed.push({
        binding: 'fingerprint',
        expected: c.expectedState.schemaFingerprint,
        actual: state.fingerprint,
      })
    }
    if (state.databaseOid !== c.target.databaseOid) {
      changed.push({ binding: 'database', actual: 'changed' })
    }
    if (changed.length > 0) return changed
    return stoppedRunChanges(
      this.#deps.store,
      operationId,
      session,
      c,
      c.giveUp,
      project.trustedExtensions,
    )
  }

  async checkBindings(plan: PlanRecord): Promise<readonly ChangedBinding[]> {
    let c: GiveUpContent
    try {
      c = giveUpContent(plan)
    } catch {
      return [{ binding: 'content', actual: 'invalid' }]
    }
    const found = await this.#target(c)
    if (found.changed !== null) return [found.changed]
    try {
      const project = await projectRegistry(this.#deps.store, c.projectId)
      const opened = await this.#deps.connector.forTarget(
        found.target,
        'observer',
        `give-up-bindings/${c.target.targetId}`,
      )
      try {
        const state = await this.#state(opened.session, c, project)
        return await this.#changes(opened.session, c, project, state, '')
      } finally {
        await opened.session.close()
      }
    } catch (error) {
      return [unreadBinding(error)]
    }
  }

  async execute(ctx: ExecutionContext): Promise<ExecutionOutcome> {
    const stale = (...bindings: string[]): ExecutionOutcome => ({
      outcome: 'not_applied',
      errorCode: 'PLAN_STALE',
      detail: { changedBindings: bindings },
    })
    let c: GiveUpContent
    try {
      c = giveUpContent(ctx.plan)
    } catch {
      return stale('content')
    }
    const found = await this.#target(c)
    if (found.changed !== null) return stale(found.changed.binding)
    const { target } = found
    const project = await projectRegistry(this.#deps.store, c.projectId)
    let session: TargetSession
    try {
      session = (await this.#deps.connector.forTarget(target, 'migrator', ctx.operationId)).session
    } catch (error) {
      return { outcome: 'not_applied', errorCode: codeOf(error) }
    }
    let release: (() => Promise<void>) | undefined
    try {
      release = await takeTargetLock(session, target.targetId, 'schema', {
        deadlineMs: LOCK_WAIT_SECONDS * 1000,
        signal: ctx.signal,
      })
      const state = await this.#state(session, c, project)
      assertWritable(state, null)
      const changed = await this.#changes(session, c, project, state, ctx.operationId)
      if (changed.length === 0 && c.giveUp.cleanup !== null) {
        const role = await executionRolesChanged(
          session,
          c,
          await executionRolesFor(this.#deps.store, target),
        )
        if (role !== null) changed.push({ binding: role, actual: 'changed' })
      }
      if (changed.length === 0 && ctx.readmit !== undefined) {
        changed.push(
          ...(await this.#deps.store.transaction(
            'migrations.give_up.readmit',
            (tx) => ctx.readmit?.(tx) ?? Promise.resolve([]),
          )),
        )
      }
      if (changed.some((b) => b.binding === 'authorization')) {
        return { outcome: 'not_applied', errorCode: 'GRANT_REVOKED' }
      }
      if (changed.length > 0) return stale(...changed.map((b) => b.binding))
      return await this.#run(ctx, c, session)
    } catch (error) {
      if (error instanceof LeaseLost) return 'unknown'
      if (error instanceof LockUnavailable) {
        return { outcome: 'not_applied', errorCode: 'MIGRATION_LOCK_TIMEOUT' }
      }
      // Only reads so far: `#run` answers for everything that writes.
      return { outcome: 'not_applied', errorCode: codeOf(error) }
    } finally {
      await release?.().catch(() => undefined)
      await session.close()
    }
  }

  async #run(
    ctx: ExecutionContext,
    c: GiveUpContent,
    session: TargetSession,
  ): Promise<ExecutionOutcome> {
    const item = c.migrations[0]
    if (item === undefined) return { outcome: 'not_applied', errorCode: 'PLAN_STALE' }
    const holds = () => leaseHeld(this.#deps.store, ctx.operationId, ctx.leaseOwner)
    if (ctx.signal.aborted || !(await holds())) {
      return { outcome: 'not_applied', errorCode: 'OPERATION_CANCELLED' }
    }
    let removed = false
    try {
      if (c.giveUp.cleanup !== null) {
        await session.query(sql`SELECT pg_catalog.set_config('lock_timeout', $1, false)`, [
          `${item.lockTimeoutMs}ms`,
        ])
        await session.query(sql`SELECT pg_catalog.set_config('statement_timeout', $1, false)`, [
          `${item.statementTimeoutMs}ms`,
        ])
        const dropped = await dropInvalidIndex(session, item, c.giveUp.cleanup)
        if (dropped.result === 'unknown') return 'unknown'
        if (dropped.result === 'changed') {
          return {
            outcome: 'not_applied',
            errorCode: 'PLAN_STALE',
            detail: { changedBindings: ['readback'] },
          }
        }
        if (dropped.result === 'failed') {
          return {
            outcome: 'not_applied',
            errorCode: dropped.errorCode,
            detail: dropped.sqlstate === null ? {} : { sqlstate: dropped.sqlstate },
          }
        }
        removed = true
      }
      if (!(await holds())) return 'unknown'
      await session.transaction(async () => {
        await lockMarker(session, {
          installationId: this.#deps.installationId,
          targetId: c.target.targetId,
          generation: c.target.generation,
          systemIdentifier: c.target.clusterSystemIdentifier,
        })
        await insertMigrationEvent(session, {
          migrationId: item.migrationId,
          operationId: ctx.operationId,
          event: 'ledger_reconciled',
          detail: {
            resolution: 'given_up',
            of: c.giveUp.originalOperationId,
            finished: c.giveUp.finishedCount,
            ...(c.giveUp.stopped === null
              ? {}
              : { statementIndex: c.giveUp.stopped.statementIndex }),
            readback: c.giveUp.readback,
            ...(c.giveUp.cleanup === null
              ? {}
              : {
                  cleanup: `${c.giveUp.cleanup.schema}.${c.giveUp.cleanup.name}`.slice(0, 200),
                }),
          },
        })
      })
    } catch (error) {
      if (!session.usable) return 'unknown'
      // The index is gone, but the start is still open: not nothing, and not given up.
      if (removed) return 'partially_applied'
      return { outcome: 'not_applied', errorCode: codeOf(error) }
    }
    // The target says it is given up: whatever fails now, the reconciliation reads it there.
    try {
      await this.#recorded(ctx, c, item)
    } catch {
      return 'unknown'
    }
    return 'applied'
  }

  /** The Control Store learns it: the migration is not applied, and why its start is closed. */
  async #recorded(ctx: ExecutionContext, c: GiveUpContent, item: PlanItem): Promise<void> {
    const fence: Fence = {
      store: this.#deps.store,
      operationId: ctx.operationId,
      leaseOwner: ctx.leaseOwner,
    }
    await fenced(fence, 'migrations.give_up.recorded', async (tx) => {
      // A reconciliation can come twice; the audit event does not.
      const known = await readProgress(tx, ctx.operationId)
      if (known.some((p) => p.gate !== null && Object.hasOwn(p.gate, 'givenUp'))) return
      await writeProgress(tx, ctx.operationId, {
        position: 0,
        migrationId: item.migrationId,
        name: item.name,
        applyOutcome: 'not_applied',
        verificationOutcome: 'not_applicable',
        statementIndex: null,
        sqlstate: null,
        errorCode: null,
        gate: { ...GIVEN_UP, finished: c.giveUp.finishedCount },
      })
      await appendAuditEvent(
        tx,
        {
          action: 'migration.given_up',
          phase: 'completed',
          actor: { kind: 'system', identityId: null, label: WORKER_ACTOR.label },
          subject: {
            targetId: c.target.targetId,
            targetPath: c.target.path,
            tier: c.target.tier,
          } as never,
          refs: {
            operationId: ctx.operationId,
            planId: ctx.plan.planId,
            planHash: ctx.plan.planHash,
            migrationIds: [item.migrationId],
            checksums: [item.checksum],
          } as never,
          result: { status: 'succeeded', applyOutcome: 'not_applied' } as never,
        },
        { clock: this.#deps.clock },
      )
    })
  }

  /** What the target says about this operation, read again. */
  async #look(session: TargetSession, c: GiveUpContent, operationId: string) {
    const id = c.migrations[0]?.migrationId ?? ''
    return session.readOnly(async (tx) => {
      const events = await readMigrationEvents(tx, { migrationId: id })
      const cleanup = c.giveUp.cleanup
      return {
        recorded: events.some(
          (e) =>
            e.event === 'ledger_reconciled' &&
            e.operationId === operationId &&
            e.detail['resolution'] === 'given_up',
        ),
        open: resumeLog(events) !== null,
        applied: (await readLedgerRows(tx)).some((r) => r.migrationId === id),
        indexGone: cleanup === null || (await readIndexByOid(tx, cleanup.indexOid)) === null,
      }
    })
  }

  /** Verified when the start is closed, nothing claims the migration and the index is gone. */
  async verify(ctx: ExecutionContext): Promise<'passed' | 'failed' | 'partial' | 'error'> {
    try {
      const c = giveUpContent(ctx.plan)
      const found = await this.#target(c)
      if (found.changed !== null) return 'error'
      const project = await projectRegistry(this.#deps.store, c.projectId)
      const opened = await this.#deps.connector.forTarget(
        found.target,
        'observer',
        `give-up-verify/${c.target.targetId}`,
      )
      try {
        const seen = await this.#look(opened.session, c, ctx.operationId)
        if (!seen.recorded) return 'partial'
        if (seen.open || seen.applied || !seen.indexGone) return 'failed'
        await this.#expected(ctx, c, (await this.#state(opened.session, c, project)).fingerprint)
        return 'passed'
      } finally {
        await opened.session.close()
      }
    } catch {
      return 'error'
    }
  }

  /** What stays was accepted with the plan; the store decides whether nothing else changed. */
  async #expected(ctx: ExecutionContext, c: GiveUpContent, fingerprint: string): Promise<void> {
    await this.#deps.expected
      ?.recordGivenUp?.({
        targetId: c.target.targetId,
        generation: c.target.generation,
        operationId: ctx.operationId,
        lastAttempt: c.giveUp.originalOperationId,
        beforeMigration: c.giveUp.fingerprintBeforeMigration,
        removed: c.giveUp.cleanup,
        stoppedAt: c.expectedState.schemaFingerprint,
        fingerprint,
      })
      .catch(() => undefined)
  }

  /** After a lost worker: the target's event log says whether the start was closed. Nothing runs again. */
  async reconcile(
    ctx: ExecutionContext,
  ): Promise<'applied' | 'partially_applied' | 'not_applied' | 'unknown'> {
    try {
      const c = giveUpContent(ctx.plan)
      const item = c.migrations[0]
      const found = await this.#target(c)
      if (found.changed !== null || item === undefined) return 'unknown'
      const { session } = await this.#deps.connector.forTarget(
        found.target,
        'migrator',
        `reconcile/${ctx.operationId}`,
      )
      let release: (() => Promise<void>) | undefined
      try {
        // Free only after the lost worker's session ended: its transaction is over by then.
        release = await takeTargetLock(session, c.target.targetId, 'schema', {
          deadlineMs: 120_000,
          signal: ctx.signal,
        })
        const seen = await this.#look(session, c, ctx.operationId)
        if (!seen.recorded) {
          return c.giveUp.cleanup !== null && seen.indexGone ? 'partially_applied' : 'not_applied'
        }
        await this.#recorded(ctx, c, item)
        return 'applied'
      } finally {
        await release?.().catch(() => undefined)
        await session.close()
      }
    } catch {
      return 'unknown'
    }
  }

  auditSummary(plan: PlanRecord): JsonObject {
    try {
      const c = giveUpContent(plan)
      return {
        migrationId: c.migrations[0]?.migrationId ?? null,
        finished: c.giveUp.finishedCount,
        statements: c.giveUp.statements,
        readback: c.giveUp.readback,
        cleanup: c.giveUp.cleanup !== null,
      }
    } catch {
      return {}
    }
  }
}

function codeOf(error: unknown): string {
  return error instanceof MigrationError || error instanceof TargetError
    ? error.code
    : 'TARGET_UNAVAILABLE'
}
