import type { Queryable } from '@exponetdb/control-store'
import type { JsonObject, JsonValue } from '@exponetdb/kernel'
import { type CanonicalEntry, entryId, type Snapshot } from '@exponetdb/postgres'
import type { TargetRecord } from '@exponetdb/registry'
import { loadDocument } from './documents.ts'
import { DocumentCorrupt } from './errors.ts'
import { sameKind, sameValue } from './expected-schema.ts'
import { clip } from './findings.ts'

/**
 * Where a deviation comes from ([drift-detection.md §7](../../../exponetdb-docs/03-database-model/drift-detection.md)):
 * the stored snapshots of the target tell between which two of them an object
 * left the state that is expected of it, and the operations of that time
 * whether ExponetDB did it.
 *
 * - `operation`: one operation of ExponetDB leads from the one schema to the
 *   other by the ledger, no other ran, a migration of it did not pass its
 *   verification, and the object is still as it left it.
 * - `outside`: no operation that changes schemas ran in that time. When one ran
 *   since, `operationsSince` says so: the object may be that operation's by now.
 * - `unclear`: everything else. Neither of the two is ever a guess: a person
 *   removes what is said to be made outside.
 */
export interface ChangeOrigin {
  /** The last time a snapshot showed the object as expected; `null` when none that was read did. */
  readonly after: string | null
  /** The first time one showed that it was not. */
  readonly by: string
  readonly cause: 'operation' | 'outside' | 'unclear'
  readonly operationId: string | null
  /** With `outside`: an operation that changes schemas ran after the change began. */
  readonly operationsSince: boolean
}

/** An object that deviates, as a drift check found it. */
export interface Deviation {
  readonly dedupKey: string
  readonly code: 'object_added' | 'object_removed' | 'object_changed'
  readonly entry: Pick<CanonicalEntry, 'class' | 'key'>
  readonly expected: Pick<CanonicalEntry, 'attributes'> | null
  /** As it is now; `null` when it is gone. */
  readonly actual: Pick<CanonicalEntry, 'hash'> | null
  readonly attributes: readonly string[]
}

/** The most stored schemas one check reads to date its new deviations. */
const MAX_SCHEMAS = 5
/** The most snapshots looked through; most show the schema of the one before. */
const MAX_SNAPSHOTS = 2000
/**
 * A snapshot is stored some time after its read (documents are loaded and locks awaited in
 * between), so what is known to have been seen is this much older than its row.
 */
const STORED_LATER = '2 minutes'

interface Seen {
  readonly fingerprint: string
  readonly earliest: string
  /** When it was certainly still there: before the read of its last snapshot. */
  readonly latest: string
  /** When its last snapshot was stored. */
  readonly stored: string
}

/** Whether an object was as expected in what deviates now. */
function asExpected(d: Deviation, was: CanonicalEntry | undefined): boolean {
  if (d.code === 'object_added') return was === undefined
  if (d.code === 'object_removed') return was !== undefined
  return (
    was !== undefined &&
    d.attributes.every((a) => sameValue(was.attributes[a], d.expected?.attributes[a]))
  )
}

/**
 * Dates deviations, newest schema first. `live` is the check's own snapshot, which is not stored
 * yet; `startedAt` is the Control Store's time from before its read, so that no snapshot taken since counts as older.
 */
