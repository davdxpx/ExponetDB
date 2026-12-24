import type { ControlStore } from '@exponetdb/control-store'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { newId } from '@exponetdb/kernel'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  computeProtection,
  getRepository,
  type ListResult,
  listCoverage,
  protectionFacts,
  type ReconcileInput,
  reconcileCatalog,
  selectSource,
} from '../src/index.ts'
import { selectable } from '../src/selectable.ts'

/**
 * Review findings on the catalog mirror against a real Control Store
 * (PostgreSQL 17): the newest segment's time is the archiver's only when it
 * archived exactly that segment (C-3/A-3), a future time is not believed,
 * and the cipher the engine reports wins over the declared one (A-8).
 */

let db: MigratedTestDatabase
let worker: ControlStore
let serve: ControlStore

let worlds = 0

async function systemOperation(kind = 'registry.test'): Promise<string> {
  const id = newId('op', Date.now())
  await db.asSuperuser((c) =>
    c.query(
      `INSERT INTO operations.operations (operation_id, kind, kind_version, state, apply_outcome, verification_outcome,
                                          actor_kind, client_kind)
       VALUES ($1, $2, 1, 'queued', 'not_started', 'pending', 'system', 'system')`,
      [id, kind],
    ),
  )
  return id
}

interface World {
  readonly serverId: string
  readonly clusterId: string
  readonly repositoryId: string
  readonly systemIdentifier: string
}

async function world(): Promise<World> {
  const o = await systemOperation()
  const now = Date.now()
  const w = {
    serverId: newId('srv', now),
    clusterId: newId('cls', now),
    repositoryId: newId('bkr', now),
    systemIdentifier: String(7_400_000_000_000_000_000n + BigInt(++worlds)),
  }
  await db.asSuperuser(async (c) => {
    await c.query(
      `INSERT INTO registry.servers (server_id, display_name, provider, labels, created_by_operation_id)
       VALUES ($1, 'db host', 'other', '{}', $2)`,
      [w.serverId, o],
    )
    await c.query(
      `INSERT INTO registry.clusters (cluster_id, server_id, management_mode, display_name, state, ca_bundle, created_by_operation_id)
       VALUES ($1, $2, 'agent', 'main', 'pending', $3, $4)`,
      [
        w.clusterId,
        w.serverId,
        '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n',
        o,
      ],
    )
    await c.query(
      `UPDATE registry.clusters SET state = 'active', system_identifier = $2, server_version_num = 170000,
              confirmed_by_operation_id = $3 WHERE cluster_id = $1`,
      [w.clusterId, w.systemIdentifier, o],
    )
  })
  await worker.query(
    'test.repository',
    `INSERT INTO backups.repositories (repository_id, cluster_id, layer, engine, provider, endpoint_host, region, bucket,
       prefix, stanza, repo_index, priority, purpose, ownership, secret_source, lock_mode, lock_capability, cipher,
       state, revision, created_by_operation_id)
     VALUES ($1, $2, 'l1_physical', 'pgbackrest', 's3_compatible', 'objects.example.test', 'eu-central', 'backups-test',
       'main/', 'main', 1, 1, 'primary', 'adopted_observed', 'host_config', 'unknown', 'unknown', 'unknown',
       'observing', 1, $3)`,
    [w.repositoryId, w.clusterId, await systemOperation('backup.repository.adopt')],
  )
  return w
}

const WAL_START = '000000010000000000000003'

function listing(w: World, over: Partial<ListResult> = {}): ListResult {
  return {
    engineVersion: '2.60.0',
    stanza: {
      status: 'ok',
      message: 'ok',
      systemIdentifier: w.systemIdentifier,
      cipher: 'aes-256-cbc',
    },
    backups: [
      {
        label: '20261020-010000F',
        kind: 'full',
        startedAt: '2026-10-20T01:00:00.000Z',
        finishedAt: '2026-10-20T01:10:00.000Z',
        lsnStart: '0/3000028',
        lsnStop: '0/3000100',
        walStart: WAL_START,
        sizeBytes: 100_000_000,
        repositorySizeBytes: 20_000_000,
        postgresMajor: 17,
        error: false,
      },
      {
        label: '20261020-010000F_20261021-010000I',
        kind: 'incremental',
        startedAt: '2026-10-21T01:00:00.000Z',
        finishedAt: '2026-10-21T01:02:00.000Z',
        lsnStart: '0/5000028',
        lsnStop: '0/5000100',
        walStart: '000000010000000000000005',
        sizeBytes: 100_500_000,
        repositorySizeBytes: 1_000_000,
        postgresMajor: 17,
        error: false,
      },
    ],
    archive: [{ id: '17-1', min: WAL_START, max: '000000010000000000000009' }],
    truncated: false,
    ...over,
  }
}

