import type { PlanSource } from '../plans/plan-model.ts'
import { EXECUTION_ALIAS } from '../sql/sql-model.ts'

/** What a verify revision must send so its apply checksum stays the one that was applied. */
export interface AppliedExecution {
  /** The project defaults that reproduce the applied execution block (`ProjectDefaults`). */
  readonly defaults: {
    readonly role: string
    readonly searchPath: readonly string[]
    readonly lockTimeout: string
    readonly statementTimeout: string
  }
}

export type AppliedExecutionRead =
  | { readonly kind: 'known'; readonly value: AppliedExecution }
  /** The plan does not say it unambiguously: no item, or several aliases name the same role. */
  | { readonly kind: 'unknown' }

type Json = Readonly<Record<string, unknown>>
const obj = (v: unknown): Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {}
const SCHEMA = /^[a-z_][a-z0-9_$]{0,62}$/
const MS_MAX = 6 * 60 * 60 * 1000

/**
 * The execution a migration was applied with, from the plan that applied it (REV-WEB1 round 4):
 * the migration's materialized role, search path and timeouts, and the alias the plan's
 * execution-role map gives that role. A verify revision sends these as its defaults, read-only,
 * so the stored manifest and the applied checksum cannot differ by what the form holds. When the
 * plan does not name exactly one alias for the role, or a value is not of its shape, the
 * execution is unknown and the form stores nothing.
 */
export function appliedExecutionOf(
  plan: Pick<PlanSource, 'kind' | 'change'>,
  migrationId: string,
): AppliedExecutionRead {
  if (plan.kind !== 'migration.apply' || plan.change === undefined) return { kind: 'unknown' }
  const content = obj(plan.change.content)
  const items = Array.isArray(content['migrations']) ? content['migrations'] : []
  const item = items.map(obj).find((candidate) => candidate['migrationId'] === migrationId)
  if (item === undefined) return { kind: 'unknown' }
  const role = item['executionRole']
  const searchPath = item['searchPath']
  const lock = item['lockTimeoutMs']
  const statement = item['statementTimeoutMs']
  const roles = obj(obj(content['expectedState'])['executionRoles'])
  const aliases = Object.entries(roles)
    .filter(([, value]) => value === role)
    .map(([alias]) => alias)
  const ms = (v: unknown): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MS_MAX
  if (
    typeof role !== 'string' ||
    aliases.length !== 1 ||
    !EXECUTION_ALIAS.test(aliases[0] ?? '') ||
    !Array.isArray(searchPath) ||
    searchPath.length === 0 ||
    !searchPath.every((s) => typeof s === 'string' && SCHEMA.test(s)) ||
    !ms(lock) ||
    !ms(statement)
  ) {
    return { kind: 'unknown' }
  }
  return {
    kind: 'known',
    value: {
      defaults: {
        role: aliases[0] as string,
        searchPath: searchPath as string[],
        lockTimeout: `${lock}ms`,
        statementTimeout: `${statement}ms`,
      },
    },
  }
}
