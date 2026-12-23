import { describe, expect, it } from 'vitest'
import { type ChangeOrigin, keptOrigins, originText } from '../src/origin.ts'

const origin = (o: Partial<ChangeOrigin>): ChangeOrigin => ({
  after: '2026-12-20T10:15:30.500000Z',
  by: '2026-12-20T11:15:30.500000Z',
  cause: 'outside',
  operationId: null,
  operationsSince: false,
  ...o,
})

describe('what a finding says about where a deviation comes from', () => {
  it('names the way back of a change made outside, with the time rounded away from it', () => {
    const at = 'Made outside ExponetDB, between 2026-12-20 10:15 and 2026-12-20 11:16 UTC.'
    expect(originText('object_added', origin({}))).toBe(
      `${at} Look at what it is now, then accept it or remove it.`,
    )
    expect(originText('object_removed', origin({}))).toBe(
      `${at} Look at what it is now, then accept it or create it again as it was.`,
    )
    expect(originText('object_changed', origin({}))).toBe(
      `${at} Look at what it is now, then accept it or change it back.`,
    )
  })

  it('does not say to remove it when operations ran since', () => {
    const text = originText('object_added', origin({ operationsSince: true }))
    expect(text).toMatch(/^Began outside ExponetDB, between .* compare it with their migrations/)
    expect(text).not.toMatch(/remove/)
  })

  it('names the operation, and blames nobody when it is unclear', () => {
    expect(originText('object_added', origin({ cause: 'operation', operationId: 'op_1' }))).toMatch(
      /^Left by the ExponetDB operation op_1, .* roll it back, or accept it\.$/,
    )
    expect(originText('object_added', origin({ cause: 'unclear' }))).toMatch(/do not show who/)
    expect(originText('object_added', origin({ cause: 'unclear', after: null }))).toBe(
      'Made before 2026-12-20 11:16 UTC; no stored schema was found that shows it as expected.',
    )
  })
})

describe('the origin an open finding keeps', () => {
  const finding = (cause: ChangeOrigin['cause']) => ({
    attributes: ['acl'],
    actualHash: 'sha256:a',
    origin: { after: null, by: '2026-12-20T11:15:30.500000Z', cause, operationId: null },
  })
  const kept = (cause: ChangeOrigin['cause'], hash: string, attributes = ['acl']) =>
    keptOrigins(new Map([['k', finding(cause)]]), [
      {
        dedupKey: 'k',
        code: 'object_changed',
        entry: { class: 'table', key: ['public', 't'] },
        expected: { attributes: {} },
        actual: { hash },
        attributes,
      },
    ]).get('k')

  it('is an operation only while the object is as that one left it', () => {
    expect(kept('operation', 'sha256:a')?.cause).toBe('operation')
    expect(kept('operation', 'sha256:b')).toBeUndefined()
  })

  it('is outside while the same deviates, with an operation since until it is looked up', () => {
    expect(kept('outside', 'sha256:b')).toMatchObject({ cause: 'outside', operationsSince: true })
    expect(kept('outside', 'sha256:a', ['acl', 'owner'])).toBeUndefined()
  })
})
