import type { RestorePreview } from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import { type BackupConflictReason, BackupError, conflict, outsideWindow } from './errors.ts'
import { archivingFailing, type BackupFact, computeProtection } from './protection.ts'
import { type CoverageRecord, getRepository, listCoverage, protectionFacts } from './records.ts'
import { selectable } from './selectable.ts'
import {
  type ArchivedBackup,
  continuousFrom,
  coverageFor,
  type SelectableBackup,
  type SourceRequest,
  selectSource,
} from './selection.ts'
import { beforeTimelineChange } from './timelines.ts'

/**
 * What a recovery would leave out ([`restore.md` §2](../../../exponetdb-docs/09-backups-and-restore/restore.md#2-restore-plan)),
 * for the person who decides: shown before the plan and stored in it. Every value is measured by a
 * node or recorded by ExponetDB, and carries when; what neither knows is named in `notKnown` and
 * never estimated (C-30). Nothing is written, planned or asked of a host here.
 */

/** Entries of one list; its `total` says how many there are. */
const SHOWN = 50

/** Operations that change what a physical restore takes back besides rows and migrations. */
const RECORDED_KINDS = [
  'credential.rotate',
  'postgres.extensions.apply',
  'postgres.roles.apply',
  'postgres.roles.verifier.set',
]

const secondsBetween = (fromMs: number, toMs: number) =>
  Math.max(0, Math.floor((toMs - fromMs) / 1000))
const iso = (ms: number) => new Date(ms).toISOString()

/** Whether no WAL is missing since the backup began; null when the node could not list that. */
export function continuityOf(
  backup: SelectableBackup,
  coverage: CoverageRecord | undefined,
): boolean | null {
  if (coverage === undefined || backup.walStart === null) return null
  const after = coverage.gapEnds.filter((end) => end > (backup.walStart as string))
  if (after.length === 0) return true
  return after.every((end) => coverage.unlistedEnds?.includes(end) === true) ? null : false
}

/**
 * Where the replay of a source ends. The archive's time is when the last copied segment the node
 * reported was copied: its data can be older, and the repository can hold later segments (a listing
 * works while PostgreSQL is down, its archiver's report does not). A requested time is exact, because
 * PostgreSQL ends a recovery that cannot reach it with an error.
 */
export function reachOf(
  backup: SelectableBackup,
  coverage: CoverageRecord | undefined,
  request: SourceRequest,
): { readonly atMs: number; readonly basis: string; readonly bound: string } {
  const finishedMs = Date.parse(backup.view.finishedAt ?? '')
  const newestMs = coverage?.maxArchivedAt?.getTime()
  // Without an unbroken archive only the backup itself is certain.
  if (!continuousFrom(backup, coverage) || newestMs === undefined || newestMs < finishedMs) {
    return { atMs: finishedMs, basis: 'backup_end', bound: 'at_least' }
  }
  return request.kind === 'pitr'
    ? { atMs: request.atMs, basis: 'requested_time', bound: 'exact' }
    : { atMs: newestMs, basis: 'last_known_copy', bound: 'last_known' }
}

/** What the window needs of a backup. */
interface WindowBackup extends ArchivedBackup {
  readonly view: ArchivedBackup['view'] &
    Pick<SelectableBackup['view'], 'state' | 'finishedAt' | 'divergence' | 'kind' | 'timeline'> & {
      readonly verification: { readonly state: string }
    }
}

/** The points in time a repository can restore to: its oldest verified, unbroken base to the archive's end. */
export function windowOf(
  backups: readonly WindowBackup[],
  coverage: readonly CoverageRecord[],
): RestorePreview['window'] {
  const spans = backups.flatMap((b) => {
    const { state, finishedAt, divergence, kind, verification } = b.view
    if (state !== 'succeeded' || divergence !== 'none' || kind === 'logical') return []
    if (verification.state !== 'passed' || finishedAt === null) return []
    if (beforeTimelineChange(b.view.timeline, coverage)) return []
    const c = coverageFor(b, coverage)
    const from = Date.parse(finishedAt)
    const to = c?.maxArchivedAt?.getTime()
    return to === undefined || to <= from || !continuousFrom(b, c) ? [] : [{ from, to }]
  })
  return spans.length === 0
    ? null
    : {
        from: iso(Math.min(...spans.map((s) => s.from))),
        to: iso(Math.max(...spans.map((s) => s.to))),
      }
}

/**
 * The window of every repository from facts that were read already: what a recovery can reach, also
 * where the repository does not count as protection. A repository without one is left out.
 */
