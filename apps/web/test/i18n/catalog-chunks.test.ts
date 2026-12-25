import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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
import { DYNAMIC_KEY_CALLS } from './dynamic-keys.ts'
import {
  classifiable,
  keysUsedBy,
  loadedSpecifiers,
  outsideRoutes,
  reachable,
  relativeToWeb,
  routeFiles,
  SRC,
  translateArguments,
  WEB,
} from './route-keys.ts'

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

  it('follow what a module loads, not what it only takes types from', () => {
    const text = [
      "import type { A } from './type-only.ts'",
      "import type B from './type-default.ts'",
      "import type * as C from './type-namespace.ts'",
      "import type {\n  D,\n  E,\n} from './type-lines.ts'",
      "export type { F } from './type-export.ts'",
      "export type * from './type-export-all.ts'",
      "import { type G, h } from './mixed.ts'",
      "import { type I } from './inline.ts'",
      "import type from './named-type.ts'",
      "import typed from './typed.ts'",
      "export type J = string\nexport { k } from './after-a-type.ts'",
      "export type N = string; export { o } from './same-line.ts'",
      "export type P = string\n/* c */ import { q } from './after-a-comment.ts'",
      "import type { R } from './import-rows.ts'",
      "export { l } from './export.ts'",
      "import './effect.ts'",
      "const m = () => import('./lazy.ts')",
    ].join('\n')
    expect(loadedSpecifiers(text)).toEqual([
      './mixed.ts',
      './inline.ts',
      './named-type.ts',
      './typed.ts',
      './after-a-type.ts',
      './same-line.ts',
      './after-a-comment.ts',
      './export.ts',
      './effect.ts',
      './lazy.ts',
    ])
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

  it('load the words of the Performance pages with those pages only', () => {
    const target = '/t/demo/app/staging'
    for (const path of [`${target}/performance`, `${target}/performance/123`]) {
      expect(chunksForPath(path), path).toContain('performance')
    }
    for (const path of [target, `${target}/backups`, '/t/performance/app/staging', '/backups']) {
      expect(chunksForPath(path), path).not.toContain('performance')
    }
  })

  it('load the words of the Backups page of a target with that page only', () => {
    const target = '/t/demo/app/staging'
    expect(chunksForPath(`${target}/backups`)).toContain('backups')
    for (const path of [target, `${target}/performance`, '/backups', '/t/backups/app/staging']) {
      expect(chunksForPath(path), path).not.toContain('backups')
    }
  })

  it('load the words of the infrastructure pages with those pages only', () => {
    for (const path of ['/infrastructure', '/infrastructure/clusters', '/infrastructure/nodes/n']) {
      expect(chunksForPath(path), path).toContain('infrastructure')
    }
    for (const path of ['/', '/projects', '/t/infrastructure/app/staging', '/backups']) {
      expect(chunksForPath(path), path).not.toContain('infrastructure')
    }
  })

  it('choose the same chunks whatever the case of the address (REV-WEB-CATALOG-SPLIT F-1)', () => {
    const mixed = (path: string) =>
      path.replace(/[a-z]/g, (c, i: number) => (i % 2 === 0 ? c.toUpperCase() : c))
    for (const route of routeFiles()) {
      const expected = chunksForPath(route.samplePath)
      expect(chunksForPath(mixed(route.samplePath)), route.samplePath).toEqual(expected)
      expect(chunksForPath(route.samplePath.toUpperCase()), route.samplePath).toEqual(expected)
      // The root route derives the path from the matched route id, which is canonical.
      const routeId = `/${route.id
        .replace(/\.tsx$/, '')
        .replaceAll('.', '/')
        .replace(/(^|\/)index$/, '/')}`.replace(/\/+$/, '/')
      expect(
        chunksForPath(catalogPathOf(['__root__', routeId], mixed(route.samplePath))),
        `${route.id} as ${routeId}`,
      ).toEqual(expected)
    }
  })

  it('load the words of the overview and the history with the pages that can show them', () => {
    const target = '/t/shop/app/staging'
    // The schema browser, the data and the SQL editor share the overview's page module.
    const own = ['', '/', '/activity', '/Activity', '/schema', '/schema/tables', '/data', '/sql']
    for (const page of own) expect(chunksForPath(`${target}${page}`), page).toContain('overview')
    const others = ['/migrations', '/connections', '/backups', '/performance', '/activity/more']
    for (const path of [...others.map((page) => `${target}${page}`), '/p/shop/app', '/changes']) {
      expect(chunksForPath(path), path).not.toContain('overview')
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

  it('keep what is mounted outside the routes (main.tsx, providers) to core keys (F-4)', () => {
    const outside = outsideRoutes()
    expect(outside.size).toBeGreaterThan(10)
    const notCore: string[] = []
    for (const module of outside) {
      for (const key of keysUsedBy(module, allKeys, sortedKeys)) {
        if (!Object.hasOwn(coreMessages, key)) notCore.push(`${relativeToWeb(module)}: ${key}`)
      }
    }
    expect(notCore).toEqual([])
  })

  it('see every t() argument, or list why not (F-4)', () => {
    const found: Record<string, number> = {}
    for (const file of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
      if (!/\.tsx?$/.test(file) || file === 'lib/i18n/i18n.ts') continue
      const path = resolve(SRC, file)
      const unclassified = translateArguments(path).filter((argument) => !classifiable(argument))
      if (unclassified.length > 0) found[relativeToWeb(path)] = unclassified.length
    }
    const listed = Object.fromEntries(
      Object.entries(DYNAMIC_KEY_CALLS).map(([file, entry]) => [file, entry.calls]),
    )
    expect(found).toEqual(listed)
    for (const [file, entry] of Object.entries(DYNAMIC_KEY_CALLS)) {
      expect(entry.reason.length, file).toBeGreaterThan(20)
    }
  })

  it('leave the packages without the app catalog, so they render no catalog key (F-4)', () => {
    const packages = resolve(WEB, '../../packages')
    const users: string[] = []
    for (const name of readdirSync(packages)) {
      const src = resolve(packages, name, 'src')
      let files: string[]
      try {
        files = readdirSync(src, { recursive: true, encoding: 'utf8' })
      } catch {
        continue
      }
      for (const file of files) {
        if (!/\.tsx?$/.test(file)) continue
        if (/apps\/web|lib\/i18n/.test(readFileSync(resolve(src, file), 'utf8'))) {
          users.push(`${name}/src/${file}`)
        }
      }
    }
    expect(users).toEqual([])
  })
})
