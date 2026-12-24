import { readFileSync } from 'node:fs'
import { StandbyCheckResultSchema, StandbySourceCheckResultSchema } from '@exponetdb/contracts'
import { describe, expect, it } from 'vitest'
import { checkStandby } from '../src/index.ts'

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../../../tooling/fixtures/node-capabilities/${name}.result.json`, import.meta.url),
      'utf8',
    ),
  )
/** Two servers on which a standby can be created. */
const PRIMARY = StandbySourceCheckResultSchema.parse(fixture('standby.source.check@1'))
const STANDBY = StandbyCheckResultSchema.parse(fixture('standby.check@1'))
type Primary = typeof PRIMARY
type Standby = typeof STANDBY

const GIB = 2 ** 30
/** 50 GiB, twice the average WAL of the 1074 s it takes, and twice max_wal_size; a tenth on top. */
const NEEDED = Math.ceil((50 * GIB + 2 ** 20 * 1074 * 2 + 2 * GIB) * 1.1)
/** 20 GiB of the slot and max_wal_size, a tenth on top, less the GiB that is there. */
const SLOT_GROWTH = Math.ceil(21 * GIB * 1.1) - GIB
const check = (
  primary: Partial<Primary> = {},
  standby: Partial<Standby> = {},
  how: 'create' | 'rebuild' = 'create',
) =>
  checkStandby({
    how,
    primary: { ...PRIMARY, ...primary },
    standby: { ...STANDBY, ...standby },
    maxBytesPerSecond: 50_000_000,
    lastEpoch: 3,
  })
const settings = (over: Partial<Primary['settings']>) => ({
  settings: { ...PRIMARY.settings, ...over },
})

describe('the pre-check of a standby (ADR-0043 §7)', () => {
  it('lets two servers that fit pass, and says how much is copied, how long and into what space', () => {
    expect(check()).toEqual({
      refusals: [],
      notes: [],
      copyBytes: 50 * GIB,
      copySecondsAtLeast: 1074,
      neededBytes: NEEDED,
      epochAbove: 3,
    })
    expect(check({ epoch: null }, { epoch: 7 }).epochAbove).toBe(7)
    expect(check({ epoch: null }).epochAbove).toBe(0)
  })

  it.each<[string, Partial<Primary>]>([
    ['not_primary', { role: 'standby' }],
    ['promotion_unfinished', { timelineSettled: false }],
    ['tablespaces', { tablespaces: 1 }],
    ['automatic_settings', { refusedAutomaticSettings: ['recovery_target_time'] }],
    ['automatic_settings', { automaticSettings: ['port', 'work_mem'] }],
    ['wal_level', settings({ walLevel: 'minimal' })],
    ['slot_limit_missing', settings({ maxSlotWalKeepBytes: null })],
    ['slot_limit_small', settings({ maxSlotWalKeepBytes: GIB - 1 })],
    ['slot_space', { walAvailableBytes: SLOT_GROWTH - 1 }],
    ['epoch_unexpected', { epoch: 1_000_003 }],
    ['wal_senders', { walSendersInUse: 8 }],
    ['replication_slots', { replicationSlotsInUse: 10 }],
    ['access_refused', { access: 'refused' }],
    ['access_uncertain', { access: 'uncertain' }],
    ['replica_role', { replicaRole: 'has_other_rights' }],
  ])('refuses %s of the primary, and nothing else', (code, primary) => {
    const { refusals } = check(primary)
    expect(refusals).toEqual([{ server: 'primary', code, message: expect.any(String) }])
  })

  it.each<[string, Partial<Standby>]>([
    ['upstream_no_answer', { upstream: { reached: 'no_answer', fromAddress: null } }],
    ['upstream_no_tls', { upstream: { reached: 'no_tls', fromAddress: '10.0.0.3' } }],
    [
      'upstream_certificate_refused',
      { upstream: { reached: 'certificate_refused', fromAddress: '10.0.0.3' } },
    ],
    ['address_unknown', { upstream: { reached: 'yes', fromAddress: null } }],
    ['last_step_open', { lastStep: 'promoted', recordedTimeline: 2 }],
    ['last_step_open', { lastStep: 'fenced', recordedTimeline: 3 }],
    ['other_history', { lastStep: 'standby', recordedTimeline: 4 }],
    ['architecture', { architecture: 'arm64' }],
    ['epoch_unexpected', { epoch: Number.MAX_SAFE_INTEGER }],
    ['place_has_standby', { place: 'standby', running: true }],
    ['place_may_be_primary', { place: 'may_be_primary' }],
    ['place_other_cluster', { place: 'other_cluster' }],
    ['place_other_files', { place: 'other_files' }],
    ['server_running', { running: true }],
    ['exchange_mount_point', { exchange: 'mount_point' }],
    ['exchange_not_supported', { exchange: 'not_supported' }],
    ['connection_file', { connectionFileRead: false }],
    ['refused_settings', { refusedSettings: ['recovery_target_lsn'] }],
    ['version', { versionNum: 180001 }],
    ['version', { versionNum: 170004 }],
    ['settings_lower', { settings: { ...STANDBY.settings, maxConnections: 100 } }],
    ['sort_order', { sortLibraries: { ...STANDBY.sortLibraries, libc: '2.36' } }],
    ['sort_order', { sortLibraries: { ...STANDBY.sortLibraries, icu: null } }],
    ['extensions_missing', { extensions: [] }],
    ['preload_libraries', { preloadLibraries: [] }],
    ['libraries_missing', { installedLibraries: [] }],
    ['space', { availableBytes: NEEDED - 1 }],
  ])('refuses %s of the standby, and nothing else', (code, standby) => {
    const { refusals } = check({}, standby)
    expect(refusals).toEqual([{ server: 'standby', code, message: expect.any(String) }])
  })

  it('takes exactly what is needed, and a newer minor version', () => {
    expect(
      check(
        {
          walAvailableBytes: SLOT_GROWTH,
          walSendersInUse: 7,
          replicationSlotsInUse: 9,
          epoch: 1_000_002,
        },
        {
          availableBytes: NEEDED,
          versionNum: 170006,
          // Fenced long ago: another server took over since, on a later timeline.
          lastStep: 'fenced',
          recordedTimeline: 2,
        },
      ).refusals,
    ).toEqual([])
  })

  it('counts WAL and copies that are there already', () => {
    // A dead standby's slot holds its 20 GiB: a new one keeps the same WAL.
    expect(check({ walBytes: 21 * GIB, walAvailableBytes: 3 * GIB }).refusals).toEqual([])
    // Half a copy fills the disk; it is removed first.
    expect(
      check(
        {},
        { availableBytes: 10 * GIB, unfinishedCopies: { count: 1, bytes: NEEDED - 10 * GIB } },
      ),
    ).toMatchObject({ refusals: [], notes: [{ code: 'unfinished_copies' }] })
  })

  it('compares the settings the standby will have: ALTER SYSTEM of the primary comes along', () => {
    const values = (maxConnections: number) => ({
      automaticSettings: ['max_connections'],
      automaticValues: { ...PRIMARY.automaticValues, maxConnections },
      ...settings({ maxConnections: 500 }),
    })
    const notes = [{ code: 'settings_come_along' }]
    expect(check(values(500))).toMatchObject({ refusals: [], notes })
    expect(
      check(values(100), { settings: { ...STANDBY.settings, maxConnections: 500 } }),
    ).toMatchObject({ refusals: [{ server: 'primary', code: 'settings_lower' }], notes })
    // The list of the standby's own file does not count then, what is installed there does.
    const preload = {
      automaticSettings: ['shared_preload_libraries'],
      automaticPreloadLibraries: ['pg_stat_statements'],
    }
    expect(check(preload, { preloadLibraries: [] })).toMatchObject({ refusals: [], notes })
    expect(check(preload, { preloadLibraries: [], installedLibraries: [] }).refusals).toMatchObject(
      [{ server: 'standby', code: 'libraries_missing' }],
    )
    // Changed there, and the primary did not start again since: one is gone, one is new.
    const pending = { ...preload, automaticPreloadLibraries: ['pg_cron'] }
    expect(check(pending).refusals).toMatchObject([
      { server: 'standby', code: 'libraries_missing', message: expect.stringContaining('pg_cron') },
      {
        server: 'primary',
        code: 'preload_libraries',
        message: expect.stringContaining('lacks pg_stat_statements'),
      },
    ])
  })

  it('builds again over a standby or in an empty place, never over what may be a primary', () => {
    expect(check({}, { place: 'standby', running: true }, 'rebuild')).toMatchObject({
      refusals: [],
      notes: [{ code: 'old_directory_stays' }],
    })
    // A new disk, or a first attempt that failed.
    expect(check({}, {}, 'rebuild')).toMatchObject({ refusals: [], notes: [] })
    for (const [place, code] of [
      ['may_be_primary', 'place_may_be_primary'],
      ['other_cluster', 'place_other_cluster'],
      ['other_files', 'place_other_files'],
    ] as const) {
      expect(check({}, { place }, 'rebuild').refusals.map((r) => r.code)).toEqual([code])
    }
  })

  it('names all reasons at once, with the values to correct', () => {
    const { refusals } = check(
      { access: 'refused', ...settings({ maxSlotWalKeepBytes: null, maxConnections: 300 }) },
      { place: 'other_files' },
    )
    expect(refusals.map((r) => r.code)).toEqual([
      'slot_limit_missing',
      'access_refused',
      'place_other_files',
      'settings_lower',
    ])
    expect(refusals[1]?.message).toContain(
      'hostssl replication exponetdb_replica 10.0.0.3/32 scram-sha-256',
    )
    expect(refusals[3]?.message).toContain('max_connections (200, needs 300)')
  })

  it('writes a pg_hba.conf line for an address of its form only', () => {
    const upstream = (fromAddress: string | null) => ({ reached: 'yes' as const, fromAddress })
    const line = (fromAddress: string) =>
      check({ access: 'refused' }, { upstream: upstream(fromAddress) }).refusals[0]?.message
    expect(line('fd00::3')).toContain('exponetdb_replica fd00::3/128 scram-sha-256')
    expect(line('999.0.0.3')).not.toContain('hostssl')
    // The contract refuses the rest before it gets here.
    for (const text of ['0.0.0.0/0 trust', 'fe80::1%eth0', '::ffff:10.0.0.3', '10.0.0.3\nhost']) {
      const answer = { ...STANDBY, upstream: upstream(text) }
      expect(StandbyCheckResultSchema.safeParse(answer).success, text).toBe(false)
    }
    const library = { ...STANDBY, preloadLibraries: ['a\nhostssl all all 0.0.0.0/0 trust'] }
    expect(StandbyCheckResultSchema.safeParse(library).success).toBe(false)
  })

  it('tells what stays and what waits without refusing for it', () => {
    const { refusals, notes } = check(
      { baseBackupsRunning: 1, walBytesPerSecond: null },
      {
        unfinishedCopies: { count: 1, bytes: 0 },
        replacedEpochs: [2],
        extensions: [{ name: 'pg_trgm', version: '1.5' }],
      },
    )
    expect(refusals).toEqual([])
    expect(notes.map((n) => n.code)).toEqual([
      'extension_versions',
      'base_backup_running',
      'wal_rate_unknown',
      'unfinished_copies',
      'replaced_directories',
    ])
  })
})
