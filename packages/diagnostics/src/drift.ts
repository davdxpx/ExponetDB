import type { DriftCheck, DriftCheckSummary, DriftFinding } from '@exponetdb/contracts'
import {
  ControlStoreError,
  EXDB_LOCK_NAMESPACE,
  lockKey2,
  type Queryable,
  type Row,
  type Tx,
} from '@exponetdb/control-store'
import {
  canonicalize,
  type IdentityId,
  type JsonObject,
  type JsonValue,
  newId,
} from '@exponetdb/kernel'
import { sha256Hex } from '@exponetdb/kernel/hash'
import {
  type CanonicalEntry,
  criticalDrift,
  type DocumentDiff,
  diffDocuments,
  type EntryChange,
  entryId,
  type ManagedScope,
  type Snapshot,
  securityRelevant,
} from '@exponetdb/postgres'
import { brand, type Page, type PageRequest, type TargetRecord } from '@exponetdb/registry'
import { loadDocument } from './documents.ts'
import { DiagnosticsError, DocumentCorrupt, failureCodeOf } from './errors.ts'
import {
  chainSeen,
  type ExpectedChain,
  type ExpectedDocument,
  expectedChain,
  expectedDocument,
  expectedState,
} from './expected-schema.ts'
import {
  clip,
  type FindingRecord,
  openFindings,
  recordFinding,
  resolveFinding,
  type Severity,
} from './findings.ts'
import { objectLabel } from './objects.ts'
import {
  type ChangeOrigin,
  confirmOrigins,
  keptAttributes,
  keptOrigins,
  originDetails,
  originsOf,
  originText,
  storeTime,
} from './origin.ts'
import { type NewPartition, namesTable, newPartitions, statisticsTable } from './partitions.ts'
import { observeSchema, persistSnapshot, type SnapshotDeps, scopeOfHeader } from './snapshots.ts'

/**
 * Drift kind C, expected ↔ actual ([drift-detection.md §1, §2, §4, §6](../../../exponetdb-docs/03-database-model/drift-detection.md),
 * order §137 to §142). The expected schema of a target is its latest
 * baseline, carried forward through ExponetDB's own verified migrations
 * (`expected-schema.ts`); never "whatever is there now".
 *
 * - The current snapshot is taken with the baseline's own managed scope, so
 *   the two fingerprints are comparable; schemas outside that scope are
 *   counted as `unmanaged`, never as matched. A project scope change takes
 *   effect for drift with the next baseline.
 * - A failed read records a `failed` check with its code; an incomplete
 *   snapshot records `incomplete`; baselines of another canonicalizer or
 *   PostgreSQL major record `not_comparable`. None of them changes a
 *   finding (an unreadable or partial view is never "clean").
 * - Each drifted object is one finding (deduplicated by kind, code and
 *   object): seen again it counts an occurrence; gone, it is resolved
 *   `cleared` (or `superseded` when the same object now drifts another
 *   way). Security-relevant drift (ACLs, owners, default privileges, row
 *   security, policies, SECURITY DEFINER, function configuration, event
 *   triggers; and an extension's members, a view's options, the body or
 *   argument defaults of a SECURITY DEFINER function: `criticalDrift`) is
 *   `critical`; other drift is a `warning`.
 * - At most {@link MAX_DRIFT_FINDINGS} new findings per check; the rest is
 *   one `drift_overflow` finding with the count, and nothing open is
 *   resolved because it was left out.
 * - Drift never changes the database. There is no automatic fix.
 */
export const MAX_DRIFT_FINDINGS = 500

export type DriftStatus =
  | 'clean'
  | 'drifted'
  | 'incomplete'
  | 'no_baseline'
  | 'not_comparable'
  | 'failed'

export type DriftCode = 'object_added' | 'object_removed' | 'object_changed'

export interface DriftItem {
  readonly code: DriftCode
  /** The object as it is now (added, changed) or as it was expected (removed). */
  readonly entry: CanonicalEntry
  readonly expected: CanonicalEntry | null
  readonly actual: CanonicalEntry | null
  /** Changed top-level attributes (`object_changed`). */
  readonly attributes: readonly string[]
  readonly securityRelevant: boolean
  readonly severity: Severity
  readonly dedupKey: string
}

/** The object part of a deduplication key (shared by every code of the same object). */
export function objectKey(entry: Pick<CanonicalEntry, 'class' | 'key'>): string {
  return `${entry.class}:${sha256Hex(entryId(entry))}`
}

export function dedupKeyOf(code: DriftCode, entry: Pick<CanonicalEntry, 'class' | 'key'>): string {
  return `C:${code}:${objectKey(entry)}`
}

