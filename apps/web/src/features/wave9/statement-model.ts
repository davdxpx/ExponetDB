import type { TimeSeriesPoint } from '@exponetdb/ui-patterns'
import type { ResponseOf } from '../../lib/api/client.ts'
import type { ObjectKey } from '../schema/object-key.ts'

/** Pure helpers of the statement page: its address, and the server's points as chart points. */
export type StatementHistory = ResponseOf<'getStatementHistory'>
export type StatementAdvice = ResponseOf<'getStatementAdvice'>
export type Proposal = StatementAdvice['proposals'][number]
export type HistoryPoint = StatementHistory['points'][number]

export const HISTORY_RANGES = ['24h', '7d', '30d', '1y'] as const
export type HistoryRange = (typeof HISTORY_RANGES)[number]
export const DEFAULT_HISTORY_RANGE: HistoryRange = '7d'

export interface StatementSearch {
  readonly range?: HistoryRange
  readonly role?: string
}

/** PostgreSQL's `queryid` as text: a signed 64-bit number. */
export function isPgQueryId(value: string): boolean {
  return /^-?[0-9]{1,20}$/.test(value)
}

/** The page's search parameters; anything outside their grammar is dropped. */
export function statementSearch(raw: Record<string, unknown>): StatementSearch {
  const range = HISTORY_RANGES.find((r) => r === raw['range'])
  // The router reads a role named like a number as a number.
  const value = raw['role']
  const role = typeof value === 'number' ? String(value) : value
  return {
    ...(range === undefined ? {} : { range }),
    ...(typeof role === 'string' && role.length > 0 && role.length <= 63 ? { role } : {}),
  }
}

/** The page of a statement below the performance page of its target. */
export function statementHref(performanceHref: string, queryId: string, role?: string): string {
  const query = role === undefined ? '' : `?${new URLSearchParams({ role }).toString()}`
  return `${performanceHref}/${queryId}${query}`
}

/**
 * A proposal as the text of a new draft: its SQL, with the way back as a
 * comment above it. A name with a line break would end the comment, so the
 * way back is left out then (the page shows it all the same).
 */
export function draftText(proposal: Pick<Proposal, 'sql' | 'rollbackSql'>): string {
  const sql = proposal.sql ?? ''
  const back = proposal.rollbackSql
  return back === null || /[\r\n]/.test(back) ? sql : `-- The way back (down.sql): ${back}\n${sql}`
}

/** One metric as chart points: an interval without a value is a gap with its reason, never zero. */
export function chartPoints(
  points: readonly HistoryPoint[],
  metric: 'meanTimeMs' | 'calls',
  words: (state: Exclude<HistoryPoint['state'], 'measured'>) => string,
): TimeSeriesPoint[] {
  return points.map((p) => ({
    time: p.from,
    values: { [metric]: p[metric] },
    ...(p.state === 'measured' ? {} : { gaps: { [metric]: words(p.state) } }),
  }))
}

/** A name as PostgreSQL quotes it for display: bare when simple, else in double quotes. */
const IDENT = '([a-z_][a-z0-9_$]*|"(?:[^"]|"")+")'
const TABLE_LABEL = new RegExp(`^${IDENT}\\.${IDENT}(?: \\(${IDENT}\\))?$`)

/**
 * The table a proposal or a note is about, from its label `schema.table` or `schema.table (column)`,
 * or `undefined` when the label does not name a table that was found.
 */
export function tableOfAdvice(entry: {
  readonly object: string | null
  readonly code?: string
}): ObjectKey | undefined {
  // The name of an unresolved table can belong to a view, or to nothing.
  if (entry.object === null || entry.code === 'table_unresolved') return undefined
  const [, schema, table] = TABLE_LABEL.exec(entry.object) ?? []
  if (schema === undefined || table === undefined) return undefined
  return { kind: 'table', key: [unquoted(schema), unquoted(table)] }
}

const unquoted = (ident: string): string =>
  ident.startsWith('"') ? ident.slice(1, -1).replaceAll('""', '"') : ident
