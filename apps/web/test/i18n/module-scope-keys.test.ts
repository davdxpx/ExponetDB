import { readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

/**
 * The whole message catalog loads beside the first page (`loadCatalog`), so a module that calls
 * `t()` while it is evaluated (a label in a module-level constant) can run before the catalog is
 * there and keep the raw key for the life of the page (review REV-WEB-BUNDLE: the health
 * history's chart legends). This test evaluates every module of the Web App with only the core
 * messages installed and fails on any key outside the core read at module scope. Keys read while
 * a component renders are not affected: the root route renders nothing before the catalog.
 */

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src')

/** Every source module except the entry, which mounts the app. */
function sourceModules(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.(ts|tsx)$/.test(file) && !file.endsWith('.d.ts'))
    .filter((file) => file !== 'main.tsx')
    .sort()
}

describe('module scope and the core catalog', () => {
  it('reads no key outside the core while a module is evaluated', async () => {
    vi.resetModules()
    const i18n = await import('../../src/lib/i18n/i18n.ts')
    const { coreMessages } = await import('../../src/lib/i18n/messages/core.ts')
    const outside = new Set<string>()
    const coreOnly = new Proxy(coreMessages, {
      get(target, key, receiver) {
        if (typeof key === 'string' && !Object.hasOwn(target, key)) outside.add(key)
        return Reflect.get(target, key, receiver)
      },
    })
    // The proxy stands for the catalog before the whole one is installed.
    i18n.installCatalog(coreOnly as unknown as Parameters<typeof i18n.installCatalog>[0])
    const modules = sourceModules()
    expect(modules.length).toBeGreaterThan(100)
    for (const file of modules) await import(resolve(SRC, file))
    expect([...outside].sort()).toEqual([])
  }, 180_000)
})
