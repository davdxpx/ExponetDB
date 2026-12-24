import { describe, expect, it } from 'vitest'
import { COMPARABLE_MS, compareStandby, type ReplicationAnswer } from '../src/index.ts'

/**
 * When a standby follows this primary (ADR-0043 §7): what answers prove, and what they
 * do not. A time is the moment the server was asked, in ms; the answer arrives 100 ms later.
 */
const T = Date.parse('2026-12-24T10:00:00Z')
const when = (ms: number) => new Date(T + ms).toISOString()
const times = (ms: number, took = 100) => ({
  observedAt: when(ms),
  askedAt: when(ms),
  arrivedAt: when(ms + took),
})
const settings = {
  maxConnections: 100,
  maxWorkerProcesses: 8,
  maxWalSenders: 10,
  maxPreparedTransactions: 0,
  maxLocksPerTransaction: 64,
}
const slot = { name: 'standby_4', physical: true, active: true, walStatus: 'reserved' }
type Over = Partial<ReplicationAnswer>

const primary = (ms = 0, over: Over = {}): ReplicationAnswer => ({
  ...times(ms),
  role: 'primary',
  timeline: 3,
  positionLsn: '1/00000010',
  standby: null,
  followers: [{ slot: 'standby_4', state: 'streaming' }],
  slots: [slot],
  slotsTotal: 1,
  settings,
  ...over,
})
const receiving = (over: object = {}, receiver: object | null = {}) => ({
  receiver: receiver === null ? null : { status: 'streaming', slot: 'standby_4', ...receiver },
  replayPaused: false,
  lagBytes: null,
  lagMilliseconds: null,
  ...over,
})
const standby = (ms = 1_000, over: Over = {}): ReplicationAnswer => ({
  ...times(ms),
  role: 'standby',
  timeline: 3,
  positionLsn: '1/00000010',
  standby: receiving(),
  followers: [],
  slots: [],
  slotsTotal: 0,
  settings,
  ...over,
})
const at = (positionLsn: string | null, over: Over = {}) => ({ positionLsn, ...over })

it('follows when every check passed, and says when the primary was read', () => {
  expect(compareStandby([primary()], [standby()])).toEqual({
    follows: 'yes',
    primaryObservedAt: when(0),
    timeline: 'passed',
    slot: 'passed',
    replay: 'passed',
    lowerSettings: [],
  })
})

it.each([
  ['the primary was never read', [], [standby()]],
  ['the standby was never read', [primary()], []],
  ['the primary was read long before', [primary(-COMPARABLE_MS)], [standby()]],
  ['the primary was read long after', [primary(COMPARABLE_MS + 1_000)], [standby()]],
  [
    'its last word is that it is a standby now',
    [primary(COMPARABLE_MS * 2, { role: 'standby' }), primary()],
    [standby()],
  ],
  ['only an earlier answer is near', [primary(COMPARABLE_MS * 2), primary()], [standby()]],
])('proves nothing when %s', (_what, p, s) => {
  expect(compareStandby(p, s)).toEqual({
    follows: 'unknown',
    primaryObservedAt: null,
    timeline: 'unknown',
    slot: 'unknown',
    replay: 'unknown',
    lowerSettings: null,
  })
})

it('does not follow when it says itself that it does not stream, with or without the primary', () => {
  for (const over of [
    { standby: receiving({}, null) },
    { standby: receiving({}, { status: 'waiting' }) },
    { role: 'primary' as const, standby: null },
  ]) {
    expect(compareStandby([primary()], [standby(1_000, over)]).follows).toBe('no')
    expect(compareStandby([], [standby(1_000, over)]).follows).toBe('no')
  }
})

it('proves nothing on two timelines: a primary streams its earlier ones too', () => {
  for (const [p, s] of [
    [4, 3],
    [3, 4],
  ] as const) {
    expect(
      compareStandby([primary(0, { timeline: p })], [standby(1_000, { timeline: s })]),
    ).toMatchObject({ timeline: 'unknown', replay: 'unknown', follows: 'unknown' })
  }
})

