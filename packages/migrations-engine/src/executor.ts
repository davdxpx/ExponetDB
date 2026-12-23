import type { JsonObject } from '@exponetdb/kernel'
import { normalizeSqlSource } from '@exponetdb/migrations/format'
import {
  type CommittedSchema,
  changedCatalogs,
  changedGuards,
  changedLedgerParts,
  checkExpectations,
  committedWithin,
  type EngineGuards,
  executionRoleFacts,
  type IndexState,
  ident,
  insertLedgerRow,
  insertMigrationEvent,
  LedgerGuardUnreadable,
  lockLedgerForGuard,
  lockMarker,
  pinSearchPath,
  type ReviewedStatement,
  ReviewRefused,
  readEngineGuards,
  readIndexByOid,
  readIndexDefinition,
  readIndexOn,
  readIndexState,
  readLedgerGuard,
  readTableOfIndex,
  reviewedStatements,
  type Snapshot,
  snapshotWithin,
  sql,
  TargetError,
  type TargetSession,
} from '@exponetdb/postgres'
import { analyzeMigrationSql, loadParser, survivingExpectations } from '@exponetdb/postgres/parser'
import type { PlanContent, PlanItem, ResumeBinding } from './content.ts'
import {
  boundExceptionsHold,
  type ResolvedExecutionRoles,
  rolesStillUsable,
} from './execution-roles.ts'
import { type PieceHost, type PieceResult, runPieces } from './piece-runner.ts'
import type { StoredRevision } from './store.ts'
import type { ManagedScope } from './target.ts'

/**
 * One transactional migration on the operation's dedicated migrator
 * session ([planning-and-apply.md §4.3](../../../exponetdb-docs/04-migrations/planning-and-apply.md#43-transactional-migration)):
 *
 * ```text
 * BEGIN; SET LOCAL timeouts and search_path; identity marker FOR SHARE;
 * ledger tables in SHARE mode and the ledger guard read (OD-55 (d));
 * SET LOCAL ROLE <execution role>; statement 0 … n, one message each,
 * engine guards read around each and the ledger guard after each (as the
 * migrator); SET CONSTRAINTS ALL IMMEDIATE and both guards once more;
 * RESET ROLE; L0 (engine catalog assertions); fingerprint after (in the
 * transaction); ledger row and `applied` event; the committed schema read
 * once more on another session; the lease checked; COMMIT
 * ```
 *
 * DDL, ledger row and event commit together. Anything before `COMMIT`
 * rolls back (`not_applied`). `COMMIT` sent without an answer is `unknown`:
 * nothing is executed again; reconciliation reads the ledger.
 */
export type StepResult =
  | {
      readonly result: 'applied'
      readonly fingerprintAfter: string
      readonly durationMs: number
      /** What the transaction left, read inside it; absent on a replay. */
      readonly snapshot?: Snapshot
      /** What the other sessions see once it is committed, when another migration follows. */
      readonly committed?: CommittedSchema
    }
  | {
      readonly result: 'failed'
      readonly errorCode: string
      readonly statementIndex: number | null
      readonly sqlstate: string | null
      readonly position: number | null
      /** L0: the gate's summary (never target data). */
      readonly gate: JsonObject | null
    }
  | { readonly result: 'unknown' }

export interface StepInput {
  readonly session: TargetSession
  readonly content: PlanContent
  readonly item: PlanItem
  readonly revision: StoredRevision
  readonly operationId: string
  readonly planId: string
  readonly actorRef: string | null
  readonly clientRef: string | null
  readonly installationId: string
  readonly engineVersion: string
  readonly scope: ManagedScope
  readonly trustedExtensions: readonly string[]
  readonly fingerprintBefore: string | null
  /** Checked right before COMMIT: a worker that lost its lease rolls back instead. */
  readonly stillHolds: () => Promise<boolean>
  /**
   * The schema as every other session sees it: `before` from before the schema this migration
   * starts from was compared with the expected one, `read` reads it again right before COMMIT.
   * Another session that changed it in between ends the migration: its change would be recorded
   * as this migration's.
   */
  readonly others?: {
    readonly before: CommittedSchema
    readonly read: () => Promise<CommittedSchema>
    /** Another migration of the plan follows: it needs to know what this one left. */
    readonly followed?: boolean
  }
  /** Which file runs: `up.sql` (apply, the default) or `down.sql` (an explicit rollback plan). */
  readonly file?: 'up.sql' | 'down.sql'
  /**
   * The ledger write in the migration's own transaction, after L0 and the
   * fingerprint: the ledger row and its `applied` event by default; a
   * rollback marks the row reverted (once) and appends `reverted`.
   */
  readonly record?: (
    fingerprintAfter: string,
    durationMs: number,
    statements: number,
  ) => Promise<void>
  /**
   * A legacy replay on a scratch target (legacy-import.md §2): the same
   * admission, role and guards, but no L0 gate (a legacy chain may rely on
   * later files), no fingerprint per file and no ledger write.
   */
  readonly replay?: true
}

function failed(
  errorCode: string,
  options: {
    readonly statementIndex?: number | null
    readonly sqlstate?: string | null
    readonly position?: number | null
    readonly gate?: JsonObject | null
  } = {},
): StepResult {
  return {
    result: 'failed',
    errorCode,
    statementIndex: options.statementIndex ?? null,
    sqlstate: options.sqlstate ?? null,
    position: options.position ?? null,
    gate: options.gate ?? null,
  }
}

