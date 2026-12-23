import { describe, expect, it } from 'vitest'
import {
  type BackupFact,
  computeProtection,
  type DrillFact,
  durationMs,
  type ProtectionInput,
  type RepositoryFact,
  verifiedBackupWithin,
  type WalFact,
} from '../src/protection.ts'

const NOW = Date.parse('2026-10-26T12:00:00Z')
const MIN = 60_000
const DAY = 86_400_000

const repo = (over: Partial<RepositoryFact> = {}): RepositoryFact => ({
  id: 'bkr_01M60000000000000000000001',
  layer: 'l1_physical',
  provider: 'cloudflare_r2',
  state: 'active',
  ownership: 'adopted_observed',
  lockCapability: 'proven',
  cipher: 'aes-256-cbc',
  offlineCopyConfirmed: true,
  engineAdvisory: 'none',
  reconciledAtMs: NOW - 5 * MIN,
  reconciliationOutcome: 'ok',
  ...over,
})

const full = (over: Partial<BackupFact> = {}): BackupFact => ({
  repositoryId: 'bkr_01M60000000000000000000001',
  kind: 'full',
  state: 'succeeded',
  startedAtMs: NOW - DAY - 20 * MIN,
  finishedAtMs: NOW - DAY,
  verification: 'passed',
  divergence: 'none',
  walStart: '000000010000001A0000003B',
  postgresMajor: 17,
  beforeTimelineChange: false,
  ...over,
})

const wal = (over: Partial<WalFact> = {}): WalFact => ({
  repositoryId: 'bkr_01M60000000000000000000001',
  archiveId: '17-1',
  timeline: 1,
  current: true,
  minSegment: '000000010000001A00000030',
  maxSegment: '000000010000001B00000042',
  maxArchivedAtMs: NOW - 2 * MIN,
  gapEnds: [],
  observedAtMs: NOW - 5 * MIN,
  ...over,
})

const drill = (over: Partial<DrillFact> = {}): DrillFact => ({
  id: 'drl_01M60000000000000000000009',
  mode: 'control_plane',
  outcome: 'passed',
  finishedAtMs: NOW - 3 * DAY,
  measuredRtoSeconds: 1800,
  counted: true,
  beforeTimelineChange: false,
  ...over,
})

const base = (over: Partial<ProtectionInput> = {}): ProtectionInput => ({
  nowMs: NOW,
  repositories: [repo()],
  backups: [full()],
  wal: [wal()],
  archive: { failing: false, lastArchivedAtMs: NOW - 2 * MIN, observedAtMs: NOW - MIN },
  drills: [drill()],
  policy: { rpoObjectiveSeconds: 900, rtoObjectiveSeconds: 4 * 3600, drillCadenceDays: 30 },
  clockSkewSeconds: 1,
  ...over,
})