export function recoverableWindows(
  backups: readonly BackupFact[],
  coverage: readonly CoverageRecord[],
): ReadonlyMap<string, NonNullable<RestorePreview['window']>> {
  const byRepository = new Map<string, WindowBackup[]>()
  for (const b of backups) {
    // Where no timeline is known the fact says so already: it is before every change.
    if (b.beforeTimelineChange || b.walStart === null) continue
    const list = byRepository.get(b.repositoryId) ?? []
    byRepository.set(b.repositoryId, list)
    list.push({
      walStart: b.walStart,
      view: {
        repositoryId: b.repositoryId as SelectableBackup['view']['repositoryId'],
        postgresMajor: b.postgresMajor,
        state: b.state,
        finishedAt: b.finishedAtMs === null ? null : iso(b.finishedAtMs),
        divergence: b.divergence,
        kind: b.kind,
        timeline: Number.parseInt(b.walStart.slice(0, 8), 16),
        verification: { state: b.verification },
      },
    })
  }
  return new Map(
    [...byRepository].flatMap(([id, list]) => {
      const window = windowOf(list, coverage)
      return window === null ? [] : [[id, window] as const]
    }),
  )
}

/** Why no source was selected; for a time outside the window also what the window is. */
export function refusedSelection(
  reason: BackupConflictReason,
  backups: readonly SelectableBackup[],
  coverage: readonly CoverageRecord[],
): BackupError {
  return reason === 'point_in_time_outside_window'
    ? outsideWindow(windowOf(backups, coverage))
    : conflict(reason)
}

export async function previewRestore(
  q: Queryable,
  target: { readonly targetId: string; readonly clusterId: string },
  repositoryId: string,
  request: SourceRequest,
  nowMs: number,
  /** What the planner chose from, so its preview describes the same backup. */
  read?: { readonly backups: SelectableBackup[]; readonly coverage: CoverageRecord[] },
): Promise<RestorePreview> {
  const repository = await getRepository(q, repositoryId)
  if (repository === undefined || repository.clusterId !== target.clusterId) {
    throw new BackupError('NOT_FOUND')
  }
  if (repository.state === 'retired') throw conflict('repository_retired')
  if (repository.engine !== 'pgbackrest') throw new BackupError('CAPABILITY_UNAVAILABLE')
  const backups = read?.backups ?? (await selectable(q, repositoryId))
  const coverage = read?.coverage ?? (await listCoverage(q, target.clusterId))
  const selection = selectSource(backups, coverage, request)
  if (!selection.ok) throw refusedSelection(selection.reason, backups, coverage)
  const backup = backups.find((b) => b.view.id === selection.source.backupId)
  if (backup === undefined || backup.view.finishedAt === null) throw conflict('backup_not_found')
  const archive = coverageFor(backup, coverage)
  const reach = reachOf(backup, archive, request)
  const facts = await protectionFacts(q, target.clusterId, nowMs)
  const { rto } = computeProtection(facts)
  const archiving = archivingFailing(facts)
  const newestMs = archive?.maxArchivedAt?.getTime()
  const continuous = continuityOf(backup, archive)
  // A time behind missing WAL cannot be reached, so there is no copy to describe.
  if (request.kind === 'pitr' && reach.bound !== 'exact') {
    throw outsideWindow(windowOf(backups, coverage))
  }
  const finishedMs = Date.parse(backup.view.finishedAt)
  const recorded = await recordedAfter(
    q,
    target,
    new Date(reach.bound === 'exact' ? reach.atMs : finishedMs),
  )
  return {
    targetId: target.targetId as RestorePreview['targetId'],
    clusterId: target.clusterId as RestorePreview['clusterId'],
    repositoryId: repositoryId as RestorePreview['repositoryId'],
    backup: {
      id: backup.view.id,
      finishedAt: backup.view.finishedAt,
      sizeBytes: backup.view.sizeBytes,
      verification: backup.view.verification.state,
    },
    reaches: { at: iso(reach.atMs), basis: reach.basis, bound: reach.bound },
    missing: {
      seconds: secondsBetween(reach.atMs, nowMs),
      uncertaintySeconds: facts.clockSkewSeconds,
    },
    archive: {
      lastCopyAt: newestMs === undefined ? null : iso(newestMs),
      listedAt: archive?.observedAt.toISOString() ?? null,
      continuous,
      failing: archiving.failing,
      checkedAt: archiving.atMs === null ? null : iso(archiving.atMs),
    },
    window: windowOf(backups, coverage),
    recorded,
    otherDatabases: await otherDatabases(q, target),
    duration:
      rto.measuredSeconds === null ? null : { seconds: rto.measuredSeconds, drillAt: rto.drillAt },
    notKnown: [
      'changed_rows',
      'changes_outside_exponetdb',
      ...(newestMs === undefined ? ['archive_end_time'] : ['archive_backlog']),
      ...(continuous === false ? ['replay_past_gap'] : continuous === null ? ['archive_gaps'] : []),
      ...(recorded.otherMigrations.unread > 0 ? ['other_ledgers'] : []),
    ],
    calculatedAt: iso(nowMs),
  }
}

