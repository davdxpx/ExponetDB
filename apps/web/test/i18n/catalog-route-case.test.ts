import { createMemoryHistory } from '@tanstack/react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * A mixed-case address loads the chunks of the page it opens (REV-WEB-CATALOG-SPLIT F-1): the
 * router matches `/ACCESS/roles` to the roles page, so the root route's `beforeLoad` must load
 * the `admin` chunk for it, and every key of the page then resolves. The modules are fresh: the
 * test setup installs the whole catalog into the shared instance.
 */

afterEach(() => vi.resetModules())

async function freshApp() {
  vi.resetModules()
  const i18n = await import('../../src/lib/i18n/i18n.ts')
  const { createAppRouter } = await import('../../src/app/router.ts')
  const { Route: root } = await import('../../src/routes/__root.tsx')
  return { i18n, router: createAppRouter(createMemoryHistory()), root }
}

describe('a mixed-case address', () => {
  for (const [typed, key] of [
    // admin chunk
    ['/ACCESS/roles', 'access.manage.missing'],
    ['/Settings/Projects', 'settings.registry.missing'],
    // data and ops chunks
    ['/T/demo/app/staging/SQL', 'sql.mode.label'],
    ['/T/demo/app/staging/Backups', 'wave9.none'],
    // admin and ops chunks
    ['/Infrastructure/Clusters', 'settings.registry.missing'],
  ] as const) {
    it(`loads the chunks of the page it opens: ${typed}`, async () => {
      const { i18n, router, root } = await freshApp()
      const matches = router.matchRoutes(typed, {})
      expect(matches.at(-1)?.routeId).not.toMatch(/\/\$$/)
      const beforeLoad = root.options.beforeLoad as (options: unknown) => Promise<void>
      await beforeLoad({ location: { pathname: typed }, matches, preload: false })
      expect(i18n.catalogLoaded()).toBe(true)
      expect(i18n.t(key as never)).not.toBe(key)
    })
  }
})
