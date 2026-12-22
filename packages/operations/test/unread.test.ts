import { errorDefinition } from '@exponetdb/contracts'
import { describe, expect, it } from 'vitest'
import { refusalOf, unreadBinding } from '../src/errors.ts'

const failed = (code?: unknown) => Object.assign(new Error('x'), code === undefined ? {} : { code })

describe('a binding that could not be read', () => {
  it.each([
    ['TARGET_UNAVAILABLE', 'TARGET_UNAVAILABLE'],
    ['TARGET_TLS_FAILED', 'TARGET_TLS_FAILED'],
    ['TARGET_CREDENTIAL_INVALID', 'TARGET_CREDENTIAL_INVALID'],
    ['QUERY_TIMEOUT', 'TARGET_UNAVAILABLE'],
  ])('%s is refused as %s', (code, cause) => {
    const found = [unreadBinding(failed(code))]
    expect(refusalOf(found)).toEqual({ unread: cause })
    // The interfaces show the code alone: one with required details could not be answered.
    expect(errorDefinition(cause as 'TARGET_UNAVAILABLE')).not.toHaveProperty('details')
  })

  it('names the failure behind an open circuit breaker', () => {
    const open = Object.assign(failed('TARGET_UNAVAILABLE'), { behind: 'TARGET_TLS_FAILED' })
    expect(refusalOf([unreadBinding(open)])).toEqual({ unread: 'TARGET_TLS_FAILED' })
  })

  it('names the evidence target when that is the one that did not answer', () => {
    expect(refusalOf([unreadBinding(failed('TARGET_TLS_FAILED'), 'evidence')])).toEqual({
      unread: 'STAGING_EVIDENCE_UNREACHABLE',
    })
    expect(errorDefinition('STAGING_EVIDENCE_UNREACHABLE')).not.toHaveProperty('details')
  })

  it.each([
    ['TARGET_IDENTITY_MISMATCH', 'target_identity_mismatch'],
    ['ECONNRESET', 'econnreset'],
    ['control_store_timeout', 'control_store_timeout'],
    ['42P01', 'unreadable'],
    [undefined, 'unreadable'],
  ])('any other error (%s) stays a stale binding, never a guessed cause', (code, actual) => {
    expect(refusalOf([unreadBinding(failed(code))])).toEqual({
      changed: [{ binding: 'target', actual }],
    })
    expect(unreadBinding(undefined)).toEqual({ binding: 'target', actual: 'unreadable' })
  })

  it('a binding that did change wins, and the unread one is not shown as changed', () => {
    expect(refusalOf([unreadBinding(failed('TARGET_UNAVAILABLE')), { binding: 'ledger' }])).toEqual(
      { changed: [{ binding: 'ledger' }] },
    )
  })
})
