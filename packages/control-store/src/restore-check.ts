import { type InstallationId, isId, newId } from '@exponetdb/kernel'
import { buildGraph } from '@exponetdb/migrations/graph'
import { SafeError } from '@exponetdb/observability'
import pg from 'pg'
import { createDatabaseSql, databaseGrantsSql, inDatabaseSql, rolesSql } from './bootstrap-sql.ts'
import { type BundleSet, expectedMigrations } from './bundles.ts'
import { type CatalogDifference, catalogLines, compareCatalogs } from './catalog.ts'
import { closeClient } from './close-client.ts'
import type { DumpReport } from './dump.ts'
import { toControlStoreError } from './errors.ts'
import { compareSchema, readLedger } from './ledger.ts'
import { type ControlStoreRole, isControlStoreRole } from './roles.ts'
import { rowsOf } from './rows.ts'
import { migrateControlStore } from './runner.ts'
import { generatePassword, scramSha256Verifier } from './scram.ts'
import { ControlStore, type Queryable } from './store.ts'

/**
 * Proves a restored Control Store against the export it came from and against
 * a store built from the shipped bundles
 * ([control-store-runbook.md §3a](../../../exponetdb-docs/12-operations/control-store-runbook.md#3a-prove-a-dump)).
 *
 * It needs two **throwaway** servers: one with the restored export, one empty.
 * Both must have been created with the superuser {@link CHECK_SUPERUSER}; no
 * other server is ever touched, so the command cannot be pointed at a running
 * Control Store. The restored database is only read.
 */
export const CHECK_SUPERUSER = 'exdb_restore_check'

export type RestoreCheckRefusal =
  | 'throwaway_server_required'
  | 'restored_database_missing'
  | 'reference_server_not_empty'

export class RestoreCheckError extends SafeError {
  override readonly name = 'RestoreCheckError'
  constructor(code: RestoreCheckRefusal) {
    super(code, 'The check of a restored Control Store cannot run here.')
  }
}

export type StoreFinding =
  | { readonly code: 'store_not_initialized' }
  | { readonly code: 'installation_missing' }
  /** Applied with another content than this release ships. */
  | { readonly code: 'migration_changed'; readonly migrations: readonly string[] }
  /** Applied by a newer release: check with that release's image. */
  | { readonly code: 'image_older_than_dump'; readonly migrations: readonly string[] }
  /** Applied without the migrations they depend on. */
  | { readonly code: 'migration_missing' }
  | { readonly code: 'migration_unverified'; readonly migrations: readonly string[] }
  | {
      readonly code: 'definition_differs'
      readonly count: number
      readonly differences: readonly CatalogDifference[]
    }
  | {
      readonly code: 'rows_differ'
      readonly table: string
      /** `null`: the export has no data for this table. */
      readonly dump: number | null
      /** `null`: the restored store has no such table. */
      readonly restored: number | null
    }
  | { readonly code: 'sequence_differs'; readonly sequence: string }
  | { readonly code: 'activity_unknown' }
  | { readonly code: 'dump_too_old'; readonly ageHours: number; readonly maxAgeHours: number }
  | { readonly code: 'dump_from_the_future'; readonly newestActivityAt: string }

export interface StoreCheck {
  readonly installationId: string | null
  /** The newest sign of life in the store: the time the export stands for. */
  readonly newestActivityAt: string | null
  readonly ageHours: number | null
  readonly migrations: number
  /** Bundles this release would still apply after the restore; not a fault of the export. */
  readonly pendingMigrations: readonly string[]
  readonly tables: number
  readonly rows: number
  /** Superusers of the export; they belong to the platform and are not judged. */
  readonly superusers: readonly string[]
  /** Further roles of the platform; a right of theirs that reaches the store counts as a difference. */
  readonly otherRoles: readonly string[]
  /** What the comparison with the reference store looked at; 0 when it could not run. */
  readonly definitionsCompared: number
  readonly findings: readonly StoreFinding[]
}

