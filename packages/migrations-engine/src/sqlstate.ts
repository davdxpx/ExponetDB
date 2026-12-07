import type { FailureKind } from '@exponetdb/contracts'

/**
 * PostgreSQL condition names for the SQLSTATE of a failed migration statement (maturation F-09),
 * from the PostgreSQL documentation's appendix "PostgreSQL Error Codes": the codes a migration
 * commonly meets by name, every other code by its class. A name says what the code means without
 * the server's message, which may quote data.
 */
const CONDITIONS: Readonly<Record<string, string>> = {
  '0A000': 'feature_not_supported',
  '21000': 'cardinality_violation',
  '22001': 'string_data_right_truncation',
  '22003': 'numeric_value_out_of_range',
  '22007': 'invalid_datetime_format',
  '22008': 'datetime_field_overflow',
  '22012': 'division_by_zero',
  '22023': 'invalid_parameter_value',
  '22P02': 'invalid_text_representation',
  '23502': 'not_null_violation',
  '23503': 'foreign_key_violation',
  '23505': 'unique_violation',
  '23514': 'check_violation',
  '23P01': 'exclusion_violation',
  '25001': 'active_sql_transaction',
  '25006': 'read_only_sql_transaction',
  '2BP01': 'dependent_objects_still_exist',
  '40001': 'serialization_failure',
  '40002': 'transaction_integrity_constraint_violation',
  '40003': 'statement_completion_unknown',
  '40P01': 'deadlock_detected',
  '42501': 'insufficient_privilege',
  '42601': 'syntax_error',
  '42602': 'invalid_name',
  '42611': 'invalid_column_definition',
  '42622': 'name_too_long',
  '42701': 'duplicate_column',
  '42702': 'ambiguous_column',
  '42703': 'undefined_column',
  '42704': 'undefined_object',
  '42710': 'duplicate_object',
  '42712': 'duplicate_alias',
  '42723': 'duplicate_function',
  '42725': 'ambiguous_function',
  '42804': 'datatype_mismatch',
  '42809': 'wrong_object_type',
  '42830': 'invalid_foreign_key',
  '42846': 'cannot_coerce',
  '42883': 'undefined_function',
  '428C9': 'generated_always',
  '42939': 'reserved_name',
  '42P01': 'undefined_table',
  '42P02': 'undefined_parameter',
  '42P04': 'duplicate_database',
  '42P06': 'duplicate_schema',
  '42P07': 'duplicate_table',
  '42P10': 'invalid_column_reference',
  '42P13': 'invalid_function_definition',
  '42P16': 'invalid_table_definition',
  '42P17': 'invalid_object_definition',
  '55000': 'object_not_in_prerequisite_state',
  '55006': 'object_in_use',
  '55P03': 'lock_not_available',
  '57014': 'query_canceled',
  '57P01': 'admin_shutdown',
  '57P02': 'crash_shutdown',
  '57P03': 'cannot_connect_now',
  '57P04': 'database_dropped',
  '53300': 'too_many_connections',
  '53400': 'configuration_limit_exceeded',
  '58030': 'io_error',
  '08006': 'connection_failure',
  '08003': 'connection_does_not_exist',
  '72000': 'snapshot_too_old',
  '3F000': 'invalid_schema_name',
  '53100': 'disk_full',
  '53200': 'out_of_memory',
  '54000': 'program_limit_exceeded',
  P0001: 'raise_exception',
  P0002: 'no_data_found',
  P0003: 'too_many_rows',
  P0004: 'assert_failure',
}

const CLASSES: Readonly<Record<string, string>> = {
  '0A': 'feature_not_supported',
  '21': 'cardinality_violation',
  '22': 'data_exception',
  '23': 'integrity_constraint_violation',
  '25': 'invalid_transaction_state',
  '28': 'invalid_authorization_specification',
  '2B': 'dependent_privilege_descriptors_still_exist',
  '3F': 'invalid_schema_name',
  '40': 'transaction_rollback',
  '42': 'syntax_error_or_access_rule_violation',
  '44': 'with_check_option_violation',
  '53': 'insufficient_resources',
  '54': 'program_limit_exceeded',
  '55': 'object_not_in_prerequisite_state',
  '57': 'operator_intervention',
  '58': 'system_error',
  P0: 'plpgsql_error',
  XX: 'internal_error',
}

/** The condition name of a SQLSTATE (or of its class); null for none or an unknown class. */
export function conditionOf(sqlstate: string | null): string | null {
  if (sqlstate === null || !/^[0-9A-Z]{5}$/.test(sqlstate)) return null
  return CONDITIONS[sqlstate] ?? CLASSES[sqlstate.slice(0, 2)] ?? null
}

