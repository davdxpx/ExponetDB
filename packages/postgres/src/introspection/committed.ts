import type { CatalogReader, TargetSession } from '../session.ts'
import { join, sql, type TrustedSql } from '../sql.ts'
import type { ManagedScope } from './canonical.ts'
import { PIN_SETTINGS } from './queries.ts'

/**
 * What the other sessions of a database see of its schema while a migration's transaction is open
 * ([planning-and-apply.md §4.3](../../../../exponetdb-docs/04-migrations/planning-and-apply.md#43-transactional-migration)):
 * one digest per catalog over the raw rows of the managed scope. Read on a session of its own
 * before the migration and right before its commit, it is the same both times unless another
 * session committed a change: the migration's own are not visible yet.
 *
 * Two kinds of names a fingerprint renders are not in the rows of the scope: of what they refer to
 * outside it (a role, a server, a table of another schema), read as `names`, and the ownership of
 * sequences and extension members, read from `pg_depend`.
 *
 * Raw rows, because every `pg_get_…def` of a snapshot may lock the relation it describes, and
 * would wait for the migration that waits for this read. Left out is what PostgreSQL itself keeps
 * in these rows and no fingerprint holds (sizes, freezing, file numbers, hints): `VACUUM`,
 * `ANALYZE`, `CLUSTER`, `TRUNCATE` or `REINDEX` of an application is no change of the schema.
 * `REINDEX CONCURRENTLY` is one: it puts a new index in the place of the old one.
 */
export type CommittedSchema = ReadonlyMap<string, string>

const rows = (name: TrustedSql, from: TrustedSql, text: TrustedSql = sql`x::text`): TrustedSql =>
  sql`SELECT ${name} AS catalog, pg_catalog.count(*)::text || ':' ||
       COALESCE(pg_catalog.sum(pg_catalog.hashtextextended(${text}, 0)::numeric), 0)::text AS digest
  FROM ${from}`

const CLASS_ROW = sql`(pg_catalog.to_jsonb(x) - ARRAY['relfilenode', 'relpages', 'reltuples', 'relallvisible',
  'relallfrozen', 'reltoastrelid', 'relhasindex', 'relhasrules', 'relhastriggers', 'relhassubclass',
  'relfrozenxid', 'relminmxid', 'relispopulated'])::text`

const own = (catalog: TrustedSql, from: TrustedSql): TrustedSql =>
  sql`SELECT ${catalog}::regclass::oid AS classid, x.oid AS objid FROM ${from}`