/** The reviewed statements of a stored revision for the session's major (the analyzer is the only door). */
export function statementsOf(
  session: TargetSession,
  revision: StoredRevision,
  trustedExtensions: readonly string[],
  file: 'up.sql' | 'down.sql' = 'up.sql',
  /** Whether the form of a data change in pieces is read (ADR-0049); everyone else refuses it. */
  options: { readonly pieces?: boolean } = {},
): {
  readonly statements: ReviewedStatement[]
  readonly analysis: ReturnType<typeof analyzeMigrationSql>
} {
  const bytes = revision.files[file]
  if (bytes === null) throw new ReviewRefused('no_statements')
  const text = normalizeSqlSource(bytes)
  if (!text.ok) throw new ReviewRefused('parse_failed')
  const analysis = analyzeMigrationSql(session.facts.major, text.value, {
    trustedExtensions,
    ...options,
  })
  return { statements: reviewedStatements(text.value, analysis), analysis }
}

function sqlstateOf(error: unknown): string | null {
  return error instanceof TargetError && error.sqlstate !== undefined ? error.sqlstate : null
}

/**
 * A step of the ledger guard (OD-55 (d)): its value, or the failure that
 * ends the migration. A guard that cannot run fails closed; a lost
 * connection or an identity refusal is the caller's (the transaction's
 * catch); a lock that is not granted in time is a lock timeout.
 */
async function ledgerGuarded<T>(
  step: () => Promise<T>,
  statementIndex: number | null = null,
): Promise<
  { readonly result: 'ok'; readonly value: T } | Extract<StepResult, { result: 'failed' }>
> {
  try {
    return { result: 'ok', value: await step() }
  } catch (error) {
    if (
      error instanceof TargetError &&
      (error.code === 'TARGET_UNAVAILABLE' ||
        error.code === 'TARGET_IDENTITY_MISMATCH' ||
        error.code === 'CLUSTER_IDENTITY_MISMATCH')
    ) {
      throw error
    }
    if (error instanceof TargetError && error.code === 'MIGRATION_LOCK_TIMEOUT') {
      return failed('MIGRATION_LOCK_TIMEOUT', { statementIndex }) as Extract<
        StepResult,
        { result: 'failed' }
      >
    }
    if (!(error instanceof TargetError) && !(error instanceof LedgerGuardUnreadable)) throw error
    return failed('MIGRATION_EXECUTION_FAILED', {
      statementIndex,
      sqlstate: sqlstateOf(error),
      gate: { guard: 'exponetdb_ledger', check: 'unavailable' },
    }) as Extract<StepResult, { result: 'failed' }>
  }
}

/** Rounds of deferred triggers before a chain counts as unbounded (review E-1). */
export const DEFERRED_TRIGGER_ROUNDS = 16

/** Rows inserted, updated or deleted in this transaction, in every table (`pg_stat_xact_all_tables`). */
const XACT_ROW_CHANGES = sql`SELECT COALESCE(pg_catalog.sum(
    s.n_tup_ins OPERATOR(pg_catalog.+) s.n_tup_upd OPERATOR(pg_catalog.+) s.n_tup_del), 0)::pg_catalog.text AS changes
  FROM pg_catalog.pg_stat_xact_all_tables s`

/**
 * Fires every deferred trigger event now, as the execution role: `SET
 * CONSTRAINTS ALL IMMEDIATE` until a round changes no row (no new event
 * can then be queued for COMMIT), at most {@link DEFERRED_TRIGGER_ROUNDS}
 * rounds; a longer chain, or a failing trigger, fails the migration.
 * Null when nothing is left for COMMIT.
 */
export async function drainDeferredTriggers(
  session: TargetSession,
  reader: ReturnType<TargetSession['reader']>,
): Promise<StepResult | null> {
  const changes = async () => (await reader.query(XACT_ROW_CHANGES))[0]?.text('changes') ?? ''
  try {
    let seen = await changes()
    for (let round = 0; round < DEFERRED_TRIGGER_ROUNDS; round++) {
      await session.query(sql`SET CONSTRAINTS ALL IMMEDIATE`)
      const now = await changes()
      if (now === seen && now !== '') return null
      seen = now
    }
  } catch (error) {
    if (error instanceof TargetError && error.code === 'TARGET_UNAVAILABLE') throw error
    return failed('MIGRATION_EXECUTION_FAILED', { sqlstate: sqlstateOf(error) })
  }
  return failed('MIGRATION_EXECUTION_FAILED', {
    gate: { guard: 'exponetdb_ledger', check: 'deferred_trigger_chain' },
  })
}