const DIFFERENCES_SHOWN = 20
const CLOCK_TOLERANCE_MS = 5 * 60_000
const STATEMENT_TIMEOUT_MS = 15 * 60_000

type Connection = Queryable & { raw(sql: string): Promise<void> }

async function connected<T>(
  url: string,
  readOnly: boolean,
  fn: (connection: Connection) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({
    connectionString: url,
    application_name: 'exponetdb-restore-check',
    connectionTimeoutMillis: 10_000,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    options: `-c search_path= -c default_transaction_read_only=${readOnly ? 'on' : 'off'}`,
  })
  client.on('error', () => undefined)
  const guarded = async <R>(work: () => Promise<R>): Promise<R> => {
    try {
      return await work()
    } catch (error) {
      throw toControlStoreError(error)
    }
  }
  try {
    await guarded(() => client.connect())
    return await fn({
      query: (_queryClass, sql, params = []) =>
        guarded(async () => {
          const result = await client.query({ text: sql, values: [...params] })
          return { rows: rowsOf(result.rows), rowCount: result.rowCount ?? 0 }
        }),
      raw: (sql) =>
        guarded(async () => {
          await client.query(sql)
        }),
    })
  } finally {
    await closeClient(client)
  }
}

function withDatabase(url: string, database: string, login?: { name: string; password: string }) {
  const u = new URL(url)
  u.pathname = `/${encodeURIComponent(database)}`
  if (login !== undefined) {
    u.username = login.name
    u.password = login.password
  }
  return u.toString()
}

/** The bootstrap superuser (oid 10) of a throwaway server has the name of this check. */
async function requireThrowaway(q: Queryable): Promise<void> {
  const { rows } = await q.query(
    'restore_check.server',
    `SELECT current_user = $1 AND EXISTS (SELECT FROM pg_catalog.pg_roles WHERE oid = 10 AND rolname = $1) AS ok`,
    [CHECK_SUPERUSER],
  )
  if (rows[0]?.bool('ok') !== true) {
    throw new RestoreCheckError('throwaway_server_required')
  }
}

/** The bundles with these ids, or `undefined` when they do not stand on their own. */
export function bundleSubset(set: BundleSet, ids: ReadonlySet<string>): BundleSet | undefined {
  const bundles = set.bundles.filter((b) => ids.has(b.id))
  const graph = buildGraph({
    migrations: bundles.map((b) => ({ id: b.id, dependsOn: b.dependsOn })),
  })
  return graph.ok ? { project: set.project, bundles, graph: graph.value } : undefined
}

/** Builds the reference: the production bootstrap and the given bundles on the empty server. */
async function buildReference(
  serverUrl: string,
  database: string,
  bundles: BundleSet,
  engineVersion: string,
  nowMs: number,
): Promise<void> {
  const password = generatePassword()
  const verifier = scramSha256Verifier(password)
  await connected(withDatabase(serverUrl, 'postgres'), false, async (c) => {
    await requireThrowaway(c)
    const { rows } = await c.query(
      'restore_check.reference',
      `SELECT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname ~ '^exdb_' AND rolname <> $1)
              OR EXISTS (SELECT FROM pg_catalog.pg_database WHERE datname = $2) AS used`,
      [CHECK_SUPERUSER, database],
    )
    if (rows[0]?.bool('used') !== false) {
      throw new RestoreCheckError('reference_server_not_empty')
    }
    const verifiers: Record<ControlStoreRole, string> = {
      exdb_migrate: verifier,
      exdb_serve: verifier,
      exdb_worker: verifier,
      exdb_gateway: verifier,
      exdb_audit_maint: verifier,
    }
    for (const sql of [
      ...rolesSql(verifiers),
      createDatabaseSql(database),
      ...databaseGrantsSql(database),
    ]) {
      await c.raw(sql)
    }
  })
  await connected(withDatabase(serverUrl, database), false, async (c) => {
    for (const sql of inDatabaseSql()) {
      await c.raw(sql)
    }
  })
  const store = new ControlStore({
    url: withDatabase(serverUrl, database, { name: 'exdb_migrate', password }),
    role: 'exdb_migrate',
    poolMax: 2,
  })
  try {
    await migrateControlStore({
      store,
      bundles,
      engineVersion,
      newInstallationId: (): InstallationId => newId('ins', nowMs),
    })
  } finally {
    await store.close()
  }
}

