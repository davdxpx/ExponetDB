import type { BackupProtection } from '@exponetdb/contracts'
import { archiveOfMajor, timelineOf } from './timelines.ts'

/**
 * The measured protection of a cluster ([architecture.md §4](../../../exponetdb-docs/09-backups-and-restore/architecture.md#4-freshness-rpo-and-rto-as-measured-values),
 * ADR-0038 §5). Pure: the facts come from the catalog mirror, the latest
 * WAL archive observation and the drill records; nothing here reads a
 * clock or a store. Every value that cannot be computed is null with a
 * reason, never a guess (C-30), and the states only get worse with missing
 * input: unknown > unprotected > at_risk > unproven > protected.
 */

/** A catalog older than this is stale for display (a refresh is an operation someone starts: VC-038). */
export const CATALOG_STALE_AFTER_MS = 30 * 60_000
/** A WAL archive observation older than this does not prove the archive works now. */
/** How far an observed time may lie in the future (clock skew) before it is not believed. */
export const FUTURE_TOLERANCE_MS = 5 * 60_000
export const ARCHIVE_STALE_AFTER_MS = 10 * 60_000
/** A health sample is taken every 15 s and asks for archiving once a minute: older is not "now". */
export const ARCHIVING_STALE_AFTER_MS = 3 * 60_000
/** A file that was archived this recently shows that archiving does not stand still. */
export const ARCHIVED_RECENTLY_MS = 10 * 60_000
/** A lock's rules can be changed at the provider: its experiment is repeated within a year. */
export const LOCK_PROOF_MAX_AGE_MS = 365 * 86_400_000

/** What a person checked by hand and recorded (`backup.repository.record_check`). */
export interface RecordedFact {
  readonly outcome: 'passed' | 'failed'
  readonly checkedAtMs: number
}

export interface RepositoryFact {
  readonly id: string
  readonly layer: 'l1_physical' | 'l2_logical' | 'l3_offprovider'
  readonly provider: string
  readonly state: 'registered' | 'observing' | 'active' | 'degraded' | 'retired'
  readonly ownership: 'external' | 'adopted_observed' | 'adopted_runs' | 'owned'
  /** What the operator declared at adoption: `none` says that there is no lock. */
  readonly lockMode: 'none' | 's3_object_lock' | 'r2_bucket_lock' | 'unknown'
  readonly lockCapability: 'unknown' | 'unsupported' | 'unproven'
  /** The newest recorded check of the deletion lock and of the encryption sub-keys. */
  readonly lockCheck: RecordedFact | null
  readonly subkeyCheck: RecordedFact | null
  readonly cipher: 'aes-256-cbc' | 'restic' | 'none' | 'unknown'
  readonly offlineCopyConfirmed: boolean
  readonly engineAdvisory: 'none' | 'below_floor' | 'subkey_check_missing' | 'unknown'
  readonly reconciledAtMs: number | null
  readonly reconciliationOutcome: 'ok' | 'partial' | 'failed' | null
}

export interface BackupFact {
  readonly repositoryId: string
  readonly kind: 'full' | 'differential' | 'incremental' | 'logical'
  readonly state: 'running' | 'succeeded' | 'failed'
  readonly startedAtMs: number
  readonly finishedAtMs: number | null
  readonly verification: 'pending' | 'passed' | 'failed'
  readonly divergence: 'none' | 'missing_in_engine'
  /** The first WAL segment the backup needs (24 hex digits), when the engine said. */
  readonly walStart: string | null
  readonly postgresMajor: number | null
  /** Older than a promotion or a switch: no restore to the end of the archive uses it. */
  readonly beforeTimelineChange: boolean
}

export interface WalFact {
  readonly repositoryId: string
  readonly archiveId: string
  readonly timeline: number
  /** The timeline the archive goes on with; an older one says nothing about today. */
  readonly current: boolean
  readonly minSegment: string | null
  readonly maxSegment: string | null
  readonly maxArchivedAtMs: number | null
  /** The first segment after each gap (the archive misses the segments before it). */
  readonly gapEnds: readonly string[]
  readonly observedAtMs: number
}

export interface ArchiveFact {
  /** pg_stat_archiver: the last failure is newer than the last success. */
  readonly failing: boolean
  readonly lastArchivedAtMs: number | null
  readonly observedAtMs: number
}

