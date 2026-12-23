import { diffDocuments, type Snapshot } from '@exponetdb/postgres'
import { findTarget, type TargetRecord } from '@exponetdb/registry'
import { documentHead, loadDocument, storeDocument } from './documents.ts'
import { DocumentCorrupt } from './errors.ts'
import {
  type ExpectedChain,
  expectedChain,
  expectedDocument,
  expectedState,
  provenStop,
} from './expected-schema.ts'
import {
  hasSnapshot,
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
    /** The operation resumed an interrupted migration: only the chain decides, not where it started. */
    readonly resumed?: boolean
  }): Promise<MigrationBaselineOutcome> {
    const target = await findTarget(this.#deps.store, input.targetId)
    if (target === undefined || target.generation !== input.generation) return 'stale'
    const scope = await projectScope(this.#deps.store, target)
    const snapshot = await observeSchema(this.#deps, target, 'migration', scope)
    if (!snapshot.complete) return 'incomplete'
    if (snapshot.fingerprint !== input.fingerprint) return 'differs'
    // A document that does not check out decides against it; the snapshot is stored all the same.
    const past = await this.#matchesPastGaps(target, snapshot).catch((error: unknown) => {
      if (error instanceof DocumentCorrupt) return undefined
      throw error
    })
    return this.#deps.store.transaction('observation.migration_baseline', async (tx) => {
      // Kept either way: a later drift check compares with this schema once the chain reaches it.
      const stored = await persistSnapshot(tx, target, snapshot, 'migration', input.operationId)
      const chain = await expectedChain(tx, target)
      // Operations on a schema exclude each other, so the chain is the one that was compared.
      const compared = past !== undefined && JSON.stringify(past) === JSON.stringify(chain)
      const expected = chain === undefined ? undefined : expectedState(chain).fingerprint
      // Either the chain already leads here (its own migrations are in the ledger) or the
      // operation started at its end (a rollback). Behind a gap neither says anything about the
      // migrations after it: the schema must be the one all of them led to, which it is once the
      // change made outside was undone.
      const follows =
        chain !== undefined && chain.behind.length > 0
          ? compared
          : expected === undefined ||
            // What a resumed migration without proof left is expected, but not known.
            (chain?.unknown !== true &&
              (expected === input.fingerprint ||
                (input.resumed !== true && expected === input.preFingerprint)))
      // The re-verification of a legacy import names no start: it checked the ledger's chain
      // itself, which cannot show what was changed while a migration stood still.
      const adoptable = follows || (input.preFingerprint === undefined && chain?.unproven !== true)
      if (!adoptable) return 'drift_open' as const
      await insertBaseline(tx, stored, 'migration', input.operationId)
      return 'recorded' as const
    })
  }

  /**
   * What a migration that was given up left (`migration.give_up`). The person who approved the plan
   * saw which statements stay, so they are expected from then on, when nothing else can have
   * changed the target: the expected schema was the one the migration began with, the give-up
   * found what the last attempt left, and nothing is gone but the index it removed. Otherwise the
   * deviations stay open until somebody accepts them.
   */
  async recordGivenUp(input: {
    readonly targetId: string
    readonly generation: number
    readonly operationId: string
    readonly lastAttempt: string
    readonly removed: { readonly schema: string; readonly name: string } | null
    readonly beforeMigration: string | null
    readonly stoppedAt: string
    readonly fingerprint: string
  }): Promise<MigrationBaselineOutcome> {
    const target = await findTarget(this.#deps.store, input.targetId)
    if (target === undefined || target.generation !== input.generation) return 'stale'
    const scope = await projectScope(this.#deps.store, target)
    const snapshot = await observeSchema(this.#deps, target, 'migration', scope)
    if (!snapshot.complete) return 'incomplete'
    if (snapshot.fingerprint !== input.fingerprint) return 'differs'
    const nothingElse = await this.#onlyGone(input.removed, input.stoppedAt, snapshot)
    return this.#deps.store.transaction('observation.given_up_baseline', async (tx) => {
      const stored = await persistSnapshot(tx, target, snapshot, 'migration', input.operationId)
      const chain = await expectedChain(tx, target)
      if (chain === undefined) return 'drift_open' as const
      const proven =
        nothingElse &&
        chain.behind.length === 0 &&
        !chain.unknown &&
        expectedState(chain).fingerprint === input.beforeMigration &&
        (await provenStop(tx, target, input.lastAttempt, input.stoppedAt))
      if (!proven) return 'drift_open' as const
      await insertBaseline(tx, stored, 'migration', input.operationId)
      return 'recorded' as const
    })
  }

  /** Whether the schema differs from `before` by the removed index at most. */
  async #onlyGone(
    index: { readonly schema: string; readonly name: string } | null,
    before: string,
    now: Snapshot,
  ): Promise<boolean> {
    if (before === now.fingerprint) return true
    if (index === null) return false
    if ((await documentHead(this.#deps.store, before)) === undefined) return false
    const diff = diffDocuments(await loadDocument(this.#deps.store, before), now.document)
    return (
      diff.comparable &&
      diff.added.length + diff.changed.length === 0 &&
      diff.removed.length === 1 &&
      diff.removed.every(
        ({ class: kind, key }) =>
          kind === 'index' && key[0] === index.schema && key.at(-1) === index.name,
      )
    )
  }

  /**
   * The chain, when it has a gap and the schema is exactly what the baseline and all verified
   * migrations after it led to.
   */
  async #matchesPastGaps(
    target: TargetRecord,
    snapshot: Snapshot,
  ): Promise<ExpectedChain | undefined> {
    const chain = await expectedChain(this.#deps.store, target)
    if (chain === undefined || chain.behind.length === 0) return undefined
    const { document, whole, conflicts } = await expectedDocument(this.#deps.store, chain, snapshot)
    const diff = diffDocuments(document, snapshot.document)
    const same =
      whole &&
      conflicts.length === 0 &&
      diff.comparable &&
      diff.added.length + diff.removed.length + diff.changed.length === 0
    return same ? chain : undefined
  }

  /**
   * Stores the schema an operation started from or left without a passed verification (complete,
   * and equal to the fingerprint it names, when it names one; a snapshot already stored is
   * enough then). It is a snapshot, never a baseline.
   */
  async observe(input: {
    readonly targetId: string
    readonly generation: number
    readonly operationId: string
    readonly fingerprint?: string
    /**
     * Read by the migration's own transaction. Only its document is stored: a snapshot says what
     * the schema of the target is at its time, and this one can have changed since.
     */
    readonly snapshot?: Snapshot
  }): Promise<'stored' | 'stale' | 'incomplete' | 'differs'> {
    const target = await findTarget(this.#deps.store, input.targetId)
    if (target === undefined || target.generation !== input.generation) return 'stale'
    if (
      input.fingerprint !== undefined &&
      (await hasSnapshot(this.#deps.store, target, input.fingerprint))
    ) {
      return 'stored'
    }
    const left = input.snapshot
    if (left !== undefined) {
      if (!left.complete) return 'incomplete'
      await this.#deps.store.transaction('observation.migration_left', (tx) =>
        storeDocument(tx, left.document),
      )
      return 'stored'
    }
    const scope = await projectScope(this.#deps.store, target)
    const snapshot = await observeSchema(this.#deps, target, 'migration', scope)
    if (!snapshot.complete) return 'incomplete'
    if (input.fingerprint !== undefined && snapshot.fingerprint !== input.fingerprint) {
      return 'differs'
    }
    await this.#deps.store.transaction('observation.migration_observed', (tx) =>
      persistSnapshot(
        tx,
        target,
        snapshot,
        'migration',
        // The snapshot of an interruption is the evidence its resume is judged by, found by the
        // operation. Any other is only a document: the schema the operation started from would
        // otherwise vouch for one that somebody put back by hand.
        input.fingerprint === undefined ? input.operationId : null,
      ),
    )
    return 'stored'
  }
}
