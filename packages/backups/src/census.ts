import type { DrillComparison, RestoreCounts } from '@exponetdb/contracts'
import { isJsonObject, type JsonObject, type JsonValue } from '@exponetdb/kernel'

/**
 * What a restore brought back, judged from the node's census (`run.status@2`):
 * a backup counts as proven only once it was restored and counted. The node
 * fails a cluster without a table; the Control Plane adds what only it knows,
 * which databases the backup must hold. Pure.
 */

/** A registered database the restored cluster must hold. */
export interface ExpectedDatabase {
  readonly name: string
  /** A production target's database: one without a table is a failed restore, not an empty one. */
  readonly tables: boolean
}

export interface CensusCheck {
  readonly check: 'census' | 'databases_present'
  readonly outcome: 'passed' | 'failed' | 'error'
  readonly detail: string
  readonly counts?: RestoreCounts
}

const COUNTS = ['tables', 'emptyTables', 'rows', 'grants', 'policies'] as const

/** The node's census with its totals; undefined when it is missing or not whole. */
export function countsOf(census: JsonValue | undefined): RestoreCounts | undefined {
  if (!isJsonObject(census) || !Array.isArray(census['databases'])) return undefined
  const whole = (v: JsonValue | undefined): v is number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  if (!whole(census['roles'])) return undefined
  const databases: RestoreCounts['databases'] = []
  for (const d of census['databases']) {
    if (!isJsonObject(d) || typeof d['name'] !== 'string') return undefined
    if (COUNTS.some((key) => !whole(d[key]))) return undefined
    databases.push({
      name: d['name'],
      tables: d['tables'] as number,
      emptyTables: d['emptyTables'] as number,
      rows: d['rows'] as number,
      grants: d['grants'] as number,
      policies: d['policies'] as number,
    })
  }
  const sum = (key: 'tables' | 'rows') => databases.reduce((n, d) => n + d[key], 0)
  return { tables: sum('tables'), rows: sum('rows'), roles: census['roles'], databases }
}

/** The two checks of a counted restore, from the node's own check and its numbers. */
export function censusChecks(
  nodeCheck: JsonObject | undefined,
  census: JsonValue | undefined,
  expected: readonly ExpectedDatabase[],
): CensusCheck[] {
  const counts = countsOf(census)
  const said = typeof nodeCheck?.['detail'] === 'string' ? nodeCheck['detail'] : null
  if (counts === undefined) {
    const outcome = nodeCheck?.['outcome'] === 'failed' ? 'failed' : 'error'
    return [
      { check: 'census', outcome, detail: said ?? 'the restored cluster was not counted' },
      { check: 'databases_present', outcome: 'error', detail: 'nothing was counted' },
    ]
  }
  const counted: CensusCheck = {
    check: 'census',
    // Never passed on the node's word alone when the numbers say zero.
    outcome:
      counts.tables === 0 ? 'failed' : nodeCheck?.['outcome'] === 'passed' ? 'passed' : 'failed',
    detail:
      said ??
      `${counts.tables} tables, ${counts.rows} rows in ${counts.databases.length} databases`,
    counts,
  }
  const found = new Map(counts.databases.map((d) => [d.name, d]))
  const missing = expected.filter((e) => !found.has(e.name)).map((e) => e.name)
  const empty = expected
    .filter((e) => e.tables && found.get(e.name)?.tables === 0)
    .map((e) => e.name)
  const problems = [
    ...(missing.length === 0 ? [] : [`missing or not countable: ${missing.join(', ')}`]),
    ...(empty.length === 0 ? [] : [`without a table: ${empty.join(', ')}`]),
  ]
  return [
    counted,
    {
      check: 'databases_present',
      outcome: problems.length === 0 ? 'passed' : 'failed',
      detail: cut(
        problems.length === 0
          ? `${expected.length} registered databases found`
          : problems.join('; '),
      ),
    },
  ]
}

/**
 * A row's count has no "before": the source knows only how many rows a table
 * has now, and a database that grew since the restored point is no fault of
 * the backup. So both numbers are recorded, and rows fail a drill in one case
 * only: not a single one came back where the source has this many, though the
 * whole archive was replayed.
 */
const ROWS_EXPECTED_FROM = 1000