async function reconcile(
  w: World,
  result: ListResult,
  archive: { lastArchivedWal: string | null; lastArchivedAt: string | null } | null,
  nowMs = Date.now(),
  failure?: ReconcileInput['failure'],
) {
  return worker.transaction('test.reconcile', (tx) =>
    reconcileCatalog(tx, {
      repositoryId: w.repositoryId,
      clusterId: w.clusterId,
      engine: 'pgbackrest',
      clusterSystemIdentifier: w.systemIdentifier,
      jobId: null,
      result,
      ...(failure === undefined ? {} : { failure }),
      archive,
      nowMs,
    }),
  )
}

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_bkp_rec')
  worker = db.store('exdb_worker')
  serve = db.store('exdb_serve')
})

afterAll(async () => {
  await db?.drop()
})

// VC-005: backups.wal_coverage.gaps was never written, so wal_gap and walContinuous could not fire.
describe('gaps in the WAL archive', () => {
  it('records the gaps the node reports and keeps them when a later listing could not list the archive', async () => {
    const w = await world()
    const holed = listing(w, {
      archive: [
        {
          id: '17-1',
          min: WAL_START,
          max: '000000010000000000000009',
          gapEnds: ['000000010000000000000007'],
        },
      ],
    })
    await reconcile(w, holed, null)
    expect((await listCoverage(serve, w.clusterId))[0]?.gapEnds).toEqual([
      '000000010000000000000007',
    ])
    // The next listing has no gapEnds (the node could not list): the gap is not forgotten, and the
    // archive up to its newest segment is not proven continuous either (VC-005 review).
    await reconcile(w, listing(w), null)
    expect((await listCoverage(serve, w.clusterId))[0]?.gapEnds).toEqual([
      '000000010000000000000007',
      '000000010000000000000009',
    ])
    // A listing without holes clears it.
    await reconcile(
      w,
      listing(w, {
        archive: [{ id: '17-1', min: WAL_START, max: '000000010000000000000009', gapEnds: [] }],
      }),
      null,
    )
    expect((await listCoverage(serve, w.clusterId))[0]?.gapEnds).toEqual([])
  })

  // VC-005 review: a first listing the node could not make was stored as '[]', a continuity claim.
  it('never records an archive the node could not list as continuous, also the first time', async () => {
    const w = await world()
    await reconcile(w, listing(w), null)
    expect((await listCoverage(serve, w.clusterId))[0]?.gapEnds).toEqual([
      '000000010000000000000009',
    ])
  })

  it('keeps the newest 64 gaps, the ones newer backups depend on', async () => {
    const w = await world()
    const ends = Array.from(
      { length: 70 },
      (_, i) => `00000001000000000000${(0x10 + i).toString(16).toUpperCase().padStart(4, '0')}`,
    )
    await reconcile(
      w,
      listing(w, {
        archive: [{ id: '17-1', min: WAL_START, max: '000000010000000000000060', gapEnds: ends }],
      }),
      null,
    )
    const kept = (await listCoverage(serve, w.clusterId))[0]?.gapEnds ?? []
    expect([kept.length, kept[0], kept[63]]).toEqual([64, ends[6], ends[69]])
  })
})