/** Every object of the scope that can refer to one outside it. */
const OWN = join(
  [
    own(sql`'pg_catalog.pg_class'`, sql`rel x`),
    own(sql`'pg_catalog.pg_namespace'`, sql`ns x`),
    own(sql`'pg_catalog.pg_attrdef'`, sql`pg_catalog.pg_attrdef x JOIN rel ON rel.oid = x.adrelid`),
    own(sql`'pg_catalog.pg_trigger'`, sql`pg_catalog.pg_trigger x JOIN rel ON rel.oid = x.tgrelid`),
    own(
      sql`'pg_catalog.pg_rewrite'`,
      sql`pg_catalog.pg_rewrite x JOIN rel ON rel.oid = x.ev_class`,
    ),
    own(sql`'pg_catalog.pg_policy'`, sql`pg_catalog.pg_policy x JOIN rel ON rel.oid = x.polrelid`),
    own(
      sql`'pg_catalog.pg_constraint'`,
      sql`pg_catalog.pg_constraint x JOIN ns ON ns.oid = x.connamespace`,
    ),
    own(sql`'pg_catalog.pg_proc'`, sql`pg_catalog.pg_proc x JOIN ns ON ns.oid = x.pronamespace`),
    own(sql`'pg_catalog.pg_type'`, sql`pg_catalog.pg_type x JOIN ns ON ns.oid = x.typnamespace`),
    own(
      sql`'pg_catalog.pg_operator'`,
      sql`pg_catalog.pg_operator x JOIN ns ON ns.oid = x.oprnamespace`,
    ),
    own(
      sql`'pg_catalog.pg_opclass'`,
      sql`pg_catalog.pg_opclass x JOIN ns ON ns.oid = x.opcnamespace`,
    ),
    own(
      sql`'pg_catalog.pg_opfamily'`,
      sql`pg_catalog.pg_opfamily x JOIN ns ON ns.oid = x.opfnamespace`,
    ),
    own(
      sql`'pg_catalog.pg_collation'`,
      sql`pg_catalog.pg_collation x JOIN ns ON ns.oid = x.collnamespace`,
    ),
    own(
      sql`'pg_catalog.pg_statistic_ext'`,
      sql`pg_catalog.pg_statistic_ext x JOIN ns ON ns.oid = x.stxnamespace`,
    ),
    own(
      sql`'pg_catalog.pg_ts_config'`,
      sql`pg_catalog.pg_ts_config x JOIN ns ON ns.oid = x.cfgnamespace`,
    ),
    own(sql`'pg_catalog.pg_extension'`, sql`pg_catalog.pg_extension x`),
    own(sql`'pg_catalog.pg_event_trigger'`, sql`pg_catalog.pg_event_trigger x`),
    own(sql`'pg_catalog.pg_publication'`, sql`pg_catalog.pg_publication x`),
    own(sql`'pg_catalog.pg_publication_rel'`, sql`pg_catalog.pg_publication_rel x`),
    own(sql`'pg_catalog.pg_publication_namespace'`, sql`pg_catalog.pg_publication_namespace x`),
    own(sql`'pg_catalog.pg_default_acl'`, sql`pg_catalog.pg_default_acl x`),
    own(sql`'pg_catalog.pg_cast'`, sql`pg_catalog.pg_cast x`),
  ],
  sql` UNION ALL `,
)

/** What the scope refers to outside itself, each once; what lies inside shows in its own row. */
const OUTSIDE = sql`SELECT DISTINCT d.refclassid, d.refobjid, d.refobjsubid
  FROM pg_catalog.pg_depend d JOIN own o ON o.classid = d.classid AND o.objid = d.objid
 WHERE d.refobjid >= 16384
   AND NOT EXISTS (SELECT 1 FROM own i WHERE i.classid = d.refclassid AND i.objid = d.refobjid)`

/** The names of it. A temporary schema has another name in its own session, so it is left out. */
const NAMES = sql`(
  SELECT o.refclassid, o.refobjid, o.refobjsubid FROM outside o
  UNION ALL
  SELECT d.classid, d.objid, d.objsubid FROM pg_catalog.pg_depend d WHERE d.deptype = 'e'
  UNION ALL
  SELECT DISTINCT d.refclassid, d.refobjid, 0
    FROM pg_catalog.pg_shdepend d JOIN own o ON o.classid = d.classid AND o.objid = d.objid
   WHERE d.dbid = (SELECT b.oid FROM pg_catalog.pg_database b WHERE b.datname = pg_catalog.current_database())
) x, LATERAL pg_catalog.pg_identify_object(x.refclassid, x.refobjid, x.refobjsubid) i
 WHERE i.identity !~ '^pg_temp'`

/** Types outside it: labels and storage are rendered in the defaults and columns of the scope. */
const OUTSIDE_TYPES = sql`JOIN outside o ON o.refclassid = 'pg_catalog.pg_type'::regclass AND o.refobjid =`

