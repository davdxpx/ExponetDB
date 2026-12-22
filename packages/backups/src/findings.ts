import type { Tx } from '@exponetdb/control-store'
import { newId } from '@exponetdb/kernel'
import { DRILL_COUNTED } from './census.ts'

/**
 * The drill findings of [restore.md §6](../../../exponetdb-docs/09-backups-and-restore/restore.md#6-drills),
 * computed from the Control Store alone (a worker task; no node is asked):
 *
 * - `backup_drill_never_run`: a cluster with a live repository and an expected cadence, and no drill ever passed;
 * - `backup_drill_overdue`: the last passed drill is older than the expected cadence (warning),
 *   or older than twice the cadence (critical). The cadence is the policy's, and where the weekly
 *   drill runs by itself one night more, at most `SCHEDULED_DRILL_WITHIN_DAYS`, with or without a policy;
 * - `backup_drill_failed`: the newest finished drill of a live repository failed, and no later one
 *   of the same repository passed (critical);
 * - `restore_scratch_left`: a drill's restore older than 24 hours is not discarded (warning).
 *
 * An offline drill (C-35) is an attestation and never counts as a passed
 * drill here. A finding whose condition no longer holds is resolved.
 */

export const SCRATCH_LEFT_AFTER_MS = 24 * 3_600_000

/** A week and two more nights for another attempt: then the drill that runs by itself has not run. */
export const SCHEDULED_DRILL_WITHIN_DAYS = 9

/** The days within which a counted drill is expected to pass, or `null` when nobody expects one. */
export function expectedCadence(policyDays: number | null, scheduled: boolean): number | null {
  if (!scheduled) return policyDays
  // The schedule starts at night only: a drill due on its last day ends hours after it.
  return Math.min((policyDays ?? SCHEDULED_DRILL_WITHIN_DAYS) + 1, SCHEDULED_DRILL_WITHIN_DAYS)
}

export interface DrillFindingsOutcome {
  readonly clusters: number
  readonly opened: number
  readonly resolved: number
}

interface ClusterFacts {
  readonly clusterId: string
  readonly cadenceDays: number | null
  readonly lastPassedAt: Date | null
  /** Of the repositories that can be drilled, those without a pass in `cadenceDays` for each of them. */
  readonly repositories: { readonly all: number; readonly unproven: number }
  /** Live repositories whose newest finished drill failed. */
  readonly failedRepositories: number
  readonly scratchLeft: number
}

const CODES = [
  'backup_drill_never_run',
  'backup_drill_overdue',
  'backup_drill_failed',
  'restore_scratch_left',
] as const
type Code = (typeof CODES)[number]

interface Wanted {
  readonly code: Code
  readonly severity: 'warning' | 'critical'
  readonly summary: string
  readonly details: Record<string, string | number | null>
}

/** Repositories take turns; two more days let a repeated or a person's drill move a turn. */
const turnDays = (cadenceDays: number, repositories: number) => cadenceDays * repositories + 2

