import type { CatalogReadReason } from '@exponetdb/contracts'
import type { Queryable, Tx } from '@exponetdb/control-store'
import { type JsonObject, newId } from '@exponetdb/kernel'
import { ARCHIVE_STATUS, newestChecks } from './records.ts'
import { databaseIdOf } from './timelines.ts'

/**
 * Reconciliation of the catalog mirror with the engine's own catalog
 * ([architecture.md §3](../../../exponetdb-docs/09-backups-and-restore/architecture.md#3-catalog), C-32).
 * The input is what node-signed `backup.list` results the worker already
 * judged (signature and schema) hold (`listing.ts`). The engine is the truth: entries it lists
 * are inserted or refreshed; entries it no longer lists are marked
 * `missing_in_engine` (finding `backup_catalog_divergence`), never deleted
 * and never counted as protection. A stanza that names another
 * `system_identifier` than the cluster's pinned one is not ingested at all
 * (finding `backup_identity_mismatch`, critical): a mirror of another
 * cluster's backups would make a restore plan pick the wrong source.
 */

/** pgBackRest releases before this one may hold weak encryption subkeys (2026-10-04 advisory, ADR-0036 §5). */
export const PGBACKREST_FLOOR = '2.59.3'

/** How far an observed time may lie in the future (clock skew) before it is not believed. */
const FUTURE_TOLERANCE_MS = 5 * 60_000

export interface ListedBackup {
  readonly label: string
  readonly kind: 'full' | 'differential' | 'incremental' | 'logical'
  readonly startedAt: string
  readonly finishedAt: string | null
  readonly lsnStart: string | null
  readonly lsnStop: string | null
  readonly walStart: string | null
  readonly sizeBytes: number | null
  readonly repositorySizeBytes: number | null
  readonly postgresMajor: number | null
  readonly error: boolean
}

export interface ListResult {
  readonly engineVersion: string | null
  readonly stanza: {
    readonly status: 'ok' | 'missing' | 'error'
    readonly message: string
    readonly systemIdentifier: string | null
    readonly cipher: 'aes-256-cbc' | 'none' | 'unknown'
  } | null
  readonly backups: readonly ListedBackup[]
  readonly archive: readonly {
    readonly id: string
    readonly min: string | null
    readonly max: string | null
    /** `backup.list@1`, VC-005: absent when the node could not list the archive. */
    readonly gapEnds?: readonly string[]
    /** `backup.list@2`: every gap with the segments around it; absent like `gapEnds`. */
    readonly gaps?: readonly { readonly from: string; readonly to: string }[]
  }[]
  /** Something is missing from the list: nothing is marked as gone, and the list counts as stale. */
  readonly truncated: boolean
  /** What is missing from it, when `truncated`. */
  readonly incomplete?: CatalogReadReason
}

export interface ArchiveObservation {
  readonly lastArchivedWal: string | null
  readonly lastArchivedAt: string | null
}

export interface ReconcileInput {
  readonly repositoryId: string
  readonly clusterId: string
  readonly engine: 'pgbackrest' | 'pg_dump' | 'restic'
  readonly clusterSystemIdentifier: string
  readonly jobId: string | null
  readonly result: ListResult
  /** The node did not read the list: why, in the operation's words (`result` is then empty). */
  readonly failure?: { readonly errorCode: string; readonly reason: string }
  readonly archive: ArchiveObservation | null
  readonly nowMs: number
}

export interface ReconcileOutcome {
  readonly outcome: 'ok' | 'partial' | 'failed'
  readonly errorCode: string | null
  /**
   * Why the repository was not mirrored (VC-061: `repository_missing`, `repository_unreadable`,
   * `identity_mismatch`, or the node's failure), or what is missing from a partial list.
   */
  readonly reason?: string
  readonly entries: number
  readonly inserted: number
  readonly missing: number
}

