import type { Queryable } from '@exponetdb/control-store'
import type { SelectableBackup } from './selection.ts'

/** The catalog mirror of one repository as {@link selectSource} reads it, newest first. */
export async function selectable(q: Queryable, repositoryId: string): Promise<SelectableBackup[]> {
  const { rows } = await q.query(
    'backups.plans.selectable',
    `SELECT c.backup_id, c.repository_id, c.engine_label, c.kind, c.state, c.started_at, c.finished_at,
            c.size_bytes, c.repository_size_bytes, c.lsn_start, c.lsn_stop, c.timeline, c.pg_major,
            c.system_identifier, c.engine_version, c.verification_state, c.verified_at, c.divergence,
            c.first_seen_at, c.last_seen_at,
            (SELECT b ->> 'walStart' FROM jsonb_array_elements(coalesce(r.observed -> 'backups', '[]'::jsonb)) b
              WHERE b ->> 'label' = c.engine_label LIMIT 1) AS wal_start
       FROM backups.catalog c JOIN backups.repositories r USING (repository_id)
      WHERE c.repository_id = $1
      ORDER BY c.finished_at DESC NULLS LAST LIMIT 1000`,
    [repositoryId],
  )
  return rows.map((row) => ({
    view: {
      id: row.text('backup_id') as SelectableBackup['view']['id'],
      repositoryId: row.text('repository_id') as SelectableBackup['view']['repositoryId'],
      engineLabel: row.text('engine_label'),
      kind: row.text('kind') as SelectableBackup['view']['kind'],
      state: row.text('state') as SelectableBackup['view']['state'],
      startedAt: row.date('started_at').toISOString(),
      finishedAt: row.dateOrNull('finished_at')?.toISOString() ?? null,
      sizeBytes: row.intOrNull('size_bytes'),
      repositorySizeBytes: row.intOrNull('repository_size_bytes'),
      lsnStart: row.textOrNull('lsn_start'),
      lsnStop: row.textOrNull('lsn_stop'),
      timeline: row.intOrNull('timeline'),
      postgresMajor: row.intOrNull('pg_major'),
      engineVersion: row.textOrNull('engine_version'),
      verification: {
        state: row.text('verification_state') as 'pending' | 'passed' | 'failed',
        verifiedAt: row.dateOrNull('verified_at')?.toISOString() ?? null,
      },
      divergence: row.text('divergence') as 'none' | 'missing_in_engine',
      firstSeenAt: row.date('first_seen_at').toISOString(),
      lastSeenAt: row.date('last_seen_at').toISOString(),
    },
    walStart: row.textOrNull('wal_start'),
    systemIdentifier: row.textOrNull('system_identifier'),
  }))
}
