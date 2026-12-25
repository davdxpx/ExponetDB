import { sql } from '@exponetdb/postgres'
import { clip } from '../findings.ts'
import { displayIdent } from '../objects.ts'
import {
  type AdvisorRule,
  finding,
  GRANTS_TO_OTHERS,
  qualifiedLabel,
  RULE_FINDING_CAP,
  rows,
  SCOPE,
  scopeParams,
  text,
} from './rule.ts'

/**
 * A table without row level security although most tables with the same column
 * have a policy that refers to it
 * ([performance.md §4](../../../../exponetdb-docs/10-observability/performance.md#4-advisors)).
 *
 * Which column says whose row it is cannot be known: a policy can refer to a
 * mark for deleted rows as well. So every such column is counted, at most five
 * are named, and the finding is a proposal (`info`) with its reason, never a
 * defect. Tables with a grant to another role have `rls_disabled_with_grants`,
 * which asks for the same; they are left out (one with grants on single columns
 * only is not, that rule does not see it), and so are partitions and other children, whose parent is the
 * table to look at, and the tables of an extension.
 */
export interface TenantColumnFact {
  readonly schema: string
  readonly name: string
  /** The first columns in question, the one that most policies refer to first, and how many there are. */
  readonly columns: readonly string[]
  readonly total: number
  /** Of the first column: tables with a policy that refers to it, and all that have it. */
  readonly referring: number
  readonly tables: number
}

/** With fewer tables than this it is no custom of the database. */
const MIN_REFERRING = 3
const COLUMNS_NAMED = 5

// The tables to compare, `c` in `n`: managed, no child of another, not of an extension.
const COMPARED = sql`c.relkind IN ('r', 'p') AND ${SCOPE(sql`n`)}
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid)
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend e
                      WHERE e.classid = 'pg_catalog.pg_class'::regclass AND e.objid = c.oid AND e.deptype = 'e')`

// A policy depends on each column its two expressions name (pg_depend). Starts from those columns,
// which are few, and looks for their names in the other tables; the columns nobody refers to, up to
// 1600 in each table, are never carried through a sort. Tables are joined by oid, over the index of
// pg_class: the planner takes a CTE for one row, and would walk a list of all tables for each column.
const STATEMENT = sql`WITH referred AS MATERIALIZED (
  SELECT DISTINCT p.polrelid AS rel, d.refobjsubid AS num
    FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = p.oid
     AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid = p.polrelid AND d.refobjsubid > 0
), kinds AS MATERIALIZED (
  SELECT a.attname, a.atttypid, count(*) AS referring
    FROM referred r
    JOIN pg_catalog.pg_class c ON c.oid = r.rel AND c.relrowsecurity
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = r.rel AND a.attnum = r.num AND NOT a.attisdropped
   WHERE ${COMPARED}
   GROUP BY a.attname, a.atttypid HAVING count(*) >= $3
), holding AS MATERIALIZED (
  SELECT c.oid, a.attname, k.referring, count(*) OVER (PARTITION BY a.attname, a.atttypid) AS tables,
         NOT c.relrowsecurity AND NOT EXISTS (SELECT 1 FROM ${GRANTS_TO_OTHERS}) AS open
    FROM kinds k
    JOIN pg_catalog.pg_attribute a ON a.attname = k.attname AND a.atttypid = k.atttypid
     AND a.attnum > 0 AND NOT a.attisdropped
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE ${COMPARED}
), ranked AS (
  SELECT h.oid, h.attname, h.referring, h.tables, count(*) OVER (PARTITION BY h.oid) AS total,
         row_number() OVER (PARTITION BY h.oid ORDER BY h.referring DESC, h.attname) AS rank
    FROM holding h WHERE h.open AND h.referring * 2 > h.tables
)
SELECT n.nspname::text AS schema, c.relname::text AS name,
       pg_catalog.to_json(pg_catalog.array_agg(r.attname::text ORDER BY r.rank)) AS columns,
       max(r.total)::int AS total,
       (max(r.referring) FILTER (WHERE r.rank = 1))::int AS referring,
       (max(r.tables) FILTER (WHERE r.rank = 1))::int AS tables
  FROM ranked r JOIN pg_catalog.pg_class c ON c.oid = r.oid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE r.rank <= $4 GROUP BY c.oid, n.nspname, c.relname ORDER BY n.nspname, c.relname LIMIT $5`

export const tenantColumnWithoutRls: AdvisorRule<TenantColumnFact[]> = {
  id: 'tenant_column_without_rls',
  category: 'security',
  cap: RULE_FINDING_CAP,
  facts: (env) =>
    rows(
      env,
      STATEMENT,
      [...scopeParams(env), MIN_REFERRING, COLUMNS_NAMED],
      (r) => ({
        schema: r.text('schema'),
        name: r.text('name'),
        columns: r.jsonArray('columns').map(String),
        total: r.int('total'),
        referring: r.int('referring'),
        tables: r.int('tables'),
      }),
      RULE_FINDING_CAP,
    ),
  evaluate: (facts) =>
    facts.map((f) =>
      finding(
        tenantColumnWithoutRls,
        'info',
        `table ${qualifiedLabel(f.schema, f.name)}`,
        `Row level security is off, although ${f.referring} of the ${f.tables} managed tables with a column of the same name and type have it on, with a policy that refers to that column. Whether this table should have one too is not known: it may be meant for everyone.`,
        'Look at the columns named in the evidence. If one of them says whose row it is, enable row level security through a migration, with a policy on that column unless the table has one already; without FORCE ROW LEVEL SECURITY the owner of the table still sees every row. If everyone may see every row, there is nothing to do.',
        {
          columns: text(f.columns.map((c) => displayIdent(clip(c, 63))).join(', ')),
          columnCount: f.total,
          tablesWithPolicyOnIt: f.referring,
          tablesWithIt: f.tables,
        },
      ),
    ),
}
