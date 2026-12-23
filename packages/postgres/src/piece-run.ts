import { TargetError } from './errors.ts'
import type { PieceConstant, PieceForm } from './parser/pieces.ts'
import type { CatalogReader, TargetSession } from './session.ts'
import { ident, join, literal, qualified, sql, type TrustedSql } from './sql.ts'

/**
 * The engine's own statements around a data change in pieces
 * ([ADR-0049 §2, §3, §6](../../../exponetdb-docs/01-architecture/adr/0049-long-data-changes-in-pieces.md)):
 * where the pieces are cut, which rows are locked before the reviewed statement runs, and how busy
 * the database is. The change itself is the reviewed `PREPARE`; only its bounds are chosen here.
 */
export type PieceKeyType = 'int2' | 'int4' | 'int8' | 'uuid'

/** Below every key: `> $1` leaves out a row that has this very value. */
const SMALLEST: Readonly<Record<PieceKeyType, string>> = {
  int2: '-32768',
  int4: '-2147483648',
  int8: '-9223372036854775808',
  uuid: '00000000-0000-0000-0000-000000000000',
}
const KEY_TEXT: Readonly<Record<PieceKeyType, RegExp>> = {
  int2: /^-?\d{1,5}$/,
  int4: /^-?\d{1,10}$/,
  int8: /^-?\d{1,19}$/,
  uuid: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
}

export interface CutTable {
  readonly schema: string
  readonly name: string
  readonly key: string
  readonly keyType: PieceKeyType
}

export const smallestKey = (type: PieceKeyType): string => SMALLEST[type]

/** Whether `value` is a key of that type as the server writes it: bounds come back from the event log. */
export const isPieceKey = (type: PieceKeyType, value: unknown): value is string =>
  typeof value === 'string' && KEY_TEXT[type].test(value)

/** A bound as a constant: `EXECUTE` takes no parameters of the protocol. */
function bound(t: CutTable, value: string): TrustedSql {
  if (!isPieceKey(t.keyType, value)) throw new TypeError('not a key of this type')
  return sql`${literal(value)}::pg_catalog.${ident(t.keyType)}`
}

const table = (t: CutTable) => qualified(t.schema, t.name)
const range = (t: CutTable, lower: string, upper: string) =>
  sql`${ident(t.key)} OPERATOR(pg_catalog.>) ${bound(t, lower)} AND ${ident(t.key)} OPERATOR(pg_catalog.<=) ${bound(t, upper)}`

/** The highest key, or null for an empty table. */
export async function highestKey(reader: CatalogReader, t: CutTable): Promise<string | null> {
  const rows = await reader.query(
    sql`SELECT ${ident(t.key)}::pg_catalog.text AS key FROM ONLY ${table(t)} ORDER BY ${ident(t.key)} DESC LIMIT 1`,
  )
  return rows[0]?.text('key') ?? null
}

/** Whether a row has the smallest value of the key's type, which no piece would reach. */
export async function hasSmallestKey(reader: CatalogReader, t: CutTable): Promise<boolean> {
  const rows = await reader.query(
    sql`SELECT 1 FROM ONLY ${table(t)} WHERE ${ident(t.key)} OPERATOR(pg_catalog.=) ${bound(t, SMALLEST[t.keyType])}`,
  )
  return rows.length > 0
}

/** The upper bound of the piece above `lower`: the `size`-th key, or `end` when fewer are left. */
export async function upperBound(
  reader: CatalogReader,
  t: CutTable,
  lower: string,
  end: string,
  size: number,
): Promise<string> {
  const rows = await reader.query(
    sql`SELECT ${ident(t.key)}::pg_catalog.text AS key FROM ONLY ${table(t)}
 WHERE ${range(t, lower, end)} ORDER BY ${ident(t.key)} OFFSET $1::pg_catalog.int8 LIMIT 1`,
    [size - 1],
  )
  return rows[0]?.text('key') ?? end
}

