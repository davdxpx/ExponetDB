import { describe, expect, it } from 'vitest'
import { newerVersion } from '../src/index.ts'

/** The precedence the root helper applies (`agentrelease.Newer`): only forward (ADR-0042 §6). */
describe('newerVersion', () => {
  it('orders releases and prereleases as SemVer 2.0.0 does', () => {
    const ascending = [
      '0.8.1-alpha',
      '0.8.1-alpha.1',
      '0.8.1-alpha.beta',
      '0.8.1-rc.2',
      '0.8.1-rc.10',
      '0.8.1',
      '0.8.2',
      '0.10.0',
      '1.0.0',
    ]
    for (const [i, a] of ascending.entries()) {
      for (const [j, b] of ascending.entries()) {
        expect(newerVersion(a, b), `${a} after ${b}`).toBe(i > j)
      }
    }
  })

  it('is never true for what is not a version', () => {
    for (const bad of ['', '1.0', 'v1.0.1', '01.0.1', '1.0.1-01', '1.0.1-', '1.0.1+build']) {
      expect(newerVersion(bad, '1.0.0'), bad).toBe(false)
      expect(newerVersion('9.0.0', bad), bad).toBe(false)
    }
  })
})
