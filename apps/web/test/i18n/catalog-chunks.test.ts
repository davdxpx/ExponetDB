import { describe, expect, it } from 'vitest'
import {
  CHUNK_LOADERS,
  CHUNK_NAMES,
  CHUNK_PARTS,
  catalogPathOf,
  chunksForPath,
} from '../../src/lib/i18n/chunks.ts'
import { CATALOG_PARTS } from '../../src/lib/i18n/en.ts'
import { coreMessages } from '../../src/lib/i18n/messages/core.ts'
import { keysUsedBy, reachable, relativeToWeb, routeFiles } from './route-keys.ts'

/**
 * The catalog chunks (`src/lib/i18n/chunks.ts`) never leave a raw key on a screen: for every
 * route, the chunks `chunksForPath` names for it, plus the core, hold every key the modules it
 * can render use (static analysis in `route-keys.ts`, over-approximating: layouts, every
 * reachable import, keys in literals and template prefixes). A key a shared component uses is
 * then held by the chunks of every route that renders it, or by the core.
 */

const partOfKey = new Map<string, string>()
for (const [part, messages] of Object.entries(CATALOG_PARTS)) {
  for (const key of Object.keys(messages)) partOfKey.set(key, part)
}
const allKeys = new Set(partOfKey.keys())
const sortedKeys = [...allKeys].sort()

describe('the catalog chunks', () => {
  it('put every part except the core in exactly one chunk', () => {
    const placed = CHUNK_NAMES.flatMap((name) => CHUNK_PARTS[name])
    expect(new Set(placed).size).toBe(placed.length)
    expect([...placed].sort()).toEqual(
      Object.keys(CATALOG_PARTS)
        .filter((part) => part !== 'core')
        .sort(),
    )
  })

  it('hold exactly the keys of their parts', async () => {
    for (const name of CHUNK_NAMES) {
      const { messages } = await CHUNK_LOADERS[name]()
      const expected = CHUNK_PARTS[name].flatMap((part) =>
        Object.keys(CATALOG_PARTS[part as keyof typeof CATALOG_PARTS]),
      )
      expect(Object.keys(messages).sort(), name).toEqual(expected.sort())
    }
  })

  it('give every route the keys of everything it can render', () => {
    const routes = routeFiles()
    expect(routes.length).toBeGreaterThan(60)
    const gaps: string[] = []
    for (const route of routes) {
      const chunks = chunksForPath(route.samplePath)
      const held = new Set(
        CHUNK_NAMES.filter((n) => chunks.includes(n)).flatMap((n) => CHUNK_PARTS[n]),
      )
      held.add('core')
      for (const module of reachable(route.chain)) {
        for (const key of keysUsedBy(module, allKeys, sortedKeys)) {
          const part = partOfKey.get(key) as string
          if (!held.has(part)) {
            gaps.push(
              `${route.samplePath} (${route.id}): ${relativeToWeb(module)} uses ${key} of part "${part}"`,
            )
          }
        }
      }
    }
    expect([...new Set(gaps)].slice(0, 40)).toEqual([])
  })

  it('load only the auth chunk without a session, the shell chunks elsewhere', () => {
    expect(chunksForPath('/login')).toEqual(['auth'])
    expect(chunksForPath('/oauth/consent')).toEqual(['auth', 'app'])
    expect(chunksForPath('/no/such/page')).toEqual(['auth', 'app', 'changes'])
    expect(chunksForPath('/settings/break-glass')).toContain('break-glass')
  })

  it('choose the same chunks whatever the case of the address (REV-WEB-CATALOG-SPLIT F-1)', () => {
    const mixed = (path: string) =>
      path.replace(/[a-z]/g, (c, i: number) => (i % 2 === 0 ? c.toUpperCase() : c))
    for (const route of routeFiles()) {
      const expected = chunksForPath(route.samplePath)
      expect(chunksForPath(mixed(route.samplePath)), route.samplePath).toEqual(expected)
      expect(chunksForPath(route.samplePath.toUpperCase()), route.samplePath).toEqual(expected)
      // The root route derives the path from the matched route id, which is canonical.
      const routeId = `/${route.id.replace(/\.tsx$/, '').replace(/(^|\/)index$/, '/')}`.replace(
        /\/+$/,
        '/',
      )
      expect(
        chunksForPath(catalogPathOf(['__root__', routeId], mixed(route.samplePath))),
        `${route.id} as ${routeId}`,
      ).toEqual(expected)
    }
  })

  it('keep the core free of keys a chunk also holds', () => {
    for (const name of CHUNK_NAMES) {
      for (const part of CHUNK_PARTS[name]) {
        for (const key of Object.keys(CATALOG_PARTS[part as keyof typeof CATALOG_PARTS])) {
          expect(Object.hasOwn(coreMessages, key), `${name}/${part}: ${key}`).toBe(false)
        }
      }
    }
  })
})