export async function originsOf(
  q: Queryable,
  target: Pick<TargetRecord, 'targetId' | 'generation'>,
  live: Pick<Snapshot, 'fingerprint' | 'document'>,
  startedAt: string,
  deviations: readonly Deviation[],
): Promise<ReadonlyMap<string, ChangeOrigin>> {
  const out = new Map<string, Began>()
  if (deviations.length === 0) return new Map()
  const { now, seen } = await schemasSeen(q, target, startedAt)
  let pending = deviations
  let by = now
  let shows = live.fingerprint
  /** The objects of `shows`; `undefined` stands for the live schema. */
  let showsEntries: ReadonlyMap<string, CanonicalEntry> | undefined
  let read = 0
  for (const schema of seen) {
    if (pending.length === 0) break
    if (schema.fingerprint !== shows) {
      if (read === MAX_SCHEMAS) break
      read++
      const document = await loadDocument(q, schema.fingerprint).catch((error: unknown) => {
        if (error instanceof DocumentCorrupt) return undefined
        throw error
      })
      // Another scope or version, or not readable: it says nothing about any object.
      if (document === undefined || !sameKind(document, live.document)) continue
      const was = new Map(document.entries.map((e) => [entryId(e), e]))
      const found = pending.filter((d) => asExpected(d, was.get(entryId(d.entry))))
      if (found.length > 0) {
        const cause = await causeOf(q, target, schema, { fingerprint: shows, at: by })
        for (const d of found) {
          // Changed again since the operation: what it is now is not that operation's.
          const asLeft =
            showsEntries === undefined ||
            showsEntries.get(entryId(d.entry))?.hash === d.actual?.hash
          const certain = cause.cause !== 'operation' || asLeft
          out.set(d.dedupKey, { after: schema.latest, by, ...(certain ? cause : UNCLEAR) })
        }
        pending = pending.filter((d) => !out.has(d.dedupKey))
      }
      shows = schema.fingerprint
      showsEntries = was
    }
    by = schema.earliest
  }
  for (const d of pending) {
    out.set(d.dedupKey, { after: null, by, ...UNCLEAR })
  }
  return withOperationsSince(q, target, out)
}

/** Where a change began, before what came after it is looked at. */
type Began = Omit<ChangeOrigin, 'operationsSince'>

const UNCLEAR = { cause: 'unclear', operationId: null } as const

/** The Control Store's time, which its snapshots and events carry too. */
export async function storeTime(q: Queryable): Promise<string> {
  const { rows } = await q.query(
    'observation.origin.time',
    `SELECT ${ts('clock_timestamp()')} AS now`,
  )
  const now = rows[0]?.text('now')
  if (now === undefined) throw new Error('the Control Store returned no time')
  return now
}

const ts = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

/** The schemas the stored snapshots of a target show, newest first, each with when it was seen. */
async function schemasSeen(
  q: Queryable,
  target: Pick<TargetRecord, 'targetId' | 'generation'>,
  startedAt: string,
): Promise<{ readonly now: string; readonly seen: readonly Seen[] }> {
  const { rows } = await q.query(
    'observation.origin.schemas',
    `SELECT ${ts('clock_timestamp()')} AS now, g.fingerprint, ${ts('min(g.taken_at)')} AS earliest,
            ${ts(`max(g.taken_at - g.duration_ms * interval '1 millisecond' - interval '${STORED_LATER}')`)} AS latest,
            ${ts('max(g.taken_at)')} AS stored
       FROM (SELECT s.*, count(*) FILTER (WHERE s.changed) OVER (ORDER BY s.n) AS run
               FROM (SELECT x.*, row_number() OVER w AS n,
                            x.fingerprint IS DISTINCT FROM lag(x.fingerprint) OVER w AS changed
                       FROM (SELECT taken_at, snapshot_id, duration_ms, fingerprint
                               FROM observation.schema_snapshots
                              WHERE target_id = $1 AND generation = $2 AND complete
                                AND taken_at <= $4::timestamptz
                              ORDER BY taken_at DESC, snapshot_id DESC LIMIT $3) x
                     WINDOW w AS (ORDER BY x.taken_at DESC, x.snapshot_id DESC)) s) g
      GROUP BY g.run, g.fingerprint ORDER BY g.run`,
    [target.targetId, target.generation, MAX_SNAPSHOTS, startedAt],
  )
  return {
    now: rows[0]?.text('now') ?? new Date().toISOString(),
    seen: rows.map((r) => ({
      fingerprint: r.text('fingerprint'),
      earliest: r.text('earliest'),
      latest: r.text('latest'),
      stored: r.text('stored'),
    })),
  }
}

/** A migration of ExponetDB that is applied and never passed a verification (alias `l`). */
const UNVERIFIED = `l.reverted_at IS NULL AND NOT EXISTS (
  SELECT FROM migrations.verification_mirror v
   WHERE v.target_id = l.target_id AND v.migration_id = l.migration_id
     AND v.generation = l.generation AND v.status = 'passed'
     -- Not one from before a rollback, when it was applied again.
     AND v.mirrored_at >= COALESCE((SELECT min(e.at) FROM operations.operation_events e
           WHERE e.operation_id = l.operation_id AND e.to_state = 'running'), '-infinity'))`

/**
 * The operations that can have changed the schema of target `$1`, with their time. An operation
 * writes no event while it works, so one that has not ended runs until now. A replay of an import
 * works on a scratch target that its plan does not name as its own, and extensions are applied by
 * a node to a cluster: of these two kinds any counts.
 */