export async function runTransactional(input: StepInput): Promise<StepResult> {
  const { session, item } = input
  // The worker is its own process: it loads the grammar of this server's major itself.
  await loadParser(session.facts.major)
  let reviewed: ReturnType<typeof statementsOf>
  try {
    reviewed = statementsOf(
      session,
      input.revision,
      input.trustedExtensions,
      input.file ?? 'up.sql',
    )
  } catch (error) {
    if (error instanceof ReviewRefused) {
      return failed('MIGRATION_STATEMENT_FORBIDDEN', { statementIndex: error.statementIndex })
    }
    throw error
  }
  if (!reviewed.analysis.ok || reviewed.statements.some((s) => s.autocommitOnly)) {
    return failed('MIGRATION_STATEMENT_FORBIDDEN')
  }
  const started = Date.now()
  const reader = session.reader()
  await session.query(sql`BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE`)
  let commitSent = false
  let committed = false
  try {
    await session.query(sql`SELECT pg_catalog.set_config('lock_timeout', $1, true)`, [
      `${item.lockTimeoutMs}ms`,
    ])
    await session.query(sql`SELECT pg_catalog.set_config('statement_timeout', $1, true)`, [
      `${item.statementTimeoutMs}ms`,
    ])
    await lockMarker(session, {
      installationId: input.installationId,
      targetId: input.content.target.targetId,
      generation: input.content.target.generation,
      systemIdentifier: input.content.target.clusterSystemIdentifier,
    })
    // OD-55 (d): no other writer of the ledger until COMMIT, and its state before any
    // authored statement, read by the migrator.
    const ledgerLock = await ledgerGuarded(() => lockLedgerForGuard(session))
    if (ledgerLock.result === 'failed') return ledgerLock
    const ledger = await ledgerGuarded(() => readLedgerGuard(reader))
    if (ledger.result === 'failed') return ledger
    await pinSearchPath(reader, item.searchPath)
    await session.query(sql`SET LOCAL ROLE ${ident(item.executionRole)}`)
    const before: EngineGuards = await readEngineGuards(reader)
    if (before.currentUser !== item.executionRole) {
      return failed('MIGRATION_EXECUTION_FAILED', { gate: { guard: 'current_user' } })
    }
    /** The ledger and marker as before the first statement, read as the migrator; null when so. */
    const ledgerChanged = async (statementIndex: number | null): Promise<StepResult | null> => {
      await session.query(sql`RESET ROLE`)
      const now = await ledgerGuarded(() => readLedgerGuard(reader), statementIndex)
      if (now.result === 'failed') return now
      const parts = changedLedgerParts(ledger.value, now.value)
      if (parts.length > 0) {
        // A change the engine did not make: the transaction rolls back (finally).
        return failed('MIGRATION_EXECUTION_FAILED', {
          statementIndex,
          gate: { guard: 'exponetdb_ledger', changed: parts.join(',').slice(0, 200) },
        })
      }
      return null
    }
    for (const statement of reviewed.statements) {
      try {
        await session.executeReviewed(statement, { timeoutMs: item.statementTimeoutMs + 5000 })
      } catch (error) {
        if (error instanceof TargetError && error.code === 'TARGET_UNAVAILABLE') throw error
        return failed(
          error instanceof TargetError && error.code === 'MIGRATION_LOCK_TIMEOUT'
            ? 'MIGRATION_LOCK_TIMEOUT'
            : 'MIGRATION_EXECUTION_FAILED',
          {
            statementIndex: statement.index,
            sqlstate: sqlstateOf(error),
            position: error instanceof TargetError ? (error.server.position ?? null) : null,
          },
        )
      }
      const changed = changedGuards(before, await readEngineGuards(reader))
      if (changed.length > 0) {
        // Defense in depth: a function the statement called changed a guarded setting.
        return failed('MIGRATION_EXECUTION_FAILED', {
          statementIndex: statement.index,
          gate: { guard: changed.join(',').slice(0, 200) },
        })
      }
      const forged = await ledgerChanged(statement.index)
      if (forged !== null) return forged
      await session.query(sql`SET LOCAL ROLE ${ident(item.executionRole)}`)
    }
    // Deferred triggers fire now, as the execution role and under both guards, never at
    // COMMIT after them (OD-55 (d)). A trigger fired here may defer constraints again and
    // queue another event (review E-1); an event is only ever queued by a row change, so
    // the round repeats until one changes no row of any table in this transaction.
    const drained = await drainDeferredTriggers(session, reader)
    if (drained !== null) return drained
    const deferred = changedGuards(before, await readEngineGuards(reader))
    if (deferred.length > 0) {
      return failed('MIGRATION_EXECUTION_FAILED', {
        gate: { guard: deferred.join(',').slice(0, 200) },
      })
    }
    const forged = await ledgerChanged(null)
    if (forged !== null) return forged
    // L0: engine catalog assertions in the transaction, under the migration's search path.
    if (reviewed.analysis.ok && input.replay !== true) {
      const results = await checkExpectations(
        reader,
        survivingExpectations(reviewed.analysis.statements),
      )
      const failing = results.filter((r) => !r.ok)
      if (failing.length > 0) {
        return failed('VERIFICATION_FAILED', {
          gate: {
            layer: 'L0',
            checks: results.length,
            failed: failing.length,
            first: (failing[0]?.description ?? '').slice(0, 200),
          },
        })
      }
    }
    const snapshot =
      input.replay === true
        ? { fingerprint: '' }
        : await snapshotWithin(reader, {
            ...(input.scope.includeSchemas === undefined
              ? {}
              : { includeSchemas: [...input.scope.includeSchemas] }),
            excludeSchemas: [...(input.scope.excludeSchemas ?? [])],
          })
    if (input.replay === true) {
      // Nothing is recorded on a scratch target.
    } else if (input.record !== undefined) {
      await input.record(snapshot.fingerprint, Date.now() - started, reviewed.statements.length)
    } else {
      await insertLedgerRow(session, {
        migrationId: item.migrationId,
        origin: 'exponetdb',
        name: item.name,
        checksum: item.checksum,
        checksumProvenance: 'computed_at_apply',
        sourceDigest: item.sourceDigest,
        verifyDigest: item.verifyDigest,
        rollbackDigest: item.rollbackDigest,
        manifest: input.revision.manifest,
        dependencies: item.dependsOn,
        transactional: true,
        source: item.source === null ? null : { ...item.source },
        applyDurationMs: Date.now() - started,
        planId: input.planId,
        operationId: input.operationId,
        actorRef: input.actorRef,
        clientRef: input.clientRef,
        engineVersion: input.engineVersion,
        pgVersionNum: session.facts.serverVersionNum,
        fingerprintBefore: input.fingerprintBefore,
        fingerprintAfter: snapshot.fingerprint,
      })
      await insertMigrationEvent(session, {
        migrationId: item.migrationId,
        operationId: input.operationId,
        event: 'applied',
        detail: { revision: item.revision, statements: reviewed.statements.length },
      })
    }
    let left: CommittedSchema | undefined
    if (input.others !== undefined) {
      // Idle in its transaction while the other session reads: longer than the connection's default.
      await session.query(
        sql`SELECT pg_catalog.set_config('idle_in_transaction_session_timeout', '120s', true)`,
      )
      if (input.others.followed === true) left = await committedWithin(reader, input.scope)
      let now: CommittedSchema
      try {
        now = await input.others.read()
      } catch (error) {
        // Not known is not unchanged: the transaction rolls back (finally).
        return failed('TARGET_UNAVAILABLE', {
          sqlstate: sqlstateOf(error),
          gate: { guard: 'other_sessions', check: 'unavailable' },
        })
      }
      const catalogs = changedCatalogs(input.others.before, now)
      if (catalogs.length > 0) {
        return failed('PLAN_STALE', {
          gate: { guard: 'other_sessions', changed: catalogs.join(',').slice(0, 200) },
        })
      }
      // Still there: a COMMIT on a session that was ended would leave the outcome unknown.
      await session.query(sql`SELECT 1`)
    }
    if (!(await input.stillHolds())) {
      return failed('OPERATION_CANCELLED')
    }
    commitSent = true
    await session.query(sql`COMMIT`)
    committed = true
    return {
      result: 'applied',
      fingerprintAfter: snapshot.fingerprint,
      durationMs: Date.now() - started,
      ...('document' in snapshot ? { snapshot } : {}),
      ...(left === undefined ? {} : { committed: left }),
    }
  } catch (error) {
    if (commitSent && !committed) {
      // COMMIT was sent and no answer came: the outcome is unknown; the ledger decides.
      return { result: 'unknown' }
    }
    if (error instanceof TargetError && error.code === 'TARGET_IDENTITY_MISMATCH') {
      return failed('TARGET_IDENTITY_MISMATCH')
    }
    if (error instanceof TargetError && error.code === 'CLUSTER_IDENTITY_MISMATCH') {
      return failed('CLUSTER_IDENTITY_MISMATCH')
    }
    if (error instanceof TargetError && error.code === 'TARGET_UNAVAILABLE') {
      // Before COMMIT the server rolls back when the session ends.
      return failed('TARGET_UNAVAILABLE', { sqlstate: sqlstateOf(error) })
    }
    throw error
  } finally {
    if (!committed && !commitSent && session.usable) {
      await session.query(sql`ROLLBACK`).catch(() => undefined)
    }
  }
}

