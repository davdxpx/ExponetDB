import { TargetError } from './errors.ts'
import { type CatalogReader, LEDGER_OWNER_ROLE, ReadOnlyTransaction } from './session.ts'
import { ident, join, literal, sql } from './sql.ts'

/**
 * What must hold before ExponetDB reads or writes a table of schema
 * `exponetdb` ([ledger.md §2.8](../../../exponetdb-docs/04-migrations/ledger.md#28-what-is-checked-before-the-ledger-is-read)).
 *
 * The schema of that name is not proof that ExponetDB made it. A table is
 * read only when the catalogs show that the schema and the table belong to
 * the ledger owner (or a superuser, who may hold a restored copy) and that
 * the table is as plain as `stampTarget` creates it: an ordinary table
 * without row security, rules, inheritance, partitions, generated columns,
 * computed indexes or statistics, with built-in column types, with checks
 * and defaults that call nothing (but the clock), and with unconditional
 * triggers of trusted owners only. What a trusted owner's trigger function
 * does is not judged here.
 */
export type LedgerTable =
  | 'target_identity'
  | 'ledger_meta'
  | 'schema_migrations'
  | 'migration_verifications'
  | 'migration_events'

export type LedgerTrust =
  | 'trusted'
  /** The schema or one of the tables does not exist. */
  | 'absent'
  /** The schema or a table belongs to a role that is neither the ledger owner nor a superuser. */
  | 'owner'
  /** A table is not as ExponetDB creates it. */
  | 'shape'
  /** This role lacks `USAGE` on the schema or `SELECT` on a table. */
  | 'privilege'

/** What the transaction goes on to do with the tables. */
export type LedgerUse = 'read' | 'write'

const eq = sql`OPERATOR(pg_catalog.=)`

/**
 * A call or a conversion by a type's own functions in a stored expression. ExponetDB's checks
 * compare columns with constants and call nothing, not even a built-in function: some of those
 * take a statement or a name as text.
 */
const CALLS =
  '[{](FUNCEXPR|COERCEVIAIO|ARRAYCOERCEEXPR|COERCETODOMAIN|SQLVALUEFUNCTION|XMLEXPR|SUBLINK) '

/**
 * One row: the state of the named tables, and whether each name still leads
 * to the table looked at. The catalogs are read with the snapshot of the
 * transaction, the name lookup is not: after the lock, a table that was
 * replaced since the snapshot shows as another oid.
 */
function trustQuery(tables: readonly LedgerTable[]) {
  return sql`WITH trusted AS (
  SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolsuper OR r.rolname ${eq} ${literal(LEDGER_OWNER_ROLE)}
), ns AS (
  SELECT n.oid, n.nspowner, pg_catalog.has_schema_privilege(n.oid, 'USAGE') AS usable
    FROM pg_catalog.pg_namespace n WHERE n.nspname ${eq} 'exponetdb'
), t AS (
  SELECT w.name, ns.oid AS nsoid, ns.nspowner, ns.usable, c.oid, c.relowner, c.relkind, c.relispartition, c.relrowsecurity
    FROM pg_catalog.unnest(ARRAY[${join(
      tables.map((name) => literal(name)),
      sql`, `,
    )}]::pg_catalog.name[]) AS w(name)
    LEFT JOIN ns ON true
    LEFT JOIN pg_catalog.pg_class c ON c.relnamespace ${eq} ns.oid AND c.relname ${eq} w.name
)
SELECT pg_catalog.bool_and(t.oid IS NOT NULL) AS present,
       pg_catalog.bool_and(coalesce(t.nspowner ${eq} ANY (ARRAY(SELECT oid FROM trusted))
         AND t.relowner ${eq} ANY (ARRAY(SELECT oid FROM trusted)), false)) AS owned,
       pg_catalog.bool_and(coalesce(t.relkind ${eq} 'r' AND NOT t.relispartition AND NOT t.relrowsecurity
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits h WHERE h.inhparent ${eq} t.oid OR h.inhrelid ${eq} t.oid)
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite w WHERE w.ev_class ${eq} t.oid)
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index i
                          WHERE i.indrelid ${eq} t.oid AND (i.indexprs IS NOT NULL OR i.indpred IS NOT NULL))
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_statistic_ext s
                          WHERE s.stxrelid ${eq} t.oid AND s.stxexprs IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger g JOIN pg_catalog.pg_proc p ON p.oid ${eq} g.tgfoid
                          WHERE g.tgrelid ${eq} t.oid
                            AND (g.tgqual IS NOT NULL OR NOT p.proowner ${eq} ANY (ARRAY(SELECT oid FROM trusted))))
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                          WHERE d.refclassid ${eq} ANY (ARRAY['pg_catalog.pg_proc'::pg_catalog.regclass, 'pg_catalog.pg_operator'::pg_catalog.regclass,
                                                             'pg_catalog.pg_type'::pg_catalog.regclass]::pg_catalog.oid[])
                            AND ((d.classid ${eq} 'pg_catalog.pg_constraint'::pg_catalog.regclass
                                  AND d.objid ${eq} ANY (ARRAY(SELECT k.oid FROM pg_catalog.pg_constraint k WHERE k.conrelid ${eq} t.oid)))
                              OR (d.classid ${eq} 'pg_catalog.pg_attrdef'::pg_catalog.regclass
                                  AND d.objid ${eq} ANY (ARRAY(SELECT f.oid FROM pg_catalog.pg_attrdef f WHERE f.adrelid ${eq} t.oid)))))
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k
                          WHERE k.conrelid ${eq} t.oid AND k.contype ${eq} 'c'
                            AND k.conbin::pg_catalog.text OPERATOR(pg_catalog.~) ${literal(CALLS)})
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attrdef f
                          WHERE f.adrelid ${eq} t.oid AND f.adbin::pg_catalog.text OPERATOR(pg_catalog.~) ${literal(CALLS)}
                            AND NOT pg_catalog.pg_get_expr(f.adbin, f.adrelid) ${eq} ANY (ARRAY['clock_timestamp()', 'now()']))
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type y ON y.oid ${eq} a.atttypid
                          WHERE a.attrelid ${eq} t.oid AND a.attnum OPERATOR(pg_catalog.>) 0 AND NOT a.attisdropped
                            AND (a.attgenerated OPERATOR(pg_catalog.<>) ''
                              OR y.typnamespace OPERATOR(pg_catalog.<>) 'pg_catalog'::pg_catalog.regnamespace)), false)) AS plain,
       pg_catalog.bool_and(coalesce(t.usable AND pg_catalog.has_table_privilege(t.oid, 'SELECT'), false)) AS readable,
       pg_catalog.bool_and(coalesce(CASE WHEN t.usable
         THEN pg_catalog.to_regclass(pg_catalog.concat('exponetdb.', t.name))::pg_catalog.oid ${eq} t.oid END, false)) AS current
  FROM t`
}