async function compareRows(
  q: Queryable,
  dump: DumpReport,
): Promise<{ tables: number; rows: number; findings: StoreFinding[] }> {
  const findings: StoreFinding[] = []
  const expected = new Map(dump.tables.map((t) => [t.table, t.rows]))
  const { rows: names } = await q.query(
    'restore_check.tables',
    `SELECT pg_catalog.format('%I.%I', n.nspname, c.relname) AS name
       FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' ORDER BY 1`,
  )
  let total = 0
  for (const row of names) {
    const table = row.text('name')
    // The name comes quoted from the catalog of the throwaway server.
    const counted = await q.query(
      'restore_check.count',
      `SELECT count(*)::text AS n FROM ONLY ${table}`,
    )
    const restored = Number(counted.rows[0]?.text('n'))
    total += restored
    const wanted = expected.get(table)
    expected.delete(table)
    if (wanted !== restored) {
      findings.push({ code: 'rows_differ', table, dump: wanted ?? null, restored })
    }
  }
  for (const [table, rows] of expected) {
    findings.push({ code: 'rows_differ', table, dump: rows, restored: null })
  }
  const { rows: sequences } = await q.query(
    'restore_check.sequences',
    `SELECT pg_catalog.format('%I.%I', n.nspname, c.relname) AS name
       FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'S' AND n.nspname !~ '^pg_' ORDER BY 1`,
  )
  const values = new Map(dump.sequences.map((s) => [s.sequence, s]))
  for (const row of sequences) {
    const sequence = row.text('name')
    const { rows } = await q.query(
      'restore_check.sequence',
      `SELECT last_value::text AS v, is_called AS c FROM ${sequence}`,
    )
    const wanted = values.get(sequence)
    values.delete(sequence)
    if (wanted?.lastValue !== rows[0]?.text('v') || wanted?.isCalled !== rows[0]?.bool('c')) {
      findings.push({ code: 'sequence_differs', sequence })
    }
  }
  for (const sequence of values.keys()) {
    findings.push({ code: 'sequence_differs', sequence })
  }
  return { tables: names.length, rows: total, findings }
}

/** The newest time a running process or an event left behind; the worker beats every few seconds. */
async function newestActivity(q: Queryable): Promise<Date | null> {
  const { rows } = await q.query(
    'restore_check.activity',
    `SELECT greatest((SELECT max(heartbeat_at) FROM control.process_heartbeats),
                     (SELECT max(last_started_at) FROM control.maintenance_tasks),
                     (SELECT max(occurred_at) FROM audit.audit_events)) AS at`,
  )
  return rows[0]?.dateOrNull('at') ?? null
}

function ageFindings(newest: Date | null, nowMs: number, maxAgeHours: number): StoreFinding[] {
  if (newest === null) {
    return [{ code: 'activity_unknown' }]
  }
  const ageMs = nowMs - newest.getTime()
  if (ageMs < -CLOCK_TOLERANCE_MS) {
    return [{ code: 'dump_from_the_future', newestActivityAt: newest.toISOString() }]
  }
  return ageMs > maxAgeHours * 3_600_000
    ? [{ code: 'dump_too_old', ageHours: hours(ageMs), maxAgeHours }]
    : []
}

const hours = (ms: number): number => Math.round((ms / 3_600_000) * 10) / 10

export interface RestoreCheckOptions {
  /** Superuser URL of the throwaway server that holds the restored export. */
  readonly restoredUrl: string
  /** Superuser URL of the second, empty throwaway server. */
  readonly referenceUrl: string
  readonly dump: DumpReport
  readonly bundles: BundleSet
  readonly engineVersion: string
  readonly nowMs: number
  readonly maxAgeHours: number
  /** Further read-only checks on the restored database (audit chain, secrets); only of a store with a ledger. */
  readonly also?: (q: Queryable) => Promise<void>
}

