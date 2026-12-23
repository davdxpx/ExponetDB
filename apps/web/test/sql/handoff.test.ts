import { describe, expect, it } from 'vitest'
import { offerSqlText, takeSqlText } from '../../src/features/sql/handoff.ts'

const offer = { identityId: 'idn_a', path: 'shop/platform/staging', sql: "SELECT 'x'" }

describe('text handed to the SQL page', () => {
  it('is taken once by the person and the target it was offered for', () => {
    offerSqlText(offer)
    expect(takeSqlText('idn_a', 'shop/platform/staging')).toBe("SELECT 'x'")
    expect(takeSqlText('idn_a', 'shop/platform/staging')).toBeUndefined()
  })

  it('is dropped, not kept, when another person or another target opens the page', () => {
    offerSqlText(offer)
    expect(takeSqlText('idn_b', 'shop/platform/staging')).toBeUndefined()
    expect(takeSqlText('idn_a', 'shop/platform/staging')).toBeUndefined()
    offerSqlText(offer)
    expect(takeSqlText('idn_a', 'shop/platform/production')).toBeUndefined()
    expect(takeSqlText('idn_a', 'shop/platform/staging')).toBeUndefined()
  })
})
