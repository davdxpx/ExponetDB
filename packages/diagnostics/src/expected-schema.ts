import type { Queryable } from '@exponetdb/control-store'
import { canonicalize, type JsonValue } from '@exponetdb/kernel'
import {
  type CanonicalDocument,
  type CanonicalEntry,
  compareEntries,
  entryId,
  makeEntry,
} from '@exponetdb/postgres'
import type { TargetRecord } from '@exponetdb/registry'
import { loadDocument } from './documents.ts'
import {
  type ObjectRef,
  unknownPartitions,
  withoutPartitions,
  withPartitions,
} from './partitions.ts'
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
 * - is a migration of ExponetDB that passed its verification (a later failure
 *   is about the schema of that day, not about the one the migration left),
 * - was not changed around while it stood still, if it was interrupted and
 *   resumed (its row names the schema from before the interruption as its
 *   start; see {@link AppliedMigration.unproven}), and
 * - started exactly where the one before it ended (the first: at the baseline).
 *
 * It stops at the first one that does not. A change made outside between two
 * operations breaks the chain, so it is not adopted; one that another session
 * commits while a transactional migration runs ends that migration. What the
 * ledger cannot tell apart is such a change during a non-transactional one: the
 * schema it left then contains it. Migrations that were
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
  /** Runs of verified migrations after the chain broke, in order ({@link expectedDocument}). */
  readonly behind: readonly Run[]
  /** The migrations the ledger mirror holds that are not rolled back, whatever their verification. */
  readonly applied: readonly ExpectedState['operationId'][]
  /**
   * An interrupted migration without proof ({@link AppliedMigration.unproven}) lies after the
   * baseline and after the reviewed schema of a legacy import: only a person may accept what
   * came with it.
   */
  readonly unproven: boolean
  /** The same of one whose verification passed: what it left is expected, but nobody knows what that is. */
  readonly unknown: boolean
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
   * schema the resume plan started from. When several resumes ran, this must hold for each of them;
   * what a person stated about one that got stuck proves nothing ({@link provenResumes}).
   */
  readonly unproven: boolean
  /** `passed` once a verification passed, else the status of the latest; `null` when it had none. */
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

/**
 * Whether an unproven interrupted migration lies after the baseline and after the last import;
 * `verified`: one whose verification passed.
 */
