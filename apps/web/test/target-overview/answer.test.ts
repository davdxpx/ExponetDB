import type { Readable } from '@exponetdb/ui-patterns'
import { describe, expect, it } from 'vitest'
import type { TargetHealth } from '../../src/features/target/queries.ts'
import { answerOf } from '../../src/features/target-overview/answer.tsx'

const AT = '2026-12-20T10:00:00.000Z'
const sample = (state: string): TargetHealth => ({ state, observedAt: AT }) as TargetHealth
const ready = (state: string): Readable<TargetHealth> => ({
  state: 'ready',
  value: sample(state),
  source: 'sampled',
  observedAt: AT,
})

describe('the answer at the top of a database', () => {
  it('is good only for a healthy sample read in full and now, with no open finding', () => {
    expect(answerOf(ready('healthy'), 0)).toMatchObject({ level: 'ok', observedAt: AT })
    expect(answerOf(ready('healthy'), 2).level).toBe('attention')
    const other: Readable<TargetHealth>[] = [
      { state: 'loading' },
      { state: 'failed', error: { code: 'INTERNAL_ERROR', message: 'Down.' } },
      { ...ready('healthy'), state: 'stale' } as Readable<TargetHealth>,
      { ...ready('healthy'), state: 'partial', missing: ['x'] } as Readable<TargetHealth>,
      ready('unknown'),
      ready('a state of a later version'),
      ready('constructor'),
    ]
    for (const read of other) expect(answerOf(read, 0).level).not.toBe('ok')
  })

  it('names a sample that is not healthy, findings or not', () => {
    for (const findings of [0, 3]) {
      expect(answerOf(ready('degraded'), findings).level).toBe('attention')
      for (const state of ['unhealthy', 'unreachable', 'suspended']) {
        expect(answerOf(ready(state), findings).level).toBe('problem')
      }
    }
  })

  it('speaks of an old sample as old, never as the state it had', () => {
    const old = { ...ready('unreachable'), state: 'stale' } as Readable<TargetHealth>
    expect(answerOf(old, 0)).toEqual({
      level: 'unknown',
      text: 'overview.answer.stale',
      observedAt: AT,
    })
  })
})
