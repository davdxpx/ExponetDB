import type { Queryable } from '@exponetdb/control-store'
import { type CanonicalDocument, compareEntries, entryId } from '@exponetdb/postgres'
import type { TargetRecord } from '@exponetdb/registry'
import { loadDocument } from './documents.ts'
import { type BaselineRecord, currentBaseline, sameScope, scopeOfHeader } from './snapshots.ts'

/**
 * The expected schema of a target, carried forward from its recorded
 * baseline through ExponetDB's own verified migrations
 * ([drift-detection.md §7](../../../exponetdb-docs/03-database-model/drift-detection.md)).
 *
 * A baseline is recorded when an operation's verification passes. A migration
 * whose verification failed records none, and correcting its verification
 * later (`migration.verify`) records none either. The baseline then stayed
 * where it was for good: every later migration started from a schema that was
 * not the baseline, so none was adopted and each one added its own objects to
 * the drift findings.
 *
 * The Control Store's mirror of the ledger holds what is needed to tell this
 * from a change made outside: the schema each migration started from and the
 * one it left. The expected schema follows the migrations applied after the
 * baseline as long as each one
 *
 * - is a migration of ExponetDB whose latest verification passed,
 * - was not changed around while it stood still, if it was interrupted and
 *   resumed (its row names the schema from before the interruption as its
 *   start; see {@link AppliedMigration.unproven}), and
 * - started exactly where the one before it ended (the first: at the baseline).
 *
 * It stops at the first one that does not. A change made outside between two
 * operations breaks the chain, so it is not adopted. What the ledger cannot
 * tell apart is a change another session commits while an operation runs: the
 * schema the migration left then contains it. Migrations that were
 * rolled back are passed over: if the rollback did not restore the schema,
 * the next migration did not start where the chain stands.
 *
 * The mirror is read, not the target's ledger: only the worker writes it.
 */
export interface ExpectedState {
  readonly fingerprint: string
  /** The operation that left this schema: the baseline's, or the migration's. */
  readonly operationId: string
}

export interface ExpectedChain {
  readonly baseline: BaselineRecord
  /** The baseline's state first, the expected one last (never empty). */
  readonly states: Run
  /** Runs of verified migrations after the chain broke, in order ({@link carryPastGaps}). */
  readonly behind: readonly Run[]
  /**
   * An interrupted migration without proof ({@link AppliedMigration.unproven}) lies after the
   * baseline and after the reviewed schema of a legacy import: only a person may accept what
   * came with it.
   */
  readonly unproven: boolean
}

/** A mirrored ledger row, in the order the target applied them. */
export interface AppliedMigration {
  readonly origin: string
  readonly operationId: string
  readonly fingerprintBefore: string | null
  readonly fingerprintAfter: string | null
  readonly reverted: boolean
  /**
   * Completed by `migration.resume`, and nothing proves that the schema stayed as it was between
   * the interruption and the resume: no snapshot the interrupted operation took shows the partial
   * schema the resume plan started from. A migration with another resume that ever started is never
   * proven, whatever its recorded outcome (a person can release a stuck one as not applied): the
   * first operation's snapshot says nothing about what that resume did.
   */
  readonly unproven: boolean
  /** The status of its latest verification, `null` when it never had one. */
  readonly verification: string | null
  /** Its operation started after the baseline was recorded. */
  readonly startedAfterBaseline: boolean
}

/** The migrations applied after the baseline, in order. */
function afterBaseline(
  baseline: ExpectedState,
  applied: readonly AppliedMigration[],
): readonly AppliedMigration[] {
  // A baseline a migration operation recorded stands right after the migration that left it: of an
  // operation that stopped part-way, the later migrations follow it although they ran before the
  // baseline was recorded. Any other baseline is placed by time.
  const own = applied.findLastIndex(
    (m) =>
      !m.reverted &&
      m.operationId === baseline.operationId &&
      m.fingerprintAfter === baseline.fingerprint,
  )
  return own >= 0 ? applied.slice(own + 1) : applied.filter((m) => m.startedAfterBaseline)
}

/** Whether an unproven interrupted migration lies after the baseline and after the last import. */
export function hasUnproven(
  baseline: ExpectedState,
  applied: readonly AppliedMigration[],
): boolean {
  const later = afterBaseline(baseline, applied)
  const reviewed = later.findLastIndex((m) => m.origin === 'baseline')
  return later.slice(reviewed + 1).some((m) => m.unproven && !m.reverted)
}

/** Whether a migration left a schema that ExponetDB can vouch for. */
const vouched = (
  m: AppliedMigration,
): m is AppliedMigration & {
  readonly fingerprintBefore: string
  readonly fingerprintAfter: string
} =>
  m.origin === 'exponetdb' &&
  m.verification === 'passed' &&
  !m.unproven &&
  m.fingerprintBefore !== null &&
  m.fingerprintAfter !== null

