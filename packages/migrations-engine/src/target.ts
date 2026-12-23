import { type LedgerRow, ledgerStateHash } from '@exponetdb/migrations/format'
import {
  type CatalogReader,
  type CommittedSchema,
  committedSchema,
  type IdentityMarker,
  installedExtensions,
  type LedgerMeta,
  type LedgerRecord,
  markerWithin,
  provenNotNullColumns,
  type RelationSize,
  RowShapeError,
  readLedgerMeta,
  readLedgerRows,
  relationLinks,
  relationSizes,
  snapshotWithin,
  sql,
  TargetError,
} from '@exponetdb/postgres'
import type { RelationLinks, StoredCodeCatalog } from '@exponetdb/postgres/parser'
import {
  type Connector,
  type OpenedSession,
  RegistryError,
  type TargetRecord,
} from '@exponetdb/registry'
import { MigrationError } from './errors.ts'

/**
 * What a target is, read in one read-only snapshot
 * ([planning-and-apply.md §3](../../../../exponetdb-docs/04-migrations/planning-and-apply.md#3-planning-algorithm)
 * step 3): the identity marker (it must name this installation, target and
 * generation), the ledger and its `ls1` hash, the fingerprint of the
 * managed scope, the installed extensions and the relation sizes. The plan
 * binds these facts; the executor reads them again under the lock.
 */
export interface TargetState {
  readonly marker: IdentityMarker
  readonly meta: LedgerMeta
  readonly ledger: readonly LedgerRecord[]
  readonly ledgerStateHash: string
  /** The event that last gave up a migration here ({@link lastGivenUp}). */
  readonly givenUpSeq: string | null
  readonly fingerprint: string
  readonly snapshotComplete: boolean
  readonly extensions: Readonly<Record<string, string>>
  readonly relations: ReadonlyMap<string, RelationSize>
  /** `schema.table.column` with a validated CHECK (column IS NOT NULL) (VC-030). */
  readonly provenNotNull: ReadonlyMap<string, readonly string[]>
  /** What a statement locks beside what it names; null when not read, or too much to read. */
  readonly links: RelationLinks | null
  readonly systemIdentifier: string
  readonly databaseOid: string
  readonly serverVersionNum: number
  /** `pg_is_in_recovery()`: a standby takes no writes (VC-073). */
  readonly inRecovery: boolean
  readonly observedAt: string
}

/**
 * A change is refused before any statement when the PostgreSQL behind the target is a standby
 * (VC-073), and when the database object is not the one the registry recorded (VC-071: a clone
 * that took the name carries the same marker). Reads (status, verification of what is there) are
 * not refused by either.
 */
export function assertWritable(
  state: Pick<TargetState, 'inRecovery' | 'databaseOid'>,
  recordedOid: string | null,
): void {
  if (state.inRecovery) throw new MigrationError('TARGET_READ_ONLY')
  if (recordedOid !== null && recordedOid !== state.databaseOid) {
    throw new MigrationError('TARGET_IDENTITY_MISMATCH', {
      reason: 'database_oid',
      recordedOid,
      observedOid: state.databaseOid,
    })
  }
}

export interface ExpectedIdentity {
  readonly installationId: string
  readonly targetId: string
  readonly generation: number
  /** The registry's pinned `system_identifier` of the target's cluster. */
  readonly systemIdentifier: string | null
}

export interface ManagedScope {
  readonly includeSchemas?: readonly string[]
  readonly excludeSchemas?: readonly string[]
}

/** The `ls1` hash of ledger rows (baseline from the ledger metadata). */
export function ledgerHashOf(ledger: readonly LedgerRecord[], baselineId: string | null): string {
  const rows: LedgerRow[] = ledger.map((r) => ({
    migrationId: r.migrationId,
    checksum: r.checksum,
    reverted: r.revertedAt !== null,
  }))
  const hashed = ledgerStateHash(rows, baselineId)
  if (!hashed.ok) {
    // A ledger ExponetDB cannot hash is not one it wrote: refuse, never guess.
    throw new MigrationError('LEDGER_DIVERGENCE')
  }
  return hashed.value.hash
}

/** Checks the marker against the expected identity; a mismatch is the documented refusal. */
export function checkIdentity(
  marker: IdentityMarker,
  expected: ExpectedIdentity,
  facts: { readonly systemIdentifier: string },
): void {
  if (
    marker.installationId !== expected.installationId ||
    marker.targetId !== expected.targetId ||
    marker.generation !== expected.generation
  ) {
    throw new MigrationError('TARGET_IDENTITY_MISMATCH')
  }
  if (
    marker.clusterSystemId !== facts.systemIdentifier ||
    (expected.systemIdentifier !== null && expected.systemIdentifier !== facts.systemIdentifier)
  ) {
    throw new MigrationError('CLUSTER_IDENTITY_MISMATCH')
  }
}