/**
 * Whether files stand still (health.md §3.1): files wait and none leaves, or files leave or none
 * waits. The newest health sample of a database on the cluster says it, and the agent.
 */
export interface ArchivingFact {
  readonly stalled: boolean
  /** PostgreSQL counted the last attempt as failed. */
  readonly attemptFailed: boolean
  readonly observedAtMs: number
}

export interface DrillFact {
  readonly id: string
  readonly mode: 'control_plane' | 'offline_runbook'
  readonly outcome: 'pending' | 'passed' | 'failed' | 'aborted' | 'attested'
  readonly finishedAtMs: number | null
  readonly measuredRtoSeconds: number | null
  /** The restored data was counted; a drill that only started a cluster proves no data. */
  readonly counted: boolean
  /** It restored a backup older than a promotion or a switch: it says nothing about today's. */
  readonly beforeTimelineChange: boolean
}

export interface PolicyFact {
  readonly rpoObjectiveSeconds: number | null
  readonly rtoObjectiveSeconds: number | null
  readonly drillCadenceDays: number
}

export interface ProtectionInput {
  readonly nowMs: number
  readonly repositories: readonly RepositoryFact[]
  readonly backups: readonly BackupFact[]
  readonly wal: readonly WalFact[]
  readonly archive: ArchiveFact | null
  /** Null: no health sample could read it, or no database of the cluster is watched. */
  readonly archiving: ArchivingFact | null
  /** Null: the agent does not know (one without `wal.archive_status@2`, or an unreadable list). */
  readonly agentArchiving: ArchivingFact | null
  readonly drills: readonly DrillFact[]
  readonly policy: PolicyFact | null
  /** The node's reported clock skew (absolute), when known. */
  readonly clockSkewSeconds: number | null
}

type Reason = BackupProtection['reasons'][number]

const iso = (ms: number) => new Date(ms).toISOString()
const seconds = (ms: number) => Math.max(0, Math.floor(ms / 1000))

/**
 * A repository whose catalog may be relied on now: reconciled completely and recently. A
 * truncated listing (`partial`) cannot mark what the engine no longer lists, so it is stale
 * (review finding A-5).
 */
function fresh(r: RepositoryFact, nowMs: number): boolean {
  return (
    r.reconciledAtMs !== null &&
    r.reconciliationOutcome === 'ok' &&
    nowMs - r.reconciledAtMs <= CATALOG_STALE_AFTER_MS
  )
}

/** Off the database host: a posix repository is a directory on some host and never counts. */
export function offHost(r: Pick<RepositoryFact, 'provider'>): boolean {
  return r.provider !== 'posix'
}

/**
 * The oldest base backup of today's timeline from which the archive is continuous to its newest
 * segment: every gap ends at or before the backup's first segment. Segment
 * names of one timeline order lexically (fixed-width hex).
 */
function pitrBase(
  bases: readonly BackupFact[],
  wal: readonly WalFact[],
): { readonly base: BackupFact; readonly coverage: WalFact } | undefined {
  for (const base of [...bases].sort((a, b) => a.startedAtMs - b.startedAtMs)) {
    if (base.walStart === null || base.beforeTimelineChange) continue
    const timeline = timelineOf(base.walStart)
    const coverage = wal.find(
      (w) =>
        w.repositoryId === base.repositoryId &&
        w.current &&
        w.timeline === timeline &&
        archiveOfMajor(w.archiveId, base.postgresMajor) &&
        w.minSegment !== null &&
        w.maxSegment !== null &&
        w.maxArchivedAtMs !== null &&
        w.minSegment <= (base.walStart as string),
    )
    if (coverage === undefined) continue
    if (coverage.gapEnds.every((end) => end <= (base.walStart as string))) {
      return { base, coverage }
    }
  }
  return undefined
}

/**
 * Whether a gap of the archive cuts off a backup that still exists: it ends after the backup's
 * first segment. WAL missing from before every backup is needed by none.
 */