const COMMITTED = sql`WITH ns AS MATERIALIZED (
  SELECT n.oid FROM pg_catalog.pg_namespace n
   WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'exponetdb')
     AND ($1::jsonb IS NULL OR n.nspname IN (SELECT pg_catalog.jsonb_array_elements_text($1::jsonb)))
     AND n.nspname NOT IN (SELECT pg_catalog.jsonb_array_elements_text($2::jsonb))),
rel AS MATERIALIZED (
  SELECT c.oid FROM pg_catalog.pg_class c JOIN ns ON ns.oid = c.relnamespace),
own AS MATERIALIZED (${OWN}),
outside AS MATERIALIZED (${OUTSIDE})
${join(
  [
    rows(sql`'pg_namespace'`, sql`pg_catalog.pg_namespace x JOIN ns ON ns.oid = x.oid`),
    rows(sql`'pg_class'`, sql`pg_catalog.pg_class x JOIN ns ON ns.oid = x.relnamespace`, CLASS_ROW),
    rows(
      sql`'pg_attribute'`,
      sql`pg_catalog.pg_attribute x JOIN rel ON rel.oid = x.attrelid`,
      sql`(pg_catalog.to_jsonb(x) - ARRAY['atthasmissing', 'attmissingval'])::text`,
    ),
    rows(sql`'pg_attrdef'`, sql`pg_catalog.pg_attrdef x JOIN rel ON rel.oid = x.adrelid`),
    rows(
      sql`'pg_index'`,
      sql`pg_catalog.pg_index x JOIN rel ON rel.oid = x.indrelid`,
      sql`(pg_catalog.to_jsonb(x) - ARRAY['indcheckxmin', 'indisclustered'])::text`,
    ),
    rows(sql`'pg_inherits'`, sql`pg_catalog.pg_inherits x JOIN rel ON rel.oid = x.inhrelid`),
    rows(sql`'pg_trigger'`, sql`pg_catalog.pg_trigger x JOIN rel ON rel.oid = x.tgrelid`),
    rows(sql`'pg_rewrite'`, sql`pg_catalog.pg_rewrite x JOIN rel ON rel.oid = x.ev_class`),
    rows(sql`'pg_policy'`, sql`pg_catalog.pg_policy x JOIN rel ON rel.oid = x.polrelid`),
    rows(sql`'pg_sequence'`, sql`pg_catalog.pg_sequence x JOIN rel ON rel.oid = x.seqrelid`),
    rows(
      sql`'pg_foreign_table'`,
      sql`pg_catalog.pg_foreign_table x JOIN rel ON rel.oid = x.ftrelid`,
    ),
    rows(sql`'pg_constraint'`, sql`pg_catalog.pg_constraint x JOIN ns ON ns.oid = x.connamespace`),
    rows(sql`'pg_proc'`, sql`pg_catalog.pg_proc x JOIN ns ON ns.oid = x.pronamespace`),
    rows(
      sql`'pg_aggregate'`,
      sql`pg_catalog.pg_aggregate x JOIN pg_catalog.pg_proc p ON p.oid = x.aggfnoid JOIN ns ON ns.oid = p.pronamespace`,
    ),
    rows(sql`'pg_type'`, sql`pg_catalog.pg_type x JOIN ns ON ns.oid = x.typnamespace`),
    rows(
      sql`'pg_enum'`,
      sql`pg_catalog.pg_enum x JOIN pg_catalog.pg_type t ON t.oid = x.enumtypid JOIN ns ON ns.oid = t.typnamespace`,
    ),
    rows(
      sql`'pg_range'`,
      sql`pg_catalog.pg_range x JOIN pg_catalog.pg_type t ON t.oid = x.rngtypid JOIN ns ON ns.oid = t.typnamespace`,
    ),
    rows(sql`'pg_operator'`, sql`pg_catalog.pg_operator x JOIN ns ON ns.oid = x.oprnamespace`),
    rows(sql`'pg_opclass'`, sql`pg_catalog.pg_opclass x JOIN ns ON ns.oid = x.opcnamespace`),
    rows(sql`'pg_opfamily'`, sql`pg_catalog.pg_opfamily x JOIN ns ON ns.oid = x.opfnamespace`),
    rows(
      sql`'pg_amop'`,
      sql`pg_catalog.pg_amop x JOIN pg_catalog.pg_opfamily f ON f.oid = x.amopfamily JOIN ns ON ns.oid = f.opfnamespace`,
    ),
    rows(
      sql`'pg_amproc'`,
      sql`pg_catalog.pg_amproc x JOIN pg_catalog.pg_opfamily f ON f.oid = x.amprocfamily JOIN ns ON ns.oid = f.opfnamespace`,
    ),
    rows(sql`'pg_collation'`, sql`pg_catalog.pg_collation x JOIN ns ON ns.oid = x.collnamespace`),
    rows(
      sql`'pg_statistic_ext'`,
      sql`pg_catalog.pg_statistic_ext x JOIN ns ON ns.oid = x.stxnamespace`,
    ),
    rows(sql`'pg_ts_config'`, sql`pg_catalog.pg_ts_config x JOIN ns ON ns.oid = x.cfgnamespace`),
    rows(
      sql`'pg_ts_config_map'`,
      sql`pg_catalog.pg_ts_config_map x JOIN pg_catalog.pg_ts_config c ON c.oid = x.mapcfg JOIN ns ON ns.oid = c.cfgnamespace`,
    ),
    rows(sql`'pg_extension'`, sql`pg_catalog.pg_extension x`),
    rows(sql`'pg_event_trigger'`, sql`pg_catalog.pg_event_trigger x`),
    rows(sql`'pg_publication'`, sql`pg_catalog.pg_publication x`),
    rows(sql`'pg_publication_rel'`, sql`pg_catalog.pg_publication_rel x`),
    rows(sql`'pg_publication_namespace'`, sql`pg_catalog.pg_publication_namespace x`),
    rows(
      sql`'pg_default_acl'`,
      sql`pg_catalog.pg_default_acl x WHERE x.defaclnamespace = 0 OR x.defaclnamespace IN (SELECT oid FROM ns)`,
    ),
    rows(sql`'pg_cast'`, sql`pg_catalog.pg_cast x`),
    rows(
      sql`'pg_depend'`,
      sql`pg_catalog.pg_depend x WHERE x.deptype = 'e' OR (x.deptype IN ('a', 'i')
          AND x.classid = 'pg_catalog.pg_class'::regclass AND x.refclassid = 'pg_catalog.pg_class'::regclass
          AND x.objid IN (SELECT q.seqrelid FROM pg_catalog.pg_sequence q JOIN rel ON rel.oid = q.seqrelid))`,
    ),
    rows(sql`'pg_enum outside'`, sql`pg_catalog.pg_enum x ${OUTSIDE_TYPES} x.enumtypid`),
    rows(
      sql`'pg_type outside'`,
      sql`pg_catalog.pg_type x ${OUTSIDE_TYPES} x.oid`,
      sql`pg_catalog.concat_ws('|', x.oid::text, x.typstorage::text, x.typcollation::text)`,
    ),
    rows(
      sql`'names'`,
      NAMES,
      sql`pg_catalog.concat_ws('|', x.refclassid::text, x.refobjid::text, x.refobjsubid::text, i.identity)`,
    ),
  ],
  sql` UNION ALL `,
)}`

