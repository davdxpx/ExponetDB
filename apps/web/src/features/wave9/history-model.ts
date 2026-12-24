import type { TimeSeriesPoint } from '@exponetdb/ui-patterns'
import type { ResponseOf } from '../../lib/api/client.ts'

/** Pure helpers of the two history pages below Performance: addresses, chart points. */
export type ActivityHistory = ResponseOf<'getActivityHistory'>
export type StorageHistory = ResponseOf<'getStorageHistory'>
export type TableHistory = ResponseOf<'getTableHistory'>
export type HistorySampling = ActivityHistory['sampling']

export const ACTIVITY_RANGES = ['24h', '7d', '30d', '90d'] as const
export type ActivityRange = (typeof ACTIVITY_RANGES)[number]
export const STORAGE_RANGES = ['30d', '90d', '1y'] as const
export type StorageRange = (typeof STORAGE_RANGES)[number]

export interface ActivitySearch {
  readonly range?: ActivityRange
}

export function activitySearch(raw: Record<string, unknown>): ActivitySearch {
  const range = ACTIVITY_RANGES.find((r) => r === raw['range'])
  return range === undefined ? {} : { range }
}

export interface GrowthSearch {
  readonly range?: StorageRange
  /** One table, by schema and name; both or neither. */
  readonly schema?: string
  readonly table?: string
}

const nameOf = (value: unknown): string | undefined => {
  // The router reads a name that is a number, or `true`, as that value.
  const text = typeof value === 'number' || typeof value === 'boolean' ? String(value) : value
  return typeof text === 'string' && text.length > 0 && text.length <= 63 ? text : undefined
}

export function growthSearch(raw: Record<string, unknown>): GrowthSearch {
  const range = STORAGE_RANGES.find((r) => r === raw['range'])
  const schema = nameOf(raw['schema'])
  const table = nameOf(raw['table'])
  return {
    ...(range === undefined ? {} : { range }),
    ...(schema === undefined || table === undefined ? {} : { schema, table }),
  }
}

/** The address of the growth page, for one table or for all. The router reads values as JSON. */
export function growthHref(base: string, search: GrowthSearch): string {
  const quoted = (value: string): string =>
    // A name such as `42` or `true` would come back as another type; quotes keep it a text.
    /^[A-Za-z_][^"]*$/.test(value) && !['true', 'false', 'null'].includes(value)
      ? value
      : JSON.stringify(value)
  const query = new URLSearchParams({
    ...(search.range === undefined ? {} : { range: search.range }),
    ...(search.schema === undefined || search.table === undefined
      ? {}
      : { schema: quoted(search.schema), table: quoted(search.table) }),
  }).toString()
  return query === '' ? base : `${base}?${query}`
}

/** Several values of each point as chart points; a missing one is a gap with its reason. */
export function seriesPoints<P>(
  points: readonly P[],
  timeOf: (point: P) => string,
  read: Readonly<Record<string, (point: P, index: number) => number | null>>,
  why: (point: P) => string,
): TimeSeriesPoint[] {
  return points.map((point, index) => {
    const values: Record<string, number | null> = {}
    const gaps: Record<string, string> = {}
    for (const [key, get] of Object.entries(read)) {
      const value = get(point, index)
      values[key] = value
      if (value === null) gaps[key] = why(point)
    }
    return { time: timeOf(point), values, gaps }
  })
}

/** The largest known value, or null when none is known. */
export function largest(values: readonly (number | null)[]): number | null {
  const known = values.filter((v) => v !== null)
  return known.length === 0 ? null : Math.max(...known)
}

/** The sum of the known values, or null when none is known. */
export function total(values: readonly (number | null)[]): number | null {
  const known = values.filter((v) => v !== null)
  return known.length === 0 ? null : known.reduce((sum, v) => sum + v, 0)
}

/**
 * The points without the running interval while nothing was tried in it yet: the next sample is
 * still to come, so it is not a gap.
 */
export function withoutPending<P>(
  points: readonly P[],
  tried: (point: P) => boolean,
): readonly P[] {
  const last = points.at(-1)
  return last === undefined || tried(last) ? points : points.slice(0, -1)
}