async function look(
  reader: CatalogReader,
  tables: readonly LedgerTable[],
  locked: boolean,
): Promise<LedgerTrust> {
  const row = (await reader.query(trustQuery(tables)))[0]
  if (row?.bool('present') !== true) return 'absent'
  if (!row.bool('owned')) return 'owner'
  if (!row.bool('plain')) return 'shape'
  if (locked && !row.bool('current')) return 'shape'
  if (!row.bool('readable')) return 'privilege'
  return 'trusted'
}

// A read-only transaction object lives exactly as long as its transaction, and so do its locks.
const checked = new WeakMap<ReadOnlyTransaction, Set<LedgerTable>>()

/**
 * Looks at the named ledger tables inside an open transaction and, when it
 * answers `trusted`, holds each of them until the transaction ends: looked
 * at, locked, looked at again. Under the lock nobody can replace, rename or
 * hand over the table (its schema only the trusted owner can rename), and what a read evaluates (indexes, statistics) only
 * its trusted owner can attach. A transaction that writes the ledger takes
 * the lock of a writer, which keeps triggers from being added as well.
 */
export async function ledgerTrust(
  reader: CatalogReader,
  tables: readonly LedgerTable[],
  use: LedgerUse = 'read',
): Promise<LedgerTrust> {
  const known = reader instanceof ReadOnlyTransaction ? checked.get(reader) : undefined
  const open = tables.filter((name) => known?.has(name) !== true)
  if (open.length === 0) return 'trusted'
  const before = await look(reader, open, false)
  if (before !== 'trusted') return before
  await reader.query(
    sql`LOCK TABLE ${join(
      open.map((name) => sql`exponetdb.${ident(name)}`),
      sql`, `,
    )} IN ${use === 'read' ? sql`ACCESS SHARE` : sql`ROW EXCLUSIVE`} MODE`,
  )
  const after = await look(reader, open, true)
  if (after === 'trusted' && reader instanceof ReadOnlyTransaction) {
    checked.set(reader, new Set([...(known ?? []), ...open]))
  }
  return after
}

/** {@link ledgerTrust}, refusing everything but `trusted`. Every use of a ledger table starts here. */
export async function requireLedger(
  reader: CatalogReader,
  tables: readonly LedgerTable[],
  use: LedgerUse = 'read',
): Promise<void> {
  const trust = await ledgerTrust(reader, tables, use)
  switch (trust) {
    case 'trusted':
      return
    case 'absent':
      throw new TargetError('TARGET_IDENTITY_MISMATCH', 'marker_missing')
    case 'privilege':
      throw new TargetError('PERMISSION_DENIED', 'insufficient_privilege')
    default:
      throw new TargetError('TARGET_IDENTITY_MISMATCH', 'ledger_not_trusted')
  }
}
