import { describe, expect, it } from 'vitest'
import type { CoverageRecord } from '../src/records.ts'
import { continuityOf, reachOf, windowOf } from '../src/restore-preview.ts'
import type { SelectableBackup } from '../src/selection.ts'

/** The point a recovery reaches is said only as surely as it was measured (C-30). */
const REPO = 'bkr_01M60000000000000000000001'

const backup = (
  finishedAt: string,
  walStart: string | null,
  verification = 'passed',
): SelectableBackup => ({
  view: {
    id: 'bkp_01M60000000000000000000001',
    repositoryId: REPO,
    kind: 'full',
    postgresMajor: 17,
    state: 'succeeded',
    finishedAt,
    divergence: 'none',
    verification: { state: verification, verifiedAt: null },
  } as unknown as SelectableBackup['view'],
  walStart,
  systemIdentifier: null,
})

const archive = (over: Partial<CoverageRecord> = {}): CoverageRecord => ({
  repositoryId: REPO,
  archiveId: '17-1',
  timeline: 1,
  minSegment: '000000010000000000000001',
  maxSegment: '000000010000000000000090',
  maxArchivedAt: new Date('2026-10-26T11:50:00Z'),
  gapEnds: [],
  gapStarts: [],
  observedAt: new Date('2026-10-26T11:55:00Z'),
  ...over,
})

const FIRST = backup('2026-10-24T02:00:00.000Z', '000000010000000000000010')
const SECOND = backup('2026-10-25T02:00:00.000Z', '000000010000000000000050')
const AT = Date.parse('2026-10-26T09:00:00Z')

describe('the point a recovery reaches', () => {
  it('is the requested time, or the last known copy to the archive', () => {
    expect(reachOf(SECOND, archive(), { kind: 'pitr', atMs: AT })).toEqual({
      atMs: AT,
      basis: 'requested_time',
      bound: 'exact',
    })
    expect(reachOf(SECOND, archive(), { kind: 'latest' })).toEqual({
      atMs: Date.parse('2026-10-26T11:50:00Z'),
      basis: 'last_known_copy',
      bound: 'last_known',
    })
  })

  it.each([
    ['no archive', SECOND, undefined],
    ['no measured archive time', SECOND, archive({ maxArchivedAt: null })],
    ['missing WAL after the backup', SECOND, archive({ gapEnds: ['000000010000000000000070'] })],
    ['a backup without its first segment', backup('2026-10-25T02:00:00.000Z', null), archive()],
    [
      'an archive last read before the backup ended',
      SECOND,
      archive({ maxArchivedAt: new Date('2026-10-25T01:00:00Z') }),
    ],
  ])('is only the end of the backup with %s', (_, b, coverage) => {
    for (const request of [{ kind: 'latest' }, { kind: 'pitr', atMs: AT }] as const) {
      expect(reachOf(b, coverage, request)).toEqual({
        atMs: Date.parse('2026-10-25T02:00:00Z'),
        basis: 'backup_end',
        bound: 'at_least',
      })
    }
  })
})

describe('whether WAL is missing after a backup', () => {
  const end = '000000010000000000000070'
  it('is unknown, not missing, when the node could not list it', () => {
    expect(continuityOf(SECOND, archive())).toBe(true)
    expect(continuityOf(SECOND, archive({ gapEnds: [end] }))).toBe(false)
    expect(continuityOf(SECOND, archive({ gapEnds: [end], unlistedEnds: [end] }))).toBeNull()
    expect(continuityOf(SECOND, undefined)).toBeNull()
    // A gap before the backup concerns only older ones.
    expect(continuityOf(SECOND, archive({ gapEnds: ['000000010000000000000020'] }))).toBe(true)
  })
})

describe('the times a repository can restore to', () => {
  it('starts at the oldest verified backup with unbroken WAL', () => {
    const to = '2026-10-26T11:50:00.000Z'
    expect(windowOf([SECOND, FIRST], [archive()])).toEqual({ from: FIRST.view.finishedAt, to })
    const gap = archive({ gapEnds: ['000000010000000000000040'] })
    expect(windowOf([SECOND, FIRST], [gap])).toEqual({ from: SECOND.view.finishedAt, to })
    const unverified = backup('2026-10-24T02:00:00.000Z', '000000010000000000000010', 'pending')
    expect(windowOf([SECOND, unverified], [archive()])).toEqual({
      from: SECOND.view.finishedAt,
      to,
    })
  })

  it('is empty without a measured end', () => {
    expect(windowOf([SECOND], [archive({ maxArchivedAt: null })])).toBeNull()
    expect(windowOf([SECOND], [])).toBeNull()
  })
})