/** The reasons that say something about the repository itself (VC-061). */
export const REPOSITORY_STATES: ReadonlySet<string> = new Set([
  'repository_missing',
  'repository_unreadable',
])

const SEGMENT = /^[0-9A-F]{24}$/
const LSN = /^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => Number.parseInt(x, 10))
  const pb = b.split('.').map((x) => Number.parseInt(x, 10))
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (Number.isNaN(d)) return Number.NaN
    if (d !== 0) return d
  }
  return 0
}

/**
 * The engine advisory of an observed repository. Upgrading the binary does
 * not replace a weak subkey of a stanza created before 2.59.3: an encrypted
 * pgBackRest stanza stays `subkey_check_missing` until a person's check of it is
 * recorded (`backup.repository.record_check`).
 */
export function engineAdvisory(
  engine: string,
  version: string | null,
  cipher: string | null,
): 'none' | 'below_floor' | 'subkey_check_missing' | 'unknown' {
  if (engine !== 'pgbackrest') return version === null ? 'unknown' : 'none'
  if (version === null || !/^[0-9]+\.[0-9]+(\.[0-9]+)?$/.test(version)) return 'unknown'
  const c = compareVersions(version, PGBACKREST_FLOOR)
  if (Number.isNaN(c)) return 'unknown'
  if (c < 0) return 'below_floor'
  if (cipher === 'aes-256-cbc' || cipher === 'unknown' || cipher === null)
    return 'subkey_check_missing'
  return 'none'
}

/** The timeline of a WAL segment name (its first eight hex digits). */
export function segmentTimeline(segment: string | null): number | null {
  if (segment === null || !SEGMENT.test(segment)) return null
  const t = Number.parseInt(segment.slice(0, 8), 16)
  return t >= 1 ? t : null
}

async function finding(
  tx: Tx,
  clusterId: string,
  code: string,
  severity: 'info' | 'warning' | 'critical',
  key: string,
  summary: string,
  details: JsonObject,
  nowMs: number,
): Promise<void> {
  await tx.query(
    'backups.findings.record',
    `INSERT INTO observation.subject_findings
       (finding_id, cluster_id, kind, code, severity, security_relevant, dedup_key, summary, details, state,
        occurrences, first_seen_at, last_seen_at)
     VALUES ($1, $2, 'backup', $3, $4, $5, $6, $7, $8, 'open', 1, now(), now())
     ON CONFLICT (cluster_id, kind, dedup_key) WHERE state = 'open' AND cluster_id IS NOT NULL
     DO UPDATE SET occurrences = observation.subject_findings.occurrences + 1, severity = EXCLUDED.severity,
                   summary = EXCLUDED.summary, details = EXCLUDED.details`,
    [
      newId('fnd', nowMs),
      clusterId,
      code,
      severity,
      code === 'backup_identity_mismatch',
      key,
      summary,
      JSON.stringify(details),
    ],
  )
}

async function resolve(tx: Tx, clusterId: string, code: string, key: string): Promise<void> {
  await tx.query(
    'backups.findings.resolve',
    `UPDATE observation.subject_findings SET state = 'resolved', resolution = 'cleared'
      WHERE cluster_id = $1 AND kind = 'backup' AND code = $2 AND dedup_key = $3 AND state = 'open'`,
    [clusterId, code, key],
  )
}