/**
 * A new partition built like its siblings (`partitions.ts`): recorded as one `info`
 * finding so that it can be seen, counted as nothing drifted.
 */
export const PARTITION_ADDED = 'partition_added'

const partitionKey = (partition: NewPartition): string =>
  `C:${PARTITION_ADDED}:${objectKey(partition.table)}`

const OVERFLOW_KEY = 'C:drift_overflow'
/** The one finding of a check whose expected schema is not known completely. */
const UNKNOWN_KEY = 'C:expected_schema_unknown'

/** The drifted objects of a diff, security-relevant first, then in document order. */
export function driftItems(diff: DocumentDiff): DriftItem[] {
  const items: DriftItem[] = []
  const item = (
    code: DriftCode,
    entry: CanonicalEntry,
    expected: CanonicalEntry | null,
    actual: CanonicalEntry | null,
    attributes: readonly string[],
    which:
      | { readonly kind: 'added' | 'removed'; readonly entry: CanonicalEntry }
      | { readonly kind: 'changed'; readonly change: EntryChange },
  ): DriftItem => ({
    code,
    entry,
    expected,
    actual,
    attributes,
    securityRelevant: securityRelevant(which),
    severity: criticalDrift(which) ? 'critical' : 'warning',
    dedupKey: dedupKeyOf(code, entry),
  })
  for (const entry of diff.added) {
    items.push(item('object_added', entry, null, entry, [], { kind: 'added', entry }))
  }
  for (const entry of diff.removed) {
    items.push(item('object_removed', entry, entry, null, [], { kind: 'removed', entry }))
  }
  for (const change of diff.changed) {
    items.push(
      item('object_changed', change.after, change.before, change.after, change.attributes, {
        kind: 'changed',
        change,
      }),
    )
  }
  return items.sort(
    (a, b) =>
      Number(b.severity === 'critical') - Number(a.severity === 'critical') ||
      (a.dedupKey < b.dedupKey ? -1 : a.dedupKey > b.dedupKey ? 1 : 0),
  )
}

/** The items a check records under the cap, and what the cap left out. */
export interface CappedDriftItems {
  readonly recorded: readonly DriftItem[]
  /** Recorded items without an open finding. */
  readonly fresh: number
  readonly omitted: number
  /** An omitted item is critical: the overflow finding is critical too. */
  readonly omittedCritical: boolean
  /** An omitted item is security-relevant by the diff contract (overflow details). */
  readonly omittedSecurity: boolean
}

/**
 * New findings up to `max`; every item whose finding is already open is
 * recorded again. The overflow's severity follows the omitted items'
 * severity (`criticalDrift`), not only the diff contract's
 * `securityRelevant`.
 */
export function capDriftItems(
  items: readonly DriftItem[],
  open: ReadonlyMap<string, unknown>,
  max: number,
): CappedDriftItems {
  const recorded: DriftItem[] = []
  let omitted = 0
  let omittedCritical = false
  let omittedSecurity = false
  let fresh = 0
  for (const item of items) {
    if (open.has(item.dedupKey)) {
      recorded.push(item)
    } else if (fresh < max) {
      recorded.push(item)
      fresh++
    } else {
      omitted++
      omittedCritical ||= item.severity === 'critical'
      omittedSecurity ||= item.securityRelevant
    }
  }
  return { recorded, fresh, omitted, omittedCritical, omittedSecurity }
}

export interface DriftCheckRecord {
  readonly checkId: string
  readonly targetId: string
  readonly generation: number
  readonly requestedBy: string
  readonly status: DriftStatus
  readonly baselineFingerprint: string | null
  readonly currentFingerprint: string | null
  readonly snapshotId: string | null
  readonly drifted: number
  readonly matched: number
  readonly unmanaged: number
  readonly opened: number
  readonly updated: number
  readonly resolved: number
  readonly errorCode: string | null
  readonly startedAt: string
  readonly finishedAt: string
}

export interface DriftResult {
  readonly check: DriftCheckRecord
  /** The drifted objects with their findings (at most {@link MAX_DRIFT_FINDINGS}). */
  readonly items: readonly {
    readonly item: DriftItem
    readonly findingId: string
    readonly origin?: ChangeOrigin | undefined
  }[]
  /** New partitions that are no deviation, with their findings (at most {@link MAX_DRIFT_FINDINGS}). */
  readonly partitions: readonly {
    readonly partition: NewPartition
    readonly findingId: string
  }[]
  readonly truncated: boolean
}

