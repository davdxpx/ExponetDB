import { forgetRecentTargets } from '../../features/target/recent-storage.ts'
import { loginUrl } from '../navigation/links.ts'
import { forgetSqlTabs } from '../storage/sql-tabs.ts'

/**
 * Leaving for the sign-in page when the session is gone: the query cache is
 * dropped first so no data of the ended session stays in memory, then the
 * browser loads the sign-in page with the current page (path and fragment)
 * as the return target only if it is a safe one (`safeReturnTo`). When the
 * page had a session, `ended=1` lets the sign-in page say that it ended
 * (UXT-4 e); a first visit without a session is not told that.
 *
 * On the pages that work without a session (sign-in, the one-time links,
 * the authorization error page) the cache is dropped and the page stays:
 * the sign-in page asks whether a session exists through the same client,
 * and an answer of "no session" there must never load the sign-in page
 * again (no loop), nor interrupt an enrollment in progress.
 *
 * Either way the SQL tabs this browser kept (`SQL_TABS_PREFIX`) are removed:
 * the unsent text of an ended session never waits for the next person.
 */
export interface SessionDeps {
  readonly location: Pick<Location, 'pathname' | 'hash' | 'assign'>
  readonly clearCache: () => void
  /** True when this page had a signed-in session (read before the cache is dropped). */
  readonly hadSession?: () => boolean
}

/** The query key of the signed-in session (`GET /me`), read by the guard and by `main.tsx`. */
export const SESSION_QUERY_KEY = ['session', 'me'] as const

/** The query flag that tells the sign-in page a session ended in an open page (UXT-4 e). */
export const SESSION_ENDED_PARAM = 'ended'

/** The pages that need no session (their routes sit outside the session guard). */
export const SESSIONLESS_PATHS: readonly string[] = [
  '/login',
  '/setup',
  '/invite',
  '/recover',
  '/oauth/error',
]

export function isSessionlessPath(pathname: string): boolean {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  return SESSIONLESS_PATHS.includes(path)
}

/**
 * Leaving when another person is signed in in this browser now (another tab signed them in):
 * the page of `person` disappears at once, with its cache and the SQL tabs and recent
 * databases kept for them, and the start page opens for the person who is signed in. The
 * address is not carried over: it belongs to what the earlier person was looking at.
 */
export function leaveForOtherPerson(
  person: string,
  deps: { readonly location: Pick<Location, 'replace'>; readonly clearPage: () => void },
): void {
  deps.clearPage()
  forgetSqlTabs(person)
  forgetRecentTargets(person)
  deps.location.replace('/')
}

export function leaveForSignIn(deps: SessionDeps): void {
  const ended = deps.hadSession?.() === true
  deps.clearCache()
  forgetSqlTabs()
  forgetRecentTargets()
  if (isSessionlessPath(deps.location.pathname)) return
  const url = loginUrl(deps.location.pathname + deps.location.hash)
  deps.location.assign(
    ended ? `${url}${url.includes('?') ? '&' : '?'}${SESSION_ENDED_PARAM}=1` : url,
  )
}