/**
 * One statement of a legacy file that only runs outside a transaction
 * (`CONCURRENTLY`), replayed on the scratch target
 * ([`legacy-import.md` §2.4](../../../exponetdb-docs/04-migrations/legacy-import.md#24-files-with-cluster-global-effects)):
 * the identity marker checked first, session-level timeouts and search
 * path, an engine-controlled `SET ROLE` to the execution role, the
 * statement in autocommit with the engine guards read around it, `RESET
 * ROLE`. Nothing is recorded on the scratch target (no event, no ledger
 * row); a failure stops the replay like a failed transactional file.
 */
export async function runReplayAutocommit(input: StepInput): Promise<StepResult> {
  const { session, item } = input
  await loadParser(session.facts.major)
  let reviewed: ReturnType<typeof statementsOf>
  try {
    reviewed = statementsOf(session, input.revision, input.trustedExtensions)
  } catch (error) {
    if (error instanceof ReviewRefused) {
      return failed('MIGRATION_STATEMENT_FORBIDDEN', { statementIndex: error.statementIndex })
    }
    throw error
  }
  const [statement, ...others] = reviewed.statements
  if (statement === undefined || others.length > 0 || !statement.autocommitOnly) {
    return failed('MIGRATION_STATEMENT_FORBIDDEN')
  }
  const started = Date.now()
  const reader = session.reader()
  try {
    await session.transaction(() =>
      lockMarker(session, {
        installationId: input.installationId,
        targetId: input.content.target.targetId,
        generation: input.content.target.generation,
        systemIdentifier: input.content.target.clusterSystemIdentifier,
      }),
    )
    await session.query(sql`SELECT pg_catalog.set_config('lock_timeout', $1, false)`, [
      `${item.lockTimeoutMs}ms`,
    ])
    await session.query(sql`SELECT pg_catalog.set_config('statement_timeout', $1, false)`, [
      `${item.statementTimeoutMs}ms`,
    ])
    const searchPath = item.searchPath.map((p) => `"${p.replaceAll('"', '""')}"`).join(', ')
    await session.query(sql`SELECT pg_catalog.set_config('search_path', $1, false)`, [searchPath])
    if (!(await input.stillHolds())) return failed('OPERATION_CANCELLED')
    await session.query(sql`SET ROLE ${ident(item.executionRole)}`)
    const before = await readEngineGuards(reader)
    if (before.currentUser !== item.executionRole) {
      await session.query(sql`RESET ROLE`)
      return failed('MIGRATION_EXECUTION_FAILED', { gate: { guard: 'current_user' } })
    }
    try {
      await session.executeReviewed(statement, { timeoutMs: item.statementTimeoutMs + 5000 })
    } catch (error) {
      // A lost connection during an autocommit statement: its effect is not known.
      if (error instanceof TargetError && error.code === 'TARGET_UNAVAILABLE') {
        return { result: 'unknown' }
      }
      await session.query(sql`RESET ROLE`).catch(() => undefined)
      return failed(
        error instanceof TargetError && error.code === 'MIGRATION_LOCK_TIMEOUT'
          ? 'MIGRATION_LOCK_TIMEOUT'
          : 'MIGRATION_EXECUTION_FAILED',
        {
          statementIndex: statement.index,
          sqlstate: sqlstateOf(error),
          position: error instanceof TargetError ? (error.server.position ?? null) : null,
        },
      )
    }
    const changed = changedGuards(before, await readEngineGuards(reader))
    await session.query(sql`RESET ROLE`)
    if (changed.length > 0) {
      return failed('MIGRATION_EXECUTION_FAILED', {
        statementIndex: statement.index,
        gate: { guard: changed.join(',').slice(0, 200) },
      })
    }
    return { result: 'applied', fingerprintAfter: '', durationMs: Date.now() - started }
  } catch (error) {
    if (error instanceof TargetError && error.code === 'TARGET_IDENTITY_MISMATCH') {
      return failed('TARGET_IDENTITY_MISMATCH')
    }
    if (error instanceof TargetError && error.code === 'CLUSTER_IDENTITY_MISMATCH') {
      return failed('CLUSTER_IDENTITY_MISMATCH')
    }
    if (error instanceof TargetError && error.code === 'TARGET_UNAVAILABLE') {
      return failed('TARGET_UNAVAILABLE', { sqlstate: sqlstateOf(error) })
    }
    throw error
  }
}

