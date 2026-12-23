import { FAILURE_KINDS, MigrationProgressSchema } from '@exponetdb/contracts'
import { failureKindOf, KIND_BY_CLASS } from '@exponetdb/migrations-engine'
import { describe, expect, it } from 'vitest'
import { noStatement, statementFailure } from '../src/views.ts'

/**
 * Maturation F-09 with review REV-MIG P1-2 and P3-2: a failed migration statement explained on
 * the operation view by value-free facts only, and the ways forward that can succeed.
 */
describe('statementFailure', () => {
  it('names the condition and offers revise first while the text may still change', () => {
    expect(statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', '42P01', false)).toEqual({
      condition: 'undefined_table',
      // Round-2 UXT-1 N-02: a definition error fails the same way again: no retry.
      nextSteps: ['revise', 'discard'],
      failureKind: 'definition',
    })
  })

  it('offers a fix forward, never revise or discard, on production or once applied anywhere', () => {
    expect(statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', '22P02', true)).toEqual({
      condition: 'invalid_text_representation',
      nextSteps: ['fix_forward'],
      failureKind: 'data',
    })
    expect(
      statementFailure('not_applied', 'MIGRATION_LOCK_TIMEOUT', '55P03', true)?.nextSteps,
    ).toEqual(['retry', 'fix_forward'])
  })

  it('offers a retry first for a lock timeout or a serialization failure', () => {
    expect(
      statementFailure('not_applied', 'MIGRATION_LOCK_TIMEOUT', '55P03', false)?.nextSteps[0],
    ).toBe('retry')
    expect(
      statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', '40P01', false)?.nextSteps[0],
    ).toBe('retry')
  })

  it('offers only a resume when statements took effect', () => {
    expect(
      statementFailure('partially_applied', 'MIGRATION_EXECUTION_FAILED', '23505', false)
        ?.nextSteps,
    ).toEqual(['resume'])
  })

  it('stays out of guard, gate and verification failures', () => {
    expect(statementFailure('not_applied', 'VERIFICATION_FAILED', null, false)).toBeUndefined()
    expect(statementFailure('not_applied', 'PLAN_STALE', null, false)).toBeUndefined()
  })

  it('has no field for message text at all', () => {
    const f = statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', 'P0001', false)
    expect(Object.keys(f ?? {}).sort()).toEqual(['condition', 'failureKind', 'nextSteps'])
  })

  it('offers retry exactly where running the statement again can succeed, per SQLSTATE class (round 2, UXT-1 N-02)', () => {
    const steps = (sqlstate: string, fixed = false) =>
      statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', sqlstate, fixed)?.nextSteps
    // One code of every class PostgreSQL 16 to 18 defines, with the kind it is.
    const cases: [string, 'retry_first' | 'no_retry' | 'retry_last'][] = [
      ['03000', 'no_retry'], // sql_statement_not_yet_complete
      ['08006', 'retry_first'], // connection_failure
      ['09000', 'no_retry'], // triggered_action_exception
      ['0A000', 'no_retry'], // feature_not_supported
      ['0B000', 'no_retry'], // invalid_transaction_initiation
      ['0F000', 'no_retry'], // locator_exception
      ['0L000', 'no_retry'], // invalid_grantor
      ['0P000', 'no_retry'], // invalid_role_specification
      ['0Z000', 'no_retry'], // diagnostics_exception
      ['20000', 'no_retry'], // case_not_found
      ['21000', 'no_retry'], // cardinality_violation
      ['22P02', 'no_retry'], // invalid_text_representation
      ['23505', 'no_retry'], // unique_violation
      ['24000', 'no_retry'], // invalid_cursor_state
      ['25001', 'no_retry'], // active_sql_transaction
      ['26000', 'no_retry'], // invalid_sql_statement_name
      ['27000', 'no_retry'], // triggered_data_change_violation
      ['28000', 'no_retry'], // invalid_authorization_specification
      ['2BP01', 'no_retry'], // dependent_objects_still_exist
      ['2D000', 'no_retry'], // invalid_transaction_termination
      ['2F005', 'no_retry'], // function_executed_no_return_statement
      ['34000', 'no_retry'], // invalid_cursor_name
      ['38000', 'no_retry'], // external_routine_exception
      ['39000', 'no_retry'], // external_routine_invocation_exception
      ['3B000', 'no_retry'], // savepoint_exception
      ['3D000', 'no_retry'], // invalid_catalog_name
      ['3F000', 'no_retry'], // invalid_schema_name
      ['40001', 'retry_first'], // serialization_failure
      ['40P01', 'retry_first'], // deadlock_detected
      ['42P01', 'no_retry'], // undefined_table
      ['42501', 'no_retry'], // insufficient_privilege
      ['44000', 'no_retry'], // with_check_option_violation
      ['53100', 'retry_first'], // disk_full (once space is freed)
      ['53300', 'retry_first'], // too_many_connections
      ['54000', 'no_retry'], // program_limit_exceeded
      ['55000', 'no_retry'], // object_not_in_prerequisite_state
      ['55006', 'retry_first'], // object_in_use
      ['55P03', 'retry_first'], // lock_not_available
      ['57014', 'retry_last'], // query_canceled: a statement timeout (REV-MIG round 6)
      ['25006', 'retry_first'], // read_only_sql_transaction: a read-only target
      ['40002', 'no_retry'], // transaction_integrity_constraint_violation (deferred constraint)
      ['57P01', 'retry_first'], // admin_shutdown
      ['58030', 'retry_first'], // io_error
      ['72000', 'retry_first'], // snapshot_too_old
      ['F0000', 'retry_first'], // config_file_error
      ['HV000', 'no_retry'], // fdw_error
      ['P0001', 'no_retry'], // raise_exception
      ['XX000', 'retry_last'], // internal_error
      ['ZZ999', 'retry_last'], // not a PostgreSQL class
    ]
    for (const [code, expected] of cases) {
      const s = steps(code) ?? []
      const actual =
        s[0] === 'retry' ? 'retry_first' : s.includes('retry') ? 'retry_last' : 'no_retry'
      expect(actual, code).toBe(expected)
      // The change itself is offered in every case: revise and discard, or fix_forward once fixed.
      expect(s.includes('revise') && s.includes('discard'), code).toBe(true)
      expect(steps(code, true)?.includes('fix_forward'), code).toBe(true)
    }
    // Every class of the table is covered by a case above.
    const covered = new Set(cases.map(([c]) => c.slice(0, 2)))
    for (const cls of Object.keys(KIND_BY_CLASS)) expect(covered.has(cls), cls).toBe(true)
  })

  it('keeps the failure kinds in one place: the contract enum, the engine classification and the view (round 2)', () => {
    // Every kind the engine can produce is a contract kind, and every contract kind is produced.
    const produced = new Set([...Object.values(KIND_BY_CLASS), failureKindOf('ZZ999')])
    for (const code of ['55P03', '55006', '57P04', '53400', '57014', '25006', '40002', '40003'])
      produced.add(failureKindOf(code))
    expect([...produced].sort()).toEqual([...FAILURE_KINDS].sort())
    // The view sends the engine's kind, and it passes the contract.
    for (const code of ['42P01', '40P01', '53100', '23505', 'XX000']) {
      const f = statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', code, false)
      expect(f?.failureKind, code).toBe(failureKindOf(code))
      expect(
        MigrationProgressSchema.safeParse({
          migrationId: '01JB2Z6G8M4Q7R9T1V3W5X7Y9Z',
          name: 'change',
          applyOutcome: 'not_applied',
          verificationOutcome: 'not_applicable',
          statementIndex: 0,
          sqlstate: code,
          errorCode: 'MIGRATION_EXECUTION_FAILED',
          ...f,
        }).success,
        code,
      ).toBe(true)
    }
    expect(
      statementFailure('not_applied', 'MIGRATION_LOCK_TIMEOUT', null, false)?.failureKind,
    ).toBe('transient')
  })

  it('names a statement only where one failed', () => {
    // The check after the last statement is stored one past the end; a resume's cleanup ran none.
    expect(noStatement('VERIFICATION_FAILED', { layer: 'L0' })).toBe(true)
    expect(noStatement('MIGRATION_LOCK_TIMEOUT', { cleanup: 'drop_invalid_index' })).toBe(true)
    expect(noStatement('MIGRATION_EXECUTION_FAILED', null)).toBe(false)
    expect(noStatement('MIGRATION_EXECUTION_FAILED', { guard: 'current_user' })).toBe(false)
  })

  it('does not call a statement timeout transient; a lock timeout is (review REV-MIG round 6, R6-1)', () => {
    // A statement that ran out of its statementTimeout: 57014 as MIGRATION_EXECUTION_FAILED.
    const timeout = statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', '57014', false)
    expect(timeout).toEqual({
      condition: 'query_canceled',
      failureKind: 'environment',
      nextSteps: ['revise', 'discard', 'retry'],
    })
    expect(
      statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', '57014', true)?.nextSteps,
    ).toEqual(['fix_forward', 'retry'])
    // A lock timeout reaches the engine as MIGRATION_LOCK_TIMEOUT (55P03, or 57014 from a lock
    // wait): transient, retry first.
    for (const code of ['55P03', '57014']) {
      expect(statementFailure('not_applied', 'MIGRATION_LOCK_TIMEOUT', code, false)).toMatchObject({
        failureKind: 'transient',
        nextSteps: ['retry', 'revise', 'discard'],
      })
    }
  })

  it('names every condition it classifies by its own name, not its class (review REV-MIG round 7, R7-1)', () => {
    for (const [code, name] of [
      ['40002', 'transaction_integrity_constraint_violation'],
      ['40003', 'statement_completion_unknown'],
      ['57P01', 'admin_shutdown'],
      ['57P04', 'database_dropped'],
      ['57014', 'query_canceled'],
      ['25006', 'read_only_sql_transaction'],
      ['53300', 'too_many_connections'],
      ['53400', 'configuration_limit_exceeded'],
      ['55006', 'object_in_use'],
      ['55P03', 'lock_not_available'],
    ] as const) {
      expect(
        statementFailure('not_applied', 'MIGRATION_EXECUTION_FAILED', code, false)?.condition,
        code,
      ).toBe(name)
    }
  })
})