describe('protection after a change of timeline', () => {
  const old = full({ beforeTimelineChange: true })
  const lastOld = wal({ current: false, maxArchivedAtMs: NOW - MIN })
  const now2 = wal({
    timeline: 2,
    minSegment: null,
    maxSegment: '000000020000001B00000050',
  })

  it('counts neither an old backup with the new archive nor the old archive as today', () => {
    const p = computeProtection(base({ backups: [old], wal: [lastOld, now2] }))
    expect([p.state, p.rpo.basis, p.pitrWindow]).toEqual(['at_risk', 'none', null])
    expect(p.lastVerifiedBackupAt).toBeNull()
    expect(p.reasons).toContain('checked_before_timeline_change')
    // A destructive change needs a backup the planner would restore.
    expect(verifiedBackupWithin(base({ backups: [old] }), 2 * DAY)).toBe(false)
  })

  it('takes no window from a backup of an older major, whose WAL names look the same', () => {
    const upgraded = base({ wal: [wal({ archiveId: '18-2' })] })
    expect(computeProtection(base()).pitrWindow).not.toBeNull()
    expect(computeProtection(upgraded).pitrWindow).toBeNull()
  })

  it('names the obstacle a new backup would meet too, before the change', () => {
    const p = computeProtection(
      base({ backups: [old], wal: [lastOld, now2], repositories: [repo({ provider: 'posix' })] }),
    )
    expect(p.state).toBe('unprotected')
    expect(p.reasons).toContain('checked_not_off_host')
  })

  it('takes no number from a former primary that still makes backups', () => {
    const recent = full({ finishedAtMs: NOW - 60 * MIN, beforeTimelineChange: true })
    const p = computeProtection(
      base({
        backups: [recent, full({ finishedAtMs: NOW - 30 * 60 * MIN })],
        // The archiver of the former primary says nothing about the new timeline.
        wal: [lastOld, { ...now2, maxArchivedAtMs: null }],
        policy: {
          rpoObjectiveSeconds: DAY / 1000,
          rtoObjectiveSeconds: null,
          drillCadenceDays: 30,
        },
      }),
    )
    expect(p.rpo).toMatchObject({ basis: 'verified_backup', achievableSeconds: 30 * 3600 })
    expect(p.reasons).toContain('rpo_above_objective')
  })

  it('wants a new drill, and does not warn of gaps in the given up history', () => {
    const p = computeProtection(
      base({
        drills: [drill({ beforeTimelineChange: true })],
        wal: [wal({ current: false, gapEnds: ['000000010000001B00000001'] }), wal({ timeline: 2 })],
      }),
    )
    expect(p.drill.state).toBe('overdue')
    expect(p.reasons).toContain('drill_before_timeline_change')
    expect(p.reasons).not.toContain('wal_gap')
  })

  it('is measured again with a checked backup of the new timeline', () => {
    const fresh = full({
      startedAtMs: NOW - 70 * MIN,
      finishedAtMs: NOW - 60 * MIN,
      walStart: '000000020000001B00000045',
    })
    const p = computeProtection(
      base({ backups: [old, fresh], wal: [lastOld, { ...now2, minSegment: fresh.walStart }] }),
    )
    expect(p.reasons).not.toContain('checked_before_timeline_change')
    expect(p.rpo).toMatchObject({ basis: 'wal_archive', achievableSeconds: 120 })
    expect(p.pitrWindow?.from).toBe(new Date(NOW - 60 * MIN).toISOString())
  })
})