/**
 * The migrations after the baseline as runs without a gap. The first run is the
 * chain, from the baseline to the expected schema; each later one starts at a
 * schema that something else than a verified migration had changed.
 */
function runsOf(baseline: ExpectedState, applied: readonly AppliedMigration[]): [Run, ...Run[]] {
  const chain: [ExpectedState, ...ExpectedState[]] = [baseline]
  const runs: [Run, ...Run[]] = [chain]
  let run: [ExpectedState, ...ExpectedState[]] | undefined = chain
  for (const m of afterBaseline(baseline, applied)) {
    if (m.reverted) continue
    if (!vouched(m)) {
      run = undefined
      continue
    }
    if (run === undefined || run[run.length - 1]?.fingerprint !== m.fingerprintBefore) {
      run = [{ fingerprint: m.fingerprintBefore, operationId: m.operationId }]
      runs.push(run)
    }
    run.push({ fingerprint: m.fingerprintAfter, operationId: m.operationId })
  }
  return runs
}

export type Run = readonly [ExpectedState, ...ExpectedState[]]

/** The states the expected schema passed through, from the baseline to the current one. */
export function followMigrations(
  baseline: ExpectedState,
  applied: readonly AppliedMigration[],
): Run {
  return runsOf(baseline, applied)[0]
}

/** The runs of verified migrations that lie behind the end of the chain, in order. */
export function runsBehindGaps(
  baseline: ExpectedState,
  applied: readonly AppliedMigration[],
): readonly Run[] {
  return runsOf(baseline, applied).slice(1)
}

/**
 * What a run of verified migrations changed, applied to the expected schema
 * object by object: an object moves on only when the run found it exactly as
 * expected. One that was changed outside before the run keeps its expected
 * entry, so it stays a deviation, whatever the run did to it.
 */
export function carryForward(
  expected: CanonicalDocument,
  before: CanonicalDocument,
  after: CanonicalDocument,
): CanonicalDocument {
  const entries = new Map(expected.entries.map((e) => [entryId(e), e]))
  const was = new Map(before.entries.map((e) => [entryId(e), e]))
  const is = new Map(after.entries.map((e) => [entryId(e), e]))
  for (const id of new Set([...was.keys(), ...is.keys()])) {
    const to = is.get(id)
    if (was.get(id)?.hash === to?.hash || entries.get(id)?.hash !== was.get(id)?.hash) continue
    if (to === undefined) entries.delete(id)
    else entries.set(id, to)
  }
  return { header: expected.header, entries: [...entries.values()].sort(compareEntries) }
}

/** The most runs one check carries the expected schema over; each needs two documents. */
export const MAX_RUNS = 20

/**
 * The expected schema carried forward past the gaps of the chain, so that a
 * change made outside is reported as itself and not together with everything
 * ExponetDB migrated after it. Of each run the oldest and the newest state with
 * a stored document are compared; what lies outside them, a run in another
 * scope or version, and runs beyond {@link MAX_RUNS} stay unexplained.
 */
export async function carryPastGaps(
  q: Queryable,
  chain: ExpectedChain,
  expected: CanonicalDocument,
  /** The live snapshot's document, which may not be stored yet. */
  current: { readonly fingerprint: string; readonly document: CanonicalDocument },
): Promise<CanonicalDocument> {
  if (chain.behind.length === 0) return expected
  const stored = await storedOf(q, chain.behind.flat())
  stored.add(current.fingerprint)
  const load = async (fingerprint: string) =>
    fingerprint === current.fingerprint ? current.document : await loadDocument(q, fingerprint)
  let carried = expected
  for (const run of chain.behind.slice(0, MAX_RUNS)) {
    const known = run.filter((s) => stored.has(s.fingerprint))
    const from = known[0]
    const to = known[known.length - 1]
    if (from === undefined || to === undefined || from.fingerprint === to.fingerprint) continue
    const before = await load(from.fingerprint)
    const after = await load(to.fingerprint)
    if (!sameKind(before, expected) || !sameKind(after, expected)) continue
    carried = carryForward(carried, before, after)
  }
  return carried
}

/** Taken with the same canonicalizer, PostgreSQL major and managed scope. */
const sameKind = (a: CanonicalDocument, b: CanonicalDocument) =>
  a.header.canonicalizer === b.header.canonicalizer &&
  a.header.pgMajor === b.header.pgMajor &&
  sameScope(scopeOfHeader(a.header), scopeOfHeader(b.header))