export type DriftDeps = SnapshotDeps & {
  /** New findings per check (default {@link MAX_DRIFT_FINDINGS}; tests use a small cap). */
  readonly maxFindings?: number
}

const ts = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

const CHECK_COLUMNS = `d.check_id, d.target_id, d.generation, d.requested_by, d.status, d.baseline_fingerprint,
  d.current_fingerprint, d.snapshot_id, d.drifted, d.matched, d.unmanaged, d.opened, d.updated, d.resolved,
  d.error_code, ${ts('d.started_at')} AS started_at, ${ts('d.finished_at')} AS finished_at`

const STATUSES: readonly DriftStatus[] = [
  'clean',
  'drifted',
  'incomplete',
  'no_baseline',
  'not_comparable',
  'failed',
]

function checkFrom(row: Row): DriftCheckRecord {
  const status = row.text('status')
  return {
    checkId: row.text('check_id'),
    targetId: row.text('target_id'),
    generation: row.int('generation'),
    requestedBy: row.text('requested_by'),
    status: (STATUSES as readonly string[]).includes(status) ? (status as DriftStatus) : 'failed',
    baselineFingerprint: row.textOrNull('baseline_fingerprint'),
    currentFingerprint: row.textOrNull('current_fingerprint'),
    snapshotId: row.textOrNull('snapshot_id'),
    drifted: row.int('drifted'),
    matched: row.int('matched'),
    unmanaged: row.int('unmanaged'),
    opened: row.int('opened'),
    updated: row.int('updated'),
    resolved: row.int('resolved'),
    errorCode: row.textOrNull('error_code'),
    startedAt: row.text('started_at'),
    finishedAt: row.text('finished_at'),
  }
}

interface CheckValues {
  readonly status: DriftStatus
  readonly baselineFingerprint: string | null
  readonly currentFingerprint: string | null
  readonly snapshotId: string | null
  readonly drifted?: number
  readonly matched?: number
  readonly unmanaged?: number
  readonly opened?: number
  readonly updated?: number
  readonly resolved?: number
  readonly errorCode?: string | null
}

async function insertCheck(
  tx: Queryable,
  checkId: string,
  target: Pick<TargetRecord, 'targetId' | 'generation'>,
  requestedBy: string,
  startedAt: string,
  v: CheckValues,
): Promise<DriftCheckRecord> {
  const { rows } = await tx.query(
    'observation.drift.insert',
    `INSERT INTO observation.drift_checks AS d
       (check_id, target_id, generation, requested_by, status, baseline_fingerprint, current_fingerprint,
        snapshot_id, drifted, matched, unmanaged, opened, updated, resolved, error_code, started_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
             LEAST($16::timestamptz, clock_timestamp()))
     RETURNING ${CHECK_COLUMNS}`,
    [
      checkId,
      target.targetId,
      target.generation,
      requestedBy,
      v.status,
      v.baselineFingerprint,
      v.currentFingerprint,
      v.snapshotId,
      v.drifted ?? 0,
      v.matched ?? 0,
      v.unmanaged ?? 0,
      v.opened ?? 0,
      v.updated ?? 0,
      v.resolved ?? 0,
      v.errorCode ?? null,
      startedAt,
    ],
  )
  const row = rows[0]
  if (row === undefined) throw new Error('a drift check insert returns its row')
  return checkFrom(row)
}

function lockTarget(tx: Tx, targetId: string) {
  return tx.query('observation.drift.lock', 'SELECT pg_advisory_xact_lock($1::int, $2::int)', [
    EXDB_LOCK_NAMESPACE,
    lockKey2(`observation/drift/${targetId}`),
  ])
}

function findingDetails(
  item: DriftItem,
  origin: ChangeOrigin | undefined,
  baseline: string,
  current: string,
): JsonObject {
  return {
    driftKind: 'C',
    bucket: 'drifted',
    class: item.entry.class,
    key: item.entry.key.slice(0, 8).map((k) => clip(k, 256)),
    ...(item.entry.class === 'index' ? { table: item.entry.attributes['table'] ?? null } : {}),
    ...(item.entry.class === 'statistics'
      ? { table: clip(statisticsTable(item.entry) ?? '', 512) }
      : {}),
    object: objectLabel(item.entry),
    attributes: keptAttributes(item.attributes),
    securityRelevant: item.securityRelevant,
    expectedHash: item.expected?.hash ?? null,
    actualHash: item.actual?.hash ?? null,
    baselineFingerprint: baseline,
    currentFingerprint: current,
    ...(origin === undefined ? {} : { origin: originDetails(origin) }),
  }
}

