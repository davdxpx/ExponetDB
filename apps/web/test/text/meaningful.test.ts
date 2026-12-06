import { meaningfulText as server } from '@exponetdb/contracts'
import { describe, expect, it } from 'vitest'
import { meaningfulText as web } from '../../src/lib/text/meaningful.ts'

/** The form and the server refuse the same reasons (REV-ACC R-5): one normalization, two copies. */
describe('meaningfulText in the Web App equals the contracts version', () => {
  it('gives the same answer for empty, blank, format-only and real reasons', () => {
    for (const input of [
      undefined,
      '',
      '   ',
      '​',
      '​‍⁠ ‎',
      '­',
      ' INC-42 rows ',
      '​INC‍-42',
      'ok',
      '7',
      '…',
      '— —',
      '\u3164',
      '\u115F\u1160',
      '\uFFA0 \u3164\u200B',
      '\u3164x',
    ]) {
      expect(web(input), JSON.stringify(input)).toBe(server(input))
    }
    expect(web(' INC-42 ')).toBe('INC-42')
    expect(web('​')).toBeUndefined()
  })
})
