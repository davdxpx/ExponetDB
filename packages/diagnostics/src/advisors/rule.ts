import type { Queryable } from '@exponetdb/control-store'
import {
  ALWAYS_EXCLUDED_SCHEMAS,
  sql,
  type TargetSession,
  type TrustedSql,
} from '@exponetdb/postgres'
import type { TargetRecord } from '@exponetdb/registry'
import { clip } from '../findings.ts'
import { arrayParam } from '../live.ts'
import { displayIdent } from '../objects.ts'

/** What a rule of the advisor catalog is, and what the rules share (`catalog.ts` lists them). */
export type AdvisorCategory = 'security' | 'performance' | 'operations' | 'change_safety'
export type AdvisorLevel = 'info' | 'warning' | 'critical'
export type Evidence = Record<string, string | number | boolean | null>

export interface AdvisorFinding {
  readonly rule: string
  readonly category: AdvisorCategory
  readonly level: AdvisorLevel
  readonly object: string | null
  readonly message: string
  readonly remediation: string
  readonly evidence: Evidence
  readonly draft: 'none' | 'migration_draft'
}

/**
 * Why a rule did not run. The API's reasons are the contract's
 * (`needs_node`, `version_unsupported`, `not_permitted`, `timeout`,
 * `error`); `stats_window_short` (the unused-index rule before the
 * statistics count 7 days) is recorded as such in the Control Store and
 * answered as `error`, the contract having no closer reason.
 */
export type SkipReason =
  | 'needs_node'
  | 'version_unsupported'
  | 'not_permitted'
  | 'timeout'
  | 'error'
  | 'stats_window_short'

export interface RuleEnv {
  readonly session: TargetSession
  readonly store: Queryable
  readonly target: TargetRecord
  /** The project's managed scope: `null` includes every non-system schema. */
  readonly include: readonly string[] | null
  /** Excluded schemas, ExponetDB's and the system's always among them. */
  readonly exclude: readonly string[]
  readonly nowMs: number
}

export type FactsResult<F> =
  | { readonly facts: F; readonly complete: boolean }
  | { readonly skipped: SkipReason }

export interface AdvisorRule<F = unknown> {
  readonly id: string
  readonly category: AdvisorCategory
  /** Findings at most per run; more are cut (`complete: false`: open findings are not cleared). */
  readonly cap: number
  facts(env: RuleEnv): Promise<FactsResult<F>>
  evaluate(facts: F, env: Pick<RuleEnv, 'nowMs'>): AdvisorFinding[]
}

/** Findings of one rule at most per run. */
export const RULE_FINDING_CAP = 100

// ----- shared helpers -----

export const SCOPE = (ns: TrustedSql) =>
  sql`(($1::text[] IS NULL OR ${ns}.nspname = ANY($1::text[]))
     AND NOT (${ns}.nspname = ANY($2::text[])) AND ${ns}.nspname NOT LIKE 'pg\\_%')`

export function scopeParams(env: RuleEnv): [string | null, string] {
  return [
    env.include === null ? null : arrayParam(env.include),
    arrayParam([...new Set([...env.exclude, ...ALWAYS_EXCLUDED_SCHEMAS])]),
  ]
}

/** `schema.name`, each part quoted when it is not a plain lower-case name. */
export const qualifiedLabel = (schema: string, name: string): string =>
  `${displayIdent(clip(schema, 63))}.${displayIdent(clip(name, 63))}`

export const text = (v: string, max = 256) => clip(v, max)

export async function rows<T>(
  env: RuleEnv,
  statement: TrustedSql,
  params: readonly (string | number | boolean | null)[],
  map: (r: Awaited<ReturnType<TargetSession['query']>>[number]) => T,
  cap: number,
): Promise<FactsResult<T[]>> {
  const result = await env.session.query(statement, [...params, cap + 1])
  return { facts: result.slice(0, cap).map(map), complete: result.length <= cap }
}

export const finding = (
  rule: { readonly id: string; readonly category: AdvisorCategory },
  level: AdvisorLevel,
  object: string | null,
  message: string,
  remediation: string,
  evidence: Evidence,
  draft: 'none' | 'migration_draft' = 'none',
): AdvisorFinding => ({
  rule: rule.id,
  category: rule.category,
  level,
  object: object === null ? null : clip(object, 512),
  message: clip(message, 1024),
  remediation: clip(remediation, 2048),
  evidence,
  draft,
})

/** From and where of the privileges that other roles hold on the table `c`. */
export const GRANTS_TO_OTHERS = sql`pg_catalog.aclexplode(c.relacl) a
   LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
  WHERE a.grantee <> c.relowner AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
    AND coalesce(g.rolname::text, '') NOT LIKE 'exponetdb\\_%'`
