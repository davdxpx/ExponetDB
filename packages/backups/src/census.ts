import type { RestoreCounts } from '@exponetdb/contracts'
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
      // Cut between characters: half of one is no JSON text PostgreSQL stores.
      detail: [
        ...(problems.length === 0
          ? `${expected.length} registered databases found`
          : problems.join('; ')),
      ]
        .slice(0, 512)
        .join(''),
    },
  ]
}

/** SQL: the restore of a drill row `d` was counted and the count passed. */
export const DRILL_COUNTED = `EXISTS (SELECT 1 FROM backups.restores counted
  WHERE counted.restore_id = d.restore_id
    AND counted.checks @> '[{"check": "census", "outcome": "passed"}]'::jsonb)`