export function drillFindings(f: ClusterFacts, nowMs: number): Wanted[] {
  const out: Wanted[] = []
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
          summary: `The last passed restore drill is older than ${f.cadenceDays} days, within which one is expected.`,
          details: { cadenceDays: f.cadenceDays, lastPassedAt: f.lastPassedAt.toISOString() },
        })
      } else if (f.repositories.unproven > 0) {
        // They take turns: a repository that is never drilled must not hide behind the others.
        const days = turnDays(f.cadenceDays, f.repositories.all)
        out.push({
          code: 'backup_drill_overdue',
          severity: 'warning',
          summary: `${f.repositories.unproven} of ${f.repositories.all} backup repositories had no passed restore drill in the last ${days} days.`,
          details: { cadenceDays: f.cadenceDays, unprovenRepositories: f.repositories.unproven },
        })
      }
    }
  }
  if (f.failedRepositories > 0) {
    out.push({
      code: 'backup_drill_failed',
      severity: 'critical',
      summary: `The newest restore drill of ${f.failedRepositories} of the cluster's backup repositories failed, and no later drill of the same repository passed.`,
      details: { failedRepositories: f.failedRepositories },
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

/** One pass over every cluster with a live repository, in the caller's (worker) transaction. */
export async function maintainDrillFindings(
  tx: Tx,
  nowMs: number,
  /** Whether the weekly drill runs by itself here (restores are activated). */
  scheduled = false,
): Promise<DrillFindingsOutcome> {
  const { rows } = await tx.query(
    'backups.findings.drill_facts',
    `SELECT c.cluster_id,
            (SELECT (p.body ->> 'drillCadenceDays')::int FROM backups.policies p
              WHERE p.cluster_id = c.cluster_id AND p.state = 'active') AS cadence_days,
            -- What the schedule can drill, with each one's last counted pass in epoch milliseconds. One
            -- without a pass counts from its adoption, or from the cluster's first pass: then its turn began.
            (SELECT coalesce(jsonb_agg(extract(epoch FROM coalesce(
                      (SELECT max(d.finished_at) FROM backups.drills d WHERE d.repository_id = r.repository_id
                          AND d.mode = 'control_plane' AND d.outcome = 'passed' AND ${DRILL_COUNTED}),
                      greatest(r.created_at, (SELECT min(d.finished_at) FROM backups.drills d WHERE d.cluster_id = r.cluster_id
                          AND d.mode = 'control_plane' AND d.outcome = 'passed' AND ${DRILL_COUNTED}))))::float8 * 1000), '[]')
               FROM backups.repositories r WHERE r.cluster_id = c.cluster_id
                AND r.state <> 'retired' AND r.engine = 'pgbackrest') AS passes,
            (SELECT max(d.finished_at) FROM backups.drills d
              WHERE d.cluster_id = c.cluster_id AND d.mode = 'control_plane' AND d.outcome = 'passed'
                AND ${DRILL_COUNTED}) AS last_passed_at,
            -- Judged for each repository: the pass of another one, or a drill that was stopped before
            -- it said anything, proves nothing about the one that failed.
            (SELECT count(*)::int FROM backups.repositories r
              WHERE r.cluster_id = c.cluster_id AND r.state <> 'retired'
                AND 'failed' = (SELECT d.outcome FROM backups.drills d
                      WHERE d.repository_id = r.repository_id AND d.mode = 'control_plane' AND d.outcome IN ('passed', 'failed')
                      ORDER BY d.finished_at DESC NULLS LAST, d.created_at DESC LIMIT 1)) AS failed_repositories,
            (SELECT count(*)::int FROM backups.restores x
              LEFT JOIN operations.operations o USING (operation_id)
              WHERE x.cluster_id = c.cluster_id AND x.purpose = 'drill'
                AND x.state NOT IN ('discarded', 'promoted')
                -- A start the node refused wrote nothing.
                AND o.apply_outcome IS DISTINCT FROM 'not_applied'
                -- Whoever retires the server says that it is gone, and its disk with it.
                AND NOT EXISTS (SELECT 1 FROM nodes.nodes n JOIN registry.servers s ON s.server_id = n.server_id
                                 WHERE n.node_id = x.node_id AND s.state = 'retired')
                AND x.created_at < $1::timestamptz) AS scratch_left
       FROM registry.clusters c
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
    const passes = (row.json('passes') as number[] | null) ?? []
    // Only what the schedule can drill is expected to be drilled by it.
    const bySchedule = scheduled && passes.length > 0
    const cadenceDays = expectedCadence(row.intOrNull('cadence_days'), bySchedule)
    const since = nowMs - turnDays(cadenceDays ?? 0, passes.length) * 86_400_000
    const wanted = drillFindings(
      {
        clusterId,
        cadenceDays,
        repositories: {
          all: passes.length,
          unproven: bySchedule ? passes.filter((at) => at < since).length : 0,
        },
        lastPassedAt: row.dateOrNull('last_passed_at'),
        failedRepositories: row.int('failed_repositories'),
        scratchLeft: row.int('scratch_left'),
      },
      nowMs,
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