export async function checkRestoredStore(options: RestoreCheckOptions): Promise<StoreCheck> {
  const { dump } = options
  await connected(withDatabase(options.restoredUrl, 'postgres'), true, async (q) => {
    await requireThrowaway(q)
    const { rows } = await q.query(
      'restore_check.database',
      'SELECT EXISTS (SELECT FROM pg_catalog.pg_database WHERE datname = $1) AS found',
      [dump.database],
    )
    if (rows[0]?.bool('found') !== true) {
      throw new RestoreCheckError('restored_database_missing')
    }
  })
  return connected(withDatabase(options.restoredUrl, dump.database), true, async (q) => {
    const findings: StoreFinding[] = []
    const { rows: roles } = await q.query(
      'restore_check.roles',
      `SELECT rolname::text AS name, rolsuper AS super FROM pg_catalog.pg_roles
        WHERE rolname <> $1 AND rolname !~ '^pg_' ORDER BY 1`,
      [CHECK_SUPERUSER],
    )
    const counted = await compareRows(q, dump)
    findings.push(...counted.findings)
    const ledger = await readLedger(q)
    const base = {
      migrations: ledger.entries.length,
      tables: counted.tables,
      rows: counted.rows,
      superusers: roles.filter((r) => r.bool('super')).map((r) => r.text('name')),
      otherRoles: roles
        .filter((r) => !r.bool('super') && !isControlStoreRole(r.text('name')))
        .map((r) => r.text('name')),
    }
    if (!ledger.exists || ledger.entries.length === 0) {
      return {
        ...base,
        installationId: null,
        newestActivityAt: null,
        ageHours: null,
        pendingMigrations: [],
        definitionsCompared: 0,
        findings: [{ code: 'store_not_initialized' }, ...findings],
      }
    }

    const installation = await q.query(
      'restore_check.installation',
      'SELECT installation_id FROM control.installation',
    )
    const installationId = installation.rows[0]?.text('installation_id')
    if (!isId('ins', installationId)) {
      findings.push({ code: 'installation_missing' })
    }
    const newest = await newestActivity(q)
    findings.push(...ageFindings(newest, options.nowMs, options.maxAgeHours))

    const applied = new Set(ledger.entries.map((e) => e.migrationId))
    const known = expectedMigrations(options.bundles)
    const state = compareSchema(
      known.filter((e) => applied.has(e.id)),
      ledger,
    )
    let definitionsCompared = 0
    if (state.status === 'mismatch') {
      findings.push({ code: 'migration_changed', migrations: state.ids })
    } else if (state.status === 'newer') {
      findings.push({ code: 'image_older_than_dump', migrations: state.unknown })
    } else {
      if (state.status === 'unverified') {
        findings.push({ code: 'migration_unverified', migrations: state.ids })
      }
      const bundles = bundleSubset(options.bundles, applied)
      if (bundles === undefined) {
        findings.push({ code: 'migration_missing' })
      } else {
        await buildReference(
          options.referenceUrl,
          dump.database,
          bundles,
          options.engineVersion,
          options.nowMs,
        )
        const reference = await connected(
          withDatabase(options.referenceUrl, dump.database),
          true,
          catalogLines,
        )
        const differences = compareCatalogs(reference, await catalogLines(q))
        definitionsCompared = reference.size
        if (differences.length > 0) {
          findings.push({
            code: 'definition_differs',
            count: differences.length,
            differences: differences.slice(0, DIFFERENCES_SHOWN),
          })
        }
      }
    }
    await options.also?.(q)
    return {
      ...base,
      installationId: installationId ?? null,
      newestActivityAt: newest?.toISOString() ?? null,
      ageHours: newest === null ? null : hours(options.nowMs - newest.getTime()),
      pendingMigrations: known.filter((e) => !applied.has(e.id)).map((e) => `${e.id}_${e.name}`),
      definitionsCompared,
      findings,
    }
  })
}
