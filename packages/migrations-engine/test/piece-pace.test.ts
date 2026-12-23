import type { TargetLoad } from '@exponetdb/postgres'
import { describe, expect, it } from 'vitest'
import {
  afterPiece,
  afterRefusal,
  holdFor,
  measure,
  nextSize,
  PACE,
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
    const after = (size: number, ms: number) => afterPiece(START, size, ms, 50, 0).size
    expect(after(500, 100)).toBe(1000)
    expect(after(500, 500)).toBe(500)
    expect(after(500, 1500)).toBe(250)
    expect(after(8000, 100)).toBe(10_000)
    expect(after(60, 1500)).toBe(50)
    // Even the smallest one is close to the time limit: then below it, down to one row.
    expect(after(60, 2500)).toBe(30)
    expect(after(1, 4000)).toBe(1)
  })

  it('feels its way up from one row, whatever the smallest piece of the table is', () => {
    let state = START
    const sizes: number[] = []
    for (let i = 0; i < 15; i++) {
      const size = nextSize(state, 5000)
      sizes.push(size)
      state = afterPiece(state, size, 5, 5000, 0)
    }
    expect(sizes.slice(0, 4)).toEqual([1, 2, 4, 8])
    expect(sizes.at(-1)).toBe(10_000)
    // What so few rows cost says nothing about a row: only the last ones count.
    expect(state.first).toHaveLength(6)
  })

  it.each([
    ['fast rows', 0.02],
    ['rows that take a tenth of a millisecond', 0.1],
    ['rows that take twice as long', 0.2],
    ['rows whose smallest piece takes more than a second', 0.35],
  ])('finishes a large table of %s below the limit of events', (_, each) => {
    const rows = 90_000_000
    const smallest = smallestPiece(rows)
    let state = START
    let pieces = 0
    for (let left = rows; left > 0; pieces++) {
      const size = nextSize(state, smallest)
      state = afterPiece(state, size, 10 + size * each, smallest, 0)
      left -= size
    }
    expect(state.slowUntil).toBeNull()
    expect(pieces).toBeLessThan(PACE.events - 3)
  })

  it.each([0.05, 0.1])(
    'does not rest again and again where the rows at the start were done: %s ms',
    (each) => {
      const rows = 10_000_000
      const smallest = smallestPiece(rows)
      let state = START
      let rests = 0
      for (let left = rows; left > 0; ) {
        const size = nextSize(state, smallest)
        state = afterPiece(state, size, 10 + (left > rows * 0.99 ? 0 : size * each), smallest, 0)
        if (state.slowUntil !== null) rests++
        left -= size
      }
      expect(rests).toBeLessThanOrEqual(1)
    },
  )

  it('sees a second slow phase after the first one', () => {
    let state = START
    const rests = [0, 0, 0, 0].map((_, phase) => {
      let n = 0
      for (let i = 0; i < 60; i++) {
        const size = nextSize(state, 3000)
        state = afterPiece(state, size, 10 + size * (phase % 2 === 0 ? 0.05 : 0.4), 3000, 0)
        if (state.slowUntil !== null) n++
      }
      return n
    })
    expect(rests).toEqual([0, 1, 0, 1])
  })

  it.each([
    [180_000_000, 800, 0.05],
    [90_000_000, 600, 0.2],
    [190_000_000, 10, 0.01],
  ])('finishes %s rows below the limit when each piece costs %s ms', (rows, cost, each) => {
    const smallest = smallestPiece(rows)
    let state = START
    let pieces = 0
    for (let left = rows; left > 0; pieces++) {
      const size = nextSize(state, smallest)
      state = afterPiece(state, size, cost + size * each, smallest, 0)
      left -= size
    }
    expect(pieces).toBeLessThan(PACE.events - 3)
  })

  it('climbs back to the smallest piece after one that was too slow', () => {
    const slow = afterPiece({ ...START, size: 5000 }, 5000, 2500, 5000, 0)
    expect(slow.size).toBe(2500)
    expect(afterPiece(slow, 2500, 500, 5000, 0).size).toBe(5000)
  })

  it('grows from what really ran, not from what it could have taken', () => {
    let state: PaceState = { ...START, size: 400, unknown: ['standbys'] }
    for (let i = 0; i < 10; i++) {
      expect(nextSize(state, 50)).toBeLessThanOrEqual(50)
      state = afterPiece(state, nextSize(state, 50), 10, 50, 0)
    }
    expect(nextSize({ ...state, unknown: [] }, 50)).toBe(100)
  })

  it('is at least so large that one run stays below the limit of events', () => {
    expect(smallestPiece(null)).toBe(50)
    expect(smallestPiece(1000)).toBe(50)
    expect(smallestPiece(90_000_000)).toBe(5000)
    expect(190_000_000 / smallestPiece(190_000_000)).toBeLessThanOrEqual(20_000)
  })

  it.each([0, 10, 60, 100])('sees slower rows when each piece itself costs %s ms', (cost) => {
    let state = START
    const run = (each: number, times: number) => {
      for (let i = 0; i < times && state.slowUntil === null; i++) {
        const size = nextSize(state, 50)
        state = afterPiece(state, size, cost + size * each, 50, 0)
      }
    }
    run(0.05, 40)
    expect(state.slowUntil).toBeNull()
    run(0.5, 4)
    expect(state.slowUntil).toBe(30_000)
  })

  it('rests once the pieces became three times as slow, then measures anew', () => {
    let state: PaceState = { ...START, size: 1000 }
    for (let i = 0; i < 10; i++) state = { ...afterPiece(state, 1000, 300, 50, 0), size: 1000 }
    state = { ...afterPiece(state, 1000, 1000, 50, 0), size: 1000 }
    expect(state.slowUntil).toBeNull()
    state = afterPiece(state, 1000, 1000, 50, 5000)
    expect(state).toMatchObject({ slowUntil: 35_000, size: 250, recent: [], first: [] })
    expect(held({}, state, 20_000).holds).toEqual(['slower_than_before'])
    expect(held({}, state, 35_000).holds).toEqual([])
  })

  it('halves after refused locks and waits longer each time, a minute at most', () => {
    const waits: number[] = []
    let state: PaceState = { ...START, size: 500 }
    for (let i = 0; i < 8; i++) {
      const next = afterRefusal(state, 50)
      waits.push(next.waitMs)
      state = next.state
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000])
    expect(state.size).toBe(50)
    expect(afterPiece(state, 50, 100, 50, 0).refused).toBe(0)
  })
})

describe('the state between two slices', () => {
  it('comes back as it was written', () => {
    const state = afterPiece(held({ connections: 90 }, START, 7), 1, 300, 50, 1)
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
