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
} from './rule.ts'

/**
 * A table without row level security although most tables with the same column
 * have a policy that refers to it
 * ([performance.md §4](../../../../exponetdb-docs/10-observability/performance.md#4-advisors)).
 *
 * Which column says whose row it is cannot be known: a policy can refer to a
 * mark for deleted rows as well. So every such column is named, and the finding
 * is a proposal (`info`) with its reason, never a defect. Tables that other
 * roles may use have `rls_disabled_with_grants`, which asks for the same; they
 * are left out, and so are partitions and other children, whose parent is the
 * table to look at, and the tables of an extension.
 */
export interface TenantColumnFact {
  readonly schema: string
  readonly name: string
  /** The columns in question, the one that most policies refer to first. */
  readonly columns: readonly string[]
  /** Of the first column: tables with a policy that refers to it, and all that have it. */
  readonly referring: number
  readonly tables: number
}

/** With fewer tables than this it is no custom of the database. */
const MIN_REFERRING = 3
const COLUMNS_NAMED = 5

// A policy depends on each column its two expressions name (pg_depend). Starts from the policies and
// counts in one pass: a join of the two would be planned badly before the catalog is analyzed.
const STATEMENT = sql`WITH referred AS MATERIALIZED (
  SELECT DISTINCT p.polrelid AS rel, d.refobjsubid AS num
    FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = p.oid
     AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid = p.polrelid AND d.refobjsubid > 0
), by_table AS MATERIALIZED (
  SELECT r.rel, pg_catalog.array_agg(r.num) AS nums FROM referred r GROUP BY r.rel
), managed AS MATERIALIZED (
  SELECT c.oid, n.nspname::text AS schema, c.relname::text AS name, c.relrowsecurity AS rls,
         NOT c.relrowsecurity AND NOT EXISTS (SELECT 1 FROM ${GRANTS_TO_OTHERS}) AS open
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'p') AND ${SCOPE(sql`n`)}
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid)
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend e
                      WHERE e.classid = 'pg_catalog.pg_class'::regclass AND e.objid = c.oid AND e.deptype = 'e')
), counted AS (
  SELECT m.oid, m.schema, m.name, m.open, a.attname::text AS column_name,
         count(*) FILTER (WHERE m.rls AND a.attnum = ANY(b.nums))
           OVER (PARTITION BY a.attname, a.atttypid) AS referring,
         count(*) OVER (PARTITION BY a.attname, a.atttypid) AS tables
    FROM managed m
    JOIN pg_catalog.pg_attribute a ON a.attrelid = m.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN by_table b ON b.rel = m.oid
)
SELECT schema, name,
       pg_catalog.to_json(pg_catalog.array_agg(column_name ORDER BY referring DESC, column_name)) AS columns,
       (pg_catalog.array_agg(referring ORDER BY referring DESC, column_name))[1]::int AS referring,
       (pg_catalog.array_agg(tables ORDER BY referring DESC, column_name))[1]::int AS tables
  FROM counted WHERE open AND referring >= $3 AND referring * 2 > tables
 GROUP BY oid, schema, name ORDER BY schema, name LIMIT $4`

export const tenantColumnWithoutRls: AdvisorRule<TenantColumnFact[]> = {
  id: 'tenant_column_without_rls',
  category: 'security',
  cap: RULE_FINDING_CAP,
  facts: (env) =>
    rows(
      env,
      STATEMENT,
      [...scopeParams(env), MIN_REFERRING],
      (r) => ({
        schema: r.text('schema'),
        name: r.text('name'),
        columns: r.jsonArray('columns').map(String),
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
        `Row level security is off, although ${f.referring} of the ${f.tables} managed tables with the same column have a policy that refers to it. Whether this table should have one too is not known: it may be meant for everyone.`,
        'Look at the columns named in the evidence. If one of them says whose row it is, enable row level security and add a policy on it through a migration; without FORCE ROW LEVEL SECURITY the owner of the table still sees every row. If everyone may see every row, there is nothing to do.',
        {
          columns: f.columns
            .slice(0, COLUMNS_NAMED)
            .map((c) => displayIdent(clip(c, 63)))
            .join(', '),
          columnCount: f.columns.length,
          tablesWithPolicyOnIt: f.referring,
          tablesWithIt: f.tables,
        },
      ),
    ),
}