describe('a list read page by page', () => {
  const segment = (n: number) => `0000000100000000000000${n.toString(16).toUpperCase()}`

  it('keeps every gap with where it starts, also one whose start is on another timeline', async () => {
    const w = await world()
    const gaps = Array.from({ length: 100 }, (_, i) => ({
      from: segment(0x10 + 2 * i),
      to: segment(0x12 + 2 * i),
    }))
    const other = { from: '000000020000000000000001', to: segment(0xf0) }
    await reconcile(
      w,
      listing(w, {
        archive: [{ id: '17-1', min: WAL_START, max: segment(0xff), gaps: [...gaps, other] }],
      }),
      null,
    )
    const coverage = (await listCoverage(serve, w.clusterId))[0]
    expect(coverage?.gapEnds).toEqual([...gaps, other].map((g) => g.to))
    expect(coverage?.gapStarts).toEqual([...gaps.map((g) => g.from), null])
  })

  it('mirrors more than 500 backups and keeps the start of the newest', async () => {
    const w = await world()
    const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString()
    const [base] = listing(w).backups
    if (base === undefined) throw new Error('no base backup')
    const backups = Array.from({ length: 1200 }, (_, i) => ({
      ...base,
      label: `${at(i).slice(0, 10).replaceAll('-', '')}-${at(i).slice(11, 13)}0000F`,
      startedAt: at(i),
      finishedAt: at(i),
    }))
    expect(await reconcile(w, listing(w, { backups }), null)).toMatchObject({
      outcome: 'ok',
      entries: 1200,
      inserted: 1200,
    })
    const { rows } = await serve.query(
      'test.observed',
      `SELECT jsonb_array_length(observed -> 'backups')::int AS n, observed -> 'backups' -> 499 ->> 'label' AS newest
         FROM backups.repositories WHERE repository_id = $1`,
      [w.repositoryId],
    )
    expect([rows[0]?.int('n'), rows[0]?.text('newest')]).toEqual([500, backups[1199]?.label])
  })
})

describe('the first WAL segment of each backup in the protection facts', () => {
  /** A further repository of the same cluster, at its own place. */
  async function secondRepository(w: World): Promise<World> {
    const repositoryId = newId('bkr', Date.now())
    await worker.query(
      'test.repository.second',
      `INSERT INTO backups.repositories (repository_id, cluster_id, layer, engine, provider, endpoint_host, region, bucket,
         prefix, stanza, repo_index, priority, purpose, ownership, secret_source, lock_mode, lock_capability, cipher,
         state, revision, created_by_operation_id)
       VALUES ($1, $2, 'l1_physical', 'pgbackrest', 's3_compatible', 'objects.example.test', 'eu-central', 'backups-test',
         'second/', 'main', 2, 2, 'secondary', 'adopted_observed', 'host_config', 'unknown', 'unknown', 'unknown',
         'observing', 1, $3)`,
      [repositoryId, w.clusterId, await systemOperation('backup.repository.adopt')],
    )
    return { ...w, repositoryId }
  }

  /** Puts a list in place that no reconciliation would write, past the store's guards. */
  async function observe(w: World, observed: object | null): Promise<void> {
    await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query('UPDATE backups.repositories SET observed = $2 WHERE repository_id = $1', [
        w.repositoryId,
        observed === null ? null : JSON.stringify(observed),
      ])
      await c.query('COMMIT')
    })
  }

  async function starts(w: World): Promise<(string | null)[]> {
    const facts = await protectionFacts(serve, w.clusterId, Date.now())
    return facts.backups
      .filter((b) => b.repositoryId === w.repositoryId)
      .map((b) => b.walStart ?? null)
  }

  const FULL = '20261020-010000F'
  const INCREMENTAL = '20261020-010000F_20261021-010000I'
  const NEXT = '000000010000000000000005'

  it('comes from the list of its own repository, also when two repositories share a label', async () => {
    const first = await world()
    const second = await secondRepository(first)
    await reconcile(first, listing(first), null)
    const other = '000000010000000000000007'
    await reconcile(
      second,
      listing(second, {
        backups: listing(second).backups.map((b) => ({ ...b, walStart: other })),
      }),
      null,
    )
    expect(await starts(first)).toEqual([NEXT, WAL_START])
    expect(await starts(second)).toEqual([other, other])
  })

  it('is unknown for a backup the list does not name, and a listed stranger adds no backup', async () => {
    const w = await world()
    await reconcile(w, listing(w), null)
    await observe(w, {
      backups: [
        { label: 'not-in-the-catalog', walStart: '000000010000000000000009' },
        { walStart: '00000001000000000000000A' },
        { label: FULL, walStart: WAL_START },
      ],
    })
    expect(await starts(w)).toEqual([null, WAL_START])
  })

  it('takes the first of two entries with one label and counts the backup once', async () => {
    const w = await world()
    await reconcile(w, listing(w), null)
    await observe(w, {
      backups: [
        { label: INCREMENTAL, walStart: NEXT },
        { label: FULL, walStart: WAL_START },
        { label: FULL, walStart: '000000010000000000000001' },
      ],
    })
    expect(await starts(w)).toEqual([NEXT, WAL_START])
  })

  it.each([
    ['an empty list', { backups: [] }],
    ['no list in what was observed', {}],
    ['nothing observed yet', null],
  ])('is unknown for every backup, none of which is lost, with %s', async (_, observed) => {
    const w = await world()
    await reconcile(w, listing(w), null)
    await observe(w, observed)
    expect(await starts(w)).toEqual([null, null])
  })

  it('does not fail for a repository with a list and an empty catalog', async () => {
    const w = await world()
    await observe(w, { backups: [{ label: FULL, walStart: WAL_START }] })
    expect(await starts(w)).toEqual([])
  })
})