export interface ComparisonCheck extends DrillComparison {
  readonly check: 'source_comparison'
}

/**
 * The restored cluster against the running one it came from. The source
 * (`postgres.census@1`) counts apart what it last changed before the restored
 * state ended: the backup must hold at least as many. What the source dropped,
 * created or changed since never fails a drill. Numbers are compared, not names.
 */
export function compareWithSource(
  census: JsonValue | undefined,
  source: JsonObject | undefined,
  facts: {
    readonly host: 'source' | 'other'
    readonly provesServerLoss: boolean
    readonly observedAt: string
    /** The drill stopped at a chosen time: a table may have been filled only after it. */
    readonly pointInTime?: boolean
    readonly unread?: string
  },
): ComparisonCheck {
  const check = 'source_comparison' as const
  const { host, provesServerLoss } = facts
  const restored = countsOf(census)
  const ended = isJsonObject(census) ? census['nextTransactionId'] : undefined
  if (restored === undefined || typeof ended !== 'number') {
    return {
      check,
      host,
      provesServerLoss,
      source: null,
      outcome: 'not_run',
      detail: 'nothing was counted',
    }
  }
  if (source === undefined) {
    return {
      check,
      host,
      provesServerLoss,
      source: null,
      outcome: 'not_run',
      detail: facts.unread ?? 'the source cluster was not read',
    }
  }
  const n = (o: JsonObject, key: string) => {
    const v = o[key]
    if (typeof v !== 'number') throw new TypeError(`the census of the source has no ${key}`)
    return v
  }
  const databases = (source['databases'] as JsonValue[]).filter(isJsonObject)
  const stated = databases.map((d) => ({
    name: String(d['name']),
    tables: n(d, 'tables'),
    estimatedRows: n(d, 'estimatedRows'),
    grants: n(d, 'grants'),
    policies: n(d, 'policies'),
  }))
  const recorded = {
    observedAt: facts.observedAt,
    tables: stated.reduce((sum, d) => sum + d.tables, 0),
    estimatedRows: stated.reduce((sum, d) => sum + d.estimatedRows, 0),
    roles: n(source, 'roles'),
    databases: stated,
  }
  if (n(source, 'nextTransactionId') < ended) {
    return {
      check,
      host,
      provesServerLoss,
      source: recorded,
      outcome: 'not_run',
      detail:
        'the source cluster is behind the restored state (it was restored to an earlier point), so the two cannot be compared',
    }
  }
  const problems: string[] = []
  const less = (what: string, have: number, need: number) => {
    if (have < need) problems.push(`${what}: ${have} restored, ${need} expected`)
  }
  less('roles', restored.roles, n(source, 'rolesBefore'))
  const found = new Map(restored.databases.map((d) => [d.name, d]))
  for (const d of databases) {
    if (d['before'] !== true) continue
    const name = String(d['name'])
    const r = found.get(name)
    if (r === undefined) {
      problems.push(`${name}: not restored`)
      continue
    }
    less(`${name} tables`, r.tables, n(d, 'tablesBefore'))
    less(`${name} grants`, r.grants, n(d, 'grantsBefore'))
    less(`${name} policies`, r.policies, n(d, 'policiesBefore'))
    const rows = n(d, 'estimatedRowsBefore')
    if (facts.pointInTime !== true && rows >= ROWS_EXPECTED_FROM && r.rows === 0) {
      problems.push(`${name} rows: none restored, about ${rows} in the source`)
    }
  }
  return {
    check,
    host,
    provesServerLoss,
    source: recorded,
    outcome: problems.length === 0 ? 'passed' : 'failed',
    detail: cut(
      problems.length === 0
        ? `no fewer roles, tables, grants and policies than the source had at the restored point: ${restored.tables} tables restored, ${recorded.tables} in the source now`
        : problems.join('; '),
    ),
  }
}

/** At most 512 characters, never half of one: that is no JSON text PostgreSQL stores. */
function cut(text: string): string {
  return [...text].slice(0, 512).join('')
}

/** SQL: the restore of a drill row `d` was counted and the count passed. */
export const DRILL_COUNTED = `EXISTS (SELECT 1 FROM backups.restores counted
  WHERE counted.restore_id = d.restore_id
    AND counted.checks @> '[{"check": "census", "outcome": "passed"}]'::jsonb)`
