import { describe, expect, it } from 'vitest'
import { readableSetting } from '../../src/features/configuration/setting-units.ts'

describe('readableSetting (UXT-2 round 2 F-N9)', () => {
  it('converts whole memory and time values to an exact larger unit, keeping the raw value', () => {
    expect(readableSetting('16384', '8kB')).toBe('128 MB (16384 × 8kB)')
    expect(readableSetting('8192', 'kB')).toBe('8 MB (8192 kB)')
    expect(readableSetting('4000', 'kB')).toBe('4000 kB')
    expect(readableSetting('30000', 'ms')).toBe('30 s (30000 ms)')
    expect(readableSetting('60', 's')).toBe('1 min (60 s)')
    expect(readableSetting('2048', '16MB')).toBe('32 GB (2048 × 16MB)')
  })
  it('leaves disabled, fractional, unitless and unknown values as PostgreSQL reports them', () => {
    expect(readableSetting('-1', 'ms')).toBe('-1 ms')
    expect(readableSetting('0', 'kB')).toBe('0 kB')
    expect(readableSetting('1.5', 's')).toBe('1.5 s')
    expect(readableSetting('100', null)).toBe('100')
    expect(readableSetting('100', 'widgets')).toBe('100 widgets')
  })
})