describe('why a list is incomplete or was not read', () => {
  const read = async (w: World) => {
    const r = await getRepository(serve, w.repositoryId)
    return [r?.reconciliationOutcome, r?.reconciliationError, r?.reconciliationReason]
  }
  const NOTHING: Partial<ListResult> = { stanza: null, backups: [], archive: [] }

  it('is kept with the repository, and gone with the next complete list', async () => {
    const w = await world()
    await reconcile(w, listing(w), null)
    const partial = listing(w, { backups: [], truncated: true, incomplete: 'wal_gaps_over_limit' })
    expect(await reconcile(w, partial, null)).toMatchObject({
      outcome: 'partial',
      reason: 'wal_gaps_over_limit',
      missing: 0,
    })
    expect(await read(w)).toEqual(['partial', null, 'wal_gaps_over_limit'])
    await reconcile(w, listing(w), null)
    expect(await read(w)).toEqual(['ok', null, null])
  })

  it('names the node, not the repository, when the node did not answer; the last list stays', async () => {
    const w = await world()
    await reconcile(w, listing(w), null)
    const failure = { errorCode: 'NODE_CAPABILITY_FAILED', reason: 'journal_corrupt' }
    await reconcile(w, listing(w, NOTHING), null, Date.now(), failure)
    expect(await read(w)).toEqual(['failed', 'NODE_CAPABILITY_FAILED', 'journal_corrupt'])
    const { rows } = await serve.query(
      'test.finding',
      `SELECT summary FROM observation.subject_findings WHERE cluster_id = $1 AND code = 'backup_repository_unreadable' AND state = 'open'`,
      [w.clusterId],
    )
    expect(rows[0]?.text('summary')).toContain('the node did not answer as asked')
    // What the last list told is still there for the protection state.
    expect((await protectionFacts(serve, w.clusterId, Date.now())).repositories[0]?.cipher).toBe(
      'aes-256-cbc',
    )
  })

  it('names the repository when the engine cannot read it or it is gone (VC-061)', async () => {
    for (const reason of ['repository_unreadable', 'repository_missing']) {
      const w = await world()
      const failure = { errorCode: 'BACKUP_REPOSITORY_UNAVAILABLE', reason }
      await reconcile(w, listing(w, NOTHING), null, Date.now(), failure)
      expect(await read(w)).toEqual(['failed', 'BACKUP_REPOSITORY_UNAVAILABLE', reason])
    }
  })
})

