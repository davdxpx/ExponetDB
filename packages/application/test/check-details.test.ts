import { describe, expect, it } from 'vitest'
import { hasCheckDetail, WITHHELD_DETAIL, withholdCheckDetails } from '../src/views.ts'

/** D-MIG-5: a failing verify-check's detail is target data; withheld where rows may not be read. */
const skipped = { status: 'skipped' as const, checks: 0, failed: 0, firstFailure: null }
const failed = (detail: string | null) => ({
  status: 'failed' as const,
  checks: 2,
  failed: 1,
  firstFailure: { name: 'no orphaned rows', detail },
})

describe('withholdCheckDetails', () => {
  const run = { id: 'x', structural: skipped, runtime: failed('cnry-value'), engine: skipped }

  it('replaces every detail with the marker and keeps name, counts and outcome', () => {
    const [masked] = withholdCheckDetails([run])
    expect(masked?.runtime).toEqual({
      status: 'failed',
      checks: 2,
      failed: 1,
      firstFailure: { name: 'no orphaned rows', detail: WITHHELD_DETAIL },
    })
    expect(JSON.stringify(masked)).not.toContain('cnry-value')
    expect(masked?.id).toBe('x')
  })

  it('leaves a layer without detail as it is', () => {
    const plain = { structural: failed(null), runtime: skipped, engine: skipped }
    expect(withholdCheckDetails([plain])).toEqual([plain])
  })

  it('says whether any run carries a detail', () => {
    expect(hasCheckDetail([run])).toBe(true)
    expect(hasCheckDetail([{ structural: failed(null), runtime: skipped, engine: skipped }])).toBe(
      false,
    )
    expect(hasCheckDetail(undefined)).toBe(false)
  })
})