const SCHEMA_OPERATIONS = `
  SELECT o.operation_id, t.started, t.worked, t.done, t.ended
    FROM operations.plans p
    JOIN operations.operations o ON o.plan_id = p.plan_id
    JOIN LATERAL (
      SELECT min(e.at) FILTER (WHERE e.to_state = 'running') AS started,
             min(e.at) FILTER (WHERE e.from_state = 'running') AS worked, max(e.at) AS ended,
             o.state IN ('succeeded', 'verification_failed', 'failed', 'canceled') AS done
        FROM operations.operation_events e WHERE e.operation_id = o.operation_id) t ON true
   WHERE t.started IS NOT NULL
     AND (p.target_id = $1 AND o.kind IN ('migration.apply', 'migration.resume', 'migration.rollback', 'migration.give_up')
          OR o.kind IN ('migration.import.replay', 'postgres.extensions.apply'))`

/** Says of each change made outside whether an operation ran after it began. */
async function withOperationsSince(
  q: Queryable,
  target: Pick<TargetRecord, 'targetId'>,
  origins: ReadonlyMap<string, Began>,
): Promise<ReadonlyMap<string, ChangeOrigin>> {
  const outside = [...origins.values()].some((o) => o.cause === 'outside')
  const { rows } = outside
    ? await q.query(
        'observation.origin.last_operation',
        `SELECT ${ts('max(CASE WHEN o.done THEN o.ended ELSE clock_timestamp() END)')} AS last
           FROM (${SCHEMA_OPERATIONS}) o`,
        [target.targetId],
      )
    : { rows: [] }
  const last = rows[0]?.textOrNull('last') ?? null
  return new Map(
    [...origins].map(([key, o]) => [
      key,
      {
        ...o,
        // Both are times of the Control Store in one format, so they compare as text.
        operationsSince:
          o.cause === 'outside' && last !== null && (o.after === null || last >= o.after),
      },
    ]),
  )
}

/** Who led from one schema to the next one seen. */
async function causeOf(
  q: Queryable,
  target: Pick<TargetRecord, 'targetId' | 'generation'>,
  from: Seen,
  to: { readonly fingerprint: string; readonly at: string },
): Promise<Pick<ChangeOrigin, 'cause' | 'operationId'>> {
  const { rows } = await q.query(
    'observation.origin.operations',
    // One that had done its work before the first schema was stored last did not lead away from it
    // for good. A later attempt to verify it again adds events, so the first end counts.
    `SELECT o.operation_id,
            COALESCE(o.done AND o.worked >= $7::timestamptz AND m.before = $5 AND m.after = $6 AND m.unverified, false) AS explains
       FROM (${SCHEMA_OPERATIONS}) o
       LEFT JOIN LATERAL (
         SELECT (array_agg(l.fingerprint_before ORDER BY l.applied_seq))[1] AS before,
                (array_agg(l.fingerprint_after ORDER BY l.applied_seq DESC))[1] AS after,
                bool_or(${UNVERIFIED}) AS unverified
           FROM migrations.ledger_mirror l
          WHERE l.target_id = $1 AND l.generation = $2 AND l.operation_id = o.operation_id
            AND l.origin = 'exponetdb') m ON true
      WHERE o.started <= $4::timestamptz
        AND (NOT o.done OR o.ended >= $3::timestamptz)
        -- Not the one that left the first schema, nor the one that started from the second.
        AND NOT (o.done AND (m.after IS NOT DISTINCT FROM $5 OR m.before IS NOT DISTINCT FROM $6))
      ORDER BY o.operation_id LIMIT 2`,
    [
      target.targetId,
      target.generation,
      from.latest,
      to.at,
      from.fingerprint,
      to.fingerprint,
      from.stored,
    ],
  )
  if (rows.length === 0) return { cause: 'outside', operationId: null }
  const only = rows.length === 1 ? rows[0] : undefined
  return only?.bool('explains') === true
    ? { cause: 'operation', operationId: only.text('operation_id') }
    : { cause: 'unclear', operationId: null }
}

/**
 * The origins open findings keep, by their key: a deviation began when it began, whatever happened
 * to the object since. One is dated anew when something else deviates now, or when it names an
 * operation and the object is not as that one left it any more. As long as nobody looked, an
 * operation may have run since.
 */
