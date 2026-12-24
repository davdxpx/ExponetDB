import { type ErrorCode, errorDefinition } from '@exponetdb/contracts'
import type { JsonObject } from '@exponetdb/kernel'

/**
 * Refusals of the backup domain: a catalog code and schema-checked details
 * (a `reason` for `REGISTRY_CONFLICT`). The message is the catalog's fixed
 * text; request values, engine output and storage names are never in it.
 */
export class BackupError extends Error {
  override readonly name = 'BackupError'
  readonly code: ErrorCode
  readonly details: JsonObject | undefined

  constructor(code: ErrorCode, details?: JsonObject) {
    super(errorDefinition(code).message)
    this.code = code
    this.details = details
  }
}

export type BackupConflictReason =
  | 'cluster_retired'
  | 'cluster_not_confirmed'
  | 'repository_location_taken'
  | 'repository_retired'
  | 'repository_not_adopted_observed'
  | 'repository_other_cluster'
  | 'repository_runs_not_allowed'
  | 'repository_in_use'
  | 'run_active'
  | 'restore_not_discardable'
  | 'policy_repository_unknown'
  | 'policy_drill_node_omitted'
  | 'drill_node_not_named'
  | 'backup_not_found'
  | 'backup_not_verified'
  | 'wal_not_continuous'
  | 'point_in_time_outside_window'
  | 'no_backup_selectable'
  | 'archive_time_unknown'
  | 'backup_before_timeline_change'
  | 'repository_engine_below_floor'
  | 'repository_unencrypted'
  | 'check_not_applicable'
  | 'check_in_future'
  | 'check_before_advisory'
  | 'check_before_adoption'
  | 'repository_engine_unknown'

/** The refusal of a time no copy can be proven to reach, with the times that can be. */
export function outsideWindow(window: { from: string; to: string } | null): BackupError {
  return new BackupError('REGISTRY_CONFLICT', { reason: 'point_in_time_outside_window', window })
}

export function conflict(reason: BackupConflictReason): BackupError {
  return new BackupError('REGISTRY_CONFLICT', { reason })
}
