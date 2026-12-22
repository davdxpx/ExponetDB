import { describe, expect, it } from 'vitest'
import { type AppliedMigration, followMigrations, hasUnproven } from '../src/index.ts'

const BASE = { fingerprint: 'S0', operationId: 'op_base' }

function migration(
  before: string | null,
  after: string | null,
  over: Partial<AppliedMigration> = {},
): AppliedMigration {
  return {
    origin: 'exponetdb',
    operationId: `op_${after}`,
    fingerprintBefore: before,
    fingerprintAfter: after,
    reverted: false,
    unproven: false,
    verification: 'passed',
    startedAfterBaseline: true,
    ...over,
  }
}
const path = (baseline: typeof BASE, applied: readonly AppliedMigration[]) =>
  followMigrations(baseline, applied).map((s) => s.fingerprint)

describe('the expected schema follows verified migrations', () => {
  it('stays at the baseline when nothing was applied after it', () => {
    expect(followMigrations(BASE, [])).toEqual([BASE])
    expect(path(BASE, [migration('S0', 'S1', { startedAfterBaseline: false })])).toEqual(['S0'])
  })

  it('goes through every verified migration that starts where the one before ended', () => {
    expect(followMigrations(BASE, [migration('S0', 'S1'), migration('S1', 'S2')])).toEqual([
      BASE,
      { fingerprint: 'S1', operationId: 'op_S1' },
      { fingerprint: 'S2', operationId: 'op_S2' },
    ])
  })

  it.each(['failed', 'partial', 'error', null])(
    'stops before a migration whose latest verification is %s',
    (verification) => {
      expect(
        path(BASE, [
          migration('S0', 'S1'),
          migration('S1', 'S2', { verification }),
          migration('S2', 'S3'),
        ]),
      ).toEqual(['S0', 'S1'])
    },
  )

  it('stops where a change made outside lies between two migrations', () => {
    expect(
      path(BASE, [migration('S0', 'S1'), migration('S1x', 'S2'), migration('S2', 'S3')]),
    ).toEqual(['S0', 'S1'])
    // Also when a later migration starts from the baseline again.
    expect(path(BASE, [migration('S0x', 'S1'), migration('S0', 'S2')])).toEqual(['S0'])
  })

  it('stops at a row without a schema, and at one ExponetDB did not apply', () => {
    expect(path(BASE, [migration('S0', null), migration('S0', 'S2')])).toEqual(['S0'])
    expect(path(BASE, [migration('S0', 'S1', { origin: 'legacy_import' })])).toEqual(['S0'])
  })

  it('stops at an interrupted migration nobody can vouch for', () => {
    expect(path(BASE, [migration('S0', 'S1', { unproven: true }), migration('S1', 'S2')])).toEqual([
      'S0',
    ])
  })

  it('knows an unproven migration after the baseline until an import reviewed the schema', () => {
    const resumed = migration('S0', 'S1', { unproven: true })
    const reviewed = migration('S1', 'S1', { origin: 'baseline' })
    expect(hasUnproven(BASE, [resumed])).toBe(true)
    expect(hasUnproven(BASE, [resumed, reviewed])).toBe(false)
    expect(hasUnproven(BASE, [reviewed, resumed])).toBe(true)
    expect(hasUnproven(BASE, [{ ...resumed, reverted: true }])).toBe(false)
    expect(hasUnproven(BASE, [{ ...resumed, startedAfterBaseline: false }])).toBe(false)
  })

  it('passes over a rolled back migration only when the schema came back', () => {
    const undone = migration('S0', 'S1', { reverted: true })
    expect(path(BASE, [undone, migration('S0', 'S2')])).toEqual(['S0', 'S2'])
    expect(path(BASE, [undone, migration('S1', 'S2')])).toEqual(['S0'])
  })

  it('follows the later migrations of the operation that recorded the baseline', () => {
    const early = { startedAfterBaseline: false }
    const op = { operationId: 'op_base', ...early }
    expect(
      path(BASE, [migration('S9', 'S0', op), migration('S0', 'S1', op), migration('S1', 'S2')]),
    ).toEqual(['S0', 'S1', 'S2'])
  })

  it('does not replay a migration older than an accepted baseline with the same schema', () => {
    // S0 -> S1 was undone by hand and S0 accepted: S1 is not expected again.
    expect(path(BASE, [migration('S0', 'S1', { startedAfterBaseline: false })])).toEqual(['S0'])
  })
})
