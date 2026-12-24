import type { Tx } from '@exponetdb/control-store'
import { newId } from '@exponetdb/kernel'
import type { BackupExecution } from './activation.ts'
import { DRILL_COUNTED } from './census.ts'
import { FOUND_BEFORE, UNREAD, unread } from './checks.ts'

/**
 * The drill findings of [restore.md §6](../../../exponetdb-docs/09-backups-and-restore/restore.md#6-drills),
 * computed from the Control Store alone (a worker task; no node is asked):
 *
 * - `backup_drill_never_run`: a cluster with a live repository and a policy, and no drill ever passed;
 * - `backup_drill_overdue`: the last passed drill is older than the policy's cadence (warning),
 *   or older than twice the cadence (critical);
 * - `backup_drill_failed`: the newest drill run by ExponetDB failed, and no later one passed (critical);
 * - `restore_scratch_left`: a drill's restore older than 24 hours is not discarded (warning);
 * - `backup_check_overdue`: a backup is older than a day, no check has read it or a newer one,
 *   although checks run by themselves (info; warning once that has lasted two days, critical after a
 *   week). The time counts from when it was first seen, so nothing is overdue on the first day;
 * - `backup_check_failed`: a check found a problem in the newest backup of a repository that was read
 *   (critical; a warning for a day while only one check said so and checks run by themselves).
 *
 * An offline drill (C-35) is an attestation and never counts as a passed
 * drill here. A finding whose condition no longer holds is resolved.
 */

export const SCRATCH_LEFT_AFTER_MS = 24 * 3_600_000
/** A backup this old has had a night to be checked. */
export const CHECK_EXPECTED_AFTER_MS = 24 * 3_600_000
/** Two nights: one a check can miss without anything being wrong. */
export const CHECK_OVERDUE_AFTER_MS = 48 * 3_600_000

export interface DrillFindingsOutcome {
  readonly clusters: number
  readonly opened: number
  readonly resolved: number
}

interface ClusterFacts {
  readonly clusterId: string
  readonly cadenceDays: number | null
  readonly lastPassedAt: Date | null
  readonly lastFailedAfterPass: boolean
  readonly scratchLeft: number
  /** The oldest listed backup that no check has read, newer than every one that passed. */
  readonly uncheckedSince: Date | null
  /** Since when the finding about that is open. */
  readonly overdueSeenAt: Date | null
  /** Repositories where a check found a problem in the newest backup that was read. */
  readonly checksFailed: number
  /** Those of them where more than one check found one, with none passed since. */
  readonly checksFailedAgain: number
  /** Since when the finding about that is open. */
  readonly failedSeenAt: Date | null
}

const CODES = [
  'backup_drill_never_run',
  'backup_drill_overdue',
  'backup_drill_failed',
  'restore_scratch_left',
  'backup_check_overdue',
  'backup_check_failed',
] as const
type Code = (typeof CODES)[number]

interface Wanted {
  readonly code: Code
  readonly severity: 'info' | 'warning' | 'critical'
  readonly summary: string
  readonly details: Record<string, string | number | null>
}