/** The condition that finds the rows still to be done; null when it cannot be written again. */
function open(form: Pick<PieceForm, 'test'>, constant: PieceConstant | null): TrustedSql | null {
  const { test } = form
  if (test === null) return null
  if (test.kind === 'null') return sql`${ident(test.column)} IS NULL`
  if (constant === null) return null
  // Written in quotes with the type that the server gives it without them.
  const start = constant.bare
    ? sql`${literal(constant.text)}::pg_catalog.${ident(bareType(constant.text))}`
    : literal(constant.text)
  const value = constant.casts.reduce(
    (inner, c) =>
      sql`(${inner})::${c.schema === null ? ident(c.name) : qualified(c.schema, c.name)}`,
    start,
  )
  return sql`${ident(test.column)} IS DISTINCT FROM ${value}`
}

/** The type PostgreSQL gives a constant without quotes. */
function bareType(text: string): string {
  if (/^(?:true|false)$/.test(text)) return 'bool'
  if (!/^-?\d+$/.test(text)) return 'numeric'
  const n = BigInt(text)
  const magnitude = n < 0n ? -n : n
  return magnitude < 2n ** 31n ? 'int4' : magnitude < 2n ** 63n ? 'int8' : 'numeric'
}

/** Whether a unique index covers one of `columns`: PostgreSQL then locks the whole row. */
export async function setsUnique(
  reader: CatalogReader,
  t: CutTable,
  columns: readonly string[],
): Promise<boolean> {
  const rows = await reader.query(
    sql`SELECT 1 FROM pg_catalog.pg_index x
  JOIN pg_catalog.pg_class c ON c.oid = x.indrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (x.indkey::int2[])
 WHERE n.nspname = $1 AND c.relname = $2 AND x.indisunique
   AND a.attname IN (SELECT pg_catalog.json_array_elements_text($3::json)) LIMIT 1`,
    [t.schema, t.name, JSON.stringify(columns)],
  )
  return rows.length > 0
}

export interface PieceLocks {
  readonly form: Pick<PieceForm, 'verb' | 'test'>
  readonly constant: PieceConstant | null
  /** Take the lock that also keeps foreign keys from pointing at the row. */
  readonly whole: boolean
}

/**
 * The locks of a piece, all or none, without waiting: a refusal is `MIGRATION_LOCK_TIMEOUT`, and
 * nothing of the reviewed statement has run. A `DELETE`, and a test that cannot be written again,
 * locks every row of the range.
 */
export async function lockPiece(
  session: TargetSession,
  t: CutTable,
  lower: string,
  upper: string,
  locks: PieceLocks,
): Promise<void> {
  const path = { lockPath: 'migration' } as const
  await session.query(sql`LOCK TABLE ONLY ${table(t)} IN ROW EXCLUSIVE MODE NOWAIT`, [], path)
  const left = locks.form.verb === 'delete' ? null : open(locks.form, locks.constant)
  const strength =
    locks.whole || locks.form.verb === 'delete' ? sql`FOR UPDATE` : sql`FOR NO KEY UPDATE`
  await session.query(
    sql`SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ONLY ${table(t)} WHERE ${join(
      [range(t, lower, upper), ...(left === null ? [] : [left])],
      sql` AND `,
    )} ${strength} NOWAIT) locked`,
    [],
    path,
  )
}

/** Runs the prepared change once for the range; how many rows it changed. */
export function executePiece(
  session: TargetSession,
  t: CutTable,
  lower: string,
  upper: string,
  timeoutMs: number,
): Promise<number> {
  return session.affected(
    sql`EXECUTE exponetdb_pieces(${bound(t, lower)}, ${bound(t, upper)})`,
    timeoutMs,
  )
}

/**
 * The rows of the range whose present version this transaction may have written, counted by the
 * (sub)transaction that wrote it: a block that catches errors writes in one of its own, so the number
 * of ours is not enough. The age alone also lets through rows whose writer is more than two billion
 * transactions back. With `surely` a writer counts only while it is in progress: a visible row of such
 * a writer can only be ours. The status is asked only for a number that has been given out, because
 * PostgreSQL raises an error for any other. Our own are below that limit once a later subtransaction
 * has ended.
 */
