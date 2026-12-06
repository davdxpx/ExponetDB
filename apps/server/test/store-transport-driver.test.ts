import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * REV-SEC N-1: the Control Store transport classifier (`src/config/store-transport.ts`) reads
 * the URL with `pg-connection-string`, pinned in this package, so that it reads it as the `pg`
 * driver does. The pin and the driver's own copy must be the same version: a lockfile refresh or
 * a new `pg` that resolves another one would let the classifier and the driver disagree again.
 */
function versionFrom(require: NodeJS.Require, name: string): string {
  const entry = require.resolve(name)
  let dir = dirname(entry)
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (pkg.name === name) return String(pkg.version)
    } catch {
      // not the package root yet
    }
    const parent = dirname(dir)
    if (parent === dir) throw new Error(`no package.json for ${name}`)
    dir = parent
  }
}

describe('the URL parser of the transport classifier (REV-SEC N-1)', () => {
  it('is the very version the pg driver resolves', () => {
    const ours = createRequire(join(import.meta.dirname, '..', 'package.json'))
    // The driver is the Control Store's dependency (packages/control-store opens the pool).
    const store = createRequire(
      join(import.meta.dirname, '..', '..', '..', 'packages', 'control-store', 'package.json'),
    )
    const pgRoot = dirname(store.resolve('pg/package.json'))
    const driver = createRequire(join(pgRoot, 'package.json'))
    const used = versionFrom(ours, 'pg-connection-string')
    const pgs = versionFrom(driver, 'pg-connection-string')
    expect(used).toBe(pgs)
    // The pin in package.json is exact and names that version.
    const pin = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'))
      .dependencies['pg-connection-string']
    expect(pin).toBe(used)
  })
})
