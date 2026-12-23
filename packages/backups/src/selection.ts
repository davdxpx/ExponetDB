import type { BackupEntryView, CoverageRecord } from './records.ts'
import { segmentLsn } from './records.ts'

/**
 * Which backup and WAL range a restore uses (restore.md §2, ADR-0038 §1,
 * §4). Pure: the planner passes the catalog mirror of one repository, its
 * WAL coverage and, for a random drill, a random source. The result is
 * bound in the plan and checked again at apply. Nothing here guesses: a
 * point in time outside the shown continuous window is refused, and a WAL
 * range whose newest time is unknown is not continuous.
 */

export interface SelectableBackup {
  readonly view: BackupEntryView
  readonly walStart: string | null
  readonly systemIdentifier: string | null
}

export type SourceRequest =
  | { readonly kind: 'latest' }
  | { readonly kind: 'older' }
  | { readonly kind: 'backup'; readonly backupId: string }
  | { readonly kind: 'pitr'; readonly atMs: number }
  | { readonly kind: 'pitr_random' }

export interface ResolvedSource {
  readonly backupId: string
  readonly label: string
  readonly verification: 'pending' | 'passed' | 'failed'
  readonly verificationAt: string | null
  readonly timeline: number | null
  readonly walFrom: string | null
  readonly walTo: string | null
  readonly pointInTime: string | null
  readonly walContinuous: boolean
  readonly postgresMajor: number | null
  readonly systemIdentifier: string | null
  readonly engineVersion: string | null
}

export type Selection =
  | { readonly ok: true; readonly source: ResolvedSource }
  | {
      readonly ok: false
      readonly reason:
        | 'no_backup_selectable'
        | 'backup_not_found'
        | 'point_in_time_outside_window'
        | 'archive_time_unknown'
        | 'backup_before_timeline_change'
    }

/** At least this far before the newest archived WAL, so the random point is inside what is surely archived. */
export const PITR_MARGIN_MS = 5 * 60_000

function basesOf(backups: readonly SelectableBackup[]): SelectableBackup[] {
  return backups
    .filter(
      (b) =>
        b.view.state === 'succeeded' &&
        b.view.finishedAt !== null &&
        b.view.divergence === 'none' &&
        b.view.kind !== 'logical',
    )
    .sort((a, b) => Date.parse(b.view.finishedAt ?? '') - Date.parse(a.view.finishedAt ?? ''))
}

export function coverageFor(
  b: SelectableBackup,
  coverage: readonly CoverageRecord[],
): CoverageRecord | undefined {
  if (b.walStart === null) return undefined
  const timeline = Number.parseInt(b.walStart.slice(0, 8), 16)
  return coverage.find(
    (c) =>
      c.repositoryId === b.view.repositoryId &&
      c.timeline === timeline &&
      c.minSegment !== null &&
      c.maxSegment !== null &&
      c.minSegment <= (b.walStart as string),
  )
}

const segmentTimeline = (segment: string | null) =>
  segment !== null && /^[0-9A-F]{24}$/.test(segment) ? Number.parseInt(segment.slice(0, 8), 16) : 0

/** The archiver's report counts beside a listing when it is not older than this. */
const ARCHIVER_FRESH_MS = 15 * 60_000

/**
 * The timeline the registered server writes to, in the repository's current archive id (the highest
 * database id; an older major's timelines say nothing about today's). It is the highest one listed,
 * unless the archiver of that server reports a lower one at the time of the listing: then the higher
 * one is a stray, for example of a copy somebody opened with archiving on. An older report proves
 * nothing, since a switch may lie between. Null when nothing is listed.
 */
export function timelineOfToday(
  repositoryId: string,
  coverage: readonly CoverageRecord[],
): { readonly today: number; readonly highest: number } | null {
  const own = coverage.filter((c) => c.repositoryId === repositoryId)
  const databaseId = (c: CoverageRecord) => Number(c.archiveId.slice(c.archiveId.indexOf('-') + 1))
  const current = Math.max(...own.map(databaseId))
  const rows = own.filter((c) => databaseId(c) === current)
  if (rows.length === 0) return null
  const highest = Math.max(...rows.flatMap((c) => [c.timeline, segmentTimeline(c.maxSegment)]))
  const listedAt = Math.max(...rows.map((c) => c.observedAt.getTime()))
  const archiver = rows[0]?.archiver
  const reported =
    archiver != null && archiver.observedAt.getTime() >= listedAt - ARCHIVER_FRESH_MS
      ? segmentTimeline(archiver.wal)
      : 0
  return { today: reported > 0 && reported < highest ? reported : highest, highest }
}

/**
 * The backup is not of the timeline the server writes to: older than a change (a promotion, a switch
 * to a restored copy), or of a stray one. To the end of the archive it gives the end of another
 * history or, following the newest timeline, a mixture when the archive lacks WAL of the change: in
 * both cases without an error (ADR-0047 §6, rule 4).
 */
function ofAnotherHistory(b: SelectableBackup, coverage: readonly CoverageRecord[]): boolean {
  const known = timelineOfToday(b.view.repositoryId, coverage)
  if (known === null || known.highest === 1) return false
  const timeline = b.view.timeline ?? 0
  return timeline < known.today || (timeline > known.today && timeline <= known.highest)
}

