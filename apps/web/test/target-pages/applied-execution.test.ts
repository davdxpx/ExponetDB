import { describe, expect, it } from 'vitest'
import { appliedExecutionOf } from '../../src/features/migrations/applied-execution.ts'

const M = '01M4S9000000000000000000A9'

function plan(over: Record<string, unknown> = {}, roles: Record<string, string> = {}) {
  return {
    kind: 'migration.apply',
    change: {
      content: {
        projectId: 'prj_00000000000000000000000001',
        migrations: [
          {
            migrationId: M,
            executionRole: 'app_migrator',
            searchPath: ['app', 'public'],
            lockTimeoutMs: 5000,
            statementTimeoutMs: 600000,
            ...over,
          },
        ],
        expectedState: {
          executionRoles: { migrator: 'app_migrator', reader: 'app_reader', ...roles },
        },
      },
    },
  } as never
}

describe('the execution a migration was applied with (REV-WEB1 round 4)', () => {
  it('reads the alias, search path and timeouts from the applying plan', () => {
    expect(appliedExecutionOf(plan(), M)).toEqual({
      kind: 'known',
      value: {
        defaults: {
          role: 'migrator',
          searchPath: ['app', 'public'],
          lockTimeout: '5000ms',
          statementTimeout: '600000ms',
        },
      },
    })
  })

  it('is unknown when the plan does not say it unambiguously', () => {
    // Two aliases name the role: which one the manifest used cannot be told.
    expect(appliedExecutionOf(plan({}, { other: 'app_migrator' }), M).kind).toBe('unknown')
    expect(appliedExecutionOf(plan({ executionRole: 'nobody' }), M).kind).toBe('unknown')
    expect(appliedExecutionOf(plan({ searchPath: [] }), M).kind).toBe('unknown')
    expect(appliedExecutionOf(plan({ lockTimeoutMs: 0 }), M).kind).toBe('unknown')
    expect(appliedExecutionOf(plan(), '01M4S9000000000000000000ZZ').kind).toBe('unknown')
    expect(
      appliedExecutionOf({ kind: 'migration.verify', change: { content: {} } } as never, M).kind,
    ).toBe('unknown')
  })
})
