import { describe, expect, it } from 'vitest'
import { BINDING_CHECK_DEADLINE_MS } from '../src/accept.ts'
import { DISPATCH_DEADLINE_MS } from '../src/driver.ts'
import { LEASE_MS } from '../src/leases.ts'

/**
 * REV-STAB F1: the dispatch deadline (20 s) was shorter than accept's (30 s), so a plan whose
 * binding check took 20 to 30 s was accepted, approved even, and then failed at every start until
 * the cap ended it. The same check must never pass at acceptance and fail at dispatch for its
 * length alone.
 */
describe('the binding check deadlines', () => {
  it('give dispatch at least as long as acceptance', () => {
    expect(DISPATCH_DEADLINE_MS).toBeGreaterThanOrEqual(BINDING_CHECK_DEADLINE_MS)
  })

  it('stay below the Control Store idle-in-transaction timeout (60 s) the start runs inside', () => {
    expect(DISPATCH_DEADLINE_MS).toBeLessThan(60_000)
  })

  it('may exceed the lease, because the start renews it', () => {
    expect(LEASE_MS).toBe(30_000)
  })
})