/**
 * One non-transactional migration ([planning-and-apply.md §4.4](../../../exponetdb-docs/04-migrations/planning-and-apply.md#44-non-transactional-migration),
 * G6 order §27), alone in its plan, on the operation's dedicated migrator
 * session:
 *
 * 1. `nontx_started`, committed (in a transaction that checks the marker);
 * 2. per statement `k`: session-level timeouts and search path, an
 *    engine-controlled `SET ROLE` to the execution role, the statement in
 *    autocommit, the engine guards read around it, `RESET ROLE`, then
 *    `nontx_statement_done(k)` as the migrator;
 * 3. one transaction with the marker, L0, the fingerprint, the ledger row
 *    (`transactional = false`) and `applied`.
 *
 * A failure at `k` records `nontx_failed(k)`; it is `partially_applied`
 * when an earlier statement took effect or the failed one can leave an
 * artifact (an INVALID index of `CONCURRENTLY`), and blocks further schema
 * plans until an explicit `migration.resume`. Otherwise nothing took
 * effect: the start is closed with `ledger_reconciled` (`not_applied`) so it
 * blocks nothing. A lost connection during a statement is `unknown`: a
 * missing done event never proves a missing effect.
 */
export type NontxResult =
  | { readonly result: 'applied'; readonly fingerprintAfter: string }
  | {
      readonly result: 'failed'
      readonly errorCode: string
      readonly statementIndex: number | null
      readonly sqlstate: string | null
      readonly position: number | null
      readonly partial: boolean
      readonly gate: JsonObject | null
    }
  | { readonly result: 'unknown'; readonly statementIndex: number | null }

/** SQLSTATE `duplicate_table`, which PostgreSQL also reports for the name of an index. */
export const DUPLICATE_RELATION = '42P07'

const ARTIFACT = /\bCONCURRENTLY\b/i

/**
 * Drops exactly the index a plan saw, by OID and only while it is INVALID, as its owner (the
 * execution role). The session's timeouts are the caller's, from the item. `dropped` without a
 * name: it was gone, and nothing else bears its name; `changed`: it is valid, or another one does.
 *
 * Somebody may be repairing it (`REINDEX`): the table is locked first, so that this ends, and the
 * index is read again under the lock. `DROP INDEX CONCURRENTLY` refuses a transaction, so the lock
 * goes right before it: a repair that begins in that instant is not seen.
 */
export async function dropInvalidIndex(
  session: TargetSession,
  item: Pick<PlanItem, 'executionRole' | 'statementTimeoutMs'>,
  {
    indexOid,
    schema,
    name,
  }: { readonly indexOid: string; readonly schema: string; readonly name: string },
): Promise<
  | { readonly result: 'dropped'; readonly name: string | null }
  | { readonly result: 'changed' }
  | { readonly result: 'failed'; readonly errorCode: string; readonly sqlstate: string | null }
  | { readonly result: 'unknown' }
