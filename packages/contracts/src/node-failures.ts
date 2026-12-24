/**
 * Fixed tokens for why a node did not do what a job asked, and for why a backup catalog was not
 * read completely. An operation shows the token with its own next step (`error-guidance.ts`
 * `byReason`); the text the agent wrote on the host is never passed on, only recognized
 * (error-model.md §4.2).
 */
export const NODE_FAILURE_REASONS = [
  // The agent refused the delivery or the job before it ran it (JOB_REJECTION_REASONS).
  'journal_corrupt',
  'signature_invalid',
  'unknown_signing_key',
  'envelope_invalid',
  'node_mismatch',
  'job_replayed',
  'nonce_replayed',
  'args_invalid',
  'args_hash_mismatch',
  'precondition_failed',
  'expired',
  'not_yet_valid',
  'clock_untrusted',
  'start_unacknowledged',
  'capability_unsupported',
  'capability_disabled',
  // The root helper refused (helperproto codes).
  'request_invalid',
  'job_invalid',
  'operation_mismatch',
  'replayed',
  'not_configured',
  'unsupported',
  'outcome_unknown',
  'repository_missing',
  'repository_unreadable',
  'failed',
  // The agent ran the job and it did not end well.
  'helper_unavailable',
  'run_limit',
  'interrupted',
  'result_invalid',
  'capability_failed',
  'proof_invalid',
  // restore.discard: a process may be a server on the copy, so nothing was removed.
  'copy_in_use',
  // A drill of a cluster the host does not hold: its operator has to change something there (ADR-0044).
  'drill_host_refused',
  // No statement of the node proves an end.
  'statement_invalid',
  'no_answer',
  'worker_interrupted',
] as const
export type NodeFailureReason = (typeof NODE_FAILURE_REASONS)[number]

/** Why a new agent version did not stay on its host (the reasons of the host's update record, ADR-0042 §4). */
export const AGENT_UPDATE_END_REASONS = [
  'agent_restarts',
  'guard_not_started',
  'guard_restarted',
  'helper_failed',
  'host_restarted',
  'link_changed',
  'not_confirmed_in_time',
  'not_started_in_time',
  'record_lost',
  'run_active',
  'switch_failed',
  'watch_restarted',
] as const
export type AgentUpdateEndReason = (typeof AGENT_UPDATE_END_REASONS)[number]

/** Why the last read of a repository's catalog is `partial`. */
export const CATALOG_READ_REASONS = [
  'entries_not_understood',
  'too_many_archives',
  'list_changed_while_read',
  'list_too_long',
  // backup.list@1 only: what its caps cut.
  'archives_over_limit',
  'backups_over_limit',
  'wal_gaps_over_limit',
] as const
export type CatalogReadReason = (typeof CATALOG_READ_REASONS)[number]
