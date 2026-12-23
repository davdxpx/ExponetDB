import type { TargetLoad } from '@exponetdb/postgres'
import { describe, expect, it } from 'vitest'
import {
  afterPiece,
  afterRefusal,
  holdFor,
  measure,
  nextSize,
  type PaceState,
  paceFrom,
  START,
  smallestPiece,
} from '../src/piece-pace.ts'

/** The brake and the pace of a data change in pieces (ADR-0049 §6), without a database. */
const CALM: TargetLoad = {
  waitingLong: 0,
  waiting: 0,
  standbys: [],
  position: '1000',
  archive: null,
  archiveKnown: true,
  connections: 10,
}
const held = (load: Partial<TargetLoad>, before: PaceState = START, now = 0) =>
  measure(before, { ...CALM, ...load }, now)

describe('the brake', () => {
  it('lets a calm database pass', () => {
    expect(held({})).toMatchObject({ holds: [], unknown: [] })
  })

  it.each([
    ['sessions_waiting', { waitingLong: 1, waiting: 1 }, { waiting: 1 }, {}],
    ['connections_used', { connections: 81 }, { connections: 70 }, { connections: 69 }],
    [
      'archiving_behind',
      { archive: { failing: false, files: 101 } },
      { archive: { failing: false, files: 50 } },
      { archive: { failing: false, files: 49 } },
    ],
    [
      'archiving_behind',
      { archive: { failing: true, files: 0 } },
      { archive: { failing: true, files: 0 } },
      { archive: { failing: false, files: 0 } },
    ],
  ] as const)('%s holds, and lets go only at a lower value', (reason, busy, still, calm) => {
    const first = held(busy)
    expect(first.holds).toEqual([reason])
    const second = held(still, first)
    expect(second.holds).toEqual([reason])
    expect(held(calm, second).holds).toEqual([])
    if (!('archive' in still && still.archive.failing)) expect(held(still).holds).toEqual([])
  })

  it('measures a standby by when the log it lacks was written', () => {
    const standby = (written: string, lagSeconds: number | null = null) => [
      { id: '1', written, lagSeconds },
    ]
    let state = held({ position: '1000', standbys: standby('1000') }, START, 0)
    state = held({ position: '2000', standbys: standby('1000') }, state, 5000)
    expect(state.holds).toEqual([])
    state = held({ position: '3000', standbys: standby('1000') }, state, 16_000)
    expect(state.holds).toEqual(['standby_behind'])
    // It wrote what was there at 5 s: still behind by more than half the limit.
    state = held({ position: '3000', standbys: standby('2000') }, state, 23_000)
    expect(state.holds).toEqual(['standby_behind'])
    state = held({ position: '3000', standbys: standby('3000') }, state, 24_000)
    expect(state.holds).toEqual([])
    expect(held({ standbys: standby('900', 11) }).holds).toEqual(['standby_behind'])
  })

  it('goes on in the smallest pieces with something unknown, but never blind to who waits', () => {
    const blind = held({ standbys: null, archiveKnown: false, connections: null })
    expect(blind).toMatchObject({ holds: [], unknown: ['standbys', 'archiving', 'connections'] })
    expect(nextSize({ ...blind, size: 5000 }, 50)).toBe(50)
    expect(held({ waiting: null, waitingLong: null }).holds).toEqual(['waiting_unknown'])
  })

  it('looks again after 2 s, then less and less often', () => {
    expect([0, 1, 2, 3, 4, 9].map((n) => holdFor({ ...START, held: n }))).toEqual([
      2000, 4000, 8000, 16_000, 30_000, 30_000,
    ])
  })
})

describe('the size of a piece', () => {
  it('grows while a piece is fast and shrinks when it is slow, between its limits', () => {
    expect(afterPiece(START, 100, 50, 0).size).toBe(1000)
    expect(afterPiece(START, 500, 50, 0).size).toBe(500)
    expect(afterPiece(START, 1500, 50, 0).size).toBe(250)
    expect(afterPiece({ ...START, size: 8000 }, 100, 50, 0).size).toBe(10_000)
    expect(afterPiece({ ...START, size: 60 }, 1500, 50, 0).size).toBe(50)
  })

  it('is at least so large that one run stays below the limit of events', () => {
    expect(smallestPiece(null)).toBe(50)
    expect(smallestPiece(1000)).toBe(50)
    expect(smallestPiece(90_000_000)).toBe(5000)
    expect(200_000_000 / smallestPiece(200_000_000)).toBeLessThanOrEqual(20_000)
  })

  it('rests once the pieces became three times as slow, then measures anew', () => {
    let state: PaceState = { ...START, size: 1000 }
    for (let i = 0; i < 10; i++) state = { ...afterPiece(state, 300, 50, 0), size: 1000 }
    state = { ...afterPiece(state, 1000, 50, 0), size: 1000 }
    expect(state.slowUntil).toBeNull()
    state = afterPiece(state, 1000, 50, 5000)
    expect(state).toMatchObject({ slowUntil: 35_000, size: 250, recent: [] })
    expect(held({}, state, 20_000).holds).toEqual(['slower_than_before'])
    expect(held({}, state, 35_000).holds).toEqual([])
  })

  it('halves after refused locks and waits longer each time, a minute at most', () => {
    const waits: number[] = []
    let state = START
    for (let i = 0; i < 8; i++) {
      const next = afterRefusal(state, 50)
      waits.push(next.waitMs)
      state = next.state
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000])
    expect(state.size).toBe(50)
    expect(afterPiece(state, 100, 50, 0).refused).toBe(0)
  })
})

describe('the state between two slices', () => {
  it('comes back as it was written', () => {
    const state = afterPiece(held({ connections: 90 }, START, 7), 300, 50, 1)
    expect(paceFrom(JSON.parse(JSON.stringify(state)))).toEqual(state)
  })

  it('starts anew for what does not read', () => {
    for (const stored of [undefined, null, 1, [], {}]) expect(paceFrom(stored)).toEqual(START)
    expect(
      paceFrom({
        holds: ['made_up', 1],
        positions: [
          ['a', 1],
          [1, 'x'],
        ],
      }),
    ).toEqual(START)
  })
})