function summaryOf(item: DriftItem, origin: ChangeOrigin | undefined): string {
  const what = whatOf(item)
  if (origin === undefined) return clip(what, 1024)
  // The names can be long: the origin is never what is cut off.
  const text = ` ${originText(item.code, origin)}`
  return `${clip(`${what}.`, 1024 - text.length)}${text}`
}

function whatOf(item: DriftItem): string {
  const label = objectLabel(item.entry)
  switch (item.code) {
    case 'object_added':
      return `${label} exists but is not in the expected schema`
    case 'object_removed':
      return `${label} is expected but missing`
    case 'object_changed':
      return `${label} changed: ${item.attributes.join(', ')}`
  }
}

const tableName = ([schema, name]: readonly [string, string]): string =>
  objectLabel({ class: 'table', key: [schema, name], attributes: {} }).replace(/^table /, '')

function partitionSummary(partition: NewPartition): string {
  const own = tableName([partition.table.key[0] ?? '', partition.table.key[1] ?? ''])
  return clip(
    `${own} is a new partition of ${tableName(partition.parent)}, built like ${tableName(partition.sibling)}: no deviation`,
    1024,
  )
}

/** A failed or partial check, recorded without touching any finding. */
async function recordWithoutFindings(
  deps: DriftDeps,
  target: TargetRecord,
  requestedBy: string,
  startedAt: string,
  v: CheckValues,
  snapshot?: Snapshot,
): Promise<DriftResult> {
  const checkId = newId('smp', Date.now())
  const check = await deps.store.transaction('observation.drift.record_partial', async (tx) => {
    let snapshotId: string | null = null
    if (snapshot !== undefined) {
      snapshotId = (await persistSnapshot(tx, target, snapshot, 'drift_check', null)).snapshotId
    }
    return insertCheck(tx, checkId, target, requestedBy, startedAt, { ...v, snapshotId })
  })
  return { check, items: [], partitions: [], truncated: false }
}

/**
 * Records a check that could not complete (an unexpected failure of the
 * check itself): `failed` with the failure code, findings untouched, so
 * the target is neither shown as clean nor checked again at once.
 */
export async function recordDriftFailure(
  deps: DriftDeps,
  target: TargetRecord,
  requestedBy: 'schedule' | IdentityId,
  error: unknown,
): Promise<DriftResult> {
  return recordWithoutFindings(deps, target, requestedBy, new Date().toISOString(), {
    status: 'failed',
    baselineFingerprint: null,
    currentFingerprint: null,
    snapshotId: null,
    errorCode: failureCodeOf(error),
  })
}

/**
 * Where the deviations come from: what open findings keep, and the rest dated now. It only explains
 * them, so when that takes too long the rest is recorded without, and the next check dates them.
 */
async function originsOfItems(
  deps: DriftDeps,
  target: TargetRecord,
  snapshot: Snapshot,
  readAt: string,
  open: ReadonlyMap<string, JsonObject>,
  items: readonly DriftItem[],
): Promise<ReadonlyMap<string, ChangeOrigin>> {
  let kept = keptOrigins(open, items)
  try {
    kept = await confirmOrigins(deps.store, target, kept)
    const undated = items.filter((i) => !kept.has(i.dedupKey))
    return new Map([...kept, ...(await originsOf(deps.store, target, snapshot, readAt, undated))])
  } catch (error) {
    if (!(error instanceof ControlStoreError && error.code === 'control_store_timeout')) throw error
    return kept
  }
}

