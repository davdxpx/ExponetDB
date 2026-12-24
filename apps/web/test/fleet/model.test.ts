import { describe, expect, it } from 'vitest'
import { chipStateOf } from '../../src/features/fleet/health.tsx'
import { databasesByNeed, partStale } from '../../src/features/fleet/model.ts'
import { kindWords, knownKinds } from '../../src/features/fleet/operation-words.ts'
import { KIND_TITLES } from '../../src/features/plans/plan-title.ts'
import { BIDI, iso, targetFixture } from './support.tsx'

describe('the fleet model', () => {
  it('counts a part as stale after two minutes, and a time it cannot read as stale', () => {
    const now = Date.parse('2026-10-13T12:00:00.000Z')
    expect(partStale('2026-10-13T11:59:00.000Z', now)).toBe(false)
    expect(partStale('2026-10-13T11:57:00.000Z', now)).toBe(true)
    expect(partStale('yesterday', now)).toBe(true)
  })

  it('reads a health word it does not know as unknown, and a missing sample as none', () => {
    expect(chipStateOf('healthy')).toBe('healthy')
    expect(chipStateOf('brand-new')).toBe('unknown')
    expect(chipStateOf(null)).toBe('none')
  })
})

describe('the databases by need', () => {
  const at = (path: string, state: string, over = {}) =>
    targetFixture(path, {
      health: { state, source: 'sampled', observedAt: iso() } as never,
      ...over,
    })

  it('puts the worst first, production before the rest, then by path', () => {
    const ordered = databasesByNeed([
      at('a/b/healthy', 'healthy'),
      at('a/b/healthy-prod', 'healthy', { tier: 'prod' }),
      at('a/b/suspended', 'suspended'),
      targetFixture('a/b/nosample', { health: null }),
      at('a/b/unknown', 'unknown'),
      at('a/b/degraded-b', 'degraded'),
      at('a/b/degraded-a', 'degraded'),
      at('a/b/degraded-prod', 'degraded', { tier: 'prod' }),
      at('a/b/unhealthy', 'unhealthy'),
    ]).map((target) => target.path)
    expect(ordered.slice(0, 6)).toEqual([
      'a/b/unhealthy',
      'a/b/degraded-prod',
      'a/b/degraded-a',
      'a/b/degraded-b',
      'a/b/unknown',
      'a/b/nosample',
    ])
    expect(ordered.indexOf('a/b/healthy-prod')).toBeLessThan(ordered.indexOf('a/b/healthy'))
  })

  it('leaves out decommissioned databases and does not change the list it was given', () => {
    const list = [at('a/b/x', 'healthy'), at('a/b/gone', 'unhealthy', { state: 'decommissioned' })]
    expect(databasesByNeed(list).map((target) => target.path)).toEqual(['a/b/x'])
    expect(list).toHaveLength(2)
  })
})

describe('the words of a change', () => {
  it('names a kind, else its family, else shows what the server sent, marked', () => {
    expect(kindWords('migration.apply')).toBe('Migration')
    expect(kindWords('restore.something_new')).toBe('Restore')
    expect(kindWords('brandnew.thing')).toBe('brandnew.thing')
    expect(kindWords('toString')).toBe('toString')
    expect(kindWords(`x${BIDI}`)).toContain('⟨U+202E⟩')
  })

  it('has words of its own for every kind a plan can have, no two alike', () => {
    const known = knownKinds()
    const kinds = known.map(({ kind }) => kind)
    expect(Object.keys(KIND_TITLES).filter((kind) => !kinds.includes(kind))).toEqual([])
    expect(new Set(known.map(({ words }) => words)).size).toBe(known.length)
  })
})