function gapTouches(w: WalFact, bases: readonly BackupFact[]): boolean {
  return bases.some(
    (b) =>
      b.repositoryId === w.repositoryId &&
      archiveOfMajor(w.archiveId, b.postgresMajor) &&
      (b.walStart === null
        ? w.gapEnds.length > 0
        : timelineOf(b.walStart) === w.timeline &&
          w.gapEnds.some((end) => end > (b.walStart as string))),
  )
}

/**
 * What is known of a repository's deletion lock: a recorded experiment, while it is not too old,
 * and else what was declared. No lock is a fault and not a missing proof.
 */
export function lockState(
  r: Pick<RepositoryFact, 'lockMode' | 'lockCapability' | 'lockCheck'>,
  nowMs: number,
): 'proven' | 'ineffective' | 'not_proven' {
  if (r.lockCheck?.outcome === 'failed') return 'ineffective'
  if (r.lockCheck !== null && nowMs - r.lockCheck.checkedAtMs <= LOCK_PROOF_MAX_AGE_MS) {
    return 'proven'
  }
  return r.lockMode === 'none' || r.lockCapability === 'unsupported' ? 'ineffective' : 'not_proven'
}

/**
 * Why no backup that passed its verification counts, from the newest of them: without it a
 * passed check would read as "never checked". A physical backup speaks before a logical one,
 * whose kind alone would hide what the physical one lacks.
 */
function uncountedReason(
  backups: readonly BackupFact[],
  live: readonly RepositoryFact[],
  nowMs: number,
): string | undefined {
  const repositories = new Map(live.map((r) => [r.id, r]))
  const checked = backups
    .filter(
      (b) =>
        b.state === 'succeeded' &&
        b.finishedAtMs !== null &&
        b.verification === 'passed' &&
        repositories.has(b.repositoryId),
    )
    .sort((a, b) => (b.finishedAtMs ?? 0) - (a.finishedAtMs ?? 0))
  const newest = checked.find((b) => b.kind !== 'logical')
  if (newest === undefined) return checked.length === 0 ? undefined : 'checked_logical_only'
  if (newest.divergence !== 'none') return 'checked_not_listed'
  const repository = repositories.get(newest.repositoryId)
  if (repository === undefined) return undefined
  if (!offHost(repository)) return 'checked_not_off_host'
  if (!fresh(repository, nowMs)) return 'checked_catalog_stale'
  return newest.beforeTimelineChange ? 'checked_before_timeline_change' : undefined
}

/**
 * Whether files stand still, by the newest answer: the health sample of a database and the agent
 * put the same question to the server. An older "stands still" is over once a newer answer says so.
 */
function newestArchiving(input: ProtectionInput): ArchivingFact | null {
  const within = (fact: ArchivingFact | null, ms: number) =>
    fact !== null && input.nowMs - fact.observedAtMs <= ms ? fact : null
  const sample = within(input.archiving, ARCHIVING_STALE_AFTER_MS)
  const agent = within(input.agentArchiving, ARCHIVE_STALE_AFTER_MS)
  if (sample === null || agent === null) return sample ?? agent
  return agent.observedAtMs > sample.observedAtMs ? agent : sample
}

/**
 * Whether archiving was failing or stood still, and when that was read; null when nothing says it.
 * The counters alone do not: PostgreSQL never counts a command that hangs.
 */
export function archivingFailing(input: ProtectionInput): {
  readonly failing: boolean | null
  readonly atMs: number | null
} {
  const { archive, nowMs } = input
  if (archive?.failing === true) return { failing: true, atMs: archive.observedAtMs }
  const newest = newestArchiving(input)
  if (newest !== null) return { failing: newest.stalled, atMs: newest.observedAtMs }
  return {
    failing: archivedRecently(archive, nowMs) ? false : null,
    atMs: archive?.observedAtMs ?? null,
  }
}

function archivedRecently(archive: ArchiveFact | null, nowMs: number): boolean {
  const at = archive?.lastArchivedAtMs ?? null
  return at !== null && at <= nowMs + FUTURE_TOLERANCE_MS && nowMs - at <= ARCHIVED_RECENTLY_MS
}