/** Runs one drift check of a target against its expected schema and records the outcome. */
export async function runDriftCheck(
  deps: DriftDeps,
  target: TargetRecord,
  requestedBy: 'schedule' | IdentityId,
): Promise<DriftResult> {
  const startedAt = new Date().toISOString()
  const first = await expectedChain(deps.store, target)
  if (first === undefined) {
    return recordWithoutFindings(deps, target, requestedBy, startedAt, {
      status: 'no_baseline',
      baselineFingerprint: null,
      currentFingerprint: null,
      snapshotId: null,
    })
  }
  let chain: ExpectedChain = first
  const failedCheck = (fingerprint: string, errorCode: string) =>
    recordWithoutFindings(deps, target, requestedBy, startedAt, {
      status: 'failed',
      baselineFingerprint: fingerprint,
      currentFingerprint: null,
      snapshotId: null,
      errorCode,
    })
  let snapshot: Snapshot
  let readAt: string
  for (let attempt = 1; ; attempt++) {
    let scope: ManagedScope
    try {
      scope = scopeOfHeader((await loadDocument(deps.store, chain.baseline.fingerprint)).header)
    } catch (error) {
      if (!(error instanceof DocumentCorrupt)) throw error
      return failedCheck(chain.baseline.fingerprint, 'INTERNAL')
    }
    readAt = await storeTime(deps.store)
    try {
      snapshot = await observeSchema(deps, target, 'drift_check', scope)
    } catch (error) {
      return failedCheck(expectedState(chain).fingerprint, failureCodeOf(error))
    }
    if (!snapshot.complete) break
    // A migration can finish between the read of the chain and the snapshot. The check then
    // compares with the state the snapshot saw, or looks once more.
    const now = (await expectedChain(deps.store, target)) ?? chain
    const seen = chainSeen(chain, now, snapshot.fingerprint)
    if (seen !== undefined || attempt === 2) {
      chain = seen ?? chain
      break
    }
    chain = now
  }
  const unmanaged = snapshot.excludedSchemas.length
  if (!snapshot.complete) {
    return recordWithoutFindings(
      deps,
      target,
      requestedBy,
      startedAt,
      {
        status: 'incomplete',
        baselineFingerprint: expectedState(chain).fingerprint,
        currentFingerprint: snapshot.fingerprint,
        snapshotId: null,
        unmanaged,
      },
      snapshot,
    )
  }
  const current = snapshot.fingerprint
  let expected: ExpectedDocument
  try {
    expected = await expectedDocument(deps.store, chain, snapshot)
  } catch (error) {
    if (!(error instanceof DocumentCorrupt)) throw error
    return failedCheck(expectedState(chain).fingerprint, 'INTERNAL')
  }
  const { fingerprint: compared, whole, conflicts, patterns } = expected
  const diff = diffDocuments(expected.document, snapshot.document)
  const matched = diff.matched
  // Not all of the expected schema is known: a deviation could be there that nobody can name.
  // Never `clean`; one finding says so, next to those that can be named, which a person can accept.
  const differing = diff.added.length + diff.removed.length + diff.changed.length
  if (!diff.comparable) {
    return recordWithoutFindings(
      deps,
      target,
      requestedBy,
      startedAt,
      {
        status: 'not_comparable',
        baselineFingerprint: compared,
        currentFingerprint: current,
        snapshotId: null,
        drifted: differing,
        matched,
        unmanaged,
      },
      snapshot,
    )
  }
  const partitions = patterns
    ? newPartitions(expected.document, snapshot.document, diff, conflicts)
    : []
  const covered = new Set(partitions.flatMap((p) => [...p.covers]))
  const calm = new Set(diff.added.filter((e) => covered.has(entryId(e))).map(objectKey))
  const calmTables = new Set(partitions.map((p) => JSON.stringify(p.table.key)))
  // Something was added to such a partition, and is gone now that it is proven.
  const ofCalmTable = ({ class: kind, key, table }: JsonObject): boolean => {
    if (kind === 'statistics') {
      return (
        typeof table === 'string' &&
        partitions.some((p) => namesTable(table, [p.table.key[0] ?? '', p.table.key[1] ?? '']))
      )
    }
    const owner = kind === 'index' ? table : Array.isArray(key) ? key.slice(0, 2) : undefined
    return (
      ['column', 'constraint', 'trigger', 'policy', 'rule', 'index'].includes(String(kind)) &&
      Array.isArray(owner) &&
      calmTables.has(JSON.stringify(owner))
    )
  }
  const items = driftItems({ ...diff, added: diff.added.filter((e) => !covered.has(entryId(e))) })
  const named = new Set(items.map((i) => objectKey(i.entry)))
  const unnamed = !whole || conflicts.some((c) => !named.has(objectKey(c)))
  const known = new Map(
    (await openFindings(deps.store, target.targetId, 'drift')).map((f) => [f.dedupKey, f.details]),
  )
  const toDate = capDriftItems(items, known, deps.maxFindings ?? MAX_DRIFT_FINDINGS).recorded
  const origins = await originsOfItems(deps, target, snapshot, readAt, known, toDate)
  const checkId = newId('smp', Date.now())
  return deps.store.transaction('observation.drift.record', async (tx) => {
    await lockTarget(tx, target.targetId)
    const stored = await persistSnapshot(tx, target, snapshot, 'drift_check', null)
    const open = await openFindings(tx, target.targetId, 'drift')
    const openByKey = new Map<string, FindingRecord>(open.map((f) => [f.dedupKey, f]))
    const keys = new Set([...items.map((i) => i.dedupKey), ...partitions.map(partitionKey)])

    const { recorded, fresh, omitted, omittedCritical, omittedSecurity } = capDriftItems(
      items,
      openByKey,
      deps.maxFindings ?? MAX_DRIFT_FINDINGS,
    )
    // Under the same bound as the deviations; one that is left out hides nothing that differs.
    const told = partitions.slice(0, MAX_DRIFT_FINDINGS)
    const toldBefore = told.filter((p) => openByKey.has(partitionKey(p))).length
    const overflowOpen = openByKey.get(OVERFLOW_KEY)
    // What a change made outside and a migration both did to an object cannot be told apart.
    const inConflict = new Set(conflicts.map(objectKey))
    const recordedObjects = new Set(recorded.map((i) => objectKey(i.entry)))
    const toResolve = open.filter((f) => {
      // "No deviation" holds only while this check proves it, whatever else is not known.
      if (f.code === PARTITION_ADDED) return !keys.has(f.dedupKey)
      // And what is proven to be no deviation is not told as one beside it.
      if (calm.has(f.dedupKey.split(':').slice(2).join(':'))) return true
      if (f.code === 'object_added' && !keys.has(f.dedupKey) && ofCalmTable(f.details)) return true
      // Only a comparison with the expected schema itself shows that a deviation has ended.
      if (!whole) return false
      if (f.dedupKey === UNKNOWN_KEY) return !unnamed
      if (f.dedupKey === OVERFLOW_KEY || keys.has(f.dedupKey)) return false
      const objectPart = f.dedupKey.split(':').slice(2).join(':')
      if (inConflict.has(objectPart)) return false
      // An object that still drifts another way keeps its open finding until the
      // new one is recorded (the cap may have left it out of this check).
      return !named.has(objectPart) || recordedObjects.has(objectPart)
    })
    const unknownOpen = openByKey.has(UNKNOWN_KEY)
    const opened =
      fresh +
      (told.length - toldBefore) +
      (omitted > 0 && overflowOpen === undefined ? 1 : 0) +
      (unnamed && !unknownOpen ? 1 : 0)
    const updated =
      recorded.length -
      fresh +
      toldBefore +
      (omitted > 0 && overflowOpen !== undefined ? 1 : 0) +
      (unnamed && unknownOpen ? 1 : 0)
    const resolvedCount =
      toResolve.length + (whole && omitted === 0 && overflowOpen !== undefined ? 1 : 0)

    const check = await insertCheck(tx, checkId, target, requestedBy, startedAt, {
      status: items.length === 0 && !unnamed ? 'clean' : 'drifted',
      baselineFingerprint: compared,
      currentFingerprint: current,
      snapshotId: stored.snapshotId,
      drifted: items.length + (unnamed ? 1 : 0),
      matched,
      unmanaged,
      opened,
      updated,
      resolved: resolvedCount,
    })
    const out: { item: DriftItem; findingId: string; origin: ChangeOrigin | undefined }[] = []
    for (const item of recorded) {
      const origin = origins.get(item.dedupKey)
      const f = await recordFinding(tx, {
        targetId: target.targetId,
        kind: 'drift',
        code: item.code,
        severity: item.severity,
        dedupKey: item.dedupKey,
        summary: summaryOf(item, origin),
        details: findingDetails(item, origin, compared, current),
        checkId,
      })
      if (out.length < MAX_DRIFT_FINDINGS) out.push({ item, findingId: f.findingId, origin })
    }
    const outPartitions: { partition: NewPartition; findingId: string }[] = []
    for (const partition of told) {
      const f = await recordFinding(tx, {
        targetId: target.targetId,
        kind: 'drift',
        code: PARTITION_ADDED,
        severity: 'info',
        dedupKey: partitionKey(partition),
        summary: partitionSummary(partition),
        details: {
          driftKind: 'C',
          bucket: 'matched',
          class: 'table',
          key: partition.table.key.slice(0, 2).map((k) => clip(k, 256)),
          object: objectLabel(partition.table),
          securityRelevant: false,
          parent: [...partition.parent],
          sibling: [...partition.sibling],
          actualHash: partition.table.hash,
        },
        checkId,
      })
      outPartitions.push({ partition, findingId: f.findingId })
    }
    if (unnamed) {
      await recordFinding(tx, {
        targetId: target.targetId,
        kind: 'drift',
        code: 'expected_schema_unknown',
        severity: 'warning',
        dedupKey: UNKNOWN_KEY,
        summary:
          'What verified migrations led to is not known completely, so it cannot be told whether something of it is missing',
        details: {
          driftKind: 'C',
          bucket: 'drifted',
          // A missing grant or policy could be behind it: accepting it takes a reason.
          securityRelevant: true,
          baselineFingerprint: compared,
          currentFingerprint: current,
        },
        checkId,
      })
    }
    if (omitted > 0) {
      await recordFinding(tx, {
        targetId: target.targetId,
        kind: 'drift',
        code: 'drift_overflow',
        severity: omittedCritical ? 'critical' : 'warning',
        dedupKey: OVERFLOW_KEY,
        summary: clip(
          `${omitted} more drifted objects were not recorded as separate findings in this check`,
          1024,
        ),
        details: {
          driftKind: 'C',
          bucket: 'drifted',
          omitted,
          securityRelevant: omittedSecurity,
          baselineFingerprint: compared,
          currentFingerprint: current,
        },
        checkId,
      })
    } else if (whole && overflowOpen !== undefined) {
      await resolveFinding(tx, overflowOpen.findingId, 'cleared', checkId)
    }
    for (const f of toResolve) {
      const objectPart = f.dedupKey.split(':').slice(2).join(':')
      await resolveFinding(
        tx,
        f.findingId,
        named.has(objectPart) ? 'superseded' : 'cleared',
        checkId,
      )
    }
    return {
      check,
      items: out,
      partitions: outPartitions,
      truncated: items.length > out.length || partitions.length > told.length,
    }
  })
}