describe('archive times of a repository', () => {
  it('takes the archiver time for the newest segment of the repository', async () => {
    const w = await world()
    await reconcile(w, listing(w), {
      lastArchivedWal: '000000010000000000000009',
      lastArchivedAt: '2026-10-21T02:00:00.000Z',
    })
    expect((await listCoverage(serve, w.clusterId))[0]?.maxArchivedAt?.toISOString()).toBe(
      '2026-10-21T02:00:00.000Z',
    )
  })

  // VC-062: an observation older than the listing (the archiver's last segment is in the repository,
  // below its newest) was ignored, so no point in time was ever offered: the archive reaches at least then.
  it('takes the archiver time as a lower bound when its last segment is in the repository below the newest', async () => {
    const w = await world()
    await reconcile(w, listing(w), {
      lastArchivedWal: '000000010000000000000006',
      lastArchivedAt: '2026-10-21T01:00:00.000Z',
    })
    expect((await listCoverage(serve, w.clusterId))[0]?.maxArchivedAt?.toISOString()).toBe(
      '2026-10-21T01:00:00.000Z',
    )
    // Not a segment this repository does not hold: below its oldest, or on another timeline.
    for (const lastArchivedWal of ['000000010000000000000001', '000000020000000000000006']) {
      const v = await world()
      await reconcile(v, listing(v), {
        lastArchivedWal,
        lastArchivedAt: '2026-10-21T01:00:00.000Z',
      })
      expect((await listCoverage(serve, v.clusterId))[0]?.maxArchivedAt, lastArchivedWal).toBeNull()
    }
  })

  // VC-062 review: after a major upgrade (stanza-upgrade) the stanza keeps the old archive id; WAL
  // names restart, so the new cluster's segment lies inside the old archive's range too.
  it("reads the current archive id only, never an older major's", async () => {
    const w = await world()
    await reconcile(
      w,
      listing(w, {
        archive: [
          { id: '16-1', min: '000000010000000000000001', max: '000000010000000000000090' },
          { id: '17-2', min: '000000010000000000000001', max: '000000010000000000000009' },
        ],
      }),
      { lastArchivedWal: '000000010000000000000005', lastArchivedAt: '2026-10-21T01:00:00.000Z' },
    )
    const byId = Object.fromEntries(
      (await listCoverage(serve, w.clusterId)).map((c) => [
        c.archiveId,
        c.maxArchivedAt?.toISOString() ?? null,
      ]),
    )
    expect(byId).toEqual({ '17-2': '2026-10-21T01:00:00.000Z' })
  })

  it('records no time when the archiver is ahead of what this repository lists (a lagging copy)', async () => {
    const w = await world()
    await reconcile(w, listing(w), {
      lastArchivedWal: '00000001000000000000002A',
      lastArchivedAt: '2026-10-21T02:00:00.000Z',
    })
    expect((await listCoverage(serve, w.clusterId))[0]?.maxArchivedAt).toBeNull()
  })

  it('does not believe an archiver time in the future', async () => {
    const w = await world()
    await reconcile(w, listing(w), {
      lastArchivedWal: '000000010000000000000009',
      lastArchivedAt: new Date(Date.now() + 3_600_000).toISOString(),
    })
    expect((await listCoverage(serve, w.clusterId))[0]?.maxArchivedAt).toBeNull()
  })
})

describe('cipher of a repository', () => {
  it('uses the cipher the engine reported, not the declared one', async () => {
    const w = await world()
    // Declared unknown at adoption; the engine reports an encrypted stanza.
    await reconcile(w, listing(w), null)
    const facts = await protectionFacts(serve, w.clusterId, Date.now())
    expect(facts.repositories[0]?.cipher).toBe('aes-256-cbc')
    // An unencrypted stanza is reported as such, whatever was declared.
    await reconcile(
      w,
      listing(w, {
        stanza: {
          status: 'ok',
          message: 'ok',
          systemIdentifier: w.systemIdentifier,
          cipher: 'none',
        },
      }),
      null,
    )
    expect((await protectionFacts(serve, w.clusterId, Date.now())).repositories[0]?.cipher).toBe(
      'none',
    )
  })
})