async function writtenHere(
  reader: CatalogReader,
  t: CutTable,
  lower: string,
  upper: string,
  surely: boolean,
): Promise<ReadonlyMap<string, string>> {
  const ours = sql`WHERE CASE
         WHEN w.id OPERATOR(pg_catalog.<) pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())
         THEN pg_catalog.pg_xact_status(w.id) OPERATOR(pg_catalog.=) 'in progress'
         ELSE false END`
  const rows = await reader.query(
    sql`SELECT w.writer::pg_catalog.text AS writer, w.rows::pg_catalog.text AS rows
  FROM (SELECT g.writer, g.rows,
               (pg_catalog.pg_current_xact_id()::pg_catalog.text::pg_catalog.int8
                 OPERATOR(pg_catalog.-) pg_catalog.age(g.writer))::pg_catalog.text::pg_catalog.xid8 AS id
          FROM (SELECT xmin AS writer, pg_catalog.count(*) AS rows FROM ONLY ${table(t)}
                 WHERE ${range(t, lower, upper)} AND pg_catalog.age(xmin) OPERATOR(pg_catalog.<=) 0
                 GROUP BY xmin) g) w
 ${surely ? ours : sql``}`,
  )
  return new Map(rows.map((r) => [r.text('writer'), r.text('rows')]))
}

/** How long the second execution waits for a lock: below the time after which PostgreSQL looks for a deadlock. */
const PROBE_LOCK_MS = 200

/**
 * Runs the prepared change a second time and takes that back: `changes_again` when it changed a row
 * that this piece had already written. Rows that somebody else committed in between are none of those,
 * and they stay as they were written, like every row that arrives behind a finished bound. `locked`
 * when somebody else holds such a row: the caller takes the piece back and can try it again.
 */
export async function probePiece(
  session: TargetSession,
  t: CutTable,
  lower: string,
  upper: string,
  timeoutMs: number,
): Promise<'done' | 'changes_again' | 'locked'> {
  const reader = session.reader()
  await session.query(sql`SAVEPOINT exponetdb_probe`)
  // The piece holds its rows while it waits here. The end of the savepoint takes the limit back.
  await session.query(sql`SELECT pg_catalog.set_config('lock_timeout', $1, true)`, [
    `${PROBE_LOCK_MS}ms`,
  ])
  let after: ReadonlyMap<string, string> | null = null
  try {
    if ((await executePiece(session, t, lower, upper, timeoutMs)) > 0) {
      after = await writtenHere(reader, t, lower, upper, false)
    }
  } catch (error) {
    if (error instanceof TargetError && ['55P03', '40P01'].includes(error.sqlstate ?? '')) {
      return 'locked'
    }
    throw error
  }
  await session.query(sql`ROLLBACK TO SAVEPOINT exponetdb_probe`)
  await session.query(sql`RELEASE SAVEPOINT exponetdb_probe`)
  if (after === null) return 'done'
  // A row that was written again has another writer now, so its first one has fewer.
  for (const [writer, rows] of await writtenHere(reader, t, lower, upper, true)) {
    if (after.get(writer) !== rows) return 'changes_again'
  }
  return 'done'
}

/**
 * The transactions that hold a write lock on the table: a row they change becomes visible only
 * later, so a run starts when those of the beginning have ended.
 */
export async function writersOf(reader: CatalogReader, t: CutTable): Promise<string[]> {
  const rows = await reader.query(
    sql`SELECT DISTINCT l.virtualtransaction || ' ' || coalesce(l.pid::text, '') AS writer
  FROM pg_catalog.pg_locks l
  JOIN pg_catalog.pg_class c ON c.oid = l.relation
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE l.locktype = 'relation' AND l.granted AND n.nspname = $1 AND c.relname = $2
   AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
   AND l.mode IN ('RowExclusiveLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock')
   AND l.pid IS DISTINCT FROM pg_catalog.pg_backend_pid()`,
    [t.schema, t.name],
  )
  return rows.map((r) => r.text('writer'))
}