function rendered(value: JsonValue | undefined): string | null {
  if (value === undefined) return null
  const text = canonicalize(value)
  return text.ok ? clip(text.value, 4096) : null
}

function changedValues(entry: CanonicalEntry | null, attributes: readonly string[]): string | null {
  if (entry === null) return null
  if (attributes.length === 0) return rendered(entry.attributes)
  const picked: Record<string, JsonValue> = {}
  for (const a of attributes) {
    const v = entry.attributes[a]
    picked[a] = v === undefined ? null : v
  }
  return rendered(picked)
}

/** The drift check as the contract shows it (for a caller holding `schema.read`). */
export function driftCheckView(result: DriftResult): DriftCheck {
  const c = result.check
  const findings: DriftFinding[] = result.items.map(({ item, findingId, origin }) => ({
    id: brand('fnd', findingId),
    driftKind: 'C',
    bucket: 'drifted',
    code: item.code,
    severity: item.severity,
    object: objectLabel(item.entry),
    expected: changedValues(item.expected, item.attributes),
    actual: changedValues(item.actual, item.attributes),
    explainedByOperationId:
      origin?.operationId === undefined || origin.operationId === null
        ? null
        : brand('op', origin.operationId),
  }))
  const partitions: DriftFinding[] = result.partitions.map(({ partition, findingId }) => ({
    id: brand('fnd', findingId),
    driftKind: 'C',
    bucket: 'matched',
    code: PARTITION_ADDED,
    severity: 'info',
    object: objectLabel(partition.table),
    expected: null,
    actual: rendered(partition.table.attributes['partitionBound']),
    explainedByOperationId: null,
  }))
  return {
    id: brand('smp', c.checkId),
    targetId: brand('tgt', c.targetId),
    checkedAt: c.finishedAt,
    status: c.status,
    baselineFingerprint: c.baselineFingerprint as DriftCheck['baselineFingerprint'],
    currentFingerprint: c.currentFingerprint as DriftCheck['currentFingerprint'],
    counts: {
      drifted: c.drifted,
      matched: c.matched,
      unmanaged: c.unmanaged,
      opened: c.opened,
      updated: c.updated,
      resolved: c.resolved,
    },
    errorCode: c.errorCode,
    findings: [...findings, ...partitions],
    truncated: result.truncated,
  }
}