describe('backup protection (architecture.md §4, ADR-0038 §5)', () => {
  it('measures the RPO from the archive but never calls the WAL range proven (review finding A-4)', () => {
    const p = computeProtection(base())
    expect(p.state).toBe('unproven')
    expect(p.reasons).toEqual(['wal_continuity_unproven'])
    expect(p.rpo.basis).toBe('wal_archive')
    expect(p.rpo.achievableSeconds).toBe(120)
    expect(p.rto.measuredSeconds).toBe(1800)
    expect(p.pitrWindow).toEqual({
      from: new Date(NOW - DAY).toISOString(),
      to: new Date(NOW - 2 * MIN).toISOString(),
    })
  })

  it('is protected only when everything is measured, proven and within the objectives', () => {
    // A verified backup within the objective, no WAL claim, a drill in cadence.
    const p = computeProtection(
      base({
        wal: [],
        backups: [full({ finishedAtMs: NOW - 10 * MIN })],
        policy: { rpoObjectiveSeconds: 3600, rtoObjectiveSeconds: 4 * 3600, drillCadenceDays: 30 },
      }),
    )
    expect(p.state).toBe('protected')
    expect(p.reasons).toEqual([])
    expect(p.rpo.basis).toBe('verified_backup')
  })

  it('treats a truncated listing as stale, never as fresh (review finding A-5)', () => {
    const p = computeProtection(
      base({ repositories: [repo({ reconciliationOutcome: 'partial' })] }),
    )
    expect(p.state).not.toBe('protected')
    expect(p.reasons).toContain('catalog_stale')
  })

  it('does not believe an archive time in the future (review finding A-3)', () => {
    const p = computeProtection(base({ wal: [wal({ maxArchivedAtMs: NOW + 60 * MIN })] }))
    expect(p.rpo.basis).not.toBe('wal_archive')
  })

  it('is unknown, never empty or green, without a repository', () => {
    const p = computeProtection(base({ repositories: [], backups: [], wal: [] }))
    expect(p.state).toBe('unknown')
    expect(p.reasons).toContain('no_repository')
    expect(p.rpo.achievableSeconds).toBeNull()
  })

  it('is unknown when the only repository was never read or its read failed', () => {
    for (const r of [
      repo({ reconciledAtMs: null, reconciliationOutcome: null }),
      repo({ reconciliationOutcome: 'failed' }),
      repo({ reconciledAtMs: NOW - 2 * 3600_000 }),
    ]) {
      const p = computeProtection(base({ repositories: [r] }))
      expect(p.state).toBe('unknown')
      expect(p.rpo.basis).toBe('none')
    }
  })

  it('never counts an unproven lock as protection (G9 S item)', () => {
    const p = computeProtection(base({ repositories: [repo({ lockCapability: 'unproven' })] }))
    expect(p.state).toBe('at_risk')
    expect(p.reasons).toContain('lock_not_proven')
  })

  it('does not count a posix repository as off-host', () => {
    const p = computeProtection(base({ repositories: [repo({ provider: 'posix' })] }))
    expect(p.reasons).toContain('not_off_host')
    expect(p.state).toBe('unprotected')
  })

  it('falls back to the newest verified backup when the archive is failing or stale', () => {
    for (const archive of [
      { failing: true, lastArchivedAtMs: NOW - 20 * MIN, observedAtMs: NOW - MIN },
      { failing: false, lastArchivedAtMs: NOW - 2 * MIN, observedAtMs: NOW - 30 * MIN },
      null,
    ]) {
      const p = computeProtection(base({ archive }))
      expect(p.rpo.basis).toBe('verified_backup')
      expect(p.rpo.achievableSeconds).toBe(86_400)
      expect(p.state).toBe('at_risk')
      expect(p.reasons).toContain('rpo_above_objective')
    }
    expect(
      computeProtection(
        base({ archive: { failing: true, lastArchivedAtMs: null, observedAtMs: NOW } }),
      ).reasons,
    ).toContain('wal_archive_failing')
  })

  it('ignores backups that are unverified, failed or no longer listed by the engine', () => {
    for (const b of [
      full({ verification: 'pending' }),
      full({ verification: 'failed' }),
      full({ divergence: 'missing_in_engine' }),
      full({ state: 'failed' }),
    ]) {
      const p = computeProtection(base({ backups: [b], archive: null }))
      expect(p.lastVerifiedBackupAt).toBeNull()
      expect(p.reasons).toContain('no_verified_backup')
    }
  })

  it('has no PITR window across a WAL gap after the base', () => {
    const gap = wal({ gapEnds: ['000000010000001B00000001'] })
    const p = computeProtection(base({ wal: [gap] }))
    expect(p.pitrWindow).toBeNull()
    expect(p.reasons).toContain('wal_gap')
    expect(p.rpo.basis).toBe('verified_backup')
  })

  it('reports an uncertainty above the objective as unknown, never as within it', () => {
    const p = computeProtection(base({ clockSkewSeconds: 3600 }))
    expect(p.reasons).toContain('rpo_unknown')
    expect(p.state).toBe('at_risk')
  })

  it('takes the RTO only from a passed drill run by ExponetDB; an offline drill is an attestation', () => {
    const p = computeProtection(
      base({
        drills: [
          drill({ outcome: 'failed', finishedAtMs: NOW - DAY, measuredRtoSeconds: null }),
          drill({ id: 'drl_01M60000000000000000000008', finishedAtMs: NOW - 10 * DAY }),
          drill({
            id: 'drl_01M60000000000000000000007',
            mode: 'offline_runbook',
            outcome: 'attested',
            finishedAtMs: NOW - MIN,
            measuredRtoSeconds: null,
          }),
        ],
      }),
    )
    expect(p.drill.state).toBe('failed')
    expect(p.rto.drillId).toBe('drl_01M60000000000000000000008')
    expect(p.state).toBe('at_risk')
    const attestedOnly = computeProtection(
      base({
        drills: [
          drill({
            mode: 'offline_runbook',
            outcome: 'attested',
            finishedAtMs: NOW - MIN,
            measuredRtoSeconds: null,
          }),
        ],
      }),
    )
    expect(attestedOnly.drill.state).toBe('never')
    expect(attestedOnly.rto.measuredSeconds).toBeNull()
    expect(attestedOnly.state).toBe('unproven')
  })

  it('counts no drill that did not count the restored data', () => {
    const p = computeProtection(base({ drills: [drill({ counted: false })] }))
    expect([p.state, p.drill.state, p.drill.lastPassedAt]).toEqual(['unproven', 'never', null])
    expect(p.reasons).toContain('drill_not_counted')
    expect(p.reasons).not.toContain('drill_never')
    expect(p.rto.measuredSeconds).toBeNull()
  })

  it('is unproven while the last passed drill is older than the cadence', () => {
    const p = computeProtection(base({ drills: [drill({ finishedAtMs: NOW - 40 * DAY })] }))
    expect(p.drill.state).toBe('overdue')
    expect(p.state).toBe('unproven')
  })

  it('calls no drill late where no policy sets a cadence, and stays unproven', () => {
    const p = computeProtection(base({ policy: null }))
    expect(p.reasons).toContain('drill_cadence_missing')
    expect(p.reasons).not.toContain('drill_overdue')
    expect([p.state, p.drill.cadenceDays]).toEqual(['unproven', null])
    // The closed list of states did not grow: a released CLI refuses a value it does not know.
    expect(p.drill.state).toBe('overdue')
    const late = computeProtection(base({ drills: [drill({ finishedAtMs: NOW - 40 * DAY })] }))
    expect(late.reasons).toContain('drill_overdue')
    expect(late.reasons).not.toContain('drill_cadence_missing')
  })

  describe('a backup that passed its check and does not count', () => {
    const checked = (over: Partial<ProtectionInput>) => {
      const p = computeProtection(base(over))
      return [
        p.lastVerifiedBackupAt === null,
        p.reasons.filter((r) => /^checked_|verified/.test(r)),
      ]
    }

    it('is named with why, beside the reason that none counts', () => {
      const none = (reason: string) => [true, [reason, 'no_verified_backup']]
      expect(checked({ repositories: [repo({ provider: 'posix' })] })).toEqual(
        none('checked_not_off_host'),
      )
      expect(checked({ backups: [full({ kind: 'logical' })] })).toEqual(
        none('checked_logical_only'),
      )
      expect(checked({ backups: [full({ divergence: 'missing_in_engine' })] })).toEqual(
        none('checked_not_listed'),
      )
      expect(checked({ repositories: [repo({ reconciliationOutcome: 'failed' })] })).toEqual(
        none('checked_catalog_stale'),
      )
      // The newest physical one speaks; a newer logical one does not hide what it lacks.
      expect(
        checked({
          repositories: [repo({ provider: 'posix' })],
          backups: [
            full(),
            full({ divergence: 'missing_in_engine', finishedAtMs: NOW - 2 * DAY }),
            full({ kind: 'logical', finishedAtMs: NOW - MIN }),
          ],
        }),
      ).toEqual(none('checked_not_off_host'))
    })

    it('is not named when its check did not pass, it is retired, or another one counts', () => {
      const never = [true, ['no_verified_backup']]
      expect(checked({ backups: [full({ verification: 'pending' })] })).toEqual(never)
      expect(checked({ backups: [full({ verification: 'failed' })] })).toEqual(never)
      expect(checked({ repositories: [repo({ state: 'retired' })] })).toEqual(never)
      expect(
        checked({ backups: [full(), full({ kind: 'logical', finishedAtMs: NOW - MIN })] }),
      ).toEqual([false, []])
    })
  })

  it('names the engine advisory and an unconfirmed offline key copy', () => {
    const p = computeProtection(
      base({
        repositories: [
          repo({ engineAdvisory: 'subkey_check_missing', offlineCopyConfirmed: false }),
        ],
      }),
    )
    expect(p.reasons).toEqual(
      expect.arrayContaining(['engine_advisory', 'offline_key_unconfirmed']),
    )
    expect(p.state).toBe('at_risk')
  })

  it('ignores retired and external repositories', () => {
    const p = computeProtection(
      base({ repositories: [repo({ state: 'retired' }), repo({ ownership: 'external' })] }),
    )
    expect(p.state).toBe('unknown')
    expect(p.reasons).toContain('no_repository')
  })
})

