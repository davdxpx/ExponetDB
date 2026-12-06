import { describe, expect, it } from 'vitest'
import { sqlstateMeaning } from '../../src/features/plans/sqlstate.ts'
import { t } from '../../src/lib/i18n/i18n.ts'

describe('the meaning of a SQLSTATE', () => {
  it('names a known condition, else its class, else nothing', () => {
    expect(t(sqlstateMeaning('42P01') ?? 'app.name')).toMatch(/undefined table/)
    expect(t(sqlstateMeaning('42999') ?? 'app.name')).toBe('Syntax error or access rule violation.')
    expect(sqlstateMeaning('Z9999')).toBeUndefined()
    expect(sqlstateMeaning('42p01')).toBeUndefined()
    expect(sqlstateMeaning('<b>')).toBeUndefined()
  })
})
