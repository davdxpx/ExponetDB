import type { FleetFinding, OperationRead, TargetHealthHistory } from '@exponetdb/sdk/operations'
import { describe, expect, it } from 'vitest'
import {
  byDay,
  changeEntries,
  dayName,
  healthEntries,
  mergeTimeline,
  problemEntries,
  relativeDay,
  timelineSearch,
  unwellStretches,
} from '../../src/features/activity/timeline.ts'

const at = (clock: string, day = '2026-12-23'): string => `${day}T${clock}:00.000Z`
const ms = (clock: string, day?: string): number => Date.parse(at(clock, day))

const change = (id: string, createdAt: string) => ({ id, createdAt }) as unknown as OperationRead
const finding = (id: string, firstSeenAt: string, resolvedAt: string | null) =>
  ({ id, firstSeenAt, resolvedAt }) as unknown as FleetFinding

type Worst = TargetHealthHistory['buckets'][number]['worst']

function history(
  buckets: readonly (readonly [string, Worst, number])[],
  gaps: TargetHealthHistory['gaps'] = [],
): TargetHealthHistory {
  return {
    from: at('00:00'),
    to: at('12:00'),
    bucketSeconds: 600,
    buckets: buckets.map(([start, worst, healthy]) => ({
      start: at(start),
      worst,
      samples: 40,
      counts: { healthy },
    })),
    gaps,
  } as unknown as TargetHealthHistory
}

describe('the timeline of a database', () => {
  it('puts changes, problems and their ends in one list, newest first', () => {
    const { entries, completeFromMs } = mergeTimeline([
      { entries: changeEntries([change('b', at('10:00')), change('a', at('08:00'))]) },
      { entries: problemEntries([finding('f', at('07:00'), at('09:00'))]) },
    ])
    expect(entries.map((entry) => [entry.kind, entry.atMs])).toEqual([
      ['change', ms('10:00')],
      ['problem_ended', ms('09:00')],
      ['change', ms('08:00')],
      ['problem_found', ms('07:00')],
    ])
    expect(completeFromMs).toBeUndefined()
  })

  it('ends where the read that reaches least far back ends', () => {
    const { entries, completeFromMs } = mergeTimeline([
      { entries: changeEntries([change('b', at('10:00'))]), completeFromMs: ms('10:00') },
      {
        entries: problemEntries([finding('f', at('07:00'), at('11:00'))]),
        completeFromMs: ms('07:00'),
      },
    ])
    // The problem of 07:00 is known, but the changes between 07:00 and 10:00 are not.
    expect(entries.map((entry) => entry.kind)).toEqual(['problem_ended', 'change'])
    expect(completeFromMs).toBe(ms('10:00'))
  })

  it('keeps an entry whose time cannot be read, apart from the days', () => {
    const { entries } = mergeTimeline([
      {
        entries: changeEntries([change('x', 'not a time'), change('a', at('08:00'))]),
        completeFromMs: ms('08:00'),
      },
    ])
    expect(byDay(entries).map((day) => [day.day, day.entries.length])).toEqual([
      [undefined, 1],
      ['2026-12-23', 1],
    ])
  })

  it('groups by the UTC day and names today and yesterday by the UTC clock', () => {
    const days = byDay(
      mergeTimeline([
        {
          entries: changeEntries([
            change('c', at('00:00')),
            change('b', at('23:59', '2026-12-22')),
            change('a', at('00:01', '2026-12-22')),
          ]),
        },
      ]).entries,
    )
    expect(days.map((day) => [day.day, day.entries.length])).toEqual([
      ['2026-12-23', 1],
      ['2026-12-22', 2],
    ])
    expect(relativeDay('2026-12-23', ms('00:30'))).toBe('today')
    expect(relativeDay('2026-12-22', ms('00:30'))).toBe('yesterday')
    expect(relativeDay('2026-12-21', ms('00:30'))).toBeUndefined()
    expect(dayName('2026-12-23')).toBe('Wednesday, December 23, 2026')
  })
})

describe('times of bad health', () => {
  it('joins neighboring buckets, keeps the worst state and counts what was not healthy', () => {
    expect(
      unwellStretches(
        history([
          ['01:00', 'healthy', 40],
          ['01:10', 'degraded', 30],
          ['01:20', 'unreachable', 35],
          ['01:30', 'degraded', 0],
          ['01:40', 'healthy', 40],
        ]),
      ),
    ).toEqual([
      {
        worst: 'unreachable',
        fromMs: ms('01:10'),
        toMs: ms('01:40'),
        notHealthy: 55,
        samples: 120,
      },
    ])
  })

  it('does not join across a bucket without samples, and an unknown state is not healthy', () => {
    const stretches = unwellStretches(
      history([
        ['01:10', 'unknown', 39],
        ['01:30', 'unknown', 39],
      ]),
    )
    expect(stretches.map((stretch) => [stretch.worst, stretch.fromMs])).toEqual([
      ['unknown', ms('01:10')],
      ['unknown', ms('01:30')],
    ])
  })

  it('stays within the range the server served', () => {
    const [stretch] = unwellStretches(history([['11:55', 'degraded', 1]]))
    expect(stretch?.toMs).toBe(ms('12:00'))
  })

  it('lists a pause of ten minutes and more, not a restart', () => {
    const gap = (from: string, durationSeconds: number) => ({
      from: at(from),
      to: at(from),
      durationSeconds,
      cause: 'unknown' as const,
      reason: null,
    })
    const entries = healthEntries(history([], [gap('02:00', 599), gap('03:00', 600)]))
    expect(entries.map((entry) => entry.atMs)).toEqual([ms('03:00')])
  })
})

describe('the address of the page', () => {
  it('takes only the known parts', () => {
    expect(timelineSearch({ show: 'changes' })).toEqual({ show: 'changes' })
    expect(timelineSearch({ show: '<script>' })).toEqual({ show: undefined })
    expect(timelineSearch({})).toEqual({ show: undefined })
  })
})