> {
  await session.query(sql`SET ROLE ${ident(item.executionRole)}`)
  // The server's own timeouts come first: a client that gives up does not know what it did.
  const waiting = { timeoutMs: item.statementTimeoutMs + 5000, lockPath: 'migration' } as const
  const failed = async (error: unknown) => {
    if (!session.usable) return { result: 'unknown' } as const
    await session.query(sql`RESET ROLE`).catch(() => undefined)
    return {
      result: 'failed',
      errorCode:
        error instanceof TargetError && error.code === 'MIGRATION_LOCK_TIMEOUT'
          ? 'MIGRATION_LOCK_TIMEOUT'
          : 'MIGRATION_EXECUTION_FAILED',
      sqlstate: sqlstateOf(error),
    } as const
  }
  let index: IndexState | null
  let replaced = false
  try {
    index = await session.transaction(async () => {
      const table = await readTableOfIndex(session.reader(), indexOid)
      if (table !== null) {
        await session.query(
          sql`LOCK TABLE ONLY ${ident(table.schema)}.${ident(table.name)} IN SHARE UPDATE EXCLUSIVE MODE`,
          [],
          waiting,
        )
      }
      const now = await readIndexByOid(session.reader(), indexOid)
      // Renamed, or another one in its place (`REINDEX CONCURRENTLY` makes a new one).
      replaced =
        now === null
          ? (await readIndexState(session.reader(), schema, name, [])) !== null
          : now.schema !== schema || now.name !== name
      return now
    })
  } catch (error) {
    return failed(error)
  }
  if (replaced || index?.valid === true) {
    await session.query(sql`RESET ROLE`)
    return { result: 'changed' }
  }
  if (index !== null) {
    try {
      await session.query(
        sql`DROP INDEX CONCURRENTLY IF EXISTS ${ident(index.schema)}.${ident(index.name)}`,
        [],
        waiting,
      )
    } catch (error) {
      return failed(error)
    }
  }
  await session.query(sql`RESET ROLE`)
  return {
    result: 'dropped',
    name: index === null ? null : `${index.schema}.${index.name}`.slice(0, 200),
  }
}

/** What a `migration.resume` plan adds before the statements continue. */
export interface ResumeStep {
  /** The operation this one continues: the last that ran for the bundle. */
  readonly of: string
  /** The statement the readback proved done (recorded as done, not run). */
  readonly doneByReadback: number | null
  /** The INVALID index the plan saw, dropped by OID before the failed statement runs again. */
  readonly cleanup: ResumeBinding['cleanup']
}