describe('the backup requirement of a policy rule (P6, migration.destructive-backup)', () => {
  const input = (over: Partial<ProtectionInput> = {}): ProtectionInput => ({
    nowMs: NOW,
    repositories: [repo()],
    backups: [full({ finishedAtMs: NOW - 2 * 3_600_000 })],
    wal: [wal()],
    archive: null,
    drills: [],
    policy: null,
    clockSkewSeconds: 0,
    ...over,
  })
  const H24 = 24 * 3_600_000

  it('reads ISO 8601 durations of days to seconds, and nothing else', () => {
    expect(durationMs('PT24H')).toBe(H24)
    expect(durationMs('P1D')).toBe(H24)
    expect(durationMs('P1DT30M')).toBe(H24 + 30 * MIN)
    expect(durationMs('PT90S')).toBe(90_000)
    for (const bad of ['', 'P', 'PT', '24h', 'P1W', 'PT-1H', 'P1Y'])
      expect(durationMs(bad)).toBeNull()
  })

  it('is met by a verified off-host backup newer than the age, on a fresh catalog', () => {
    expect(verifiedBackupWithin(input(), H24)).toBe(true)
    // A logical backup may lack the database the change is for.
    expect(verifiedBackupWithin(input({ backups: [full({ kind: 'logical' })] }), H24)).toBe(false)
  })

  it('fails closed on an old, unverified, divergent, failed or future backup', () => {
    expect(
      verifiedBackupWithin(input({ backups: [full({ finishedAtMs: NOW - H24 - MIN })] }), H24),
    ).toBe(false)
    expect(
      verifiedBackupWithin(
        input({ backups: [full({ finishedAtMs: NOW - MIN, verification: 'pending' })] }),
        H24,
      ),
    ).toBe(false)
    expect(
      verifiedBackupWithin(
        input({ backups: [full({ finishedAtMs: NOW - MIN, divergence: 'missing_in_engine' })] }),
        H24,
      ),
    ).toBe(false)
    expect(
      verifiedBackupWithin(
        input({ backups: [full({ finishedAtMs: NOW - MIN, state: 'failed' })] }),
        H24,
      ),
    ).toBe(false)
    expect(
      verifiedBackupWithin(input({ backups: [full({ finishedAtMs: NOW + 10 * MIN })] }), H24),
    ).toBe(false)
    expect(verifiedBackupWithin(input({ backups: [] }), H24)).toBe(false)
  })

  it('fails closed on a catalog older than 10 minutes, a posix, external, retired or unreconciled repository', () => {
    expect(
      verifiedBackupWithin(
        input({ repositories: [repo({ reconciledAtMs: NOW - 11 * MIN })] }),
        H24,
      ),
    ).toBe(false)
    expect(verifiedBackupWithin(input({ repositories: [repo({ provider: 'posix' })] }), H24)).toBe(
      false,
    )
    expect(
      verifiedBackupWithin(input({ repositories: [repo({ ownership: 'external' })] }), H24),
    ).toBe(false)
    expect(verifiedBackupWithin(input({ repositories: [repo({ state: 'retired' })] }), H24)).toBe(
      false,
    )
    expect(
      verifiedBackupWithin(
        input({ repositories: [repo({ reconciliationOutcome: 'failed' })] }),
        H24,
      ),
    ).toBe(false)
    expect(verifiedBackupWithin(input({ repositories: [] }), H24)).toBe(false)
  })
})