export function computeProtection(input: ProtectionInput): BackupProtection {
  const { nowMs } = input
  const reasons = new Set<Reason>()
  const live = input.repositories.filter((r) => r.state !== 'retired' && r.ownership !== 'external')
  const readable = live.filter((r) => fresh(r, nowMs))
  const readableIds = new Set(readable.map((r) => r.id))
  const offHostIds = new Set(readable.filter(offHost).map((r) => r.id))
  const cadenceDays = input.policy?.drillCadenceDays ?? null

  if (live.length === 0) reasons.add('no_repository')
  for (const r of live) {
    if (r.reconciledAtMs === null || r.reconciliationOutcome === 'failed') {
      reasons.add('repository_unreadable')
    } else if (!fresh(r, nowMs)) {
      reasons.add('catalog_stale')
    }
    if (offHost(r)) {
      const lock = lockState(r, nowMs)
      if (lock === 'ineffective') reasons.add('lock_ineffective')
      if (lock === 'not_proven') reasons.add('lock_not_proven')
    }
    if (r.cipher !== 'none' && !r.offlineCopyConfirmed) reasons.add('offline_key_unconfirmed')
    if (r.subkeyCheck?.outcome === 'failed') reasons.add('subkeys_weak')
    if (r.engineAdvisory === 'below_floor' || r.engineAdvisory === 'unknown') {
      reasons.add('engine_advisory')
    } else if (r.engineAdvisory === 'subkey_check_missing' && r.subkeyCheck === null) {
      reasons.add('subkey_check_missing')
    }
  }
  if (readable.length > 0 && offHostIds.size === 0) reasons.add('not_off_host')

  // Backups that count: succeeded, still listed by the engine, in a readable off-host repository.
  const counted = input.backups.filter(
    (b) =>
      b.state === 'succeeded' &&
      b.finishedAtMs !== null &&
      b.divergence === 'none' &&
      offHostIds.has(b.repositoryId),
  )
  // A logical backup may hold some of the databases only, and nothing restored it: its own
  // verification shows on it, but it proves nothing about the cluster. One of an older timeline
  // leads to the end of a history that was given up, however new it is.
  const verified = counted.filter(
    (b) => b.verification === 'passed' && b.kind !== 'logical' && !b.beforeTimelineChange,
  )
  const lastVerified = verified.reduce<BackupFact | undefined>(
    (best, b) =>
      best === undefined || (b.finishedAtMs ?? 0) > (best.finishedAtMs ?? 0) ? b : best,
    undefined,
  )
  if (lastVerified === undefined) {
    reasons.add('no_verified_backup')
    const uncounted = uncountedReason(input.backups, live, nowMs)
    if (uncounted !== undefined) reasons.add(uncounted)
  }

  // WAL: the archive must be observed recently and neither fail nor stand still to count as a basis.
  const archiving = newestArchiving(input)
  const archiveOk =
    input.archive !== null &&
    !input.archive.failing &&
    archiving?.stalled !== true &&
    nowMs - input.archive.observedAtMs <= ARCHIVE_STALE_AFTER_MS
  if (input.archive?.failing === true || (archiving?.stalled && archiving.attemptFailed)) {
    reasons.add('wal_archive_failing')
  } else if (archiving?.stalled === true) {
    reasons.add('wal_archive_stalled')
  } else if (archiving === null && live.length > 0 && !archivedRecently(input.archive, nowMs)) {
    reasons.add('wal_archive_unknown')
  }
  const wal = input.wal.filter(
    (w) => readableIds.has(w.repositoryId) && offHostIds.has(w.repositoryId),
  )
  const bases = counted.filter((b) => b.kind !== 'logical')
  if (wal.some((w) => w.current && gapTouches(w, bases))) reasons.add('wal_gap')
  const pitr = pitrBase(bases, wal)
  const skew = input.clockSkewSeconds ?? null

  let rpo: BackupProtection['rpo']
  const walNewest = wal.reduce<WalFact | undefined>(
    (best, w) =>
      w.current &&
      w.maxArchivedAtMs !== null &&
      // A time in the future is not a fresh archive (it would read as an RPO of zero).
      w.maxArchivedAtMs <= nowMs + FUTURE_TOLERANCE_MS &&
      (best === undefined || w.maxArchivedAtMs > (best.maxArchivedAtMs ?? 0))
        ? w
        : best,
    undefined,
  )
  if (archiveOk && walNewest?.maxArchivedAtMs != null && pitr !== undefined) {
    // The archive's segments are listed by name, not read (review finding A-4). The check of one
    // backup reads that backup's own WAL only: a damaged segment between two backups passes it.
    // So this stays until a check reads the whole repository.
    reasons.add('wal_continuity_unproven')
    const age = nowMs - walNewest.maxArchivedAtMs
    const uncertainty = Math.max(skew ?? 0, seconds(nowMs - walNewest.observedAtMs))
    rpo = {
      achievableSeconds: seconds(age),
      uncertaintySeconds: uncertainty,
      basis: 'wal_archive',
      objectiveSeconds: input.policy?.rpoObjectiveSeconds ?? null,
    }
  } else if (lastVerified?.finishedAtMs != null) {
    const repo = readable.find((r) => r.id === lastVerified.repositoryId)
    const uncertainty = Math.max(
      skew ?? 0,
      repo?.reconciledAtMs == null ? 0 : seconds(nowMs - repo.reconciledAtMs),
    )
    rpo = {
      achievableSeconds: seconds(nowMs - lastVerified.finishedAtMs),
      uncertaintySeconds: uncertainty,
      basis: 'verified_backup',
      objectiveSeconds: input.policy?.rpoObjectiveSeconds ?? null,
    }
  } else {
    rpo = {
      achievableSeconds: null,
      uncertaintySeconds: null,
      basis: 'none',
      objectiveSeconds: input.policy?.rpoObjectiveSeconds ?? null,
    }
  }
  const objective = rpo.objectiveSeconds
  if (rpo.achievableSeconds === null) {
    reasons.add('rpo_unknown')
  } else if (objective !== null) {
    if ((rpo.uncertaintySeconds ?? 0) > objective) {
      // The value cannot be told apart from a breach: unknown, never green.
      reasons.add('rpo_unknown')
    } else if (rpo.achievableSeconds + (rpo.uncertaintySeconds ?? 0) > objective) {
      reasons.add('rpo_above_objective')
    }
  }

  // Drills: only drills run by ExponetDB that passed measure anything; an
  // offline drill is an attestation (C-35) and never proves the RTO.
  const measured = input.drills.filter((d) => d.mode === 'control_plane' && d.finishedAtMs !== null)
  const passed = measured
    .filter((d) => d.outcome === 'passed' && d.counted)
    .sort((a, b) => (b.finishedAtMs ?? 0) - (a.finishedAtMs ?? 0))
  const lastPassed = passed[0]
  const lastFinished = [...measured]
    .filter((d) => d.outcome === 'passed' || d.outcome === 'failed')
    .sort((a, b) => (b.finishedAtMs ?? 0) - (a.finishedAtMs ?? 0))[0]
  let drillState: BackupProtection['drill']['state']
  if (lastFinished !== undefined && lastFinished.outcome === 'failed') {
    drillState = 'failed'
    reasons.add('drill_failed')
  } else if (lastPassed === undefined) {
    drillState = 'never'
    reasons.add(measured.some((d) => d.outcome === 'passed') ? 'drill_not_counted' : 'drill_never')
  } else if (lastPassed.beforeTimelineChange) {
    // `overdue` for the same reason as below: the list of states is closed.
    drillState = 'overdue'
    reasons.add('drill_before_timeline_change')
  } else if (cadenceDays === null) {
    // Nothing is late without a cadence, and nothing shows that the next drill will come: the
    // reason and the null cadence say so. The state stays one of the closed list, because a
    // released CLI refuses an answer with a value it does not know.
    drillState = 'overdue'
    reasons.add('drill_cadence_missing')
  } else if (nowMs - (lastPassed.finishedAtMs ?? 0) > cadenceDays * 86_400_000) {
    drillState = 'overdue'
    reasons.add('drill_overdue')
  } else {
    drillState = 'passed_in_cadence'
  }

  const has = (r: Reason) => reasons.has(r)
  let state: BackupProtection['state']
  if (
    has('no_repository') ||
    readable.length === 0 ||
    (readable.length < live.length && rpo.basis === 'none')
  ) {
    state = 'unknown'
  } else if (rpo.basis === 'none' && !has('checked_before_timeline_change')) {
    state = 'unprotected'
  } else if (
    has('wal_archive_failing') ||
    has('wal_archive_stalled') ||
    has('wal_gap') ||
    has('checked_before_timeline_change') ||
    has('rpo_above_objective') ||
    has('rpo_unknown') ||
    has('drill_failed') ||
    has('not_off_host') ||
    has('lock_ineffective') ||
    has('offline_key_unconfirmed') ||
    has('engine_advisory') ||
    has('subkeys_weak') ||
    has('repository_unreadable') ||
    has('catalog_stale')
  ) {
    state = 'at_risk'
  } else if (
    // Nothing is known to be wrong, and a proof is missing or too old.
    drillState !== 'passed_in_cadence' ||
    has('wal_continuity_unproven') ||
    has('wal_archive_unknown') ||
    has('lock_not_proven') ||
    has('subkey_check_missing')
  ) {
    state = 'unproven'
  } else {
    state = 'protected'
  }

  return {
    state,
    reasons: [...reasons].sort(),
    rpo,
    rto: {
      measuredSeconds: lastPassed?.measuredRtoSeconds ?? null,
      drillId: (lastPassed?.id ?? null) as BackupProtection['rto']['drillId'],
      drillAt: lastPassed?.finishedAtMs == null ? null : iso(lastPassed.finishedAtMs),
      objectiveSeconds: input.policy?.rtoObjectiveSeconds ?? null,
    },
    pitrWindow:
      pitr === undefined ||
      pitr.base.finishedAtMs === null ||
      pitr.coverage.maxArchivedAtMs === null
        ? null
        : { from: iso(pitr.base.finishedAtMs), to: iso(pitr.coverage.maxArchivedAtMs) },
    lastVerifiedBackupAt:
      lastVerified?.finishedAtMs == null ? null : iso(lastVerified.finishedAtMs),
    drill: {
      state: drillState,
      lastPassedAt: lastPassed?.finishedAtMs == null ? null : iso(lastPassed.finishedAtMs),
      cadenceDays,
    },
  }
}

