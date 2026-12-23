import { formatUtc, type Readable } from '@exponetdb/ui-patterns'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useApi } from '../../lib/api/context.tsx'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { classifyFailure } from '../../lib/query/errors.ts'
import { type QueryLike, readFailureOf } from '../../lib/query/readable.ts'
import { useSettled } from '../fleet/settled.ts'
import { isTargetPath } from '../target/params.ts'
import type { Target } from '../target/queries.ts'
import { isTargetId } from '../target-ops/ids.ts'
import { findingsQuery, operationsQuery } from '../target-ops/keys.ts'
import { useTargetPath } from '../target-ops/links.ts'
import { historyQuery } from '../target-overview/keys.ts'
import {
  changeEntries,
  healthEntries,
  mergeTimeline,
  problemEntries,
  type Show,
  shortPauses,
  type Timeline,
  type TimelinePart,
} from './timeline.ts'

export interface TimelineRead extends Timeline {
  /** What ends the list: the parts whose older pages are not read yet. */
  readonly endedBy: readonly MessageKey[]
  /** Problems found before this time are not read: one that ended since may be missing. */
  readonly problemsBackToMs?: number | undefined
  readonly health?: {
    /** The first health sample kept, `null` when there is none. */
    readonly since: string | null
    readonly bucketSeconds: number
    /** Pauses of the sampling that are too short to be listed. */
    readonly shortPauses: number
  }
}

export interface OlderEntries {
  readonly load: () => void
  readonly loading: boolean
  /** Why the last older page could not be read. */
  readonly failure?: string
}

export type TimelineState = {
  readonly busy: boolean
  readonly refetch: () => void
  /** Reads the next page of whatever ends the list; absent when everything was read. */
  readonly older?: OlderEntries
} & (
  | { readonly readable: Readable<TimelineRead> }
  /** Every read was refused for lack of this permission. */
  | { readonly denied: string }
)

/** One read, the permission it takes, and what it is called when it does not answer. */
interface Source {
  readonly what: MessageKey
  readonly permission: string
  readonly query: QueryLike<unknown>
}

/** The slowest of the reads is asked again every minute; two missed turns make the list old. */
const STALE_AFTER_MS = 3 * 60_000

const CHANGES = { what: 'timeline.what.changes', permission: 'targets.read' } as const
const PROBLEMS = { what: 'timeline.what.problems', permission: 'diagnostics.read' } as const
const HEALTH = { what: 'timeline.what.health', permission: 'diagnostics.read' } as const

const HISTORY = { kind: 'preset', range: '14d' } as const

/**
 * The timeline of a database. The reads are independent: one that fails or is not permitted is
 * named as missing while the others show, and the list is called empty only when all of them
 * answered. Only the reads the chosen part needs are waited for.
 */
export function useTimeline(target: Target, show: Show | undefined): TimelineState {
  const { client } = useApi()
  const path = useTargetPath()
  const wantsChanges = show !== 'problems'
  const wantsProblems = show !== 'changes'
  const operations = useInfiniteQuery({
    ...operationsQuery(client, target.id),
    enabled: wantsChanges && isTargetId(target.id),
  })
  const findings = useInfiniteQuery({
    ...findingsQuery(client, path, { state: 'all' }),
    enabled: wantsProblems && isTargetPath(path),
  })
  const health = useQuery({
    ...historyQuery(client, path, HISTORY),
    enabled: wantsProblems && isTargetPath(path),
  })
  const settledOperations = useSettled(newestRead(operations))
  const settledFindings = useSettled(newestRead(findings))
  const settledHealth = useSettled(health)

  const queries = [
    ...(wantsChanges ? [operations] : []),
    ...(wantsProblems ? [findings, health] : []),
  ]
  const sources: readonly Source[] = [
    ...(wantsChanges ? [{ ...CHANGES, query: settledOperations }] : []),
    ...(wantsProblems
      ? [
          { ...PROBLEMS, query: settledFindings },
          { ...HEALTH, query: settledHealth },
        ]
      : []),
  ]

  const changes = wantsChanges
    ? pagedPart(
        settledOperations,
        operations.hasNextPage,
        changeEntries,
        (operation) => operation.createdAt,
      )
    : undefined
  const problems = wantsProblems
    ? pagedPart(
        settledFindings,
        findings.hasNextPage,
        problemEntries,
        (finding) => finding.firstSeenAt,
      )
    : undefined
  const history = wantsProblems ? settledHealth.data : undefined
  const timeline = mergeTimeline([
    ...(changes === undefined ? [] : [changes]),
    ...(problems === undefined ? [] : [problems]),
    ...(history === undefined ? [] : [{ entries: healthEntries(history) }]),
  ])

  // The pages that end the list: loading any other one would not make it longer.
  const ends = [
    { part: changes, query: operations, what: CHANGES.what },
    { part: problems, query: findings, what: PROBLEMS.what },
  ].filter(
    ({ part }) => part?.readBackToMs !== undefined && part.readBackToMs === timeline.readBackToMs,
  )
  const pageFailure = ends.find(({ query }) => query.isFetchNextPageError)?.query.error
  const state = {
    busy: queries.some((query) => query.isFetching),
    refetch: () => {
      for (const query of queries) void query.refetch()
    },
    ...(ends.length === 0
      ? {}
      : {
          older: {
            load: () => {
              for (const { query } of ends) void readOlder(query)
            },
            loading: ends.some(({ query }) => query.isFetchingNextPage),
            ...(pageFailure == null ? {} : { failure: classifyFailure(pageFailure).message }),
          },
        }),
  }
  const denied = deniedAll(sources)
  if (denied !== undefined) return { ...state, denied }
  return {
    ...state,
    readable: readableOf(
      sources,
      {
        ...timeline,
        endedBy: ends.map(({ what }) => what),
        problemsBackToMs: problems?.readBackToMs,
        ...(history === undefined
          ? {}
          : {
              health: {
                since: history.firstSampleAt,
                bucketSeconds: history.bucketSeconds,
                shortPauses: shortPauses(history),
              },
            }),
      },
      history?.gapsTruncated === true
        ? [
            t('timeline.missing.pauses', {
              time: formatUtc(history.gaps.at(-1)?.to ?? history.from) ?? '',
            }),
          ]
        : [],
    ),
  }
}