/** Folds one judged `backup.list` reading into the mirror, in the caller's (worker) transaction. */
export async function reconcileCatalog(tx: Tx, input: ReconcileInput): Promise<ReconcileOutcome> {
  const { repositoryId, clusterId, result, nowMs } = input
  const reconciliationId = newId('smp', nowMs)
  const key = (code: string) => `${code}:${repositoryId}`
  const record = async (outcome: ReconcileOutcome, observed: JsonObject | null) => {
    await tx.query(
      'backups.reconciliations.insert',
      `INSERT INTO backups.reconciliations (reconciliation_id, repository_id, job_id, outcome, error_code, entries, divergent)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        reconciliationId,
        repositoryId,
        input.jobId,
        outcome.outcome,
        outcome.errorCode,
        outcome.entries,
        outcome.missing,
      ],
    )
    const observedAdvisory = engineAdvisory(
      input.engine,
      result.engineVersion,
      result.stanza?.cipher ?? null,
    )
    const subkeys = (await newestChecks(tx, [repositoryId])).find(
      (c) => c.subject === 'encryption_subkeys',
    )
    // An upgrade or a downgrade says nothing about the sub-keys: only that advisory ends with the check.
    const advisory =
      observedAdvisory === 'subkey_check_missing' && subkeys?.outcome === 'passed'
        ? 'none'
        : observedAdvisory
    await tx.query(
      'backups.repositories.observed',
      `UPDATE backups.repositories
          SET observed = coalesce($2::jsonb, observed, '{}'::jsonb) || jsonb_build_object('reason', $7::text, 'reconciliationId', $8::text),
              observed_at = now(), reconciled_at = now(),
              reconciliation_outcome = $3, reconciliation_error = $4,
              observed_engine_version = coalesce($5, observed_engine_version), engine_advisory = $6,
              state = CASE WHEN $3 = 'failed' THEN 'degraded'
                           WHEN $3 = 'ok' THEN 'active' ELSE state END
        WHERE repository_id = $1 AND state <> 'retired'`,
      [
        repositoryId,
        observed === null ? null : JSON.stringify(observed),
        outcome.outcome,
        outcome.errorCode,
        result.engineVersion,
        advisory,
        outcome.reason ?? null,
        reconciliationId,
      ],
    )
    if (advisory === 'none') {
      await resolve(tx, clusterId, 'backup_engine_advisory', key('backup_engine_advisory'))
    } else {
      await finding(
        tx,
        clusterId,
        'backup_engine_advisory',
        'warning',
        key('backup_engine_advisory'),
        advisory === 'below_floor'
          ? `The repository's engine is older than pgBackRest ${PGBACKREST_FLOOR}, which fixes weak encryption subkeys.`
          : advisory === 'subkey_check_missing'
            ? subkeys?.outcome === 'failed'
              ? 'A recorded check found a weak encryption subkey, or could not be made: make a new stanza in a new repository and a full backup into it.'
              : 'The encrypted stanza may predate pgBackRest 2.59.3; its subkey check is not recorded (an upgrade does not replace a weak subkey).'
            : 'The engine version of the repository was not observed.',
        { repositoryId, advisory, engineVersion: result.engineVersion },
        nowMs,
      )
    }
    return outcome
  }

  const failure = input.failure
  if (failure !== undefined && !REPOSITORY_STATES.has(failure.reason)) {
    // The node failed, not the repository: say so, and claim nothing about the repository.
    await finding(
      tx,
      clusterId,
      'backup_repository_unreadable',
      'critical',
      key('backup_repository_unreadable'),
      'The list of the repository was not read, because the node did not answer as asked; whether its backups are in order is unknown until it is read again.',
      { repositoryId, status: 'not_read', reason: failure.reason },
      nowMs,
    )
    return record(
      {
        outcome: 'failed',
        errorCode: failure.errorCode,
        reason: failure.reason,
        entries: 0,
        inserted: 0,
        missing: 0,
      },
      null,
    )
  }
  if (input.engine === 'pgbackrest' || failure !== undefined) {
    const stanza = result.stanza
    if (stanza === null || stanza.status !== 'ok') {
      const reason =
        stanza?.status === 'missing' || failure?.reason === 'repository_missing'
          ? 'repository_missing'
          : 'repository_unreadable'
      await finding(
        tx,
        clusterId,
        'backup_repository_unreadable',
        'critical',
        key('backup_repository_unreadable'),
        'The engine could not read the repository (stanza missing or in error).',
        { repositoryId, status: stanza?.status ?? 'missing', reason },
        nowMs,
      )
      return record(
        {
          outcome: 'failed',
          errorCode: 'BACKUP_REPOSITORY_UNAVAILABLE',
          reason,
          entries: 0,
          inserted: 0,
          missing: 0,
        },
        null,
      )
    }
    if (stanza.systemIdentifier !== input.clusterSystemIdentifier) {
      await finding(
        tx,
        clusterId,
        'backup_identity_mismatch',
        'critical',
        key('backup_identity_mismatch'),
        "The repository's stanza belongs to another PostgreSQL cluster than the registered one; nothing of it is mirrored.",
        { repositoryId },
        nowMs,
      )
      return record(
        {
          outcome: 'failed',
          errorCode: 'RESTORE_TARGET_MISMATCH',
          reason: 'identity_mismatch',
          entries: 0,
          inserted: 0,
          missing: 0,
        },
        null,
      )
    }
  }
  await resolve(tx, clusterId, 'backup_repository_unreadable', key('backup_repository_unreadable'))
  await resolve(tx, clusterId, 'backup_identity_mismatch', key('backup_identity_mismatch'))

  let inserted = 0
  const labels: string[] = []
  for (const b of result.backups) {
    if (!/^[^\p{Cc}]{1,128}$/u.test(b.label)) continue
    labels.push(b.label)
    const timeline = segmentTimeline(b.walStart)
    const { rows } = await tx.query(
      'backups.catalog.upsert',
      `INSERT INTO backups.catalog (backup_id, repository_id, engine_label, kind, state, started_at, finished_at,
         size_bytes, repository_size_bytes, lsn_start, lsn_stop, timeline, pg_major, system_identifier, engine_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (repository_id, engine_label) DO UPDATE
          SET state = EXCLUDED.state, finished_at = EXCLUDED.finished_at, size_bytes = EXCLUDED.size_bytes,
              repository_size_bytes = EXCLUDED.repository_size_bytes, lsn_start = EXCLUDED.lsn_start,
              lsn_stop = EXCLUDED.lsn_stop, timeline = EXCLUDED.timeline, pg_major = EXCLUDED.pg_major,
              system_identifier = EXCLUDED.system_identifier,
              engine_version = coalesce(backups.catalog.engine_version, EXCLUDED.engine_version),
              divergence = 'none', missing_since = NULL, last_seen_at = now()
       RETURNING (xmax = 0) AS inserted`,
      [
        newId('bkp', nowMs),
        repositoryId,
        b.label,
        b.kind,
        b.error ? 'failed' : b.finishedAt === null ? 'running' : 'succeeded',
        b.startedAt,
        b.finishedAt,
        b.sizeBytes,
        b.repositorySizeBytes,
        b.lsnStart !== null && LSN.test(b.lsnStart) ? b.lsnStart : null,
        b.lsnStop !== null && LSN.test(b.lsnStop) ? b.lsnStop : null,
        timeline,
        b.postgresMajor,
        input.engine === 'pgbackrest' ? input.clusterSystemIdentifier : null,
        result.engineVersion,
      ],
    )
    if (rows[0]?.bool('inserted') === true) inserted++
  }
  // The engine is the truth: what it no longer lists is marked, never removed.
  let missing = 0
  if (!result.truncated) {
    const { rows } = await tx.query(
      'backups.catalog.missing',
      `UPDATE backups.catalog SET divergence = 'missing_in_engine', missing_since = coalesce(missing_since, now())
        WHERE repository_id = $1 AND NOT (engine_label = ANY($2::text[]))
       RETURNING backup_id`,
      [repositoryId, labels],
    )
    missing = rows.length
  }
  const { rows: missingRows } = await tx.query(
    'backups.catalog.missing_count',
    `SELECT count(*)::int AS n FROM backups.catalog WHERE repository_id = $1 AND divergence = 'missing_in_engine'`,
    [repositoryId],
  )
  const divergent = missingRows[0]?.int('n') ?? 0
  if (divergent > 0) {
    await finding(
      tx,
      clusterId,
      'backup_catalog_divergence',
      'warning',
      key('backup_catalog_divergence'),
      `${divergent} backups ExponetDB recorded are no longer listed by the engine; they do not count as protection.`,
      { repositoryId, missing: divergent },
      nowMs,
    )
  } else {
    await resolve(tx, clusterId, 'backup_catalog_divergence', key('backup_catalog_divergence'))
  }

  // The archiver writes into the current archive id only: the highest database id (pgBackRest's
  // `<major>-<db id>`, raised by stanza-upgrade). WAL names restart after a major upgrade, so an
  // older id's range can hold the archiver's segment name too (VC-062 review).
  const current = Math.max(...result.archive.map((a) => databaseIdOf(a.id)).filter(Number.isFinite))
  const { rows: passedRows } = await tx.query(
    'backups.catalog.passed',
    `SELECT engine_label FROM backups.catalog
      WHERE repository_id = $1 AND verification_state = 'passed' AND state = 'succeeded' AND divergence = 'none'`,
    [repositoryId],
  )
  const passed = new Set(passedRows.map((row) => row.text('engine_label')))
  const passedStarts = result.backups.flatMap((b) =>
    b.walStart !== null && SEGMENT.test(b.walStart) && passed.has(b.label) ? [b.walStart] : [],
  )
  const { rows: knownRows } = await tx.query(
    'backups.wal_coverage.known',
    `SELECT archive_id, timeline FROM backups.wal_coverage WHERE repository_id = $1`,
    [repositoryId],
  )
  const archivedAt = input.archive?.lastArchivedAt ?? null
  const archivedAtMs = archivedAt === null ? Number.NaN : Date.parse(archivedAt)
  const last = input.archive?.lastArchivedWal ?? null
  for (const a of result.archive) {
    const oldest = a.min !== null && SEGMENT.test(a.min) ? a.min : null
    const newest = a.max !== null && SEGMENT.test(a.max) ? a.max : null
    const lowest = segmentTimeline(oldest) ?? segmentTimeline(newest)
    const highest = segmentTimeline(newest) ?? lowest
    if (lowest === null || highest === null || !/^[0-9]{1,2}-[0-9]{1,5}$/.test(a.id)) continue
    const known = knownRows
      .filter((row) => row.text('archive_id') === a.id)
      .map((row) => row.int('timeline'))
    for (const timeline of new Set([lowest, highest, ...known])) {
      const isNewest = timeline === highest
      // The engine names the oldest and the newest segment of all timelines together, so only the
      // newest timeline has a known end: retention can remove the end of an older one unseen.
      const max = isNewest ? newest : null
      // Nobody reports where a later timeline begins in the archive. The engine finishes a backup
      // only with its own WAL archived, and the node lists every gap after it: so the range counts
      // from the oldest checked backup of the timeline, and nothing before that is claimed.
      const starts = passedStarts
        .filter((w) => segmentTimeline(w) === timeline && newest !== null && w <= newest)
        .sort()
      const min = timeline === lowest ? oldest : isNewest ? (starts[0] ?? null) : null
      // The archive reaches the archiver's time only when this repository holds the archiver's last
      // archived segment: a later one says nothing about when this repository got its newest
      // segment (a lagging copy, or archive-push moved to another repository: review findings
      // C-3/A-3). VC-062: one inside the repository, below its newest (an observation older than
      // the listing), is a lower bound, not a reason to show no window. A time later than now (plus
      // the tolerated skew) is not believed.
      const maxArchivedAt =
        databaseIdOf(a.id) === current &&
        max !== null &&
        min !== null &&
        last !== null &&
        SEGMENT.test(last) &&
        segmentTimeline(last) === timeline &&
        last >= min &&
        last <= max &&
        Number.isFinite(archivedAtMs) &&
        archivedAtMs <= nowMs + FUTURE_TOLERANCE_MS
          ? archivedAt
          : null
      // VC-005: where the archive resumes after missing segments, as the node listed it: every gap of
      // backup.list@2, or the newest 64 gap ends of backup.list@1 (the holes newer backups depend
      // on). A listing the node could not make keeps the holes known before and adds an `unlisted`
      // end at the newest segment: nothing before it is proven continuous, also on a first listing
      // (VC-005 review).
      const ofTimeline = (end: string) => SEGMENT.test(end) && segmentTimeline(end) === timeline
      const found = !isNewest
        ? []
        : // A start on another timeline is left out, never the gap.
          (a.gaps
            ?.filter((g) => ofTimeline(g.to))
            .map((g) => (ofTimeline(g.from) ? g : { to: g.to })) ??
          a.gapEnds
            ?.filter(ofTimeline)
            .slice(-64)
            .map((to) => ({ to })))
      const gaps = found === undefined ? null : JSON.stringify(found)
      const unlisted = JSON.stringify(max === null ? [] : [{ to: max, unlisted: true }])
      await tx.query(
        'backups.wal_coverage.upsert',
        `INSERT INTO backups.wal_coverage (repository_id, archive_id, timeline, min_segment, max_segment, max_archived_at, gaps, observed_at)
         VALUES ($1, $2, $3, $4, $5, $6, coalesce($7::jsonb, $8::jsonb), now())
         ON CONFLICT (repository_id, archive_id, timeline) DO UPDATE
            SET min_segment = EXCLUDED.min_segment, max_segment = EXCLUDED.max_segment,
                max_archived_at = EXCLUDED.max_archived_at,
                gaps = CASE WHEN $7::jsonb IS NULL
                            THEN coalesce((SELECT jsonb_agg(g) FROM jsonb_array_elements(backups.wal_coverage.gaps) g
                                            WHERE NOT g ? 'unlisted'), '[]'::jsonb) || $8::jsonb
                            ELSE EXCLUDED.gaps END,
                observed_at = now()`,
        [repositoryId, a.id, timeline, min, max, maxArchivedAt, gaps, unlisted],
      )
    }
  }

  const observed: JsonObject = {
    stanza:
      result.stanza === null
        ? null
        : { status: result.stanza.status, cipher: result.stanza.cipher },
    // The newest 500 (the column holds 64 KiB): the oldest of a longer list are offered for no
    // point in time, never the newest. Engines list the oldest first.
    backups: [...result.backups]
      .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
      .slice(-500)
      .map((b) => ({ label: b.label, walStart: b.walStart })),
    truncated: result.truncated,
  }
  return record(
    {
      outcome: result.truncated ? 'partial' : 'ok',
      errorCode: null,
      ...(result.truncated ? { reason: result.incomplete ?? 'entries_not_understood' } : {}),
      entries: result.backups.length,
      inserted,
      missing,
    },
    observed,
  )
}

/** The latest WAL archive observation of a cluster's node, for the coverage times. */
export async function latestArchive(
  q: Queryable,
  clusterId: string,
): Promise<ArchiveObservation | null> {
  const { rows } = await q.query(
    'backups.reconcile.archive',
    `SELECT o.result FROM nodes.observations o
      WHERE o.cluster_id = $1 AND o.capability = ANY($2::text[])
      ORDER BY o.observed_at DESC LIMIT 1`,
    [clusterId, ARCHIVE_STATUS],
  )
  const result = rows[0]?.json('result') as Record<string, unknown> | undefined
  if (result === undefined || result === null) return null
  return {
    lastArchivedWal:
      typeof result['lastArchivedWal'] === 'string' ? result['lastArchivedWal'] : null,
    lastArchivedAt: typeof result['lastArchivedAt'] === 'string' ? result['lastArchivedAt'] : null,
  }
}