const RECOVERY = sql`SELECT pg_catalog.pg_is_in_recovery() AS in_recovery`

/** Reads the target state inside an open read-only transaction (observer, or the migrator's re-check). */
export async function readTargetState(
  tx: CatalogReader,
  expected: ExpectedIdentity,
  scope: ManagedScope,
  options: { readonly sizes?: boolean } = {},
): Promise<TargetState> {
  const marker = await markerWithin(tx)
  if (marker.status === 'absent') {
    throw new MigrationError('LEDGER_NOT_INITIALIZED')
  }
  if (marker.status !== 'present') {
    throw new MigrationError('TARGET_IDENTITY_MISMATCH')
  }
  checkIdentity(marker.marker, expected, tx.facts)
  const meta = await readLedgerMeta(tx)
  if (meta === undefined) {
    throw new MigrationError('LEDGER_NOT_INITIALIZED')
  }
  const ledger = await readLedgerRows(tx)
  const snapshot = await snapshotWithin(tx, {
    ...(scope.includeSchemas === undefined ? {} : { includeSchemas: [...scope.includeSchemas] }),
    excludeSchemas: [...(scope.excludeSchemas ?? [])],
  })
  const extensions = await installedExtensions(tx)
  const relations = options.sizes === false ? new Map() : await relationSizes(tx)
  const provenNotNull =
    options.sizes === false ? new Map<string, string[]>() : await provenNotNullColumns(tx)
  const links = options.sizes === false ? null : await relationLinks(tx)
  return {
    marker: marker.marker,
    meta,
    ledger,
    ledgerStateHash: ledgerHashOf(ledger, meta.baselineId),
    givenUpSeq: await lastGivenUp(tx),
    fingerprint: snapshot.fingerprint,
    snapshotComplete: snapshot.complete,
    extensions,
    relations,
    provenNotNull,
    links,
    systemIdentifier: tx.facts.systemIdentifier,
    databaseOid: tx.facts.databaseOid,
    serverVersionNum: tx.facts.serverVersionNum,
    // Unknown counts as in recovery: a write is never started on a guess.
    inRecovery: (await tx.query(RECOVERY))[0]?.bool('in_recovery') ?? true,
    observedAt: new Date().toISOString(),
  }
}

/**
 * What a plan binds of an observed target (ADR-0039, W10-4): the target state without marker and
 * ledger meta. Its ledger is empty (ExponetDB applied nothing there) and hashed as such.
 */
export type ObservedState = Omit<TargetState, 'marker' | 'meta'>

/**
 * Reads an observed target as the observer, inside an open read-only transaction: no marker and
 * no `exponetdb` schema exist there, so its identity is the cluster's pinned `system_identifier`
 * and the database oid recorded at registration, checked again here as the connector does
 * (`connect.ts`). Nothing of the `exponetdb` schema is read.
 */
export async function readObservedState(
  tx: CatalogReader,
  expected: { readonly systemIdentifier: string | null; readonly databaseOid: string | null },
  scope: ManagedScope,
): Promise<ObservedState> {
  if (
    expected.systemIdentifier === null ||
    expected.systemIdentifier !== tx.facts.systemIdentifier
  ) {
    throw new MigrationError('CLUSTER_IDENTITY_MISMATCH')
  }
  if (expected.databaseOid === null || expected.databaseOid !== tx.facts.databaseOid) {
    throw new MigrationError(
      'TARGET_IDENTITY_MISMATCH',
      expected.databaseOid === null
        ? undefined
        : {
            reason: 'database_oid',
            recordedOid: expected.databaseOid,
            observedOid: tx.facts.databaseOid,
          },
    )
  }
  const snapshot = await snapshotWithin(tx, {
    ...(scope.includeSchemas === undefined ? {} : { includeSchemas: [...scope.includeSchemas] }),
    excludeSchemas: [...(scope.excludeSchemas ?? [])],
  })
  return {
    ledger: [],
    ledgerStateHash: ledgerHashOf([], null),
    givenUpSeq: null,
    fingerprint: snapshot.fingerprint,
    snapshotComplete: snapshot.complete,
    extensions: await installedExtensions(tx),
    relations: await relationSizes(tx),
    provenNotNull: await provenNotNullColumns(tx),
    links: await relationLinks(tx),
    systemIdentifier: tx.facts.systemIdentifier,
    databaseOid: tx.facts.databaseOid,
    serverVersionNum: tx.facts.serverVersionNum,
    inRecovery: (await tx.query(RECOVERY))[0]?.bool('in_recovery') ?? true,
    observedAt: new Date().toISOString(),
  }
}

/**
 * The schema of a target as other sessions see it (planning-and-apply.md §4.3), on a session of its
 * own at the address the migration's session has. A standby behind that address would answer from
 * the past, so it is refused.
 */
