import {
  CATALOG_READ_REASONS,
  type CatalogReadReason,
  NODE_CAPABILITIES,
  remediationOf,
} from '@exponetdb/contracts'
import type { JsonObject } from '@exponetdb/kernel'
import type { JobEnd } from '@exponetdb/nodes'
import { describe, expect, it } from 'vitest'
import { coverageView, LIST_PAGES, readListing } from '../src/index.ts'

/** Reading a whole backup list through a simulated node (no PostgreSQL, no real agent). */

const ARGS: JsonObject = {
  cluster: { localName: '17/main', systemIdentifier: '7291234567890123456' },
  repository: {
    repositoryId: 'bkr_01M60000000000000000000001',
    engine: 'pgbackrest',
    stanza: 'main',
    repoIndex: 1,
  },
}
const STANZA = {
  status: 'ok',
  message: 'ok',
  systemIdentifier: '7291234567890123456',
  cipher: 'none',
}
const digest = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`
const segment = (n: number) =>
  `00000001${Math.floor(n / 256)
    .toString(16)
    .toUpperCase()
    .padStart(8, '0')}${(n % 256).toString(16).toUpperCase().padStart(8, '0')}`

function backup(i: number): JsonObject {
  const at = new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString()
  return {
    label: `${at.slice(0, 10).replaceAll('-', '')}-${at.slice(11, 13)}0000F`,
    kind: 'full',
    startedAt: at,
    finishedAt: at,
    lsnStart: '0/3000028',
    lsnStop: '0/3000100',
    walStart: segment(3),
    sizeBytes: 1,
    repositorySizeBytes: 1,
    postgresMajor: 17,
    error: false,
  }
}

interface Repository {
  backups: number
  gaps: number
  state?: number
  unreadBackups?: number
  unreadArchives?: number
  listed?: boolean
}

/** A node that answers `backup.list@2` from the repository as it is at each job. */
function node(repository: () => Repository, calls: JsonObject[] = []) {
  return async (capability: string, args: JsonObject): Promise<JobEnd> => {
    calls.push({ capability, ...args })
    const r = repository()
    const from = Number(args['backupOffset'])
    const gapFrom = Number(args['gapOffset'])
    const result = {
      engineVersion: '2.60.0',
      stanza: STANZA,
      catalogDigest: digest(r.state ?? 1),
      backupsTotal: r.backups,
      gapsTotal: r.gaps,
      unreadBackups: r.unreadBackups ?? 0,
      unreadArchives: r.unreadArchives ?? 0,
      backups: Array.from({ length: r.backups }, (_, i) => i)
        .slice(from, from + 500)
        .map(backup),
      archive: [{ id: '17-1', min: segment(1), max: segment(60_000), listed: r.listed ?? true }],
      gaps: Array.from({ length: r.gaps }, (_, i) => i)
        .slice(gapFrom, gapFrom + 2000)
        .map((i) => ({ archiveId: '17-1', before: segment(1 + 2 * i), after: segment(3 + 2 * i) })),
    }
    // The simulated answer is one the contract accepts, like the worker's own check.
    if (calls.length <= 5)
      expect(NODE_CAPABILITIES['backup.list@2'].result.safeParse(result).success).toBe(true)
    return { end: 'succeeded', jobId: `job_${calls.length}`, result }
  }
}

async function read(repository: () => Repository, calls: JsonObject[] = []) {
  const listing = await readListing(node(repository, calls), ARGS, true)
  if (!listing.ok) throw new Error(listing.end.end)
  return listing
}

describe('a list of any length', () => {
  it('is complete with more WAL gaps than one old list held (reported as cut before)', async () => {
    const { result, jobs } = await read(() => ({ backups: 2, gaps: 70 }))
    expect(result.truncated).toBe(false)
    expect(result.incomplete).toBeUndefined()
    expect(result.backups).toHaveLength(2)
    expect(result.archive[0]?.gaps).toHaveLength(70)
    expect(result.archive[0]?.gaps?.[0]).toEqual({ from: segment(1), to: segment(3) })
    expect(jobs).toHaveLength(1)
  })

  it('is read page by page to its end, every entry once', async () => {
    const calls: JsonObject[] = []
    const { result, jobs } = await read(() => ({ backups: 1234, gaps: 4567 }), calls)
    expect(result.truncated).toBe(false)
    expect(new Set(result.backups.map((b) => b.label)).size).toBe(1234)
    expect(new Set(result.archive[0]?.gaps?.map((g) => g.to)).size).toBe(4567)
    expect(jobs.map((j) => [j.args['backupOffset'], j.args['gapOffset']])).toEqual([
      [0, 0],
      [500, 2000],
      [1000, 4000],
    ])
    expect(calls).toHaveLength(3)
  })

  it('may be empty', async () => {
    const { result } = await read(() => ({ backups: 0, gaps: 0 }))
    expect([result.truncated, result.backups.length]).toEqual([false, 0])
  })

  it('starts again when the repository changed between two pages', async () => {
    let asked = 0
    // A backup appears after the first page; the second attempt sees one state.
    const { result, jobs } = await read(() => ({
      backups: asked++ === 0 ? 900 : 901,
      gaps: 0,
      state: asked === 1 ? 1 : 2,
    }))
    expect(result.truncated).toBe(false)
    expect(result.backups).toHaveLength(901)
    expect(jobs).toHaveLength(4)
  })
})

describe('a list that is not complete says why', () => {
  const reasonOf = async (repository: () => Repository) => {
    const { result } = await read(repository)
    expect(result.truncated).toBe(true)
    return result
  }

  it('names a repository that keeps changing, and trusts no archive of it', async () => {
    let state = 0
    const result = await reasonOf(() => ({ backups: 900, gaps: 1, state: ++state }))
    expect(result.incomplete).toBe('list_changed_while_read')
    expect(result.archive[0]?.gaps).toBeUndefined()
  })

  it('names entries and archives the node could not read', async () => {
    expect((await reasonOf(() => ({ backups: 2, gaps: 0, unreadBackups: 1 }))).incomplete).toBe(
      'entries_not_understood',
    )
    expect((await reasonOf(() => ({ backups: 2, gaps: 0, unreadArchives: 1 }))).incomplete).toBe(
      'too_many_archives',
    )
  })

  it('stops at the page limit, and at a node that announces more than it sends', async () => {
    const calls: JsonObject[] = []
    const result = (await read(() => ({ backups: 500 * LIST_PAGES + 1, gaps: 0 }), calls)).result
    expect([result.incomplete, calls.length]).toEqual(['list_too_long', LIST_PAGES])
    const short = await readListing(
      async (_capability, args) => {
        const end = await node(() => ({ backups: 3, gaps: 0 }))('backup.list@2', args)
        if (end.end !== 'succeeded') return end
        return { ...end, result: { ...end.result, backups: [] } }
      },
      ARGS,
      true,
    )
    expect(short.ok && short.result.incomplete).toBe('list_changed_while_read')
  })

  it('an archive the node could not list stays unlisted, without making the backups incomplete', async () => {
    const { result } = await read(() => ({ backups: 2, gaps: 0, listed: false }))
    expect([result.truncated, result.archive[0]?.gaps]).toEqual([false, undefined])
  })

  it('a node that offers only backup.list@1: what its caps cut, as far as it tells', async () => {
    const one = async (over: JsonObject) => {
      const calls: string[] = []
      const listing = await readListing(
        async (capability, args) => {
          calls.push(capability)
          expect(args).toEqual(ARGS)
          return {
            end: 'succeeded',
            jobId: 'job_1',
            result: { stanza: STANZA, backups: [backup(1)], archive: [], truncated: true, ...over },
          }
        },
        ARGS,
        false,
      )
      expect(calls).toEqual(['backup.list@1'])
      return listing.ok ? listing.result.incomplete : listing.end
    }
    const archive = (gapEnds: number) => ({
      id: '17-1',
      min: segment(1),
      max: segment(900),
      gapEnds: Array.from({ length: gapEnds }, (_, i) => segment(3 + 2 * i)),
    })
    expect(await one({ archive: [archive(64)] })).toBe('wal_gaps_over_limit')
    expect(await one({ backups: Array.from({ length: 1000 }, (_, i) => backup(i)) })).toBe(
      'backups_over_limit',
    )
    expect(await one({ archive: Array.from({ length: 16 }, () => archive(1)) })).toBe(
      'archives_over_limit',
    )
    expect(await one({ archive: [archive(3)] })).toBe('entries_not_understood')
    expect(await one({ archive: [archive(3)], truncated: false })).toBeUndefined()
  })

  it('a job that fails on any page fails the reading: no half list is passed off as one', async () => {
    let pages = 0
    const failed = { end: 'unproven', jobId: 'j', why: 'delivery_rejection' } as const
    const listing = await readListing(
      async (capability, args) =>
        ++pages === 2 ? failed : node(() => ({ backups: 900, gaps: 0 }))(capability, args),
      ARGS,
      true,
    )
    expect(listing).toEqual({ ok: false, end: failed, capability: 'backup.list@2' })
  })

  it('has its own next step for every reason', () => {
    const steps = CATALOG_READ_REASONS.map((reason: CatalogReadReason) =>
      remediationOf('VERIFICATION_FAILED', { reason }),
    )
    expect(new Set(steps).size).toBe(CATALOG_READ_REASONS.length)
    expect(steps.every((s) => s !== undefined && !/verify\.sql/.test(s))).toBe(true)
  })
})

describe('gaps in the coverage view', () => {
  const view = (gapEnds: string[], gapStarts: (string | null)[]) =>
    coverageView({
      repositoryId: 'bkr_01M60000000000000000000001',
      archiveId: '17-1',
      timeline: 1,
      minSegment: segment(1),
      maxSegment: segment(900),
      maxArchivedAt: null,
      gapEnds,
      gapStarts,
      observedAt: new Date(0),
    })

  it('names where the archive stops and where it resumes', () => {
    expect(view([segment(3), segment(258)], [segment(1), segment(255)]).gaps).toEqual([
      { fromLsn: '0/2000000', toLsn: '0/3000000' },
      { fromLsn: '1/0', toLsn: '1/2000000' },
    ])
  })

  it('names the earliest possible start where the node told only the end, never 0/0', () => {
    expect(view([segment(3), segment(9)], [null, null]).gaps).toEqual([
      { fromLsn: '0/1000000', toLsn: '0/3000000' },
      { fromLsn: '0/3000000', toLsn: '0/9000000' },
    ])
  })

  it('leaves out a kept gap before what the archive still holds, and never turns one around', () => {
    const v = coverageView({
      repositoryId: 'bkr_01M60000000000000000000001',
      archiveId: '17-1',
      timeline: 1,
      minSegment: segment(0x50),
      maxSegment: segment(0x90),
      maxArchivedAt: null,
      gapEnds: [segment(0x20), segment(0x90)],
      gapStarts: [null, null],
      observedAt: new Date(0),
    })
    expect(v.gaps).toEqual([{ fromLsn: '0/50000000', toLsn: '0/90000000' }])
    expect(v.gapCount).toBe(1)
  })

  it('leaves out a gap that ends where the archive begins', () => {
    const v = view([segment(1), segment(9)], [null, segment(7)])
    expect([v.gapCount, v.gaps[0]?.toLsn]).toEqual([1, '0/9000000'])
  })

  it('shows the newest 64 and counts them all', () => {
    const ends = Array.from({ length: 70 }, (_, i) => segment(3 + 2 * i))
    const v = view(
      ends,
      ends.map(() => null),
    )
    expect([v.gapCount, v.gaps.length, v.gaps[63]?.toLsn]).toEqual([70, 64, '0/8D000000'])
  })
})