export async function runNontransactional(
  input: StepInput & {
    readonly fromStatement?: number
    readonly resume?: ResumeStep
    /** For a data change in pieces: what it needs from its operation. */
    readonly pieces?: PieceHost
  },
): Promise<PieceResult> {
  const { session, item } = input
  const from = input.fromStatement ?? 0
  await loadParser(session.facts.major)
  let reviewed: ReturnType<typeof statementsOf>
  try {
    reviewed = statementsOf(session, input.revision, input.trustedExtensions, 'up.sql', {
      pieces: input.pieces !== undefined,
    })
  } catch (error) {
    if (error instanceof ReviewRefused) {
      return {
        result: 'failed',
        errorCode: 'MIGRATION_STATEMENT_FORBIDDEN',
        statementIndex: error.statementIndex,
        sqlstate: null,
        position: null,
        // What an earlier attempt did still stands when a resume is refused.
        partial: input.resume !== undefined,
        gate: null,
      }
    }
    throw error
  }
  const marker = {
    installationId: input.installationId,
    targetId: input.content.target.targetId,
    generation: input.content.target.generation,
    systemIdentifier: input.content.target.clusterSystemIdentifier,
  }
  // A resume names itself (and its cleanup) on the first event it writes.
  let note: JsonObject | null = input.resume === undefined ? null : { of: input.resume.of }
  const event = (
    name: 'nontx_started' | 'nontx_statement_done' | 'nontx_failed' | 'ledger_reconciled',
    detail: JsonObject,
  ) => {
    const full = note === null ? detail : { ...detail, resume: note }
    note = null
    return session.transaction(async () => {
      await lockMarker(session, marker)
      await insertMigrationEvent(session, {
        migrationId: item.migrationId,
        operationId: input.operationId,
        event: name,
        detail: full,
      })
    })
  }
  const reader = session.reader()
  /** The index that statement `k` builds concurrently and names; undefined for any other one. */
  const indexOf = async (k: number): Promise<IndexState | null | undefined> => {
    const { analysis } = reviewed
    const s = analysis.ok ? analysis.statements.find((x) => x.index === k) : undefined
    const named = s?.expectations.find((e) => e.kind === 'index')
    if (s?.type !== 'IndexStmt' || !s.autocommitOnly || named?.kind !== 'index') return undefined
    return readIndexOn(reader, named, item.searchPath)
  }
  /** Which index already bears the name that statement `k` will use: that one is never its own. */
  const name: { before: { readonly statement: number; readonly oid: string | null } | null } = {
    before: null,
  }
  const indexBefore = async (k: number): Promise<JsonObject> => {
    // Not read is not recorded: the event itself must not fail over it.
    const index = await indexOf(k).catch(() => undefined)
    name.before = index === undefined ? null : { statement: k, oid: index?.oid ?? null }
    return name.before === null ? {} : { indexBefore: name.before.oid }
  }
  /** The index is what the statement left, and how it is defined, to know it after a repair. */
  const leftIs = async (oid: string): Promise<JsonObject> => {
    const definition = await readIndexDefinition(reader, oid).catch(() => null)
    return { indexLeft: oid, ...(definition === null ? {} : { indexLeftAs: definition }) }
  }
  /** The INVALID index that statement `k` left when it failed; nothing when that cannot be read. */
  const indexLeft = async (k: number, sqlstate: string | null): Promise<JsonObject> => {
    const { before } = name
    if (before?.statement !== k) return {}
    if (sqlstate === DUPLICATE_RELATION) return { indexLeft: null }
    const index = await indexOf(k).catch(() => undefined)
    if (index === undefined) return {}
    const own = index !== null && !(index.valid && index.ready) && index.oid !== before.oid
    return own ? leftIs(index.oid) : { indexLeft: null }
  }
  const fail = async (
    k: number,
    errorCode: string,
    sqlstate: string | null,
    position: number | null,
    gate: JsonObject | null,
    leftArtifact: boolean,
    index?: JsonObject,
  ): Promise<NontxResult> => {
    const partial = k > from || from > 0 || leftArtifact
    // Without a session nothing can be recorded, so nothing is claimed either.
    if (!session.usable) return { result: 'unknown', statementIndex: k }
    await session.query(sql`RESET ROLE`).catch(() => undefined)
    await event('nontx_failed', {
      statementIndex: k,
      ...(sqlstate === null ? {} : { sqlstate }),
      ...(gate === null ? {} : { gate }),
      ...(index ?? (await indexLeft(k, sqlstate))),
    })
    if (!partial) {
      await event('ledger_reconciled', { resolution: 'not_applied', statementIndex: k })
    }
    return {
      result: 'failed',
      errorCode,
      statementIndex: k,
      sqlstate,
      position,
      partial,
      gate,
    }
  }
  /** L0, fingerprint, ledger row and applied, in one transaction. */
  const record = async (): Promise<NontxResult> => {
    await session.query(sql`BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE`)
    let commitSent = false
    let committed = false
    try {
      await lockMarker(session, marker)
      await pinSearchPath(reader, item.searchPath)
      if (reviewed.analysis.ok) {
        const results = await checkExpectations(
          reader,
          survivingExpectations(reviewed.analysis.statements),
        )
        const failing = results.filter((r) => !r.ok)
        if (failing.length > 0) {
          await session.query(sql`ROLLBACK`)
          return fail(
            reviewed.statements.length,
            'VERIFICATION_FAILED',
            null,
            null,
            {
              layer: 'L0',
              checks: results.length,
              failed: failing.length,
              first: (failing[0]?.description ?? '').slice(0, 200),
            },
            true,
          )
        }
      }
      const snapshot = await snapshotWithin(reader, {
        ...(input.scope.includeSchemas === undefined
          ? {}
          : { includeSchemas: [...input.scope.includeSchemas] }),
        excludeSchemas: [...(input.scope.excludeSchemas ?? [])],
      })
      await insertLedgerRow(session, {
        migrationId: item.migrationId,
        origin: 'exponetdb',
        name: item.name,
        checksum: item.checksum,
        checksumProvenance: 'computed_at_apply',
        sourceDigest: item.sourceDigest,
        verifyDigest: item.verifyDigest,
        rollbackDigest: item.rollbackDigest,
        manifest: input.revision.manifest,
        dependencies: item.dependsOn,
        transactional: false,
        source: item.source === null ? null : { ...item.source },
        applyDurationMs: null,
        planId: input.planId,
        operationId: input.operationId,
        actorRef: input.actorRef,
        clientRef: input.clientRef,
        engineVersion: input.engineVersion,
        pgVersionNum: session.facts.serverVersionNum,
        fingerprintBefore: input.fingerprintBefore,
        fingerprintAfter: snapshot.fingerprint,
      })
      await insertMigrationEvent(session, {
        migrationId: item.migrationId,
        operationId: input.operationId,
        event: 'applied',
        detail: {
          revision: item.revision,
          statements: reviewed.statements.length,
          transactional: false,
        },
      })
      if (!(await input.stillHolds())) {
        await session.query(sql`ROLLBACK`)
        return { result: 'unknown', statementIndex: null }
      }
      commitSent = true
      await session.query(sql`COMMIT`)
      committed = true
      return { result: 'applied', fingerprintAfter: snapshot.fingerprint }
    } catch (error) {
      if (commitSent && !committed) return { result: 'unknown', statementIndex: null }
      if (error instanceof TargetError && error.code === 'TARGET_UNAVAILABLE') {
        return { result: 'unknown', statementIndex: null }
      }
      throw error
    } finally {
      if (!committed && !commitSent && session.usable) {
        await session.query(sql`ROLLBACK`).catch(() => undefined)
      }
    }
  }
  const limits = async () => {
    await session.query(sql`SELECT pg_catalog.set_config('lock_timeout', $1, false)`, [
      `${item.lockTimeoutMs}ms`,
    ])
    await session.query(sql`SELECT pg_catalog.set_config('statement_timeout', $1, false)`, [
      `${item.statementTimeoutMs}ms`,
    ])
  }
  const [only] = reviewed.statements
  const form = reviewed.analysis.ok ? reviewed.analysis.statements[0]?.details.pieces : undefined
  if (form !== undefined && only !== undefined && input.pieces !== undefined) {
    return runPieces(input, form, only, input.pieces, async () => {
      await limits()
      return record()
    })
  }
  const cleanup = input.resume?.cleanup ?? null
  if (from === 0) {
    await event('nontx_started', {
      revision: item.revision,
      statements: reviewed.statements.length,
      // One to be cleaned up is the statement's own, not one from before it (if that is known).
      ...(cleanup === null
        ? await indexBefore(0)
        : cleanup.unproven === true
          ? {}
          : { indexBefore: null }),
    })
  }
  await limits()
  const searchPath =
    item.searchPath.length === 0
      ? ''
      : item.searchPath.map((p) => `"${p.replaceAll('"', '""')}"`).join(', ')
  await session.query(sql`SELECT pg_catalog.set_config('search_path', $1, false)`, [searchPath])
  if (cleanup !== null) {
    // What the plan saw is the statement's own, unless the plan could not tell.
    const left = cleanup.unproven === true ? {} : await leftIs(cleanup.indexOid)
    const dropped = await dropInvalidIndex(session, item, cleanup)
    if (dropped.result === 'unknown') return { result: 'unknown', statementIndex: from }
    if (dropped.result === 'changed') {
      return fail(from, 'PLAN_STALE', null, null, { cleanup: 'index_changed' }, true, left)
    }
    if (dropped.result === 'failed') {
      const gate = { cleanup: 'drop_invalid_index' }
      return fail(from, dropped.errorCode, dropped.sqlstate, null, gate, true, left)
    }
    if (dropped.name !== null) note = { ...(note ?? {}), cleanup: dropped.name }
  }
  const proven = input.resume?.doneByReadback ?? null
  if (proven !== null) {
    await event('nontx_statement_done', {
      statementIndex: proven,
      readback: 'present',
      ...(await indexBefore(proven + 1)),
    })
  }
  for (const statement of reviewed.statements) {
    if (statement.index < from) continue
    if (!(await input.stillHolds())) {
      return fail(statement.index, 'OPERATION_CANCELLED', null, null, null, false)
    }
    // A resume writes nothing before its first statement, so it looks here.
    if (name.before?.statement !== statement.index) await indexBefore(statement.index)
    await session.query(sql`SET ROLE ${ident(item.executionRole)}`)
    const guards = await readEngineGuards(reader)
    if (guards.currentUser !== item.executionRole) {
      return fail(
        statement.index,
        'MIGRATION_EXECUTION_FAILED',
        null,
        null,
        { guard: 'current_user' },
        false,
      )
    }
    try {
      await session.executeReviewed(statement, { timeoutMs: item.statementTimeoutMs + 5000 })
    } catch (error) {
      if (error instanceof TargetError && error.code === 'TARGET_UNAVAILABLE') {
        return { result: 'unknown', statementIndex: statement.index }
      }
      return fail(
        statement.index,
        error instanceof TargetError && error.code === 'MIGRATION_LOCK_TIMEOUT'
          ? 'MIGRATION_LOCK_TIMEOUT'
          : 'MIGRATION_EXECUTION_FAILED',
        sqlstateOf(error),
        error instanceof TargetError ? (error.server.position ?? null) : null,
        null,
        statement.autocommitOnly && ARTIFACT.test(statement.text),
      )
    }
    const changed = changedGuards(guards, await readEngineGuards(reader))
    await session.query(sql`RESET ROLE`)
    if (changed.length > 0) {
      // The statement took effect; the guard change makes the rest untrustworthy.
      return fail(
        statement.index,
        'MIGRATION_EXECUTION_FAILED',
        null,
        null,
        { guard: changed.join(',').slice(0, 200) },
        true,
      )
    }
    await event('nontx_statement_done', {
      statementIndex: statement.index,
      ...(await indexBefore(statement.index + 1)),
    })
  }
  return record()
}

/**
 * The execution roles the plan bound, read again on the migrator session
 * under the lock (ADR-0034 §3): still resolved the same way for the
 * target's environment, every exception the plan relied on still the same
 * (id, revision, active, not past review), and every role still usable,
 * with `BYPASSRLS` excused only where the plan bound an exception. The
 * changed binding, or null.
 */
export async function executionRolesChanged(
  session: TargetSession,
  content: Pick<PlanContent, 'migrations'> & {
    readonly expectedState: Pick<
      PlanContent['expectedState'],
      'executionRoles' | 'executionRoleExceptions'
    >
  },
  current: ResolvedExecutionRoles,
): Promise<'execution_roles' | 'execution_role_exception' | null> {
  for (const [alias, role] of Object.entries(content.expectedState.executionRoles)) {
    if (current.roles[alias] !== role) return 'execution_roles'
  }
  const bound = content.expectedState.executionRoleExceptions
  if (!boundExceptionsHold(bound, current.exceptions)) return 'execution_role_exception'
  const roles = [...new Set(content.migrations.map((m) => m.executionRole))]
  const facts = await executionRoleFacts(session.reader(), roles)
  return rolesStillUsable(facts, bound) ? null : 'execution_roles'
}