export async function schemaOfOthers(
  connector: Connector,
  target: TargetRecord,
  /** The migration's own session: the same server must answer. */
  writer: Pick<OpenedSession, 'session' | 'endpoint'>,
  operationId: string,
  scope: ManagedScope,
): Promise<CommittedSchema> {
  const { session } = await connector.forTarget(target, 'observer', operationId, {
    endpointId: writer.endpoint.endpointId,
  })
  try {
    const recovery = await session.readOnly((tx) => tx.query(RECOVERY))
    if (
      recovery[0]?.bool('in_recovery') !== false ||
      session.facts.databaseOid !== writer.session.facts.databaseOid
    ) {
      throw new MigrationError('TARGET_IDENTITY_MISMATCH')
    }
    return await committedSchema(session, scope, { statementTimeoutMs: 30_000 })
  } finally {
    await session.close()
  }
}

/** A driver error of a target read, as the engine reports it (never the driver's text). */
export function targetRefusal(error: unknown): MigrationError | TargetError | unknown {
  return error
}

const LAST_GIVEN_UP = sql`SELECT max(e.event_seq)::text AS seq FROM exponetdb.migration_events e
 WHERE e.event = 'ledger_reconciled' AND e.detail ->> 'resolution' = 'given_up'`

/**
 * The event that last gave up a migration on the target, or null. What the migration had done to
 * the rows shows neither in the ledger nor in the fingerprint, so a plan from before it is void.
 */
export async function lastGivenUp(
  tx: Parameters<typeof readLedgerRows>[0],
): Promise<string | null> {
  return (await tx.query(LAST_GIVEN_UP))[0]?.textOrNull('seq') ?? null
}

const INCOMPLETE_NONTX = sql`SELECT DISTINCT e.migration_id FROM exponetdb.migration_events e
 WHERE e.event = 'nontx_started'
   AND NOT EXISTS (SELECT 1 FROM exponetdb.schema_migrations m WHERE m.migration_id = e.migration_id)
   AND NOT EXISTS (SELECT 1 FROM exponetdb.migration_events r
                    WHERE r.migration_id = e.migration_id AND r.event = 'ledger_reconciled'
                      AND r.event_seq > e.event_seq)`

/** The non-transactional migrations of a target that were started and neither recorded nor closed. */
export async function incompleteStarts(
  tx: Parameters<typeof readLedgerRows>[0],
): Promise<string[]> {
  return (await tx.query(INCOMPLETE_NONTX)).map((r) => r.text('migration_id'))
}

/**
 * A later start hides it, unless the engine closed that start itself because nothing of it took
 * effect: then what the given-up attempt left is still there, and often the reason.
 */
const GIVEN_UP_STARTS = sql`SELECT DISTINCT ON (e.migration_id) e.migration_id, e.operation_id,
       to_char(e.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
  FROM exponetdb.migration_events e
 WHERE e.event = 'ledger_reconciled' AND e.detail ->> 'resolution' = 'given_up'
   AND NOT EXISTS (SELECT 1 FROM exponetdb.migration_events s
                    WHERE s.migration_id = e.migration_id AND s.event = 'nontx_started'
                      -- A data change in pieces repeats its start for each piece (ADR-0049 §4).
                      AND (s.detail -> 'pieces' IS NULL OR s.detail -> 'pieces' ? 'begins')
                      AND s.event_seq > e.event_seq
                      AND (SELECT r.detail ->> 'resolution' FROM exponetdb.migration_events r
                            WHERE r.migration_id = s.migration_id AND r.event = 'ledger_reconciled'
                              AND r.event_seq > s.event_seq
                            ORDER BY r.event_seq LIMIT 1) IS DISTINCT FROM 'not_applied')
 ORDER BY e.migration_id, e.event_seq DESC`

/** The ledger is data of the target: an id of another shape would fail the whole answer. */
export const operationIdOrNull = (id: string): string | null =>
  /^op_[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(id) ? id : null

/** The migrations of a target that were given up and not started again since, and by what. */
export async function givenUpStarts(
  tx: Parameters<typeof readLedgerRows>[0],
): Promise<ReadonlyMap<string, { readonly operationId: string | null; readonly at: string }>> {
  return new Map(
    (await tx.query(GIVEN_UP_STARTS)).map((r) => [
      r.text('migration_id'),
      { operationId: operationIdOrNull(r.text('operation_id')), at: r.text('at') },
    ]),
  )
}

/**
 * The code the target keeps, where a failed read must not stand in the way: a rollback or a resume
 * nobody can plan would be worse than one whose effect counts as unknown.
 */
export async function codeOrNull(
  read: () => Promise<StoredCodeCatalog>,
): Promise<StoredCodeCatalog | null> {
  try {
    return await read()
  } catch (error) {
    if (
      error instanceof TargetError ||
      error instanceof RegistryError ||
      error instanceof MigrationError ||
      error instanceof RowShapeError
    ) {
      return null
    }
    throw error
  }
}