/**
 * No parallel workers: their shared memory is small in many containers, and a read that fails there
 * would end a migration.
 */
const ALONE = sql`SELECT pg_catalog.set_config('max_parallel_workers_per_gather', '0', true)`

/** Reads it on a session that is not the migration's, in a transaction of its own. */
export async function committedSchema(
  session: TargetSession,
  scope: ManagedScope = {},
  options: { readonly statementTimeoutMs?: number } = {},
): Promise<CommittedSchema> {
  return session.readOnly((tx) => committedWithin(tx, scope), {
    statementTimeoutMs: options.statementTimeoutMs ?? 60_000,
  })
}

/**
 * The same as an open transaction sees it: with its own changes, before its commit. What the other
 * sessions see after the commit equals it unless another one changed something.
 */
export async function committedWithin(
  tx: CatalogReader,
  scope: ManagedScope,
): Promise<CommittedSchema> {
  await tx.query(PIN_SETTINGS)
  await tx.query(ALONE)
  const read = await tx.query(COMMITTED, [
    scope.includeSchemas === undefined ? null : JSON.stringify(scope.includeSchemas),
    JSON.stringify(scope.excludeSchemas ?? []),
  ])
  return new Map(read.map((r) => [r.text('catalog'), r.text('digest')]))
}

/** The catalogs that differ between two reads, sorted; empty when no other session changed any. */
export function changedCatalogs(before: CommittedSchema, now: CommittedSchema): string[] {
  const names = new Set([...before.keys(), ...now.keys()])
  return [...names].filter((n) => before.get(n) !== now.get(n)).sort()
}
