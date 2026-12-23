import type { JsonObject } from '@exponetdb/kernel'
import {
  type CommittedSchema,
  type Snapshot,
  sql,
  TargetError,
  type TargetSession,
} from '@exponetdb/postgres'
import type { PlanContent, PlanItem } from './content.ts'
import type { StoredRevision } from './store.ts'
import type { ManagedScope } from './target.ts'

/** What the ways to run a migration share: their input, their results and the last deferred triggers. */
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

export function failed(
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

/** What a non-transactional migration ends with (`runNontransactional`). */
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

export function sqlstateOf(error: unknown): string | null {
  return error instanceof TargetError && error.sqlstate !== undefined ? error.sqlstate : null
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
