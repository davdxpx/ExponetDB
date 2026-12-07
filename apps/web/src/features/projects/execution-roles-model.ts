import type { ResponseOf } from '../../lib/api/client.ts'

/**
 * The execution roles of a project (ADR-0034) as the page shows them: pure
 * functions over `getProjectExecutionRoles`, the URL filter of the
 * exceptions, and the checks a form makes before it asks for a plan (the
 * server checks again; these only spare a round trip). Unit-tested.
 */
export type ProjectExecutionRoles = ResponseOf<'getProjectExecutionRoles'>
export type ExecutionRoleEnvironment = ProjectExecutionRoles['environments'][number]
export type ExecutionRoleException = ProjectExecutionRoles['exceptions'][number]

export const EXCEPTION_FILTERS = ['active', 'all'] as const
export type ExceptionFilter = (typeof EXCEPTION_FILTERS)[number]

/** `show` of the address: `all` or, for anything else, `active`. */
export function exceptionFilterOf(value: unknown): ExceptionFilter {
  return value === 'all' ? 'all' : 'active'
}

/** What an exception means now: it excuses (active), it excuses nothing (expired or revoked). */
export type ExceptionStanding = 'active' | 'expired' | 'revoked'

export function standingOf(exception: ExecutionRoleException): ExceptionStanding {
  if (exception.state === 'revoked') return 'revoked'
  return exception.expired ? 'expired' : 'active'
}

/** The exceptions the filter shows: newest declaration first; active ones only for `active`. */
export function shownExceptions(
  exceptions: readonly ExecutionRoleException[],
  filter: ExceptionFilter,
): readonly ExecutionRoleException[] {
  return exceptions
    .filter((exception) => filter === 'all' || exception.state === 'active')
    .sort((a, b) => b.declaredAt.localeCompare(a.declaredAt))
}

/** One alias of an environment: the project's role, the role bound here (if any) and the one used. */
export interface AliasRow {
  readonly alias: string
  readonly projectRole: string | undefined
  readonly bound: string | undefined
  readonly effective: string | undefined
}

/** Every alias of the project map and of the environment, sorted, with where its role comes from. */
export function aliasRows(
  defaults: Readonly<Record<string, string>>,
  environment: ExecutionRoleEnvironment,
): readonly AliasRow[] {
  const aliases = new Set([
    ...Object.keys(defaults),
    ...Object.keys(environment.bindings),
    ...Object.keys(environment.effective),
  ])
  return [...aliases].sort().map((alias) => ({
    alias,
    projectRole: own(defaults, alias),
    bound: own(environment.bindings, alias),
    effective: own(environment.effective, alias),
  }))
}

function own(record: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

const encoder = new TextEncoder()
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused on purpose
const CONTROL = /[\u0000-\u001f\u007f]/u
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused on purpose
const REASON_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u

export type RoleProblem = 'empty' | 'tooLong' | 'control' | 'reserved'

/** The first problem of a PostgreSQL role name an execution role may take, or `undefined`. */
export function roleProblem(role: string): RoleProblem | undefined {
  if (role.length === 0) return 'empty'
  if (encoder.encode(role).length > 63) return 'tooLong'
  if (CONTROL.test(role)) return 'control'
  if (role.startsWith('pg_') || role.startsWith('exponetdb_')) return 'reserved'
  return undefined
}

export type ReasonProblem = 'short' | 'long' | 'control'

/** A reason between `min` and 1,000 characters, line breaks and tabs allowed, no other control character. */
export function reasonProblem(reason: string, min: number): ReasonProblem | undefined {
  if (reason.trim().length < min) return 'short'
  if (reason.length > 1000) return 'long'
  if (REASON_CONTROL.test(reason)) return 'control'
  return undefined
}

const DATE = /^\d{4}-\d{2}-\d{2}$/

/** A review date (`YYYY-MM-DD`) that is a real date after `today`, or why not. */
export function reviewDateProblem(value: string, today: string): 'invalid' | 'past' | undefined {
  if (value === '') return undefined
  if (!DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) return 'invalid'
  if (new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) return 'invalid'
  return value <= today ? 'past' : undefined
}

/**
 * The bindings to send from the form: an alias whose field is empty or equal
 * to the project's role takes the project's role (no binding); an empty map
 * removes every binding of the environment.
 */
export function bindingsToSend(
  defaults: Readonly<Record<string, string>>,
  fields: Readonly<Record<string, string>>,
): Record<string, string> {
  const roles: Record<string, string> = {}
  for (const [alias, value] of Object.entries(fields)) {
    const role = value.trim()
    if (role === '' || role === own(defaults, alias)) continue
    roles[alias] = role
  }
  return roles
}