export function hasUnproven(
  baseline: ExpectedState,
  applied: readonly AppliedMigration[],
  verified = false,
): boolean {
  const later = afterBaseline(baseline, applied)
  const reviewed = later.findLastIndex((m) => m.origin === 'baseline')
  return later
    .slice(reviewed + 1)
    .some((m) => m.unproven && !m.reverted && (!verified || m.verification === 'passed'))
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
 * expected. Of one that was changed outside before the run, only the attributes
 * that were still as expected move on; the others keep their expected value, so
 * the object stays a deviation, whatever the run did to it. When the run changed
 * something that was not as expected, nobody can say what it would have left
 * without the change made outside: the object is a conflict.
 *
 * Objects are known by name only. One that was changed outside is `moved` when
 * the run changed or removed it and left another of its class that is not as
 * expected: the run may have renamed the one to the other, which then has the
 * change made outside, and nothing shows it. That is asked of no names, places
 * or values: each of them has a rename that gets around it. One that is `gone`
 * without that is settled, whatever was changed before. Objects the run created
 * or granted something on while default privileges were not as expected are
 * `moved` too: their grants may come from there.
 */
export function carryForward(
  expected: CanonicalDocument,
  before: CanonicalDocument,
  after: CanonicalDocument,
  /** The {@link entryId}s of earlier conflicts: what is expected of these objects is not known. */
  open: ReadonlySet<string> = new Set(),
): {
  readonly document: CanonicalDocument
  readonly conflicts: readonly ObjectRef[]
  readonly moved: readonly ObjectRef[]
  /** The {@link entryId}s of the objects the run removed for good. */
  readonly gone: ReadonlySet<string>
} {
  const conflicts: ObjectRef[] = []
  const moved: ObjectRef[] = []
  const gone = new Set<string>()
  const entries = new Map(expected.entries.map((e) => [entryId(e), e]))
  const was = new Map(before.entries.map((e) => [entryId(e), e]))
  const is = new Map(after.entries.map((e) => [entryId(e), e]))
  // What the run left new or changed, and not as expected.
  const touched = after.entries.filter(
    (e) => was.get(entryId(e))?.hash !== e.hash && entries.get(entryId(e))?.hash !== e.hash,
  )
  const privileges = [...entries.values(), ...before.entries].filter(
    (e) =>
      e.class === 'default_privileges' &&
      entries.get(entryId(e))?.hash !== was.get(entryId(e))?.hash,
  )
  for (const id of new Set([...was.keys(), ...is.keys()])) {
    const [wanted, from, to] = [entries.get(id), was.get(id), is.get(id)]
    if (from?.hash === to?.hash) continue
    const elsewhere =
      from !== undefined &&
      (wanted?.hash !== from.hash || open.has(id)) &&
      (touched.some((other) => other.class === from.class && entryId(other) !== id) ||
        // Or it took the name of one that looked just like it does since it was changed: what the
        // migrations had made of it is gone, and the name shows no difference.
        (to === undefined &&
          (wanted !== undefined || open.has(id)) &&
          after.entries.some(
            (other) => other.class === from.class && sameValue(other.attributes, from.attributes),
          )))
    if (elsewhere) moved.push(from)
    if (
      to !== undefined &&
      !sameValue(from?.attributes['acl'], to.attributes['acl']) &&
      (from === undefined || sameValue(wanted?.attributes['acl'], from.attributes['acl'])) &&
      privileges.some((p) => p.key[1] === '' || p.key[1] === to.key[0])
    ) {
      moved.push(to)
    }
    if (from !== undefined && to === undefined) {
      if (!elsewhere) gone.add(id)
      entries.delete(id)
    } else if (wanted?.hash === from?.hash) {
      if (to !== undefined) entries.set(id, to)
    } else if (wanted?.hash === to?.hash) {
      // The run brought it back to what is expected.
    } else if (wanted !== undefined && from !== undefined && to !== undefined) {
      const { entry, conflict } = carryAttributes(wanted, from, to)
      entries.set(id, entry)
      if (conflict) conflicts.push(entry)
    } else {
      const one = from ?? to
      if (one !== undefined) conflicts.push(one)
    }
  }
  return {
    document: { header: expected.header, entries: [...entries.values()].sort(compareEntries) },
    conflicts,
    moved,
    gone,
  }
}

function carryAttributes(
  wanted: CanonicalEntry,
  from: CanonicalEntry,
  to: CanonicalEntry,
): { readonly entry: CanonicalEntry; readonly conflict: boolean } {
  let conflict = false
  const attributes: Record<string, JsonValue> = { ...wanted.attributes }
  for (const name of new Set([...Object.keys(from.attributes), ...Object.keys(to.attributes)])) {
    const old = from.attributes[name]
    const value = to.attributes[name]
    if (sameValue(old, value) || sameValue(wanted.attributes[name], value)) continue
    if (!sameValue(wanted.attributes[name], old)) {
      conflict = true
      continue
    }
    if (value === undefined) delete attributes[name]
    else attributes[name] = value
  }
  return {
    entry: makeEntry(wanted.class, wanted.key, attributes, wanted.documentation),
    conflict,
  }
}

export function sameValue(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  const [x, y] = [canonicalize(a), canonicalize(b)]
  return x.ok && y.ok && x.value === y.value
}

/**
 * `refs` with the table of an index only when the run left that table where it
 * was; of a table that the run removed or renamed, nobody can say what became
 * of the index.
 */
function placed(refs: readonly ObjectRef[], after: CanonicalDocument): readonly ObjectRef[] {
  if (refs.length === 0) return refs
  const tables = new Set(
    after.entries.filter((e) => e.class === 'table').map((e) => JSON.stringify(e.key)),
  )
  return refs.map(({ class: kind, key, attributes }) =>
    kind === 'index' &&
    attributes !== undefined &&
    tables.has(JSON.stringify(attributes['table'] ?? null))
      ? { class: kind, key, attributes }
      : { class: kind, key },
  )
}

/** The most runs one check carries the expected schema over; each needs two documents. */
export const MAX_RUNS = 20

export interface ExpectedDocument {
  readonly document: CanonicalDocument
  /** The state of the chain the document starts from. */
  readonly fingerprint: string
  /**
   * The document is the whole expected schema. false: an earlier state stands in for the end of
   * the chain, a run behind a gap could not be carried over completely, or an interrupted
   * migration is verified without proof ({@link AppliedMigration.unproven}). A comparison can then
   * name deviations, but neither show that there are none nor that an earlier one has ended.
   */
  readonly whole: boolean
  /** The objects of which that is so, although the rest is known. */
  readonly conflicts: readonly ObjectRef[]
}

/**
 * The expected schema of a chain as a document, carried forward past its gaps,
 * so that a change made outside is reported as itself and not together with
 * everything ExponetDB migrated after it. Of each run the oldest and the newest
 * state with a stored document are compared; what lies outside them, a run in
 * another scope or version, and runs beyond {@link MAX_RUNS} stay unexplained.
 */
export async function expectedDocument(
  q: Queryable,
  chain: ExpectedChain,
  /** The live snapshot, whose document may not be stored yet. */
  live: { readonly fingerprint: string; readonly document: CanonicalDocument },
): Promise<ExpectedDocument> {
  const stored = await storedOf(q, [...chain.states, ...chain.behind.flat()])
  stored.add(live.fingerprint)
  const load = async (fingerprint: string) =>
    fingerprint === live.fingerprint ? live.document : await loadDocument(q, fingerprint)
  const start = chain.states.findLast((s) => stored.has(s.fingerprint)) ?? chain.states[0]
  let document = await load(start.fingerprint)
  let whole =
    start.fingerprint === expectedState(chain).fingerprint &&
    chain.behind.length <= MAX_RUNS &&
    !chain.unknown
  let conflicts: readonly ObjectRef[] = []
  const moved: ObjectRef[] = []
  for (const run of chain.behind.slice(0, MAX_RUNS)) {
    const known = run.filter((s) => stored.has(s.fingerprint))
    const from = known[0]
    const to = known[known.length - 1]
    if (from !== run[0] || to !== run[run.length - 1]) whole = false
    if (from === undefined || to === undefined || from.fingerprint === to.fingerprint) continue
    const before = await load(from.fingerprint)
    const after = await load(to.fingerprint)
    if (!sameKind(before, document) || !sameKind(after, document)) {
      whole = false
      continue
    }
    // A partition an application added before the run is no deviation (`partitions.ts`): what the
    // run did to it is carried like what it did to the partition's siblings.
    const adopted = withPartitions(document, before, [...conflicts, ...moved])
    const carried = carryForward(adopted.document, before, after, new Set(conflicts.map(entryId)))
    moved.push(...placed(carried.moved, after))
    conflicts = [
      ...conflicts.filter((c) => !carried.gone.has(entryId(c))),
      ...placed(carried.conflicts, after),
    ]
    document = withoutPartitions(carried.document, [
      ...adopted.partitions,
      ...unknownPartitions(adopted.document, before),
    ])
  }
  return { document, fingerprint: start.fingerprint, whole, conflicts: [...conflicts, ...moved] }
}

/**
 * The chain as a snapshot saw it that was taken between two reads of the chain:
 * unchanged, or up to the state a migration that finished meanwhile left. When
 * the chain moved and the snapshot shows none of its new states, nobody can say
 * which migrations it contains: `undefined`.
 */
export function chainSeen(
  before: ExpectedChain,
  after: ExpectedChain,
  fingerprint: string,
): ExpectedChain | undefined {
  const name = (s: ExpectedState) => `${s.operationId} ${s.fingerprint}`
  const known = [before.states, ...before.behind].map((run) => run.map(name))
  const runs = [after.states, ...after.behind]
  if (JSON.stringify(known) === JSON.stringify(runs.map((run) => run.map(name)))) {
    // A resumed migration without proof finished or was rolled back: the snapshot may contain it.
    return before.unknown ? before : after
  }
  // Only a verification was corrected: no migration was applied or rolled back.
  if (
    after.applied.join() === before.applied.join() &&
    after.baseline.baselineId === before.baseline.baselineId
  ) {
    return after
  }
  const old = new Set(known.flat())
  for (let r = runs.length - 1; r >= 0; r--) {
    const run = runs[r] ?? after.states
    const at = run.findLastIndex((s) => s.fingerprint === fingerprint && !old.has(name(s)))
    if (at < 0) continue
    const cut: Run = [run[0], ...run.slice(1, at + 1)]
    return r === 0
      ? { ...after, states: cut, behind: [] }
      : { ...after, behind: [...after.behind.slice(0, r - 1), cut] }
  }
  // Taken before the migration changed anything.
  if (before.behind.length === 0 && expectedState(before).fingerprint === fingerprint) return before
  return undefined
}

/** Taken with the same canonicalizer, PostgreSQL major and managed scope. */
export const sameKind = (a: CanonicalDocument, b: CanonicalDocument) =>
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

/**
 * The resumes during which nothing else changed the target: each started from
 * exactly the schema its predecessor left (the snapshot taken then), is the
 * only resume that ran on from there, and the same holds for the predecessor
 * when that was a resume too. A resume that did nothing, as the engine itself
 * found, is passed over; what a person stated about a released one is not
 * believed (`lastAttemptOf` of the migrations engine has the same rule).
 */
async function provenResumes(
  q: Queryable,
  target: Pick<TargetRecord, 'targetId' | 'generation'>,
  operationIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (operationIds.length === 0) return new Set()
  const { rows } = await q.query(
    'observation.expected.resume_chain',
    `WITH RECURSIVE resumes AS MATERIALIZED (
       SELECT o.operation_id, c.content -> 'resume' ->> 'originalOperationId' AS continued,
              c.content -> 'expectedState' ->> 'schemaFingerprint' AS found
         FROM operations.operations o
         JOIN operations.plans p ON p.plan_id = o.plan_id AND p.target_id = $1
         JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
        CROSS JOIN LATERAL (SELECT ${CONTENT('b')} AS content OFFSET 0) c
        WHERE o.kind = 'migration.resume'
          AND EXISTS (SELECT FROM operations.operation_events e
                       WHERE e.operation_id = o.operation_id AND e.to_state = 'running')
          AND NOT (o.state = 'failed' AND o.apply_outcome IN ('not_started', 'not_applied')
                   AND NOT EXISTS (SELECT FROM operations.operation_events n
                                    WHERE n.operation_id = o.operation_id
                                      AND n.to_state IN ('needs_attention', 'needs_reconciliation')))
          AND NOT EXISTS (SELECT FROM migrations.operation_migrations m
                           WHERE m.operation_id = o.operation_id AND m.gate @> '{"ran": "nothing"}')
     ), chain AS (
       SELECT operation_id AS root, r.* FROM resumes r WHERE operation_id = ANY ($3::text[])
       UNION
       SELECT c.root, r.* FROM chain c JOIN resumes r ON r.operation_id = c.continued
     )
     SELECT c.root FROM chain c
      GROUP BY c.root
     HAVING bool_and(
              EXISTS (SELECT FROM observation.schema_snapshots x
                       WHERE x.target_id = $1 AND x.generation = $2
                         AND x.purpose = 'migration' AND x.complete
                         AND x.operation_id = c.continued AND x.fingerprint = c.found)
              AND NOT EXISTS (SELECT FROM resumes r
                               WHERE r.continued = c.continued AND r.operation_id <> c.operation_id))`,
    [target.targetId, target.generation, operationIds],
  )
  return new Set(rows.map((r) => r.text('root')))
}

/**
 * Whether the schema `found` is what operation `lastAttempt`, the last that ran for a migration
 * that stopped part-way, left there, and nothing else changed the target since the migration
 * began: the snapshot taken at the stop, and for a resume the proof of {@link provenResumes}.
 */
export async function provenStop(
  q: Queryable,
  target: Pick<TargetRecord, 'targetId' | 'generation'>,
  lastAttempt: string,
  found: string,
): Promise<boolean> {
  const { rows } = await q.query(
    'observation.expected.stop',
    `SELECT o.kind FROM operations.operations o
       JOIN operations.plans p ON p.plan_id = o.plan_id AND p.target_id = $1
      WHERE o.operation_id = $3 AND o.kind IN ('migration.apply', 'migration.resume')
        AND EXISTS (SELECT FROM observation.schema_snapshots x
                     WHERE x.target_id = $1 AND x.generation = $2 AND x.purpose = 'migration'
                       AND x.complete AND x.operation_id = $3 AND x.fingerprint = $4)`,
    [target.targetId, target.generation, lastAttempt, found],
  )
  const kind = rows[0]?.text('kind')
  if (kind === undefined) return false
  return (
    kind === 'migration.apply' || (await provenResumes(q, target, [lastAttempt])).has(lastAttempt)
  )
}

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
            o.kind = 'migration.resume' AS resumed, v.status AS verification,
            COALESCE(s.started_at > b.established_at, false) AS started_after_baseline
       FROM migrations.ledger_mirror m
       JOIN observation.schema_baselines b ON b.baseline_id = $3
       LEFT JOIN operations.operations o ON o.operation_id = m.operation_id
       LEFT JOIN LATERAL (
         SELECT min(e.at) AS started_at FROM operations.operation_events e
          WHERE e.operation_id = m.operation_id AND e.to_state = 'running') s ON true
       LEFT JOIN LATERAL (
         SELECT x.status FROM migrations.verification_mirror x
          WHERE x.target_id = m.target_id AND x.migration_id = m.migration_id
            AND x.generation = m.generation
            -- Not one from before a rollback, when it was applied again.
            AND x.mirrored_at >= COALESCE(s.started_at, '-infinity')
          ORDER BY (x.status = 'passed') DESC, x.finished_at DESC, x.verification_id DESC LIMIT 1) v ON m.origin = 'exponetdb'
      WHERE m.target_id = $1 AND m.generation = $2
      ORDER BY m.applied_seq`,
    [target.targetId, target.generation, baseline.baselineId],
  )
  const proven = await provenResumes(
    q,
    target,
    rows.filter((r) => r.boolOrNull('resumed') === true).map((r) => r.text('operation_id')),
  )
  const applied = rows.map((r) => ({
    origin: r.text('origin'),
    operationId: r.text('operation_id'),
    fingerprintBefore: r.textOrNull('fingerprint_before'),
    fingerprintAfter: r.textOrNull('fingerprint_after'),
    reverted: r.bool('reverted'),
    unproven: r.boolOrNull('resumed') === true && !proven.has(r.text('operation_id')),
    verification: r.textOrNull('verification'),
    startedAfterBaseline: r.bool('started_after_baseline'),
  }))
  const from = { fingerprint: baseline.fingerprint, operationId: baseline.operationId }
  return {
    baseline,
    states: followMigrations(from, applied),
    behind: runsBehindGaps(from, applied),
    applied: applied.filter((m) => !m.reverted).map((m) => m.operationId),
    unproven: hasUnproven(from, applied),
    unknown: hasUnproven(from, applied, true),
  }
}

/** The state the chain ends at: the expected schema. */
export function expectedState(chain: ExpectedChain): ExpectedState {
  return chain.states[chain.states.length - 1] ?? chain.states[0]
}
