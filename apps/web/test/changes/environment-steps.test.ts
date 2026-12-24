import type { MigrationStream } from '@exponetdb/sdk/operations'
import { describe, expect, it } from 'vitest'
import { stepCounts, stepVerdict } from '../../src/features/changes/environment-steps.tsx'
import { stream } from './support.tsx'

/** A stream with one migration per state on staging; `undefined` is a missing cell. */
function withStates(
  states: readonly (string | undefined)[],
  over: Partial<MigrationStream> = {},
): MigrationStream {
  const read = stream(over)
  const [bundle] = read.bundles
  return {
    ...read,
    bundles: states.map((state) => ({
      ...bundle,
      states: state === undefined ? [] : [{ environment: 'staging', state }],
    })),
  } as unknown as MigrationStream
}

const AT = '2026-12-24T08:00:00.000Z'
const MIRROR = { divergent: false } as never
const TARGET = {} as never

function say(
  states: readonly (string | undefined)[],
  over: Partial<MigrationStream> = {},
  environment: { target: never; mirror: never } = { target: TARGET, mirror: MIRROR },
) {
  const read = withStates(states, over)
  return stepVerdict(read, environment, stepCounts(read, 'staging'))
}

describe('what to know about an environment', () => {
  it('says the worst first', () => {
    expect(say(['verified', 'failed', 'divergent', 'not_applied']).text).toBe('2 need a look')
    expect(say(['verified', 'not_applied', undefined]).text).toBe('1 not applied')
    expect(say(['verified', undefined, 'a_state_of_tomorrow', 'applied']).text).toBe('2 not known')
    expect(say(['verified', 'applied', 'reverted']).text).toBe('1 applied, no check recorded')
    expect(say(['verified', 'reverted']).text).toBe('1 reverted')
  })

  it('counts a verified record with another checksum as one that needs a look', () => {
    const read = withStates(['verified'])
    const cell = read.bundles[0]?.states[0]
    Object.assign(cell ?? {}, { checksumMatches: false })
    expect(stepCounts(read, 'staging')).toMatchObject({ look: 1, verified: 0 })
  })

  it('counts a discarded migration apart, but never hides what an environment holds', () => {
    const read = withStates(['not_applied', 'verified', 'failed', 'reverted'])
    for (const bundle of read.bundles) Object.assign(bundle, { discardedAt: AT })
    expect(stepCounts(read, 'staging')).toMatchObject({
      discarded: 1,
      waiting: 0,
      verified: 1,
      look: 1,
      reverted: 1,
    })
    const only = withStates(['not_applied'])
    Object.assign(only.bundles[0] ?? {}, { discardedAt: AT })
    const environment = { target: TARGET, mirror: MIRROR }
    expect(stepVerdict(only, environment, stepCounts(only, 'staging'))).toEqual({
      tone: 'default',
      text: 'Nothing to apply',
    })
    // Older ones that are not listed may still wait.
    expect(
      stepVerdict({ ...only, truncated: true }, environment, stepCounts(only, 'staging')).text,
    ).toBe('Nothing shown here to apply')
  })

  it('says that a baseline checked a migration, and never calls that verified', () => {
    const read = withStates(['applied', 'verified'])
    const [cell] = read.bundles[0]?.states ?? []
    const by = (status: string, checksumMatches: boolean) =>
      Object.assign(cell ?? {}, {
        checksumMatches,
        verification: { status, verifiedAt: AT, via: 'baseline:shop' },
      })
    const environment = { target: TARGET, mirror: MIRROR }
    by('passed', true)
    expect(stepCounts(read, 'staging')).toMatchObject({ covered: 1, verified: 1, applied: 0 })
    expect(stepVerdict(read, environment, stepCounts(read, 'staging'))).toEqual({
      tone: 'success',
      text: '1 checked by a baseline',
    })
    by('error', true)
    expect(stepCounts(read, 'staging')).toMatchObject({ covered: 0, applied: 1 })
    by('passed', false)
    expect(stepCounts(read, 'staging')).toMatchObject({ covered: 0, look: 1 })
  })

  it('says "all verified" only when every migration of the project is', () => {
    expect(say(['verified', 'verified'])).toEqual({ tone: 'success', text: 'All verified' })
    expect(say(['verified'], { truncated: true, bundleCount: 1500 })).toEqual({
      tone: 'default',
      text: 'All shown here are verified',
    })
    const old = withStates(['verified'])
    const environment = { target: TARGET, mirror: MIRROR }
    expect(stepVerdict(old, environment, stepCounts(old, 'staging'), false).tone).toBe('default')
    const divergent = { target: TARGET, mirror: { divergent: true } as never }
    expect(say(['verified'], {}, divergent).tone).toBe('destructive')
    const noTarget = { target: null as never, mirror: null as never }
    expect(say(['verified'], {}, noTarget).text).toBe('No database you may see')
  })
})