export async function latestDriftCheck(
  q: Queryable,
  target: Pick<TargetRecord, 'targetId' | 'generation'>,
): Promise<DriftCheckRecord | undefined> {
  const { rows } = await q.query(
    'observation.drift.latest',
    `SELECT ${CHECK_COLUMNS} FROM observation.drift_checks d
      WHERE d.target_id = $1 AND d.generation = $2 ORDER BY d.finished_at DESC LIMIT 1`,
    [target.targetId, target.generation],
  )
  const row = rows[0]
  return row === undefined ? undefined : checkFrom(row)
}

const DRIFT_CHECK_CURSOR = 'dc1_'
const CHECK_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/
const CHECK_ID = /^smp_[0-7][0-9A-HJKMNP-TV-Z]{25}$/

function encodeCheckCursor(last: Pick<DriftCheckRecord, 'checkId' | 'finishedAt'>): string {
  return (
    DRIFT_CHECK_CURSOR +
    Buffer.from(`${last.finishedAt}|${last.checkId}`, 'utf8').toString('base64url')
  )
}

/** The `[finished_at, check_id]` a cursor continues after, or `undefined` for the first page. */
function decodeCheckCursor(
  cursor: string | undefined,
): readonly [finishedAt: string, checkId: string] | undefined {
  if (cursor === undefined) return undefined
  const [finishedAt, checkId, ...rest] = cursor.startsWith(DRIFT_CHECK_CURSOR)
    ? Buffer.from(cursor.slice(DRIFT_CHECK_CURSOR.length), 'base64url').toString('utf8').split('|')
    : []
  if (
    rest.length > 0 ||
    finishedAt === undefined ||
    checkId === undefined ||
    !CHECK_TIME.test(finishedAt) ||
    !CHECK_ID.test(checkId)
  ) {
    throw new DiagnosticsError('VALIDATION_FAILED', {
      errors: [{ path: '/cursor', code: 'invalid', message: 'Unknown cursor.' }],
    })
  }
  return [finishedAt, checkId]
}

