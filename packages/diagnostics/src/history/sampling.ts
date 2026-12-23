import type { ControlStore, Queryable, Tx } from '@exponetdb/control-store'
import { sql, type TargetSession } from '@exponetdb/postgres'
import type { TargetRecord } from '@exponetdb/registry'
import type { ActivityHistory } from '../contract-types.ts'
import { failureCodeOf } from '../errors.ts'
import { isoOf, msOf, onObserver, statsVisible, usText } from '../live.ts'
import type { SnapshotDeps } from '../snapshots.ts'

/**
 * What the two samplers of the database history share
 * ([performance.md §7](../../../../exponetdb-docs/10-observability/performance.md#7-the-history-of-activity-and-growth),
 * bundle `database-history`): one read on an identity-checked observer session with the diagnostic
 * limits, recorded as one attempt. An attempt that failed is a row with its code, never a row of
 * zeros and never a missing row.
 */
export interface HistoryDeps {
  readonly store: ControlStore
  readonly connector: SnapshotDeps['connector']
  readonly installationId: string
}

/** The samplers' periods (the `activity.sample` and `storage.sample` worker tasks). */
export const ACTIVITY_SAMPLE_INTERVAL_SECONDS = 300
export const STORAGE_SAMPLE_INTERVAL_SECONDS = 6 * 3600

export type Attempt<T> =
  | { readonly outcome: 'ok'; readonly value: T; readonly durationMs: number }
  | {
      readonly outcome: 'not_permitted' | 'failed'
      readonly errorCode: string
      readonly durationMs: number
    }

/** One bounded read of a target; the time it took is part of what is recorded. */
export async function attempt<T>(
  deps: HistoryDeps,
  target: TargetRecord,
  purpose: string,
  read: (session: TargetSession) => Promise<T>,
): Promise<Attempt<T>> {
  const started = performance.now()
  const took = () => Math.max(0, Math.round(performance.now() - started))
  try {
    return await onObserver(deps, target, purpose, async (session) => {
      if (!(await statsVisible(session))) {
        return { outcome: 'not_permitted', errorCode: 'PERMISSION_DENIED', durationMs: took() }
      }
      const value = await read(session)
      return { outcome: 'ok', value, durationMs: took() }
    })
  } catch (error) {
    return { outcome: 'failed', errorCode: failureCodeOf(error), durationMs: took() }
  }
}

/**
 * The reads of a history run on one snapshot, so its parts agree, and without JIT: over a
 * quarter of daily partitions PostgreSQL compiled a thousand small functions for one answer
 * (measured 2026-12-23: 6 s with it, under 1 s without).
 */
export function historyRead<T>(
  store: ControlStore,
  name: string,
  read: (tx: Tx) => Promise<T>,
): Promise<T> {
  return store.transaction(
    name,
    async (tx) => {
      await tx.query('observation.history.no_jit', "SELECT set_config('jit', 'off', true)")
      return read(tx)
    },
    { isolation: 'repeatable read', readOnly: true },
  )
}

type Sampling = ActivityHistory['sampling']

/**
 * The sampler's state from the latest attempt at the target. `stopped`: no attempt for three
 * periods, so what the page shows last is not what is true now.
 */
export async function samplingOf(
  q: Queryable,
  table: 'activity_samples' | 'storage_samples',
  target: TargetRecord,
  nowMs: number,
): Promise<Sampling> {
  const intervalSeconds =
    table === 'activity_samples'
      ? ACTIVITY_SAMPLE_INTERVAL_SECONDS
      : STORAGE_SAMPLE_INTERVAL_SECONDS
  const last = (
    await q.query(
      'observation.history.last_sample',
      `SELECT s.outcome, s.error_code, ${usText('s.sampled_at')} AS at,
              (SELECT ${usText('o.sampled_at')} FROM observation.${table} o
                WHERE o.target_id = $1 AND o.generation = $2 AND o.outcome = 'ok'
                ORDER BY o.sampled_at DESC LIMIT 1) AS last_ok
         FROM observation.${table} s
        WHERE s.target_id = $1 AND s.generation = $2 ORDER BY s.sampled_at DESC LIMIT 1`,
      [target.targetId, target.generation],
    )
  ).rows[0]
  if (last === undefined) {
    return { state: 'not_sampled_yet', intervalSeconds, lastSampleAt: null, lastErrorCode: null }
  }
  const lastOk = last.textOrNull('last_ok')
  const outcome = last.text('outcome')
  const silent = nowMs - msOf(last.text('at')) > 3 * intervalSeconds * 1000
  return {
    state: silent
      ? 'stopped'
      : outcome === 'ok'
        ? 'active'
        : outcome === 'not_permitted'
          ? 'not_permitted'
          : 'failing',
    intervalSeconds,
    lastSampleAt: lastOk === null ? null : isoOf(lastOk),
    lastErrorCode: last.textOrNull('error_code'),
  }
}

/**
 * When the counters of the current database began: its last reset, or a crash of the server.
 * PostgreSQL empties every counter after a crash and writes no reset for a database, but it does
 * for `pg_stat_bgwriter`; a clean restart keeps both (tried on PostgreSQL 16, 17 and 18).
 */
export const COUNTING_SINCE = sql`greatest(
  (SELECT d.stats_reset FROM pg_catalog.pg_stat_database d WHERE d.datname = pg_catalog.current_database()),
  (SELECT b.stats_reset FROM pg_catalog.pg_stat_bgwriter b))`

/** The partitions a sample needs; every round makes sure of them, also after a long pause. */
export async function ensureHistoryPartitions(worker: Queryable): Promise<number> {
  const created = await worker.query(
    'observation.history.partitions.ensure',
    'SELECT observation.ensure_history_partitions() AS n',
  )
  return created.rows[0]?.int('n') ?? 0
}

/**
 * Partitions ahead and expired ones dropped (data-retention.md §2: activity 90 days, storage 400).
 * A task of its own: a drop waits for every reader of the table, and no sample waits for that.
 */
export async function maintainHistoryPartitions(
  worker: Queryable,
  retention: { readonly activityDays?: number; readonly storageDays?: number } = {},
): Promise<{ readonly created: number; readonly dropped: number }> {
  const activity = Math.min(400, Math.max(7, Math.trunc(retention.activityDays ?? 90)))
  const storage = Math.min(800, Math.max(90, Math.trunc(retention.storageDays ?? 400)))
  const created = await ensureHistoryPartitions(worker)
  const dropped = await worker.query(
    'observation.history.partitions.drop',
    'SELECT observation.drop_expired_history_partitions($1, $2) AS n',
    [activity, storage],
  )
  return { created, dropped: dropped.rows[0]?.int('n') ?? 0 }
}
