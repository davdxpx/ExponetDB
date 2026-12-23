import type { Readable } from '@exponetdb/ui-patterns'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useApi } from '../../lib/api/context.tsx'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { classifyFailure } from '../../lib/query/errors.ts'
import { readFailureOf } from '../../lib/query/readable.ts'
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
  LISTED_GAP_SECONDS,
  mergeTimeline,
  problemEntries,
  type Show,
  type Timeline,
  type TimelinePart,
} from './timeline.ts'

export interface TimelineRead extends Timeline {
  /** Problems that began before the list ends are not all read: one that ended since may be missing. */
  readonly olderProblems: boolean
  /** The first health sample kept, `null` when there is none, absent when health was not read. */
  readonly healthSince?: string | null
  /** Pauses of the sampling that are too short to be listed. */
  readonly shortGaps: number
}

export interface TimelineState {
  readonly readable: Readable<TimelineRead>
  readonly busy: boolean
  readonly refetch: () => void
  /** Reads the next page of whatever ends the list; absent when everything was read. */
  readonly loadOlder?: () => void
  readonly loadingOlder: boolean
}

/** One read, and what is said when it does not answer. */
interface Source {
  readonly what: MessageKey
  readonly query: ReturnType<typeof useSettled<unknown>>
}

/** The slowest of the reads is asked again every minute; two missed turns make the list old. */
const STALE_AFTER_MS = 3 * 60_000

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
  const settledOperations = useSettled(operations)
  const settledFindings = useSettled(findings)
  const settledHealth = useSettled(health)

  const queries = [
    ...(wantsChanges ? [operations] : []),
    ...(wantsProblems ? [findings, health] : []),
  ]
  const sources: readonly Source[] = [
    ...(wantsChanges ? [{ what: 'timeline.what.changes', query: settledOperations } as const] : []),
    ...(wantsProblems
      ? [
          { what: 'timeline.what.problems', query: settledFindings } as const,
          { what: 'timeline.what.health', query: settledHealth } as const,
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
    { part: changes, query: operations },
    { part: problems, query: findings },
  ].filter(
    ({ part }) =>
      part?.completeFromMs !== undefined && part.completeFromMs === timeline.completeFromMs,
  )
  return {
    readable: readableOf(sources, {
      ...timeline,
      olderProblems: problems?.completeFromMs !== undefined,
      ...(history === undefined ? {} : { healthSince: history.firstSampleAt }),
      shortGaps:
        history?.gaps.filter((gap) => gap.durationSeconds < LISTED_GAP_SECONDS).length ?? 0,
      ...(history?.gapsTruncated === true ? { gapsTruncated: true } : {}),
    }),
    busy: queries.some((query) => query.isFetching),
    refetch: () => {
      for (const query of queries) void query.refetch()
    },
    ...(ends.length === 0
      ? {}
      : {
          loadOlder: () => {
            for (const { query } of ends) void query.fetchNextPage()
          },
        }),
    loadingOlder: ends.some(({ query }) => query.isFetchingNextPage),
  }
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
  const last = items.at(-1)
  return {
    entries: entries(items),
    ...(more
      ? { completeFromMs: last === undefined ? query.dataUpdatedAt : Date.parse(time(last)) }
      : {}),
  }
}

function readableOf(
  sources: readonly Source[],
  value: TimelineRead & { readonly gapsTruncated?: boolean },
): Readable<TimelineRead> {
  if (sources.some(({ query }) => query.data === undefined && !query.isError)) {
    return { state: 'loading' }
  }
  const answered = sources.filter(({ query }) => query.data !== undefined)
  const first = sources[0]
  if (answered.length === 0 && first !== undefined) {
    return { state: 'failed', error: readFailureOf(first.query.error) }
  }
  const incomplete = answered.length < sources.length || value.gapsTruncated === true
  const missing = [
    ...sources.flatMap(({ what, query }) => {
      if (!query.isError || (query.data !== undefined && !incomplete)) return []
      const failure = classifyFailure(query.error)
      const words = { what: t(what), reason: failure.message }
      if (query.data !== undefined) return [t('timeline.missing.old', words)]
      return failure.kind === 'not_permitted'
        ? [t('timeline.missing.denied', { what: words.what })]
        : [t('timeline.missing.failed', words)]
    }),
    ...(value.gapsTruncated === true ? [t('timeline.missing.gaps')] : []),
  ]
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