async function storedOf(q: Queryable, states: readonly ExpectedState[]): Promise<Set<string>> {
  const { rows } = await q.query(
    'observation.expected.stored',
    'SELECT fingerprint FROM observation.schema_documents WHERE fingerprint = ANY ($1::text[])',
    [[...new Set(states.map((s) => s.fingerprint))]],
  )
  return new Set(rows.map((r) => r.text('fingerprint')))
}

/** A plan's content as jsonb; an escaped NUL, which jsonb refuses, is replaced (VC-056). */
const CONTENT = (alias: string) =>
  `(replace(${alias}.body, '\\u0000', '\\ufffd')::jsonb -> 'content')`

/** The expected schema's chain of a target, or `undefined` without a baseline. */
export async function expectedChain(
  q: Queryable,
  target: Pick<TargetRecord, 'targetId' | 'generation'>,
): Promise<ExpectedChain | undefined> {
  const baseline = await currentBaseline(q, target)
  if (baseline === undefined) return undefined
  const { rows } = await q.query(
    'observation.expected.applied',
    `SELECT m.origin, m.operation_id, m.fingerprint_before, m.fingerprint_after,
            m.reverted_at IS NOT NULL AS reverted,
            CASE WHEN o.kind = 'migration.resume' THEN NOT EXISTS (
              SELECT FROM operations.plan_bodies p
                CROSS JOIN LATERAL (SELECT ${CONTENT('p')} AS content OFFSET 0) c
                JOIN observation.schema_snapshots x
                  ON x.target_id = m.target_id AND x.generation = m.generation
                 AND x.purpose = 'migration' AND x.complete
                 AND x.operation_id = c.content -> 'resume' ->> 'originalOperationId'
                 AND x.fingerprint = c.content -> 'expectedState' ->> 'schemaFingerprint'
               WHERE p.plan_id = o.plan_id
                 AND NOT EXISTS (
                   SELECT FROM operations.operations o2
                     JOIN operations.plans p2 ON p2.plan_id = o2.plan_id AND p2.target_id = m.target_id
                     JOIN operations.plan_bodies b2 ON b2.plan_id = o2.plan_id
                    WHERE o2.kind = 'migration.resume' AND o2.operation_id <> o.operation_id
                      AND EXISTS (SELECT FROM operations.operation_events e2
                                   WHERE e2.operation_id = o2.operation_id AND e2.to_state = 'running')
                      AND ${CONTENT('b2')} -> 'resume' ->> 'originalOperationId' = x.operation_id)
              ) ELSE false END AS unproven, v.status AS verification,
            COALESCE(s.started_at > b.established_at, false) AS started_after_baseline
       FROM migrations.ledger_mirror m
       JOIN observation.schema_baselines b ON b.baseline_id = $3
       LEFT JOIN operations.operations o ON o.operation_id = m.operation_id
       LEFT JOIN LATERAL (
         SELECT x.status FROM migrations.verification_mirror x
          WHERE x.target_id = m.target_id AND x.migration_id = m.migration_id
            AND x.generation = m.generation
          ORDER BY x.finished_at DESC, x.verification_id DESC LIMIT 1) v ON m.origin = 'exponetdb'
       LEFT JOIN LATERAL (
         SELECT min(e.at) AS started_at FROM operations.operation_events e
          WHERE e.operation_id = m.operation_id AND e.to_state = 'running') s ON true
      WHERE m.target_id = $1 AND m.generation = $2
      ORDER BY m.applied_seq`,
    [target.targetId, target.generation, baseline.baselineId],
  )
  const applied = rows.map((r) => ({
    origin: r.text('origin'),
    operationId: r.text('operation_id'),
    fingerprintBefore: r.textOrNull('fingerprint_before'),
    fingerprintAfter: r.textOrNull('fingerprint_after'),
    reverted: r.bool('reverted'),
    unproven: r.bool('unproven'),
    verification: r.textOrNull('verification'),
    startedAfterBaseline: r.bool('started_after_baseline'),
  }))
  const from = { fingerprint: baseline.fingerprint, operationId: baseline.operationId }
  return {
    baseline,
    states: followMigrations(from, applied),
    behind: runsBehindGaps(from, applied),
    unproven: hasUnproven(from, applied),
  }
}

/** The state the chain ends at: the expected schema. */
export function expectedState(chain: ExpectedChain): ExpectedState {
  return chain.states[chain.states.length - 1] ?? chain.states[0]
}

/**
 * The newest state of the chain whose document is stored. A state no snapshot
 * ever saw has none. A comparison with an earlier one can name deviations, but
 * it can neither show that there are none nor that an earlier one has ended.
 */
export async function comparableState(q: Queryable, chain: ExpectedChain): Promise<ExpectedState> {
  const stored = await storedOf(q, chain.states)
  return chain.states.findLast((s) => stored.has(s.fingerprint)) ?? chain.states[0]
}