describe('the slot', () => {
  const none = { slots: [], slotsTotal: 0, followers: [] }

  it('fails when the primary has none while the standby streams through it before and after', () => {
    const between = (over: Over) =>
      compareStandby([primary(500, over)], [standby(1_000), standby(0)])
    expect(between(none)).toMatchObject({ slot: 'failed', follows: 'no' })
    expect(between({ ...none, slots: [{ ...slot, physical: false }], slotsTotal: 1 }).slot).toBe(
      'failed',
    )
  })

  it.each([
    ['it may have been made since the primary was read', [primary(0, none)], [standby()]],
    [
      'the standby read through another one before',
      [primary(500, none)],
      [standby(), standby(0, { standby: receiving({}, { slot: 'old' }) })],
    ],
    [
      'the list of slots was cut',
      [primary(500, { ...none, slotsTotal: 65 })],
      [standby(), standby(0)],
    ],
    [
      'nobody is connected just now',
      [primary(500, { slots: [{ ...slot, active: false }], followers: [] })],
      [standby(), standby(0)],
    ],
    [
      'the client is not streaming yet',
      [primary(0, { followers: [{ slot: 'standby_4', state: 'catchup' }] })],
      [standby()],
    ],
    [
      'the standby uses none',
      [primary()],
      [standby(1_000, { standby: receiving({}, { slot: null }) })],
    ],
  ])('is unknown when %s', (_what, p, s) => {
    expect(compareStandby(p, s)).toMatchObject({ slot: 'unknown', follows: 'unknown' })
  })
})

describe('the replay', () => {
  const replay = (p: ReplicationAnswer[], s: ReplicationAnswer[]) => compareStandby(p, s).replay

  it('passes with what the primary had written before, across the halves of a position', () => {
    expect(replay([primary(0, at('A/0'))], [standby(1_000, at('10/0'))])).toBe('passed')
    // What the primary wrote later is not asked of it.
    expect(replay([primary(5_000, at('2/0')), primary()], [standby()])).toBe('passed')
  })

  it('takes the order from when the servers were asked, not from their clocks', () => {
    // Read at the same time: nobody knows which one came first.
    expect(replay([primary(1_050)], [standby()])).toBe('unknown')
    // The clock of the primary is a day behind.
    expect(replay([primary(0, { observedAt: when(-86_400_000) })], [standby()])).toBe('passed')
  })

  it('passes behind the primary when it moved, unless it is paused', () => {
    const p = [primary(0, at('2/0'))]
    const s = (over: Over = {}) => [standby(20_000, at('1/0', over)), standby(1_000, at('0/1'))]
    expect(replay(p, s())).toBe('passed')
    expect(replay(p, s({ standby: receiving({ replayPaused: true }) }))).toBe('unknown')
    expect(replay(p, [standby(20_000, at('1/0'))])).toBe('unknown')
    expect(
      replay(p, [standby(20_000, at('1/0')), standby(1_000, at('0/1', { timeline: 2 }))]),
    ).toBe('unknown')
  })

  it('is measured against what the primary wrote last, not against anything older', () => {
    const p = [primary(300_000, at('A/0')), primary(60_000, at('9/0')), primary(0, at('1/0'))]
    const s = (last: string) => [
      standby(302_000, at(last)),
      standby(62_000, at('1/0')),
      standby(2_000, at('1/0')),
    ]
    // It stands still: a query or a delay can hold it, so that is no proof of another source.
    expect(compareStandby(p, s('1/0'))).toMatchObject({ replay: 'unknown', follows: 'unknown' })
    expect(replay(p, s('8/0'))).toBe('passed')
    expect(replay(p, s('A/0'))).toBe('passed')
  })

  it('fails with more than the primary wrote later: that came from another server', () => {
    const ahead = compareStandby(
      [primary(120_000)],
      [standby(60_000, at('2/0')), standby(0, at('1/0'))],
    )
    expect(ahead).toMatchObject({ replay: 'failed', follows: 'no' })
    // Once ahead, it is not proven for as long as that answer is near.
    const once = [standby(302_000, at('4/0')), standby(0, at('2/0'))]
    expect(replay([primary(300_000, at('4/0')), primary(60_000, at('1/0'))], once)).toBe('unknown')
  })

  it.each([null, 'x', '1/000000001'])('is unknown for the position %s', (lsn) => {
    expect(replay([primary()], [standby(1_000, at(lsn))])).toBe('unknown')
  })
})

it('names the settings that are lower than on the primary, whether it follows or not', () => {
  const low = { ...settings, maxConnections: 99, maxLocksPerTransaction: 63, maxWalSenders: 11 }
  expect(compareStandby([primary()], [standby(1_000, { settings: low })])).toMatchObject({
    follows: 'yes',
    lowerSettings: ['max_connections', 'max_locks_per_transaction'],
  })
})
