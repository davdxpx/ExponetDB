import type { Readable } from '@exponetdb/ui-patterns'
import { describe, expect, it } from 'vitest'
import type { TargetHealth } from '../../src/features/target/queries.ts'
import { answerOf, backupNote } from '../../src/features/target-overview/answer.tsx'
import { seriousConditions } from '../../src/features/target-overview/health-model.ts'
import type { Findings } from '../../src/features/target-overview/queries.ts'
import { findingFixture } from './support.tsx'

const AT = '2026-12-20T10:00:00.000Z'
const PASSED = { probe: 'simple', outcome: 'ok' }
const sample = (state: string, over: object = {}): TargetHealth =>
  ({
    state,
    observedAt: AT,
    unknownBecause: null,
    probes: [PASSED],
    conditions: [],
    ...over,
  }) as unknown as TargetHealth

const read = <T>(value: T, state: 'ready' | 'stale' | 'partial' = 'ready'): Readable<T> =>
  ({
    state,
    value,
    source: 'sampled',
    observedAt: AT,
    ...(state === 'partial' ? { missing: ['x'] } : {}),
    ...(state === 'stale' ? { error: { code: 'INTERNAL_ERROR', message: 'Down.' } } : {}),
  }) as Readable<T>

const FAILED = {
  state: 'failed',
  error: { code: 'INTERNAL_ERROR', message: 'Down.' },
} as Readable<never>
const LOADING: Readable<never> = { state: 'loading' }
const found = (...severities: ('info' | 'warning' | 'critical')[]): Findings => ({
  items: severities.map((severity) => findingFixture({ severity })),
  nextCursor: null,
})
const NONE = read(found())

describe('the answer at the top of a database', () => {
  it('is good only for a healthy sample, never for a failed, stale or partial read', () => {
    expect(answerOf(read(sample('healthy')), NONE)).toMatchObject({ level: 'ok', observedAt: AT })
    const other: Readable<TargetHealth>[] = [
      LOADING,
      FAILED,
      read(sample('healthy'), 'stale'),
      read(sample('healthy'), 'partial'),
      read(sample('unknown')),
      read(sample('a state of a later version')),
      read(sample('constructor')),
      // Nothing was observed, so nothing is known to be well.
      read(sample('healthy', { probes: [] })),
    ]
    for (const health of other) expect(answerOf(health, NONE).level).not.toBe('ok')
  })

  it('is not good either while the findings are not known', () => {
    const healthy = read(sample('healthy'))
    expect(answerOf(healthy, LOADING).level).toBe('loading')
    for (const findings of [FAILED, read(found(), 'stale'), read(found('info'), 'partial')]) {
      expect(answerOf(healthy, findings)).toMatchObject({
        level: 'unknown',
        text: 'overview.answer.findingsUnknown',
      })
    }
  })

  it('weighs an open finding by its severity, in an old or partial read too', () => {
    const healthy = read(sample('healthy'))
    expect(answerOf(healthy, read(found('info'))).level).toBe('ok')
    expect(answerOf(healthy, read(found('info', 'warning'))).level).toBe('attention')
    for (const state of ['ready', 'stale', 'partial'] as const) {
      expect(answerOf(healthy, read(found('warning', 'critical'), state)).level).toBe('problem')
    }
    const closed = { items: [findingFixture({ severity: 'critical', state: 'resolved' })] }
    expect(answerOf(healthy, read({ ...closed, nextCursor: null })).level).toBe('ok')
  })

  it('does not call a sample good that holds a problem, whatever its state says', () => {
    const conditions = [{ condition: 'disk_high', severity: 'warning' }]
    expect(answerOf(read(sample('healthy', { conditions })), NONE).level).toBe('attention')
  })

  it('names a sample that is not healthy, whatever the findings are', () => {
    for (const findings of [NONE, FAILED, read(found('info'))]) {
      expect(answerOf(read(sample('degraded')), findings).level).toBe('attention')
      for (const state of ['unhealthy', 'unreachable', 'suspended']) {
        expect(answerOf(read(sample(state)), findings).level).toBe('problem')
      }
    }
  })

  it('does not let a limited sample soften a critical finding', () => {
    expect(answerOf(read(sample('degraded')), read(found('critical')))).toMatchObject({
      level: 'problem',
      text: 'overview.answer.critical',
    })
  })

  it('speaks of an old sample as old, never as the state it had', () => {
    expect(answerOf(read(sample('unreachable'), 'stale'), NONE)).toEqual({
      level: 'unknown',
      text: 'overview.answer.stale',
      observedAt: AT,
    })
  })

  it('gives a database that was never sampled no time of a sample', () => {
    const never = sample('unknown', { probes: [], unknownBecause: 'never_sampled' })
    for (const state of ['ready', 'stale'] as const) {
      expect(answerOf(read(never, state), NONE)).toEqual({
        level: 'unknown',
        text: 'overview.answer.neverSampled',
      })
    }
  })
})

describe('the line about the backups beside the answer', () => {
  const protectedBy = (state: string) =>
    backupNote(sample('healthy', { backups: { state, source: 'inferred', observedAt: AT } }))

  it('is silent only for a protection that was read and is good', () => {
    expect(protectedBy('protected')).toBeUndefined()
    expect(protectedBy('at_risk')?.text).toBe('overview.answer.backups.atRisk')
    expect(protectedBy('unprotected')?.text).toBe('overview.answer.backups.unprotected')
    expect(protectedBy('unproven')?.text).toBe('overview.answer.backups.unproven')
    for (const state of ['unknown', 'a state of a later version', 'constructor']) {
      expect(protectedBy(state)).toEqual({
        level: 'unknown',
        text: 'overview.answer.backups.unknown',
      })
    }
  })

  it('tells a database without any backup set up from one whose protection is not known', () => {
    const backups = { state: 'unknown', source: 'inferred', observedAt: AT }
    const none = sample('healthy', { backups, missing: { backups: 'no_repository' } })
    expect(backupNote(none)).toEqual({ level: 'unknown', text: 'overview.answer.backups.none' })
  })

  it('tells what may not be seen from what is not known, neither as good', () => {
    const missing = (why?: string) =>
      backupNote(
        sample('healthy', { backups: null, ...(why ? { missing: { backups: why } } : {}) }),
      )
    expect(missing('not_permitted')?.text).toBe('overview.answer.backups.notPermitted')
    expect(missing('not_placed')?.text).toBe('overview.answer.backups.unknown')
    // A server of an earlier version gives no reason.
    expect(missing()?.level).toBe('unknown')
  })
})

describe('the causes of a sample', () => {
  it('names each once, another database behind the address first, notes not at all', () => {
    const conditions = [
      { condition: 'lock_waits', severity: 'warning' },
      { condition: 'probe_simple_failed', severity: 'critical' },
      { condition: 'probe_simple_failed', severity: 'critical' },
      { condition: 'identity_mismatch', severity: 'critical' },
      { condition: 'long_running', severity: 'info' },
    ]
    expect(seriousConditions(sample('suspended', { conditions })).map((c) => c.condition)).toEqual([
      'identity_mismatch',
      'probe_simple_failed',
      'lock_waits',
    ])
  })
})
