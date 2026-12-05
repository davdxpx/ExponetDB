import { useRouterState } from '@tanstack/react-router'
import { useEffect, useState } from 'react'

/**
 * Pages whose subject is bound to the URL fragment (`/approvals#operation=`,
 * `/step-up#id=`, `/credentials#cluster=`): opening another such link in the
 * same tab changes only the fragment, which does not load the page again. The
 * page reloads instead (Appendix C, the Wave 3A rule of `main.ts`), so no
 * form or code field can act on the previous link's subject; and the page
 * reads its fragment once, when it mounts, so a re-render never moves it to
 * another subject before the reload.
 */
export const pageReload = {
  /** Loads the page again (replaced in tests; jsdom does not navigate). */
  reload: (): void => {
    window.location.reload()
  },
}

/** The fragment the page was opened with (`#…`, or `''`), fixed for the page's life. */
export function useFragmentBinding(): string {
  const hash = useRouterState({ select: (state) => state.location.hash })
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const [initial] = useState(() => (hash === '' ? '' : `#${hash.replace(/^#/, '')}`))
  const [page] = useState(pathname)
  useEffect(() => {
    const onHashChange = (): void => pageReload.reload()
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])
  // An in-app link changes the fragment through the router (pushState), which fires no
  // `hashchange`: the page then kept the previous subject (UXT-2 F6). The same reload applies,
  // but only on this page: a navigation to another page (the approvals link's redirect to its
  // plan) changes the fragment too, before this page unmounts.
  const current = hash === '' ? '' : `#${hash.replace(/^#/, '')}`
  useEffect(() => {
    // A removed fragment reloads too (REV-DBX P3-6): the subject must not stay on screen under
    // an address that no longer names it.
    if (pathname === page && current !== initial) pageReload.reload()
  }, [pathname, page, current, initial])
  return initial
}
