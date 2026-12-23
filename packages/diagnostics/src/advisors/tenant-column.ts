import { sql, type TrustedSql } from '@exponetdb/postgres'
import { clip } from '../findings.ts'
import { displayIdent } from '../objects.ts'
import type { AdvisorFinding, AdvisorRule, Evidence, FactsResult, RuleEnv } from './catalog.ts'

/**
 * A table without row level security although most tables with the same column
 * are held by a policy that refers to it
 * ([performance.md §4](../../../../exponetdb-docs/10-observability/performance.md#4-advisors)).
 *
 * Which column separates tenants is not known and not guessed from its name:
 * the policies of the other tables say it. Even then the table can be meant for
 * everyone, so this is a proposal (`info`) with its reason, never a defect.
 * Tables that other roles may use have `rls_disabled_with_grants`, which asks
 * for the same; they are left out here. A partition is left out as well: its
 * parent is the table to look at.
 */
export interface TenantColumnFact {
  readonly schema: string
  readonly name: string
  readonly column: string
  /** Tables whose policies refer to the column, and all tables that have it. */
  readonly held: number
  readonly tables: number
}

/** What every rule of the catalog shares; handed over, because the catalog imports this file. */
export interface RuleTools {
  readonly scope: (namespace: TrustedSql) => TrustedSql
  readonly scopeParams: (env: RuleEnv) => readonly [string | null, string]
  /** From and where of the privileges other roles hold on `c`. */
  readonly grantsToOthers: TrustedSql
  readonly label: (schema: string, name: string) => string
}

export const TENANT_COLUMN_CAP = 100
/** Fewer tables than this are no custom of the database. */
export const TENANT_COLUMN_MIN_HELD = 3

export function tenantColumnWithoutRls(tools: RuleTools): AdvisorRule<TenantColumnFact[]> {
  const id = 'tenant_column_without_rls'
  const category = 'security'
  // A policy depends on each column its two expressions name (pg_depend).
  const statement = sql`WITH candidates AS (
  SELECT c.oid, c.relname, n.nspname, c.relrowsecurity, c.relacl, c.relowner, a.attname, a.atttypid,
         c.relrowsecurity AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_policy p
             JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = p.oid
              AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid = c.oid
              AND d.refobjsubid = a.attnum
            WHERE p.polrelid = c.oid) AS held
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
   WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND ${tools.scope(sql`n`)}
), columns AS (
  SELECT attname, atttypid, count(*) FILTER (WHERE held)::int AS held, count(*)::int AS tables
    FROM candidates GROUP BY attname, atttypid
), open AS (
  SELECT DISTINCT ON (c.oid) c.nspname::text AS schema, c.relname::text AS name,
         c.attname::text AS column_name, k.held, k.tables
    FROM candidates c JOIN columns k ON k.attname = c.attname AND k.atttypid = c.atttypid
   WHERE NOT c.relrowsecurity AND k.held >= $3 AND k.held * 2 > k.tables
     AND NOT EXISTS (SELECT 1 FROM ${tools.grantsToOthers})
   ORDER BY c.oid, k.held DESC, c.attname
)
SELECT schema, name, column_name, held, tables FROM open ORDER BY schema, name LIMIT $4`
  return {
    id,
    category,
    cap: TENANT_COLUMN_CAP,
    async facts(env): Promise<FactsResult<TenantColumnFact[]>> {
      const found = await env.session.query(statement, [
        ...tools.scopeParams(env),
        TENANT_COLUMN_MIN_HELD,
        TENANT_COLUMN_CAP + 1,
      ])
      return {
        facts: found.slice(0, TENANT_COLUMN_CAP).map((r) => ({
          schema: r.text('schema'),
          name: r.text('name'),
          column: r.text('column_name'),
          held: r.int('held'),
          tables: r.int('tables'),
        })),
        complete: found.length <= TENANT_COLUMN_CAP,
      }
    },
    evaluate: (facts) =>
      facts.map((f): AdvisorFinding => {
        const evidence: Evidence = {
          column: displayIdent(clip(f.column, 63)),
          tablesHeldByIt: f.held,
          tablesWithIt: f.tables,
        }
        return {
          rule: id,
          category,
          level: 'info',
          object: `table ${tools.label(f.schema, f.name)}`,
          message: `Row level security is off, although policies that refer to a column of the same name and type hold ${f.held} of the ${f.tables} tables that have it. Whether this table should be held too is not known: it may be meant for everyone.`,
          remediation: `Look at the column ${evidence['column']}. If it says whose row it is, enable row level security and add a policy on it through a migration, and force it if the application is the owner of the table. If every role may see every row, nothing is to do.`,
          evidence,
          draft: 'none',
        }
      }),
  }
}