/**
 * The drift checks of a target, scheduled and requested, newest first
 * (`finished_at`, then the check id: a total order on the index
 * `drift_checks_latest`), over all generations. A keyset cursor continues
 * after the last row returned, so a check recorded meanwhile never shifts a
 * page. History is append-only, so nothing a cursor points at can vanish.
 */
export async function listDriftChecks(
  q: Queryable,
  target: Pick<TargetRecord, 'targetId'>,
  request: PageRequest,
): Promise<Page<DriftCheckRecord>> {
  const limit = Math.min(Math.max(1, Math.trunc(request.limit)), 200)
  const after = decodeCheckCursor(request.cursor)
  const { rows } = await q.query(
    'observation.drift.list',
    `SELECT ${CHECK_COLUMNS} FROM observation.drift_checks d
      WHERE d.target_id = $1
        AND ($2::timestamptz IS NULL OR (d.finished_at, d.check_id) < ($2::timestamptz, $3::text))
      ORDER BY d.finished_at DESC, d.check_id DESC
      LIMIT $4`,
    [target.targetId, after?.[0] ?? null, after?.[1] ?? null, limit + 1],
  )
  const items = rows.slice(0, limit).map(checkFrom)
  const last = items[items.length - 1]
  return {
    items,
    nextCursor: rows.length > limit && last !== undefined ? encodeCheckCursor(last) : null,
  }
}

/** A past drift check as the history lists it (no findings: they are not stored per check). */
export function driftCheckSummaryView(c: DriftCheckRecord): DriftCheckSummary {
  return {
    id: brand('smp', c.checkId),
    targetId: brand('tgt', c.targetId),
    generation: c.generation,
    requestedBy:
      c.requestedBy === 'schedule'
        ? { kind: 'schedule' }
        : { kind: 'identity', identityId: brand('idn', c.requestedBy) },
    status: c.status,
    baselineFingerprint: c.baselineFingerprint as DriftCheckSummary['baselineFingerprint'],
    currentFingerprint: c.currentFingerprint as DriftCheckSummary['currentFingerprint'],
    counts: {
      drifted: c.drifted,
      matched: c.matched,
      unmanaged: c.unmanaged,
      opened: c.opened,
      updated: c.updated,
      resolved: c.resolved,
    },
    errorCode: c.errorCode,
    startedAt: c.startedAt,
    finishedAt: c.finishedAt,
  }
}

/** Default schedule (drift-detection.md §3): every 15 minutes for production, 60 for nonprod. */
export const DRIFT_INTERVAL_MINUTES = { prod: 15, nonprod: 60 } as const

/** Targets whose scheduled drift check is due, the longest-waiting first. */
export async function dueDriftTargets(
  q: Queryable,
  limit: number,
  intervals: { readonly prod: number; readonly nonprod: number } = DRIFT_INTERVAL_MINUTES,
): Promise<string[]> {
  const { rows } = await q.query(
    'observation.drift.due',
    `SELECT t.target_id
       FROM registry.targets t
       LEFT JOIN LATERAL (SELECT max(d.finished_at) AS last FROM observation.drift_checks d
                           WHERE d.target_id = t.target_id AND d.generation = t.generation) l ON true
      WHERE (t.state IN ('active', 'suspended') OR (t.state = 'registered' AND t.mode = 'observed'))
        AND (l.last IS NULL OR l.last < clock_timestamp()
             - make_interval(mins => CASE WHEN t.tier = 'prod' THEN $1::int ELSE $2::int END))
      ORDER BY l.last NULLS FIRST, t.target_id LIMIT $3`,
    [intervals.prod, intervals.nonprod, Math.max(1, Math.min(limit, 100))],
  )
  return rows.map((r) => r.text('target_id'))
}