/** A failed older page says nothing about what is shown: it is told at the button that asked. */
function newestRead<T>(query: QueryLike<T> & { readonly isFetchNextPageError: boolean }) {
  return {
    data: query.data,
    dataUpdatedAt: query.dataUpdatedAt,
    isError: query.isError && !query.isFetchNextPageError,
    error: query.isFetchNextPageError ? null : query.error,
  }
}

/**
 * An older page counts as an answer of the whole read, so it would clear the word that the newest
 * page could not be read again. After such a failure the newest page is read first.
 */
async function readOlder(query: {
  readonly isError: boolean
  readonly isFetchNextPageError: boolean
  readonly refetch: () => Promise<{ readonly isError: boolean }>
  readonly fetchNextPage: () => Promise<unknown>
}): Promise<void> {
  if (query.isError && !query.isFetchNextPageError && (await query.refetch()).isError) return
  await query.fetchNextPage()
}

/**
 * The pages read so far as one part, complete back to the last item when the server has more. The
 * server can answer an empty page with more to come (it examines a limited number of rows a call,
 * and lists only those the person may see): then nothing but the time of the read is covered.
 */
function pagedPart<I>(
  query: {
    readonly data: { readonly pages: readonly { readonly items: readonly I[] }[] } | undefined
    readonly dataUpdatedAt: number
  },
  more: boolean,
  entries: (items: readonly I[]) => TimelinePart['entries'],
  time: (item: I) => string,
): TimelinePart | undefined {
  if (query.data === undefined) return undefined
  const items = query.data.pages.flatMap((page) => page.items)
  const last = items.findLast((item) => !Number.isNaN(Date.parse(time(item))))
  return {
    entries: entries(items),
    ...(more
      ? { readBackToMs: last === undefined ? query.dataUpdatedAt : Date.parse(time(last)) }
      : {}),
  }
}

/** The permission every read was refused for, when all of them were. */
function deniedAll(sources: readonly Source[]): string | undefined {
  const refused = sources.every(
    ({ query }) =>
      query.data === undefined &&
      query.isError &&
      classifyFailure(query.error).kind === 'not_permitted',
  )
  return refused ? [...new Set(sources.map(({ permission }) => permission))].join(', ') : undefined
}

function readableOf(
  sources: readonly Source[],
  value: TimelineRead,
  cut: readonly string[],
): Readable<TimelineRead> {
  if (sources.some(({ query }) => query.data === undefined && !query.isError)) {
    return { state: 'loading' }
  }
  const answered = sources.filter(({ query }) => query.data !== undefined)
  const incomplete = answered.length < sources.length || cut.length > 0
  const missing = [
    ...sources.flatMap(({ what, permission, query }) => {
      if (!query.isError || (query.data !== undefined && !incomplete)) return []
      const failure = classifyFailure(query.error)
      const words = { what: t(what), reason: failure.message }
      if (query.data !== undefined) return [t('timeline.missing.old', words)]
      return failure.kind === 'not_permitted'
        ? [t('timeline.missing.denied', { what: words.what, permission })]
        : [t('timeline.missing.failed', words)]
    }),
    ...cut,
  ]
  if (answered.length === 0) {
    const error = readFailureOf(sources[0]?.query.error)
    return {
      state: 'failed',
      error: sources.length === 1 ? error : { code: error.code, message: missing.join(' ') },
    }
  }
  const observedAt = new Date(
    Math.min(...answered.map(({ query }) => query.dataUpdatedAt)),
  ).toISOString()
  if (missing.length > 0) return { state: 'partial', value, source: 'cached', observedAt, missing }
  // Everything was read once: an answer that got old, or whose refresh failed, is an earlier read.
  const failed = answered.find(({ query }) => query.isError)
  if (failed !== undefined || Date.now() - Date.parse(observedAt) > STALE_AFTER_MS) {
    return {
      state: 'stale',
      value,
      source: 'cached',
      observedAt,
      ...(failed === undefined ? {} : { error: readFailureOf(failed.query.error) }),
    }
  }
  return { state: 'ready', value, source: 'cached', observedAt }
}
