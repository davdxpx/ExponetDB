import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { retryKind, TRANSIENT_FAILURE } from '../../src/features/changes/operation-page.tsx'

/**
 * REV-WEB1 R3-2: the Web words a retry as transient for exactly the failures the server calls
 * transient. The server's rule is read from its source (the Web may not import the application
 * package), so a change on either side fails here until the two agree again, or until the
 * server sends the failure kind and this table goes.
 */
const VIEWS = resolve(import.meta.dirname, '../../../../packages/application/src/views.ts')

function serverTransientRule(): string {
  const source = readFileSync(VIEWS, 'utf8')
  const start = source.indexOf('export function statementFailure(')
  expect(start, 'statementFailure in views.ts').toBeGreaterThan(-1)
  const rule = /const transient =([\s\S]*?)\n\s*return/.exec(source.slice(start))?.[1]
  expect(rule, 'the transient rule of statementFailure').toBeDefined()
  return (rule ?? '').replace(/\s+/g, ' ').trim()
}

describe('the transient failures of a retry (REV-WEB1 R3-2)', () => {
  it('are the same set as the server rule', () => {
    const rule = serverTransientRule()
    const codes = [...rule.matchAll(/errorCode === '([A-Z_]+)'/g)].map((m) => m[1])
    const classes = [...rule.matchAll(/sqlstate\.startsWith\('([0-9A-Z]{2})'\)/g)].map((m) => m[1])
    const states = [...rule.matchAll(/sqlstate === '([0-9A-Z]{5})'/g)].map((m) => m[1])
    // Nothing else in the rule: every clause is one of the three shapes read above.
    const clauses = rule.split(/\|\||&&/).filter((c) => !/sqlstate !== null/.test(c))
    expect(clauses.length).toBe(codes.length + classes.length + states.length)
    expect(codes).toEqual([...TRANSIENT_FAILURE.errorCodes])
    expect(classes).toEqual([...TRANSIENT_FAILURE.sqlstateClasses])
    expect(states).toEqual([...TRANSIENT_FAILURE.sqlstates])
  })

  it('word only those as transient', () => {
    const kind = (sqlstate: string | null, errorCode = 'MIGRATION_EXECUTION_FAILED') =>
      retryKind({ errorCode, sqlstate })
    expect(kind('40P01')).toBe('transient')
    expect(kind('40001')).toBe('transient')
    expect(kind('55P03')).toBe('transient')
    expect(kind(null, 'MIGRATION_LOCK_TIMEOUT')).toBe('transient')
    for (const other of ['57014', '55006', '08006', '53100', '42P01', 'XX000']) {
      expect(kind(other), other).toBe('other')
    }
    expect(kind(null)).toBe('other')
  })
})