export function drillFindings(
  f: ClusterFacts,
  nowMs: number,
  /** Whether new backups are checked without anyone asking here. */
  checksScheduled = false,
): Wanted[] {
  const out: Wanted[] = []
  if (checksScheduled && f.uncheckedSince !== null) {
    if (nowMs - f.uncheckedSince.getTime() > CHECK_EXPECTED_AFTER_MS) {
      const openMs = f.overdueSeenAt === null ? 0 : nowMs - f.overdueSeenAt.getTime()
      out.push({
        code: 'backup_check_overdue',
        severity:
          openMs > 7 * 86_400_000
            ? 'critical'
            : openMs > CHECK_OVERDUE_AFTER_MS
              ? 'warning'
              : 'info',
        summary:
          openMs > CHECK_OVERDUE_AFTER_MS
            ? 'No check has read the newest backups, although ExponetDB tries every night. Check one by hand: the answer says what stands in the way, for example an agent that does not answer or is too old.'
            : 'The newest backups wait for the check of their files. ExponetDB checks them at night by itself.',
        details: { uncheckedSince: f.uncheckedSince.toISOString() },
      })
    }
  }
  if (f.checksFailed > 0) {
    // One check alone can fail on storage that did not answer; within a day another one tells.
    const once =
      checksScheduled &&
      f.checksFailedAgain === 0 &&
      (f.failedSeenAt === null || nowMs - f.failedSeenAt.getTime() < 24 * 3_600_000)
    out.push({
      code: 'backup_check_failed',
      severity: once ? 'warning' : 'critical',
      summary: once
        ? 'A check found a problem in the newest backup it read, or in the WAL archive after it. ExponetDB checks again at night by itself.'
        : 'A check found a problem in the newest backup it read, or in the WAL archive after it. See the check for what to do, and make a new backup.',
      details: { repositories: f.checksFailed },
    })
  }
  if (f.cadenceDays !== null) {
    if (f.lastPassedAt === null) {
      out.push({
        code: 'backup_drill_never_run',
        severity: 'warning',
        summary:
          'No restore drill of this cluster ever passed with its data counted; its backups are not proven restorable.',
        details: { cadenceDays: f.cadenceDays },
      })
    } else {
      const ageMs = nowMs - f.lastPassedAt.getTime()
      const cadenceMs = f.cadenceDays * 86_400_000
      if (ageMs > cadenceMs) {
        out.push({
          code: 'backup_drill_overdue',
          severity: ageMs > 2 * cadenceMs ? 'critical' : 'warning',
          summary: `The last passed restore drill is older than the policy's cadence of ${f.cadenceDays} days.`,
          details: { cadenceDays: f.cadenceDays, lastPassedAt: f.lastPassedAt.toISOString() },
        })
      }
    }
  }
  if (f.lastFailedAfterPass) {
    out.push({
      code: 'backup_drill_failed',
      severity: 'critical',
      summary: 'The newest restore drill failed and no later drill passed.',
      details: {},
    })
  }
  if (f.scratchLeft > 0) {
    out.push({
      code: 'restore_scratch_left',
      severity: 'warning',
      summary: `${f.scratchLeft} restore scratch directories older than 24 hours are not discarded.`,
      details: { restores: f.scratchLeft },
    })
  }
  return out
}

/** SQL: a backup `b` in a repository `r` that the engine lists and ExponetDB reads. */
const LISTED = `b.state = 'succeeded' AND b.divergence = 'none' AND b.finished_at IS NOT NULL
                AND r.state <> 'retired' AND r.ownership <> 'external'`