/**
 * How fresh a repository's reconciled catalog must be for a policy that depends on backups
 * ([architecture.md §5](../../../exponetdb-docs/09-backups-and-restore/architecture.md)): a
 * mirror older than this counts as "no backup".
 */
export const POLICY_CATALOG_FRESH_MS = 10 * 60_000

/** An ISO 8601 duration of days, hours, minutes and seconds (`PT24H`, `P1D`) in ms; else null. */
export function durationMs(value: string): number | null {
  const m = /^P(?!$)(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value)
  if (m === null) return null
  const [d, h, min, sec] = [m[1], m[2], m[3], m[4]].map((x) => Number(x ?? 0)) as [
    number,
    number,
    number,
    number,
  ]
  return (((d * 24 + h) * 60 + min) * 60 + sec) * 1000
}

/**
 * The backup requirement of a policy rule (`migration.destructive-backup`): a succeeded backup,
 * still listed by the engine, whose verification passed, in a live off-host repository whose
 * catalog was reconciled within {@link POLICY_CATALOG_FRESH_MS}, finished within `newerThanMs`
 * and not in the future. A logical backup does not count: it may lack the database the change is
 * for. Fails closed on everything it cannot establish.
 */
export function verifiedBackupWithin(input: ProtectionInput, newerThanMs: number): boolean {
  const { nowMs } = input
  const usable = new Set(
    input.repositories
      .filter(
        (r) =>
          r.state !== 'retired' &&
          r.ownership !== 'external' &&
          offHost(r) &&
          r.reconciliationOutcome === 'ok' &&
          r.reconciledAtMs !== null &&
          nowMs - r.reconciledAtMs <= POLICY_CATALOG_FRESH_MS,
      )
      .map((r) => r.id),
  )
  return input.backups.some(
    (b) =>
      usable.has(b.repositoryId) &&
      b.state === 'succeeded' &&
      b.divergence === 'none' &&
      b.verification === 'passed' &&
      b.kind !== 'logical' &&
      !b.beforeTimelineChange &&
      b.finishedAtMs !== null &&
      b.finishedAtMs <= nowMs + FUTURE_TOLERANCE_MS &&
      nowMs - b.finishedAtMs <= newerThanMs,
  )
}

/** The health field `backups.state` of a target: the protection state of its cluster. */
export function healthState(p: BackupProtection): BackupProtection['state'] {
  return p.state
}
