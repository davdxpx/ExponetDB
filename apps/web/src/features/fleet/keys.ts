import type { OperationState } from '@exponetdb/sdk/operations'
import { queryOptions } from '@tanstack/react-query'
import type { ApiClient } from '../../lib/api/client.ts'
import type { LooseEnds } from './verdict.ts'

/**
 * Query keys and options of the fleet overview: the fleet counts, the newest
 * open critical findings, the changes and the health of ExponetDB itself.
 * None depends on the number of targets.
 */
export const fleetKeys = {
  fleet: ['fleet', 'counts'] as const,
  critical: ['fleet', 'critical-findings'] as const,
  controlPlane: ['fleet', 'control-plane'] as const,
  work: ['fleet', 'needs-attention'] as const,
  looseEnds: ['fleet', 'loose-ends'] as const,
  recent: ['fleet', 'recent-changes'] as const,
}

/** How often the overview asks again. */
export const FLEET_POLL_MS = 30_000
/** The critical findings the overview lists. */
export const CRITICAL_LIMIT = 5
/** The operations the overview lists as stopped for a person. */
export const WORK_LIMIT = 5
/** The newest changes the overview lists. */
export const RECENT_LIMIT = 6
/** A part counted longer ago than this shows as stale. */
export const PART_STALE_AFTER_MS = 120_000
/** How long a change that failed or did not pass its check stays in the overview's answer. */
export const ENDED_WINDOW_MS = 48 * 60 * 60_000
/** A change that waits to start, or is being checked, for longer than this is worth a look. */
export const SLOW_AFTER_MS = 30 * 60_000
/**
 * The list is ordered by when a change was made, not by when it ended, so a page proves nothing
 * about older changes by itself. One made this long ago that ends only now was counted as running
 * or stopped until a person dealt with it; that is the one case the answer does not wait for.
 */
export const MADE_WINDOW_MS = 14 * 24 * 60 * 60_000
const OPEN_LIMIT = 20
const ENDED_LIMIT = 50

export function fleetQuery(client: ApiClient) {
  return queryOptions({
    queryKey: fleetKeys.fleet,
    queryFn: ({ signal }) => client.operation('getFleet', { signal }),
    refetchInterval: FLEET_POLL_MS,
  })
}

export function criticalFindingsQuery(client: ApiClient) {
  return queryOptions({
    queryKey: fleetKeys.critical,
    queryFn: ({ signal }) =>
      client.operation('listFindings', {
        query: { severity: 'critical', state: 'open', limit: CRITICAL_LIMIT },
        signal,
      }),
    refetchInterval: FLEET_POLL_MS,
  })
}

export function workQueueQuery(client: ApiClient) {
  return queryOptions({
    queryKey: fleetKeys.work,
    queryFn: ({ signal }) =>
      client.operation('listOperations', {
        query: { state: 'needs_attention', limit: WORK_LIMIT },
        signal,
      }),
    refetchInterval: FLEET_POLL_MS,
  })
}

export function recentChangesQuery(client: ApiClient) {
  return queryOptions({
    queryKey: fleetKeys.recent,
    queryFn: ({ signal }) =>
      client.operation('listOperations', { query: { limit: RECENT_LIMIT }, signal }),
    refetchInterval: FLEET_POLL_MS,
  })
}

/** Not older than `ms`; a time that cannot be read counts as recent, never as gone. */
const within = (time: string, ms: number, now: number): boolean => !(Date.parse(time) < now - ms)

/**
 * The changes the fleet's counts leave out and an honest "all right" must know: those that failed
 * or did not pass their check lately, those whose outcome is still unknown, and those that wait
 * to start or are being checked for too long. Small reads, however many changes there are.
 */
export function looseEndsQuery(client: ApiClient) {
  return queryOptions({
    queryKey: fleetKeys.looseEnds,
    queryFn: async ({ signal }): Promise<LooseEnds> => {
      const list = (state: OperationState, limit: number) =>
        client.operation('listOperations', { query: { state, limit }, signal })
      const [unsettled, queued, verifying, failed, unproven] = await Promise.all([
        list('needs_reconciliation', OPEN_LIMIT),
        list('queued', OPEN_LIMIT),
        list('verifying', OPEN_LIMIT),
        list('failed', ENDED_LIMIT),
        list('verification_failed', ENDED_LIMIT),
      ])
      const now = Date.now()
      const recent = (page: typeof failed) =>
        page.items.filter((item) => within(item.updatedAt, ENDED_WINDOW_MS, now)).length
      const cutShort = (page: typeof failed) => {
        const oldest = page.items.at(-1)
        return (
          page.nextCursor !== null &&
          (oldest === undefined || within(oldest.createdAt, MADE_WINDOW_MS, now))
        )
      }
      return {
        unsettled: unsettled.items.length,
        slow: [...queued.items, ...verifying.items].filter(
          (item) => !within(item.updatedAt, SLOW_AFTER_MS, now),
        ).length,
        failed: recent(failed),
        unproven: recent(unproven),
        more:
          [unsettled, queued, verifying].some((page) => page.nextCursor !== null) ||
          cutShort(failed) ||
          cutShort(unproven),
      }
    },
    refetchInterval: FLEET_POLL_MS,
  })
}

export function controlPlaneQuery(client: ApiClient) {
  return queryOptions({
    queryKey: fleetKeys.controlPlane,
    queryFn: ({ signal }) => client.operation('getInstallationHealth', { signal }),
    refetchInterval: FLEET_POLL_MS,
  })
}