/** One pass over every cluster with a live repository, in the caller's (worker) transaction. */
export async function maintainDrillFindings(
  tx: Tx,
  nowMs: number,
  execution: BackupExecution = 'disabled',
): Promise<DrillFindingsOutcome> {
  const { rows } = await tx.query(
    'backups.findings.drill_facts',
    `SELECT c.cluster_id,
            coalesce(ct.derived_tier, c.declared_tier) = 'nonprod'
              AND c.declared_tier IS DISTINCT FROM 'prod' AS nonprod,
            (SELECT (p.body ->> 'drillCadenceDays')::int FROM backups.policies p
              WHERE p.cluster_id = c.cluster_id AND p.state = 'active') AS cadence_days,
            (SELECT max(d.finished_at) FROM backups.drills d
              WHERE d.cluster_id = c.cluster_id AND d.mode = 'control_plane' AND d.outcome = 'passed'
                AND ${DRILL_COUNTED}) AS last_passed_at,
            (SELECT d.outcome FROM backups.drills d
              WHERE d.cluster_id = c.cluster_id AND d.mode = 'control_plane' AND d.outcome <> 'pending'
              ORDER BY d.finished_at DESC NULLS LAST, d.created_at DESC LIMIT 1) AS newest_outcome,
            (SELECT count(*)::int FROM backups.restores x
              WHERE x.cluster_id = c.cluster_id AND x.purpose = 'drill'
                AND x.state NOT IN ('discarded', 'promoted')
                AND x.created_at < $1::timestamptz) AS scratch_left,
            (SELECT min(b.finished_at) FROM backups.catalog b JOIN backups.repositories r USING (repository_id)
              -- Those the engine expired count for the time: where only one backup is kept, none ever gets old.
              WHERE r.cluster_id = c.cluster_id AND b.state = 'succeeded' AND b.finished_at IS NOT NULL
                AND r.state <> 'retired' AND r.ownership <> 'external' AND ${UNREAD}
                AND EXISTS (SELECT 1 FROM backups.catalog l
                             WHERE l.repository_id = b.repository_id AND l.state = 'succeeded'
                               AND l.divergence = 'none' AND l.finished_at >= b.finished_at)
                AND NOT EXISTS (SELECT 1 FROM backups.catalog p
                                 WHERE p.repository_id = b.repository_id AND NOT ${unread('p')}
                                   AND p.finished_at >= b.finished_at)) AS unchecked_since,
            (SELECT f.first_seen_at FROM observation.subject_findings f
              WHERE f.cluster_id = c.cluster_id AND f.kind = 'backup' AND f.state = 'open'
                AND f.dedup_key = 'backup_check_overdue') AS overdue_seen_at,
            (SELECT f.first_seen_at FROM observation.subject_findings f
              WHERE f.cluster_id = c.cluster_id AND f.kind = 'backup' AND f.state = 'open'
                AND f.dedup_key = 'backup_check_failed') AS failed_seen_at,
            c.state = 'active' AS active, read.failed AS checks_failed, read.failed_again AS checks_failed_again
       FROM registry.clusters c
       CROSS JOIN LATERAL (
            SELECT count(*) FILTER (WHERE b.verification_state = 'failed')::int AS failed,
                   count(*) FILTER (WHERE b.verification_state = 'failed' AND ${FOUND_BEFORE})::int AS failed_again
              FROM (SELECT DISTINCT ON (b.repository_id) b.* FROM backups.catalog b
                      JOIN backups.repositories r USING (repository_id)
                     WHERE r.cluster_id = c.cluster_id AND ${LISTED} AND NOT ${UNREAD}
                     ORDER BY b.repository_id, b.finished_at DESC) b) read
       LEFT JOIN registry.cluster_tiers ct ON ct.cluster_id = c.cluster_id
      WHERE c.state <> 'retired'
        AND EXISTS (SELECT FROM backups.repositories r WHERE r.cluster_id = c.cluster_id AND r.state <> 'retired')
      ORDER BY c.cluster_id
      LIMIT 1000`,
    [new Date(nowMs - SCRATCH_LEFT_AFTER_MS).toISOString()],
  )
  let opened = 0
  let resolved = 0
  for (const row of rows) {
    const clusterId = row.text('cluster_id')
    const wanted = drillFindings(
      {
        clusterId,
        cadenceDays: row.intOrNull('cadence_days'),
        lastPassedAt: row.dateOrNull('last_passed_at'),
        lastFailedAfterPass: row.textOrNull('newest_outcome') === 'failed',
        scratchLeft: row.int('scratch_left'),
        uncheckedSince: row.dateOrNull('unchecked_since'),
        overdueSeenAt: row.dateOrNull('overdue_seen_at'),
        checksFailed: row.int('checks_failed'),
        checksFailedAgain: row.int('checks_failed_again'),
        failedSeenAt: row.dateOrNull('failed_seen_at'),
      },
      nowMs,
      row.bool('active') &&
        (execution === 'all' || (execution === 'nonprod' && row.json('nonprod') === true)),
    )
    for (const w of wanted) {
      // An unchanged finding seen again is not written: every five minutes would rewrite each open
      // drill finding 288 times a day (VC-038; the same rule as drift findings, VC-041).
      const { rows: seen } = await tx.query(
        'backups.findings.drill_seen',
        `SELECT (severity, summary, details) IS NOT DISTINCT FROM ($3::text, $4::text, $5::jsonb)
                AND last_seen_at >= now() - interval '1 day' AS unchanged
           FROM observation.subject_findings
          WHERE cluster_id = $1 AND kind = 'backup' AND dedup_key = $2 AND state = 'open'`,
        [clusterId, w.code, w.severity, w.summary, JSON.stringify(w.details)],
      )
      if (seen[0]?.bool('unchanged') === true) continue
      const { rows: inserted } = await tx.query(
        'backups.findings.drill_open',
        `INSERT INTO observation.subject_findings
           (finding_id, cluster_id, kind, code, severity, dedup_key, summary, details, state,
            occurrences, first_seen_at, last_seen_at)
         VALUES ($1, $2, 'backup', $3, $4, $3, $5, $6, 'open', 1, now(), now())
         ON CONFLICT (cluster_id, kind, dedup_key) WHERE state = 'open' AND cluster_id IS NOT NULL
         DO UPDATE SET occurrences = observation.subject_findings.occurrences + 1, severity = EXCLUDED.severity,
                       summary = EXCLUDED.summary, details = EXCLUDED.details, last_seen_at = now()
         RETURNING (xmax = 0) AS fresh`,
        [newId('fnd', nowMs), clusterId, w.code, w.severity, w.summary, JSON.stringify(w.details)],
      )
      if (inserted[0]?.bool('fresh') === true) opened++
    }
    const keep = wanted.map((w) => w.code)
    const { rows: cleared } = await tx.query(
      'backups.findings.drill_resolve',
      `UPDATE observation.subject_findings SET state = 'resolved', resolution = 'cleared', resolved_at = now()
        WHERE cluster_id = $1 AND kind = 'backup' AND state = 'open'
          AND code = ANY($2::text[]) AND NOT (code = ANY($3::text[]))
       RETURNING finding_id`,
      [clusterId, [...CODES], keep],
    )
    resolved += cleared.length
  }
  return { clusters: rows.length, opened, resolved }
}