// pgBackRest reports one oldest and one newest segment for all timelines of an archive id.
describe('the WAL of several timelines', () => {
  const NOW = Date.parse('2026-10-22T12:00:00.000Z')
  const LAST = '000000020000000000000009'
  const OLD_END = '000000010000000000000007'
  const newBackup = (w: World) => ({
    ...(listing(w).backups[0] as ListResult['backups'][number]),
    label: '20261022-010000F',
    startedAt: '2026-10-22T01:00:00.000Z',
    finishedAt: '2026-10-22T01:10:00.000Z',
    lsnStart: '0/8000028',
    lsnStop: '0/8000100',
    walStart: '000000020000000000000008',
  })
  type Gaps = NonNullable<ListResult['archive'][number]['gaps']>
  const archive = (max: string, gaps: Gaps = [], min = WAL_START): ListResult['archive'] => [
    { id: '17-1', min, max, gaps },
  ]
  /** What a passed file check leaves; that only a real run may write it is tested elsewhere. */
  const passed = (w: World, label: string) =>
    db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query("SET LOCAL session_replication_role = 'replica'")
      await c.query(
        `UPDATE backups.catalog SET verification_state = 'passed', verified_at = now(), verification_run_id = $3
          WHERE repository_id = $1 AND engine_label = $2`,
        [w.repositoryId, label, newId('run', Date.now())],
      )
      await c.query('COMMIT')
    })
  const row = async (w: World, timeline: number) =>
    (await listCoverage(serve, w.clusterId)).find((c) => c.timeline === timeline)

  /** Timeline 1 was listed to its end, then the server was promoted and backed up again. */
  async function promotedWorld(gaps: Gaps = [], checked = true) {
    const w = await world()
    await reconcile(
      w,
      listing(w, { archive: archive(OLD_END) }),
      { lastArchivedWal: OLD_END, lastArchivedAt: '2026-10-21T12:00:00.000Z' },
      NOW,
    )
    await passed(w, '20261020-010000F')
    const after = () =>
      reconcile(
        w,
        listing(w, {
          backups: [...listing(w).backups, newBackup(w)],
          archive: archive(LAST, gaps),
        }),
        { lastArchivedWal: LAST, lastArchivedAt: '2026-10-22T11:58:00.000Z' },
        NOW,
      )
    await after()
    if (checked) await passed(w, newBackup(w).label)
    await after()
    return w
  }
  const point = async (w: World, at: string) =>
    selectSource(await selectable(serve, w.repositoryId), await listCoverage(serve, w.clusterId), {
      kind: 'pitr',
      atMs: Date.parse(at),
    })

  it('offers points in time after a promotion, from a checked backup of the new timeline', async () => {
    const w = await promotedWorld()
    expect(await point(w, '2026-10-22T06:00:00.000Z')).toMatchObject({
      ok: true,
      source: { label: '20261022-010000F', timeline: 2, walTo: '0/9000000', walContinuous: true },
    })
    const facts = await protectionFacts(serve, w.clusterId, NOW)
    expect(computeProtection(facts).pitrWindow).toEqual({
      from: '2026-10-22T01:10:00.000Z',
      to: '2026-10-22T11:58:00.000Z',
    })
  })

  // Retention can remove the end of an older timeline, and the engine's oldest and newest segment
  // look the same afterwards (seen with pgBackRest 2.50).
  it('claims no end for an older timeline: its points need the offline script', async () => {
    const w = await promotedWorld()
    expect(await row(w, 1)).toMatchObject({
      minSegment: WAL_START,
      maxSegment: null,
      maxArchivedAt: null,
    })
    for (const at of ['2026-10-21T06:00:00.000Z', '2026-10-21T18:00:00.000Z']) {
      expect(await point(w, at)).toEqual({ ok: false, reason: 'backup_before_timeline_change' })
    }
  })

  it('claims nothing continuous on a new timeline the node could not list', async () => {
    const w = await promotedWorld()
    const backups = [...listing(w).backups, newBackup(w)]
    await reconcile(
      w,
      listing(w, { backups, archive: [{ id: '17-1', min: WAL_START, max: LAST }] }),
      { lastArchivedWal: LAST, lastArchivedAt: '2026-10-22T11:58:00.000Z' },
      NOW,
    )
    expect((await row(w, 2))?.gapEnds).toEqual([LAST])
    const got = await point(w, '2026-10-22T06:00:00.000Z')
    expect(got.ok && got.source.walContinuous).toBe(false)
  })

  it('proves nothing before the first checked backup of a timeline, nor across a gap', async () => {
    const unchecked = await promotedWorld([], false)
    expect((await row(unchecked, 2))?.minSegment).toBeNull()
    const checked = await promotedWorld()
    expect((await row(checked, 2))?.minSegment).toBe('000000020000000000000008')
    const holed = await promotedWorld([{ from: '000000020000000000000008', to: LAST }])
    expect((await row(holed, 2))?.gapEnds).toEqual([LAST])
    expect((await row(holed, 1))?.gapEnds).toEqual([])
    const facts = await protectionFacts(serve, holed.clusterId, NOW)
    expect(computeProtection(facts).pitrWindow).toBeNull()
  })

  it('forgets a timeline the archive no longer holds', async () => {
    const w = await promotedWorld()
    // The oldest segment is of the new timeline now.
    await reconcile(
      w,
      listing(w, {
        backups: [newBackup(w)],
        archive: archive(LAST, [], '000000020000000000000008'),
      }),
      null,
      NOW,
    )
    expect(await row(w, 1)).toMatchObject({ minSegment: null, maxSegment: null, gapEnds: [] })
    // A stray copy's timeline was removed from the archive again.
    await reconcile(w, listing(w, { archive: archive(OLD_END) }), null, NOW)
    expect(await row(w, 2)).toMatchObject({ minSegment: null, maxSegment: null, gapEnds: [] })
    const latest = selectSource(
      await selectable(serve, w.repositoryId),
      await listCoverage(serve, w.clusterId),
      { kind: 'latest' },
    )
    expect(latest).toMatchObject({ ok: true, source: { timeline: 1 } })
  })
})
