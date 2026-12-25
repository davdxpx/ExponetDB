import { queryOptions } from '@tanstack/react-query'
import type { ApiClient, ResponseOf } from '../../lib/api/client.ts'

/**
 * The reads of break-glass v2 (maturation BG-UI; contract
 * `packages/contracts/src/rest/breakglass.ts`): the availability for a
 * person on a target or a denied plan, the person's own grants, every grant
 * (owners and admins), one grant with its timeline, the in-product
 * notifications and the external channels. Every change invalidates
 * `breakGlassKeys.all`, so the banner, the lists and the availability are
 * read again together.
 */
export type Availability = ResponseOf<'getMyBreakGlassAvailability'>
export type GrantList = ResponseOf<'listBreakGlassGrants'>
export type GrantRecord = GrantList['items'][number]
export type GrantDetail = ResponseOf<'getBreakGlassGrant'>
export type Activation = ResponseOf<'activateBreakGlassOnTargets'>
export type ActivatedGrant = ResponseOf<'activateBreakGlass'>
export type NotificationList = ResponseOf<'listMyNotifications'>
export type InProductNotification = NotificationList['items'][number]
export type ChannelList = ResponseOf<'listNotificationChannels'>
export type Channel = ChannelList['items'][number]

export type StateFilter = 'all' | 'active' | 'ended'
export type ReviewFilter = 'all' | 'due' | 'overdue' | 'open' | 'done'
export type InboxFilter = 'unacknowledged' | 'all'

export interface GrantFilters {
  readonly state: StateFilter
  readonly review: ReviewFilter
}

export const GRANT_PAGE_LIMIT = 200
/** The banner reads again on this period (a grant can start or end on any page). */
export const BANNER_REFRESH_MS = 30_000

export const breakGlassKeys = {
  all: ['break-glass'] as const,
  availability: (by: 'plan' | 'target', id: string) =>
    ['break-glass', 'availability', by, id] as const,
  mine: (state: 'active' | 'all') => ['break-glass', 'mine', state] as const,
  grants: (filters: GrantFilters) =>
    ['break-glass', 'grants', filters.state, filters.review] as const,
  targetGrants: (target: string) => ['break-glass', 'target', target] as const,
  grant: (grantId: string) => ['break-glass', 'grant', grantId] as const,
  notifications: (state: InboxFilter) => ['break-glass', 'notifications', state] as const,
  channels: ['break-glass', 'channels'] as const,
}

export function availabilityQuery(client: ApiClient, by: 'plan' | 'target', id: string) {
  return queryOptions({
    queryKey: breakGlassKeys.availability(by, id),
    queryFn: ({ signal }) =>
      client.operation('getMyBreakGlassAvailability', {
        query: by === 'plan' ? { plan: id } : { target: id },
        signal,
      }),
    // A waiting grant becomes usable while the plan page is open.
    refetchInterval: (query) =>
      (query.state.data?.waitingGrant ?? null) === null ? false : BANNER_REFRESH_MS,
  })
}

/**
 * A grant in its objection window is read again on the banner's period: it can open, be released
 * or be revoked by someone else while the page is open.
 */
function whileWaiting(...grants: readonly (GrantRecord | undefined)[]): number | false {
  return grants.some((grant) => grant?.objectionWindow?.waiting === true)
    ? BANNER_REFRESH_MS
    : false
}

export function myGrantsQuery(client: ApiClient, state: 'active' | 'all') {
  return queryOptions({
    queryKey: breakGlassKeys.mine(state),
    queryFn: ({ signal }) =>
      client.operation('listMyBreakGlassGrants', {
        query: state === 'active' ? { state: 'active', limit: 50 } : { limit: 50 },
        signal,
      }),
    refetchInterval: (query) => whileWaiting(...(query.state.data?.items ?? [])),
  })
}

/** The list query of the filters: `ended` reads the three ended states and merges them. */
export function grantsQuery(client: ApiClient, filters: GrantFilters) {
  const review =
    filters.review === 'all'
      ? {}
      : filters.review === 'open' || filters.review === 'done'
        ? { review: filters.review }
        : { reviewState: filters.review }
  return queryOptions({
    queryKey: breakGlassKeys.grants(filters),
    queryFn: async ({ signal }): Promise<GrantList> => {
      if (filters.state !== 'ended') {
        return client.operation('listBreakGlassGrants', {
          query: {
            ...(filters.state === 'active' ? { state: 'active' as const } : {}),
            ...review,
            limit: GRANT_PAGE_LIMIT,
          },
          signal,
        })
      }
      const pages = await Promise.all(
        (['expired', 'revoked', 'used_up'] as const).map((state) =>
          client.operation('listBreakGlassGrants', {
            query: { state, ...review, limit: GRANT_PAGE_LIMIT },
            signal,
          }),
        ),
      )
      const items = pages
        .flatMap((page) => page.items)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      const first = pages[0] as GrantList
      return {
        ...first,
        items,
        // Any page with more means the merged list is incomplete.
        nextCursor: pages.find((page) => page.nextCursor !== null)?.nextCursor ?? null,
      }
    },
    refetchInterval: (query) => whileWaiting(...(query.state.data?.items ?? [])),
  })
}

export function targetGrantsQuery(client: ApiClient, target: string) {
  return queryOptions({
    queryKey: breakGlassKeys.targetGrants(target),
    queryFn: ({ signal }) =>
      client.operation('listBreakGlassGrants', {
        query: { target, state: 'active', limit: 50 },
        signal,
      }),
    refetchInterval: BANNER_REFRESH_MS,
  })
}

export function grantQuery(client: ApiClient, grantId: string) {
  return queryOptions({
    queryKey: breakGlassKeys.grant(grantId),
    queryFn: ({ signal }) =>
      client.operation('getBreakGlassGrant', { params: { grant: grantId }, signal }),
    refetchInterval: (query) => whileWaiting(query.state.data?.grant),
  })
}

export function notificationsQuery(client: ApiClient, state: InboxFilter) {
  return queryOptions({
    queryKey: breakGlassKeys.notifications(state),
    queryFn: ({ signal }) =>
      client.operation('listMyNotifications', { query: { state, limit: 50 }, signal }),
  })
}

export function channelsQuery(client: ApiClient) {
  return queryOptions({
    queryKey: breakGlassKeys.channels,
    queryFn: ({ signal }) => client.operation('listNotificationChannels', { signal }),
  })
}