export function keptOrigins(
  open: ReadonlyMap<string, JsonObject>,
  deviations: readonly Deviation[],
): ReadonlyMap<string, ChangeOrigin> {
  const kept = new Map<string, ChangeOrigin>()
  for (const d of deviations) {
    const details = open.get(d.dedupKey)
    const origin = details === undefined ? undefined : originOf(details)
    if (details === undefined || origin === undefined) continue
    if (!sameValue(details['attributes'], keptAttributes(d.attributes))) continue
    if (origin.cause === 'operation' && details['actualHash'] !== (d.actual?.hash ?? null)) continue
    kept.set(d.dedupKey, { ...origin, operationsSince: origin.cause === 'outside' })
  }
  return kept
}

/** The kept origins that still hold: an operation they name has an unverified migration. */
export async function confirmOrigins(
  q: Queryable,
  target: Pick<TargetRecord, 'targetId' | 'generation'>,
  kept: ReadonlyMap<string, ChangeOrigin>,
): Promise<ReadonlyMap<string, ChangeOrigin>> {
  const named = new Set([...kept.values()].flatMap((o) => o.operationId ?? []))
  if (named.size === 0) return withOperationsSince(q, target, kept)
  const { rows } = await q.query(
    'observation.origin.unverified',
    `SELECT DISTINCT l.operation_id FROM migrations.ledger_mirror l
      WHERE l.target_id = $1 AND l.generation = $2 AND l.operation_id = ANY ($3::text[]) AND ${UNVERIFIED}`,
    [target.targetId, target.generation, [...named]],
  )
  const unverified = new Set(rows.map((r) => r.text('operation_id')))
  const holds = [...kept].filter(([, o]) => o.operationId === null || unverified.has(o.operationId))
  return withOperationsSince(q, target, new Map(holds))
}

/** The names of deviating attributes as a finding keeps them. */
export function keptAttributes(attributes: readonly string[]): string[] {
  return attributes.slice(0, 64).map((a) => clip(a, 64))
}

/** The origin as a finding keeps it, so that a later check does not look again. */
export function originDetails(origin: ChangeOrigin): JsonObject {
  return {
    after: origin.after,
    by: origin.by,
    cause: origin.cause,
    operationId: origin.operationId,
    operationsSince: origin.operationsSince,
  }
}

function originOf(details: JsonObject): Began | undefined {
  const o = details['origin'] as JsonValue | undefined
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return undefined
  const { after, by, cause, operationId } = o as JsonObject
  if (cause !== 'operation' && cause !== 'outside' && cause !== 'unclear') return undefined
  if (typeof by !== 'string') return undefined
  return {
    after: typeof after === 'string' ? after : null,
    by,
    cause,
    operationId: typeof operationId === 'string' ? operationId : null,
  }
}

/** A time to the minute, rounded away from the change. */
function minute(iso: string, up: boolean): string {
  const at = Date.parse(iso) / 60_000
  const text = new Date((up ? Math.ceil(at) : Math.floor(at)) * 60_000).toISOString()
  return `${text.slice(0, 10)} ${text.slice(11, 16)}`
}

/** What a finding says about where it comes from and what can be done, in one or two sentences. */
export function originText(
  code: 'object_added' | 'object_removed' | 'object_changed',
  origin: ChangeOrigin,
): string {
  const when =
    origin.after === null
      ? `before ${minute(origin.by, true)} UTC`
      : `between ${minute(origin.after, false)} and ${minute(origin.by, true)} UTC`
  switch (origin.cause) {
    case 'operation':
      return `Left by the ExponetDB operation ${origin.operationId}, ${when}, and not verified. Verify its migration again, roll it back, or accept it.`
    case 'outside': {
      if (origin.operationsSince) {
        return `Began outside ExponetDB, ${when}. ExponetDB operations ran since and may have changed it too: compare it with their migrations before you accept or undo it.`
      }
      const back = {
        object_added: 'remove it',
        object_removed: 'create it again as it was',
        object_changed: 'change it back',
      }[code]
      return `Made outside ExponetDB, ${when}. Look at what it is now, then accept it or ${back}.`
    }
    case 'unclear':
      return origin.after === null
        ? `Made ${when}; no stored schema was found that shows it as expected.`
        : `Made ${when}, while an ExponetDB operation may have run; or changed again after one: the stored schemas do not show who did it.`
  }
}
