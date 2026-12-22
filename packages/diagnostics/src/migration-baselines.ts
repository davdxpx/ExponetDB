import type { Queryable } from '@exponetdb/control-store'
import { findTarget, type TargetRecord } from '@exponetdb/registry'
import { expectedChain, expectedState } from './expected-schema.ts'
import {
  insertBaseline,
  observeSchema,
  persistSnapshot,
  projectScope,
  type SnapshotDeps,
} from './snapshots.ts'

/**
 * The expected schema after a verified migration (drift-detection.md §7,
 * Wave 6): the last verified `fingerprint_after` supersedes the
 * registration baseline. The worker takes a snapshot with the project's
 * managed scope once the migration's verification passed and records it as
 * the target's baseline, but only when it is complete and has exactly the
 * fingerprint the verification saw: a schema that changed in between is not
 * adopted, so the next drift check still reports it.
 *
 * Nor is a change made outside the migrations before this one adopted
 * (TC-006): when the caller names the fingerprint the migration started from,
 * the target's expected schema (`expected-schema.ts`) must be that one or lead
 * to the schema the migration left. Otherwise the schema had
 * drifted already, so the baseline and the open findings stay (`drift_open`)
 * until someone accepts the drift (`drift.accept`). The migration's own change
 * then shows as drift too, with the rest, which is what a person decides on.
 *
 * A resumed migration is adopted only when the schema is proven to have stood
 * still between its interruption and the resume.
 */
export type MigrationBaselineOutcome =
  | 'recorded'
  | 'differs'
  | 'incomplete'
  | 'stale'
  | 'drift_open'

export class MigrationBaselineStore {
  readonly #deps: SnapshotDeps

  constructor(deps: SnapshotDeps) {
    this.#deps = deps
  }

  async record(input: {
    readonly targetId: string
    readonly generation: number
    readonly operationId: string
    readonly fingerprint: string
    /**
     * The fingerprint the migration started from. Left out by a baseline that
     * adopts a schema as it is (the legacy import): nothing to compare.
     */
    readonly preFingerprint?: string
    /** A resumed migration: the operation that stopped, and the partial schema it was resumed from. */
    readonly resumed?: {
      readonly originalOperationId: string
      readonly partialFingerprint: string
    }
  }): Promise<MigrationBaselineOutcome> {
    const target = await findTarget(this.#deps.store, input.targetId)
    if (target === undefined || target.generation !== input.generation) return 'stale'
    const scope = await projectScope(this.#deps.store, target)
    const snapshot = await observeSchema(this.#deps, target, 'migration', scope)
    if (!snapshot.complete) return 'incomplete'
    if (snapshot.fingerprint !== input.fingerprint) return 'differs'
    return this.#deps.store.transaction('observation.migration_baseline', async (tx) => {
      // Kept either way: a later drift check compares with this schema once the chain reaches it.
      const stored = await persistSnapshot(tx, target, snapshot, 'migration', input.operationId)
      if (input.preFingerprint !== undefined) {
        const chain = await expectedChain(tx, target)
        const expected = chain === undefined ? undefined : expectedState(chain).fingerprint
        // Either the chain already leads here (its own migrations are in the ledger), or the
        // operation started at its end (a rollback, a resumed migration).
        if (
          expected !== undefined &&
          expected !== input.fingerprint &&
          expected !== input.preFingerprint
        ) {
          return 'drift_open' as const
        }
        if (input.resumed !== undefined && !(await stoodStill(tx, target, input.resumed))) {
          return 'drift_open' as const
        }
      }
      await insertBaseline(tx, stored, 'migration', input.operationId)
      return 'recorded' as const
    })
  }

  /**
   * Stores the schema an operation left without a passed verification (complete, and equal to
   * what the ledger recorded, when it recorded one). It is a snapshot, never a baseline.
   */
  async observe(input: {
    readonly targetId: string
    readonly generation: number
    readonly operationId: string
    readonly fingerprint?: string
  }): Promise<'stored' | 'stale' | 'incomplete' | 'differs'> {
    const target = await findTarget(this.#deps.store, input.targetId)
    if (target === undefined || target.generation !== input.generation) return 'stale'
    const scope = await projectScope(this.#deps.store, target)
    const snapshot = await observeSchema(this.#deps, target, 'migration', scope)
    if (!snapshot.complete) return 'incomplete'
    if (input.fingerprint !== undefined && snapshot.fingerprint !== input.fingerprint) {
      return 'differs'
    }
    await this.#deps.store.transaction('observation.migration_observed', (tx) =>
      persistSnapshot(tx, target, snapshot, 'migration', input.operationId),
    )
    return 'stored'
  }
}

/**
 * Whether the schema stayed as it was between the moment a migration stopped part-way and its
 * resume: the snapshot taken when it stopped shows the partial schema the resume started from. A
 * second resume that had got further finds no such snapshot of the first operation, so it is not
 * taken as proven.
 */
async function stoodStill(
  q: Queryable,
  target: Pick<TargetRecord, 'targetId' | 'generation'>,
  resumed: { readonly originalOperationId: string; readonly partialFingerprint: string },
): Promise<boolean> {
  const { rows } = await q.query(
    'observation.expected.stood_still',
    `SELECT EXISTS (
       SELECT FROM observation.schema_snapshots s
        WHERE s.target_id = $1 AND s.generation = $2 AND s.operation_id = $3
          AND s.purpose = 'migration' AND s.complete AND s.fingerprint = $4) AS proven`,
    [target.targetId, target.generation, resumed.originalOperationId, resumed.partialFingerprint],
  )
  return rows[0]?.bool('proven') ?? false
}