/**
 * What kind of failure a SQLSTATE is, for the ways forward (maturation round 2, UXT-1 N-02), by
 * PostgreSQL's SQLSTATE classes (appendix "PostgreSQL Error Codes", 16 to 18):
 * - `transient`: the same statement can succeed when run again unchanged (a lock wait, deadlock,
 *   serialization failure, a canceled or interrupted session, a lost connection);
 * - `environment`: the server lacked a resource or failed (disk, memory, connections, I/O): run
 *   it again once that is fixed, the bundle is not at fault;
 * - `definition`: the bundle's SQL is wrong for this database (an undefined or duplicate object,
 *   a syntax or privilege error, a statement not allowed here): running it again fails the same way;
 * - `data`: the target's rows violate what the statement asks (a constraint, a cast): running it
 *   again fails until the bundle handles the data;
 * - `unknown`: an internal error or a code outside these classes.
 */
export type { FailureKind }

/** Codes whose kind differs from their class's. */
const KIND_BY_CODE: Readonly<Record<string, FailureKind>> = {
  '55P03': 'transient', // lock_not_available
  '55006': 'transient', // object_in_use
  '57P04': 'environment', // database_dropped
  '53400': 'environment', // configuration_limit_exceeded
  // Review REV-MIG round 6 (R6-1): a migration statement that reports 57014 ran out of its
  // statementTimeout (a lock timeout reaches the engine as MIGRATION_LOCK_TIMEOUT instead). Run
  // again unchanged it meets the same budget while holding its locks: not transient.
  '57014': 'environment', // query_canceled (statement_timeout)
  '25006': 'environment', // read_only_sql_transaction: the target is read-only (a standby)
  '40002': 'data', // transaction_integrity_constraint_violation: a deferred constraint at commit
  '40003': 'unknown', // statement_completion_unknown
}

/** The kind of every SQLSTATE class (the first two characters). */
export const KIND_BY_CLASS: Readonly<Record<string, FailureKind>> = {
  '03': 'definition', // sql_statement_not_yet_complete
  '08': 'transient', // connection_exception
  '09': 'definition', // triggered_action_exception
  '0A': 'definition', // feature_not_supported
  '0B': 'definition', // invalid_transaction_initiation
  '0F': 'definition', // locator_exception
  '0L': 'definition', // invalid_grantor
  '0P': 'definition', // invalid_role_specification
  '0Z': 'definition', // diagnostics_exception
  '20': 'definition', // case_not_found
  '21': 'data', // cardinality_violation
  '22': 'data', // data_exception
  '23': 'data', // integrity_constraint_violation
  '24': 'definition', // invalid_cursor_state
  '25': 'definition', // invalid_transaction_state
  '26': 'definition', // invalid_sql_statement_name
  '27': 'data', // triggered_data_change_violation
  '28': 'definition', // invalid_authorization_specification
  '2B': 'definition', // dependent_privilege_descriptors_still_exist
  '2D': 'definition', // invalid_transaction_termination
  '2F': 'definition', // sql_routine_exception
  '34': 'definition', // invalid_cursor_name
  '38': 'definition', // external_routine_exception
  '39': 'definition', // external_routine_invocation_exception
  '3B': 'definition', // savepoint_exception
  '3D': 'definition', // invalid_catalog_name
  '3F': 'definition', // invalid_schema_name
  '40': 'transient', // transaction_rollback (serialization_failure, deadlock_detected)
  '42': 'definition', // syntax_error_or_access_rule_violation (undefined_table, …)
  '44': 'data', // with_check_option_violation
  '53': 'environment', // insufficient_resources
  '54': 'definition', // program_limit_exceeded
  '55': 'definition', // object_not_in_prerequisite_state
  '57': 'transient', // operator_intervention (query_canceled, admin_shutdown)
  '58': 'environment', // system_error (io_error)
  '72': 'transient', // snapshot_too_old
  F0: 'environment', // config_file_error
  HV: 'definition', // fdw_error
  P0: 'data', // plpgsql_error (raise_exception, assert_failure: a check in the bundle failed)
  XX: 'unknown', // internal_error
}

/** The failure kind of a SQLSTATE; `unknown` for none or an unknown class. */
export function failureKindOf(sqlstate: string | null): FailureKind {
  if (sqlstate === null || !/^[0-9A-Z]{5}$/.test(sqlstate)) return 'unknown'
  return KIND_BY_CODE[sqlstate] ?? KIND_BY_CLASS[sqlstate.slice(0, 2)] ?? 'unknown'
}
