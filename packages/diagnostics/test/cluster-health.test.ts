import type { HealthSummary } from '@exponetdb/contracts'
import { describe, expect, it } from 'vitest'
import { worstHealth } from '../src/index.ts'

const at = (state: HealthSummary['state'], minute: number): HealthSummary => ({
  state,
  source: 'sampled',
  observedAt: `2026-12-23T10:${String(minute).padStart(2, '0')}:00.000Z`,
})

describe('the health of a cluster from its targets (health.md §1)', () => {
  it.each([
    ['nothing on it', [], null],
    ['never sampled', [null, null], null],
    [
      'all healthy, the oldest sample speaks',
      [at('healthy', 5), at('healthy', 3)],
      at('healthy', 3),
    ],
    ['one is degraded', [at('healthy', 1), at('degraded', 5)], at('degraded', 5)],
    [
      'a problem is worse than not knowing',
      [at('unknown', 1), at('degraded', 5), null],
      at('degraded', 5),
    ],
    ['the worst one', [at('unhealthy', 1), at('unreachable', 5)], at('unreachable', 5)],
    [
      'a failed identity check, whichever sample is older',
      [at('suspended', 5), at('healthy', 1)],
      at('suspended', 5),
    ],
    ['one is not known', [at('healthy', 1), at('unknown', 5)], at('unknown', 5)],
    ['one was never sampled', [at('healthy', 4), null], at('unknown', 4)],
  ] as const)('%s', (_name, targets, expected) => {
    expect(worstHealth(targets)).toEqual(expected)
  })
})