/** The migrations and operations ExponetDB recorded on the cluster after a point in time. */
async function recordedAfter(
  q: Queryable,
  target: { readonly targetId: string; readonly clusterId: string },
  after: Date,
): Promise<RestorePreview['recorded']> {
  const { rows: migrations } = await q.query(
    'backups.preview.migrations',
    `SELECT m.migration_id, m.name, e.change, e.at, count(*) OVER () AS total
       FROM migrations.ledger_mirror m
       JOIN registry.targets t ON t.target_id = m.target_id AND t.generation = m.generation
       CROSS JOIN LATERAL (VALUES ('applied', m.applied_at), ('reverted', m.reverted_at)) e (change, at)
      WHERE m.target_id = $1 AND m.origin = 'exponetdb' AND e.at > $2
      ORDER BY e.at DESC, m.migration_id LIMIT ${SHOWN}`,
    [target.targetId, after],
  )
  // Of the other databases only a number: the caller may not be allowed to read those targets.
  const { rows: others } = await q.query(
    'backups.preview.other_migrations',
    `SELECT count(*) AS total
       FROM migrations.ledger_mirror m
       JOIN registry.targets t ON t.target_id = m.target_id AND t.generation = m.generation
       JOIN registry.placements p ON p.target_id = t.target_id AND p.valid_to IS NULL
       JOIN registry.databases d ON d.database_id = p.database_id
       CROSS JOIN LATERAL (VALUES (m.applied_at), (m.reverted_at)) e (at)
      WHERE d.cluster_id = $1 AND m.target_id <> $2 AND m.origin = 'exponetdb' AND e.at > $3`,
    [target.clusterId, target.targetId, after],
  )
  const { rows: ledger } = await q.query(
    'backups.preview.ledger',
    'SELECT observed_at FROM migrations.ledger_state WHERE target_id = $1',
    [target.targetId],
  )
  const { rows: unread } = await q.query(
    'backups.preview.unread_ledgers',
    `SELECT count(*) AS total FROM registry.databases d
      WHERE d.cluster_id = $1 AND d.state = 'registered'
        AND NOT EXISTS (SELECT FROM registry.placements p
                         WHERE p.database_id = d.database_id AND p.valid_to IS NULL
                           AND (p.target_id = $2 OR EXISTS (SELECT FROM migrations.ledger_state l
                                                             WHERE l.target_id = p.target_id)))`,
    [target.clusterId, target.targetId],
  )
  // `updated_at` also moves with a later verification, so the end of the run comes from the events.
  // A plan body is parsed only when its text names the cluster; an escaped NUL (valid JSON jsonb
  // refuses) is replaced first, so no stored body can make the read fail.
  const { rows: changes } = await q.query(
    'backups.preview.changes',
    `SELECT o.operation_id, o.kind, r.at, count(*) OVER () AS total,
            CASE WHEN o.state = 'running' THEN 'running' ELSE o.apply_outcome END AS outcome
       FROM operations.operations o JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
       CROSS JOIN LATERAL (
         SELECT coalesce(max(e.at), o.updated_at) AS at FROM operations.operation_events e
          WHERE e.operation_id = o.operation_id AND e.kind = 'transition' AND e.from_state = 'running') r
      WHERE o.kind = ANY($2::text[]) AND o.updated_at > $3 AND r.at > $3
        AND (o.state = 'running' OR o.apply_outcome IN ('applied', 'partially_applied', 'unknown'))
        AND CASE WHEN strpos(b.body, $1) > 0
                 THEN replace(b.body, '\\u0000', '\\ufffd')::jsonb -> 'subject' ->> 'clusterId'
            END = $1
      ORDER BY r.at DESC, o.operation_id LIMIT ${SHOWN}`,
    [target.clusterId, RECORDED_KINDS, after],
  )
  type Recorded = RestorePreview['recorded']
  return {
    since: after.toISOString(),
    migrations: {
      items: migrations.map((row) => ({
        migrationId: row.text(
          'migration_id',
        ) as Recorded['migrations']['items'][number]['migrationId'],
        name: row.text('name'),
        change: row.text('change') as 'applied' | 'reverted',
        at: row.date('at').toISOString(),
      })),
      total: migrations[0]?.int('total') ?? 0,
      observedAt: ledger[0]?.date('observed_at').toISOString() ?? null,
    },
    otherMigrations: {
      total: others[0]?.int('total') ?? 0,
      unread: unread[0]?.int('total') ?? 0,
    },
    changes: {
      items: changes.map((row) => ({
        kind: row.text('kind'),
        operationId: row.text(
          'operation_id',
        ) as Recorded['changes']['items'][number]['operationId'],
        outcome: row.text('outcome'),
        at: row.date('at').toISOString(),
      })),
      total: changes[0]?.int('total') ?? 0,
    },
  }
}

async function otherDatabases(
  q: Queryable,
  target: { readonly targetId: string; readonly clusterId: string },
): Promise<number> {
  const { rows } = await q.query(
    'backups.preview.other_databases',
    `SELECT count(*) AS total FROM registry.databases d
      WHERE d.cluster_id = $1 AND d.state = 'registered'
        AND NOT EXISTS (SELECT FROM registry.placements p
                         WHERE p.database_id = d.database_id AND p.target_id = $2 AND p.valid_to IS NULL)`,
    [target.clusterId, target.targetId],
  )
  return rows[0]?.int('total') ?? 0
}
