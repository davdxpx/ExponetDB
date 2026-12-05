import { describe, expect, it } from 'vitest'
import { freshProof, type Principal } from '../src/authorization/engine.ts'
import type { SessionContext } from '../src/sessions.ts'

/**
 * Maturation D-8, review REV-APR P2-2 (mutant M4): a matched authorization
 * window stands for a proof of presence for `plan.apply` only, and only for
 * a person in the Web App or their own CLI; it never counts for an approval,
 * a credential reveal or any other action, and never for a service account
 * or an MCP client.
 */
const STALE = {
  sessionId: 'ses_01M46VP9A1J9EGS4ZYVCFC16NQ',
  identityId: 'idn_01M46VP9A1J9EGS4ZYVCFC16NQ',
  labelNumber: 1,
  label: 'human #1',
  assurance: 'full',
  recoveryRequired: false,
  reauthAt: '2026-12-05T08:00:00.000Z',
  reauthAgeSeconds: 3600,
  reauthMethod: 'passkey',
  reauthEventId: null,
} as unknown as SessionContext

const WINDOW = {
  windowId: 'awn_01M93Y00000000000000000000',
  planId: 'pln_01M93Y00000000000000000000',
}

const web = (window?: typeof WINDOW): Principal => ({
  kind: 'human',
  identityId: STALE.identityId,
  client: 'web',
  session: STALE,
  ...(window === undefined ? {} : { window }),
})

const delegated = (client: 'cli' | 'mcp' | 'ci', identityKind: 'human' | 'service'): Principal =>
  ({
    kind: 'delegated',
    identityId: STALE.identityId,
    identityKind,
    label: 'human #1',
    client,
    delegation: {} as never,
    window: WINDOW,
  }) as Principal

describe('an authorization window as a proof of presence', () => {
  it('counts for plan.apply only', () => {
    expect(freshProof(web(), 300, 'plan.apply')).toBe(false)
    expect(freshProof(web(WINDOW), 300, 'plan.apply')).toBe(true)
    for (const action of [
      'approval.approve',
      'approval.approve_batch',
      'credential.reveal',
      'authorization_window.create',
      'access.role_binding.create',
    ] as const) {
      expect(freshProof(web(WINDOW), 300, action as never), action).toBe(false)
    }
    // Without an action named, nothing is assumed.
    expect(freshProof(web(WINDOW), 300)).toBe(false)
  })

  it('counts for a person’s own CLI, never for an MCP client or a service account', () => {
    expect(freshProof(delegated('cli', 'human'), 300, 'plan.apply')).toBe(true)
    expect(freshProof(delegated('mcp', 'human'), 300, 'plan.apply')).toBe(false)
    expect(freshProof(delegated('ci', 'service'), 300, 'plan.apply')).toBe(false)
  })
})