/** How busy the target is, each value null when it cannot be read. */
export interface TargetLoad {
  /** Sessions of this database that have waited for a lock for more than a second, and any at all. */
  readonly waitingLong: number | null
  readonly waiting: number | null
  /** The standbys that stream, with what they have written; null when they cannot be seen. */
  readonly standbys:
    | readonly {
        readonly id: string
        readonly written: string
        readonly lagSeconds: number | null
      }[]
    | null
  /** Where the write-ahead log ends now, as a number of bytes. */
  readonly position: string | null
  /** Null: not switched on, or `archiveKnown` is false. */
  readonly archive: { readonly failing: boolean; readonly files: number } | null
  readonly archiveKnown: boolean
  /** Connections in use, of 100. */
  readonly connections: number | null
}

const WAITING = sql`SELECT pg_catalog.count(*) AS waiting,
       pg_catalog.count(*) FILTER (WHERE pg_catalog.clock_timestamp() - l.waitstart > interval '1 second') AS long
  FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
 WHERE NOT l.granted AND l.locktype <> 'advisory' AND a.datname = pg_catalog.current_database()`

const STANDBYS = sql`SELECT pg_catalog.concat_ws(' ', r.pid, r.backend_start) AS id,
       pg_catalog.pg_wal_lsn_diff(r.write_lsn, '0/0')::text AS written,
       extract(epoch FROM r.write_lag)::float8 AS lag,
       pg_catalog.pg_wal_lsn_diff(pg_catalog.pg_current_wal_lsn(), '0/0')::text AS position
  FROM (SELECT 1) one LEFT JOIN pg_catalog.pg_stat_replication r
    ON r.state = 'streaming' OR r.state IS NULL`

const ARCHIVE = sql`SELECT pg_catalog.current_setting('archive_mode') <> 'off' AS on,
       coalesce(a.last_failed_time > a.last_archived_time, a.last_failed_time IS NOT NULL) AS failing,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_ls_archive_statusdir() f WHERE f.name LIKE '%.ready') AS files
  FROM pg_catalog.pg_stat_archiver a`

const CONNECTIONS = sql`SELECT (100 * pg_catalog.count(*) / pg_catalog.current_setting('max_connections')::int)::int AS used
  FROM pg_catalog.pg_stat_activity WHERE backend_type = 'client backend'`

/** Reads the load on an observer session. Each part by itself: one that fails leaves the others. */
export async function readTargetLoad(session: TargetSession): Promise<TargetLoad> {
  const read = async (statement: TrustedSql) => {
    try {
      return await session.query(statement, [], { timeoutMs: 5000 })
    } catch (error) {
      if (!session.usable) throw error
      return null
    }
  }
  const waiting = (await read(WAITING))?.[0]
  const standbys = await read(STANDBYS)
  const archive = (await read(ARCHIVE))?.[0]
  const connections = (await read(CONNECTIONS))?.[0]
  const seen = standbys?.filter((r) => !r.isNull('id') && r.text('id') !== '') ?? null
  return {
    waiting: waiting?.int('waiting') ?? null,
    waitingLong: waiting?.int('long') ?? null,
    standbys:
      seen === null || seen.some((r) => r.isNull('written'))
        ? null
        : seen.map((r) => ({
            id: r.text('id'),
            written: r.text('written'),
            lagSeconds: r.isNull('lag') ? null : Number(r.text('lag')),
          })),
    position: standbys?.[0]?.textOrNull('position') ?? null,
    archive:
      archive?.bool('on') === true
        ? { failing: archive.bool('failing'), files: archive.int('files') }
        : null,
    archiveKnown: archive !== undefined,
    connections: connections?.int('used') ?? null,
  }
}