/** The WAL from the base's start to the coverage's end is continuous: no gap ends after the base starts. */
export function continuousFrom(b: SelectableBackup, c: CoverageRecord | undefined): boolean {
  if (c === undefined || b.walStart === null) return false
  return c.gapEnds.every((end) => end <= (b.walStart as string))
}

function resolved(
  b: SelectableBackup,
  c: CoverageRecord | undefined,
  pointInTimeMs: number | null,
): ResolvedSource {
  const continuous = continuousFrom(b, c)
  return {
    backupId: b.view.id,
    label: b.view.engineLabel,
    verification: b.view.verification.state,
    verificationAt: b.view.verification.verifiedAt,
    timeline: b.view.timeline,
    walFrom: b.walStart === null ? null : segmentLsn(b.walStart),
    walTo: c?.maxSegment == null ? null : segmentLsn(c.maxSegment),
    pointInTime: pointInTimeMs === null ? null : new Date(pointInTimeMs).toISOString(),
    // A point in time needs the archive to reach it; without a recorded time of the newest segment it is not shown.
    walContinuous:
      pointInTimeMs === null
        ? continuous || b.view.lsnStop !== null
        : continuous && c?.maxArchivedAt != null && c.maxArchivedAt.getTime() >= pointInTimeMs,
    postgresMajor: b.view.postgresMajor,
    systemIdentifier: b.systemIdentifier,
    engineVersion: b.view.engineVersion,
  }
}

export function selectSource(
  backups: readonly SelectableBackup[],
  coverage: readonly CoverageRecord[],
  request: SourceRequest,
  random: () => number = Math.random,
): Selection {
  const bases = basesOf(backups)
  const verified = bases.filter((b) => b.view.verification.state === 'passed')
  // Only a backup of today's timeline leads to the end of today's history. A point in time may
  // still lie on an older one: the plan names the backup's own timeline, so it stays there.
  const today = verified.filter((b) => !ofAnotherHistory(b, coverage))
  const refused = { ok: false, reason: 'backup_before_timeline_change' } as const
  switch (request.kind) {
    case 'latest': {
      const b = today[0] ?? bases.find((x) => !ofAnotherHistory(x, coverage))
      if (b === undefined && bases.length > 0) return refused
      return b === undefined
        ? { ok: false, reason: 'no_backup_selectable' }
        : { ok: true, source: resolved(b, coverageFor(b, coverage), null) }
    }
    case 'older': {
      const b = today[1]
      if (b === undefined && verified.length > 1) return refused
      return b === undefined
        ? { ok: false, reason: 'no_backup_selectable' }
        : { ok: true, source: resolved(b, coverageFor(b, coverage), null) }
    }
    case 'backup': {
      // Only a base that can be restored: succeeded, still listed by the engine, physical
      // (review finding C-7). An entry missing in the engine is not offered by name either.
      const b = bases.find((x) => x.view.id === request.backupId)
      if (b === undefined) return { ok: false, reason: 'backup_not_found' }
      if (ofAnotherHistory(b, coverage)) return refused
      return { ok: true, source: resolved(b, coverageFor(b, coverage), null) }
    }
    case 'pitr': {
      const b = verified.find((x) => Date.parse(x.view.finishedAt ?? '') <= request.atMs)
      if (b === undefined) return { ok: false, reason: 'point_in_time_outside_window' }
      const c = coverageFor(b, coverage)
      // Behind the last known copy of its own timeline the point may lie after the change.
      if (
        ofAnotherHistory(b, coverage) &&
        (c?.maxArchivedAt == null || c.maxArchivedAt.getTime() < request.atMs)
      ) {
        return refused
      }
      // VC-062: the archive is there but the time of its newest segment was never observed.
      if (c !== undefined && c.maxArchivedAt === null)
        return { ok: false, reason: 'archive_time_unknown' }
      if (c?.maxArchivedAt == null || c.maxArchivedAt.getTime() < request.atMs) {
        return { ok: false, reason: 'point_in_time_outside_window' }
      }
      return { ok: true, source: resolved(b, c, request.atMs) }
    }
    case 'pitr_random': {
      // The oldest verified base from which the archive is continuous to its end.
      if (today.length === 0 && verified.length > 0) return refused
      const continuous = today
        .map((b) => ({ b, c: coverageFor(b, coverage) }))
        .filter(({ b, c }) => continuousFrom(b, c))
      const windows = continuous.filter(({ c }) => c?.maxArchivedAt != null)
      const oldest = windows[windows.length - 1]
      if (oldest === undefined) {
        // VC-062: say what is missing: the archive's time (a refresh records it), not a backup.
        return {
          ok: false,
          reason: continuous.length > 0 ? 'archive_time_unknown' : 'no_backup_selectable',
        }
      }
      const from = Date.parse(oldest.b.view.finishedAt ?? '')
      const to = (oldest.c?.maxArchivedAt?.getTime() ?? from) - PITR_MARGIN_MS
      if (!(to > from)) return { ok: false, reason: 'point_in_time_outside_window' }
      const at = Math.floor(from + random() * (to - from))
      // The newest verified base at or before the drawn instant.
      const base = today.find((x) => Date.parse(x.view.finishedAt ?? '') <= at) ?? oldest.b
      return { ok: true, source: resolved(base, coverageFor(base, coverage), at) }
    }
  }
}
