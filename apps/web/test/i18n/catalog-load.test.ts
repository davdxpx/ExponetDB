import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { en } from '../../src/lib/i18n/en.ts'
import { loadCatalog, t } from '../../src/lib/i18n/i18n.ts'
import { coreMessages } from '../../src/lib/i18n/messages/core.ts'

/**
 * The entry chunk holds only the core messages; the rest of the catalog loads with the root
 * route (`loadCatalog`). What renders when that load fails or before it ends (the crash page,
 * the not-found page, the document title) must speak from the core alone.
 */
const BEFORE_THE_CATALOG = [
  'src/app/error-page.tsx',
  'src/shell/not-found.tsx',
  'src/app/title.ts',
  'src/lib/i18n/i18n.ts',
]

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function keysIn(file: string): string[] {
  const text = readFileSync(resolve(ROOT, file), 'utf8')
  return [...text.matchAll(/\bt\(\s*'([A-Za-z][A-Za-z0-9.]*)'/g)].map((match) => match[1] ?? '')
}

describe('the catalog outside the entry', () => {
  it('keeps every key of the crash page, the not-found page, the title and errors in the core', () => {
    for (const file of BEFORE_THE_CATALOG) {
      const keys = keysIn(file)
      expect(keys.length, file).toBeGreaterThan(0)
      for (const key of keys) expect(Object.hasOwn(coreMessages, key), `${file}: ${key}`).toBe(true)
    }
  })

  it('is the core plus every part, and loads by path or whole', async () => {
    for (const [key, text] of Object.entries(coreMessages))
      expect(en[key as keyof typeof en]).toBe(text)
    // The chunks of a path and the whole catalog load side by side; each chunk loads once.
    await Promise.all([loadCatalog('/login'), loadCatalog(), loadCatalog('/t/a/b/c/sql')])
    expect(t('page.notFound.title')).toBe('Page not found')
  })
})
