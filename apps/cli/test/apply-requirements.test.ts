import type { PlanView } from '@exponetdb/sdk'
import { describe, expect, it } from 'vitest'
import { requirementsLine } from '../src/cli/apply.ts'

/** Maturation P4 and D-12: the CLI states what the server computed, never its own ladder. */
const plan = (confirmation?: unknown) => ({ id: 'pln_x', confirmation }) as unknown as PlanView

describe('what applying needs, from the server', () => {
  it('names the production step-up that --yes never replaces', () => {
    expect(
      requirementsLine(
        plan({
          proof: { required: true, withinSeconds: 300, sources: ['cli_production'] },
          approvals: 0,
          coolingSeconds: null,
        }),
      ),
    ).toBe(
      'Applying needs: a step-up in your browser (a production apply from the CLI; --yes never replaces it).',
    )
  })

  it('names approvals and the cooling period, and says nothing when the server did not compute it', () => {
    expect(
      requirementsLine(
        plan({
          proof: { required: true, withinSeconds: 300, sources: ['action'] },
          approvals: 1,
          coolingSeconds: 600,
        }),
      ),
    ).toBe(
      'Applying needs: a step-up in your browser; 1 approval in the Web App; a 600 s cooling period after a self-approval.',
    )
    expect(
      requirementsLine(
        plan({ proof: { required: false, sources: [] }, approvals: 0, coolingSeconds: null }),
      ),
    ).toBe('Applying needs nothing more.')
    expect(requirementsLine(plan())).toBeUndefined()
  })

  it('names a live authorization window instead of asking for a step-up (REV-APR P3-2)', () => {
    expect(
      requirementsLine(
        plan({
          proof: { required: true, withinSeconds: 300, sources: ['cli_production'] },
          approvals: 0,
          coolingSeconds: null,
          coveredByWindow: { windowId: 'awn_x', expiresAt: '2026-12-05T22:00:00.000000Z' },
        }),
      ),
    ).toBe(
      'Applying needs: no step-up: authorization window awn_x covers it until 2026-12-05T22:00:00.000000Z.',
    )
  })
})
