import { describe, expect, it, vi } from 'vitest'
import {
  isSessionlessPath,
  leaveForOtherPerson,
  leaveForSignIn,
  SESSIONLESS_PATHS,
} from '../../src/lib/session/session.ts'

describe('leaving for the sign-in page', () => {
  it('drops the cache and returns to a safe page only', () => {
    const assign = vi.fn()
    const clearCache = vi.fn()
    leaveForSignIn({
      location: { pathname: '/changes/plans/pln_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', hash: '', assign },
      clearCache,
    })
    expect(clearCache).toHaveBeenCalledTimes(1)
    expect(assign).toHaveBeenCalledWith(
      `/login?returnTo=${encodeURIComponent('/changes/plans/pln_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z')}`,
    )
    leaveForSignIn({
      location: { pathname: '/t/a/b/c/schema/tables/x.y', hash: '#z', assign },
      clearCache,
    })
    expect(assign).toHaveBeenLastCalledWith('/login')
  })

  it('tells the sign-in page that a session ended only when the page had one (UXT-4 e)', () => {
    const assign = vi.fn()
    const order: string[] = []
    leaveForSignIn({
      location: { pathname: '/changes/plans/pln_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', hash: '', assign },
      clearCache: () => order.push('clear'),
      hadSession: () => {
        order.push('read')
        return true
      },
    })
    // Read before the cache that holds the session is dropped.
    expect(order).toEqual(['read', 'clear'])
    expect(assign).toHaveBeenCalledWith(
      `/login?returnTo=${encodeURIComponent('/changes/plans/pln_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z')}&ended=1`,
    )
    leaveForSignIn({
      location: { pathname: '/t/a/b/c/schema/tables/x.y', hash: '#z', assign },
      clearCache: vi.fn(),
      hadSession: () => true,
    })
    expect(assign).toHaveBeenLastCalledWith('/login?ended=1')
    leaveForSignIn({
      location: { pathname: '/changes/plans/pln_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', hash: '', assign },
      clearCache: vi.fn(),
      hadSession: () => false,
    })
    expect(assign).toHaveBeenLastCalledWith(
      `/login?returnTo=${encodeURIComponent('/changes/plans/pln_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z')}`,
    )
  })

  it('on a page without a session only drops the cache: it never loads the sign-in page again', () => {
    for (const pathname of [...SESSIONLESS_PATHS, '/login/', '/setup/']) {
      const assign = vi.fn()
      const clearCache = vi.fn()
      leaveForSignIn({ location: { pathname, hash: '#token=gone', assign }, clearCache })
      expect(clearCache, pathname).toHaveBeenCalledTimes(1)
      expect(assign, pathname).not.toHaveBeenCalled()
    }
  })

  it('treats only the exact pages without a session as such', () => {
    expect(SESSIONLESS_PATHS).toEqual(['/login', '/setup', '/invite', '/recover', '/oauth/error'])
    for (const pathname of [
      '/account',
      '/oauth/consent',
      '/oauth/device',
      '/step-up',
      '/credentials',
      '/approvals',
      '/loginx',
      '/login/x',
      '/LOGIN',
      '/oauth/error/x',
      '/',
    ]) {
      expect(isSessionlessPath(pathname), pathname).toBe(false)
    }
  })
})

describe('leaving when another person is signed in now', () => {
  it('empties the page first, forgets only the earlier person and opens the start page', () => {
    window.localStorage.setItem('exdb.sql.tabs.idn_a.tgt_1', 'a')
    window.localStorage.setItem('exdb.sql.tabs.idn_b.tgt_1', 'b')
    window.localStorage.setItem('exdb.recent.targets.idn_a', '[]')
    window.localStorage.setItem('exdb.recent.targets.idn_b', '[]')
    const order: string[] = []
    leaveForOtherPerson('idn_a', {
      location: { replace: (url) => order.push(`open ${url}`) },
      clearPage: () => order.push('clear'),
    })
    expect(order).toEqual(['clear', 'open /'])
    expect(Object.keys(window.localStorage).sort()).toEqual([
      'exdb.recent.targets.idn_b',
      'exdb.sql.tabs.idn_b.tgt_1',
    ])
    window.localStorage.clear()
  })
})
