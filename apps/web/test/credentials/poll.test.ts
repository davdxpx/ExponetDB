import type { CredentialView } from '@exponetdb/sdk/operations'
import { describe, expect, it } from 'vitest'
import {
  CREDENTIAL_POLL_MS,
  CREDENTIAL_POLL_NEW_MS,
  credentialPollMs,
} from '../../src/features/credentials/keys.ts'

const NOW = Date.parse('2026-12-23T12:00:00.000Z')
const item = (state: CredentialView['state'], secondsAgo: number) =>
  ({ state, submittedAt: new Date(NOW - secondsAgo * 1000).toISOString() }) as CredentialView

describe('credentialPollMs', () => {
  it('asks again only while a submission is pending', () => {
    expect(credentialPollMs(undefined, NOW)).toBe(false)
    expect(credentialPollMs([item('active', 5), item('failed', 5)], NOW)).toBe(false)
  })

  it('asks quickly in the first minute after a submission, then slowly', () => {
    expect(credentialPollMs([item('pending', 5)], NOW)).toBe(CREDENTIAL_POLL_NEW_MS)
    expect(credentialPollMs([item('pending', 61)], NOW)).toBe(CREDENTIAL_POLL_MS)
    // A browser whose clock is far behind does not ask quickly until it catches up.
    expect(credentialPollMs([item('pending', -3600)], NOW)).toBe(CREDENTIAL_POLL_MS)
    expect(credentialPollMs([item('pending', 3600), item('pending', 1)], NOW)).toBe(
      CREDENTIAL_POLL_NEW_MS,
    )
  })
})
