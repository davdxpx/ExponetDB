import type { BackupCheck } from '@exponetdb/contracts'
import {
  EXDB_LOCK_NAMESPACE,
  lockKey2,
  type Queryable,
  type Row,
  type Tx,
} from '@exponetdb/control-store'
import { newUlid } from '@exponetdb/kernel'

/**
 * The checks of backups (`backup.verify`) as their operations tell them. The catalog holds what the
 * last finished check found; a check that waits, runs or ended without an answer is known only here.
 */
const BACKUP_OF = `(replace(b.body, '\\u0000', '\\ufffd')::jsonb #>> '{content,backupId}')`

/** How long an ended check is told beside its backup; what it found stays in the catalog. */
const TOLD_MS = 30 * 86_400_000

/** The lower bound of the ids made at a time. */
const NO_RANDOM = (size: number) => new Uint8Array(size)

/** One branch per partial index (`operations_claimable`, `operations_waiting`): no scan of the table. */
const OPEN_CHECKS = `SELECT operation_id, state, created_at, updated_at, plan_id FROM operations.operations
                WHERE kind = 'backup.verify' AND state IN ('queued', 'running', 'verifying', 'needs_reconciliation')
               UNION ALL
               SELECT operation_id, state, created_at, updated_at, plan_id FROM operations.operations
                WHERE kind = 'backup.verify' AND state IN ('needs_attention', 'awaiting_approval')`

/**
 * SQL: nobody knows yet whether the files of catalog row `b` are whole. The catalog also says
 * `failed` when a check ended without having read the backup, which proves nothing about it.
 */
export const UNREAD = unread('b')

/** The same for another alias of `backups.catalog`. */
export function unread(b: string): string {
  return `(${b}.verification_state = 'pending' OR ${b}.verification_state = 'failed' AND NOT EXISTS (
  SELECT 1 FROM backups.runs v WHERE v.run_id = ${b}.verification_run_id AND (v.outcome ->> 'verifyErrors')::float8 > 0))`
}

/**
 * SQL: another check of the repository of catalog row `b` found a problem too, and none has passed
 * since. One alone can come from a moment in which the storage did not answer: the agent counts an
 * archive it could not list as a problem.
 */
export const FOUND_BEFORE = `EXISTS (
  SELECT 1 FROM backups.runs v
   WHERE v.repository_id = b.repository_id AND v.purpose = 'verify'
     AND v.run_id IS DISTINCT FROM b.verification_run_id AND (v.outcome ->> 'verifyErrors')::float8 > 0
     AND NOT EXISTS (SELECT 1 FROM backups.runs ok
                      WHERE ok.repository_id = v.repository_id AND ok.purpose = 'verify' AND ok.state = 'succeeded'
                        AND (ok.outcome ->> 'verifyErrors')::float8 = 0 AND ok.created_at > v.created_at))`

/** The reasons of a check that read the backup and found a problem; any other proves nothing. */
const FOUND = new Set(['backup_damaged', 'backup_check_failed'])

/** The newest check of each of these backups. */
export async function latestChecks(
  q: Queryable,
  backupIds: readonly string[],
): Promise<ReadonlyMap<string, BackupCheck>> {
  if (backupIds.length === 0) return new Map()
  const { rows } = await q.query(
    'backups.checks.latest',
    `WITH checks AS MATERIALIZED (
       SELECT o.operation_id, o.state, o.created_at, o.updated_at, ${BACKUP_OF} AS backup_id
         FROM (${OPEN_CHECKS}
               UNION ALL
               SELECT operation_id, state, created_at, updated_at, plan_id FROM operations.operations
                WHERE kind = 'backup.verify' AND operation_id > $2
                  AND state IN ('succeeded', 'failed', 'verification_failed', 'canceled')) o
         JOIN operations.plan_bodies b ON b.plan_id = o.plan_id)
     SELECT DISTINCT ON (c.backup_id) c.*, coalesce(r.started_at, r.created_at) AS started_at,
            (SELECT coalesce(e.detail ->> 'reason', e.detail ->> 'errorCode') FROM operations.operation_events e
              WHERE e.operation_id = c.operation_id AND e.detail ? 'errorCode'
              ORDER BY e.event_id DESC LIMIT 1) AS reason
       FROM checks c LEFT JOIN backups.runs r ON r.operation_id = c.operation_id
      WHERE c.backup_id = ANY ($1::text[])
      ORDER BY c.backup_id, c.created_at DESC, c.operation_id DESC`,
    [backupIds, `op_${newUlid(Date.now() - TOLD_MS, NO_RANDOM)}`],
  )
  return new Map(rows.map((row) => [row.text('backup_id'), checkOf(row)]))
}

function checkOf(row: Row): BackupCheck {
  const reason = row.textOrNull('reason')
  const state = stateOf(row.text('state'), reason)
  const ended = state === 'passed' || state === 'failed' || state === 'not_finished'
  return {
    operationId: row.text('operation_id') as BackupCheck['operationId'],
    state,
    reason: state === 'failed' || state === 'not_finished' ? reason : null,
    requestedAt: row.date('created_at').toISOString(),
    startedAt: row.dateOrNull('started_at')?.toISOString() ?? null,
    finishedAt: ended ? row.date('updated_at').toISOString() : null,
  }
}

function stateOf(operation: string, reason: string | null): BackupCheck['state'] {
  switch (operation) {
    case 'awaiting_approval':
    case 'queued':
      return 'waiting'
    case 'running':
    case 'verifying':
    case 'needs_reconciliation':
      return 'running'
    case 'needs_attention':
      return 'needs_attention'
    case 'succeeded':
      return 'passed'
    default:
      return reason !== null && FOUND.has(reason) ? 'failed' : 'not_finished'
  }
}

/**
 * The check of this backup that has not ended, if there is one. The lock lasts to the end of the
 * transaction, so of two requests at once the second finds the operation of the first.
 */
export async function openCheckOf(
  tx: Tx,
  clusterId: string,
  backupId: string,
): Promise<{ readonly operationId: string; readonly planId: string } | undefined> {
  await tx.query('backups.checks.lock', 'SELECT pg_advisory_xact_lock($1::int, $2::int)', [
    EXDB_LOCK_NAMESPACE,
    lockKey2(`backups/verify/${backupId}`),
  ])
  const { rows } = await tx.query(
    'backups.checks.open',
    `SELECT o.operation_id, o.plan_id FROM (${OPEN_CHECKS}) o
       JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
      WHERE ${BACKUP_OF} = $1
        AND (replace(b.body, '\\u0000', '\\ufffd')::jsonb #>> '{content,clusterId}') = $2
      ORDER BY o.created_at, o.operation_id LIMIT 1`,
    [backupId, clusterId],
  )
  const row = rows[0]
  return row && { operationId: row.text('operation_id'), planId: row.text('plan_id') }
}
