import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChunkName } from '../../src/lib/i18n/chunks.ts'

/**
 * A chunk of the catalog that fails to load leaves the page without its words: `loadCatalog`
 * rejects (the root route then shows the crash page) and `catalogLoaded()` is false for that
 * page, so the crash page says the words could not be loaded (#90's truthful text), while
 * another page whose chunks loaded is unaffected. Each module is fresh: the test setup installs
 * the whole catalog into the shared instance.
 */

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetModules()
})

/**
 * The loaders are replaced in the fresh `chunks.ts` that the fresh `i18n.ts` imports, not with
 * `vi.doMock`: a chunk of the test before may still be loading, and its next import then takes the
 * waiting `vi.doUnmock` along and can finish it after the new mock is in place, which removes it.
 */
async function freshI18n(failing: ChunkName) {
  vi.resetModules()
  const { CHUNK_LOADERS, CHUNK_NAMES } = await import('../../src/lib/i18n/chunks.ts')
  const loads: ChunkName[] = []
  for (const name of CHUNK_NAMES) {
    const load = CHUNK_LOADERS[name]
    vi.spyOn(CHUNK_LOADERS, name).mockImplementation(() => {
      loads.push(name)
      return name === failing ? Promise.reject(new Error('chunk read failed')) : load()
    })
  }
  const i18n = await import('../../src/lib/i18n/i18n.ts')
  return { i18n, loads }
}

describe('a catalog chunk that fails to load', () => {
  it("rejects the load and reports the page's words as missing, per chunk", async () => {
    const { i18n, loads } = await freshI18n('ops')
    // Before anything loaded only the core speaks.
    expect(i18n.catalogLoaded()).toBe(false)
    await expect(i18n.loadCatalog('/t/a/b/c/backups')).rejects.toThrow('chunk read failed')
    expect(i18n.catalogLoaded()).toBe(false)
    // A page that does not need the failed chunk has its words.
    await i18n.loadCatalog('/access/roles')
    expect(i18n.catalogLoaded()).toBe(true)
    expect(i18n.t('crash.title')).not.toBe('crash.title')
    // Loaded chunks are not read again; the failed one is tried again on the next navigation.
    const before = loads.filter((name) => name === 'app').length
    await expect(i18n.loadCatalog('/t/a/b/c/backups')).rejects.toThrow()
    expect(loads.filter((name) => name === 'app').length).toBe(before)
    expect(loads.filter((name) => name === 'ops').length).toBe(2)
  })

  it('answers for the page shown, not for a hovered link being preloaded (REV-WEB-CATALOG-SPLIT F-3)', async () => {
    const { i18n } = await freshI18n('ops')
    await i18n.loadCatalog('/access/roles')
    expect(i18n.catalogLoaded()).toBe(true)
    // A preload of a backups page fails on the ops chunk; the roles page still has its words.
    await expect(i18n.loadCatalog('/t/a/b/c/backups', { preload: true })).rejects.toThrow()
    expect(i18n.catalogLoaded()).toBe(true)
    // Navigating there for real is what changes the answer.
    await expect(i18n.loadCatalog('/t/a/b/c/backups')).rejects.toThrow()
    expect(i18n.catalogLoaded()).toBe(false)
  })
})
