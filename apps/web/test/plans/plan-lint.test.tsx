import '@testing-library/jest-dom/vitest'
import type { PlanView } from '@exponetdb/sdk/operations'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { lintFindingsOf, PlanLintBlock } from '../../src/features/plans/plan-lint.tsx'

afterEach(cleanup)

const ID = '01M4S9000000000000000000AB'

function plan(perMigration: unknown, kind = 'migration.apply'): PlanView {
  return {
    kind,
    change: {
      content: { migrations: [{ migrationId: ID, name: 'add_invoices' }] },
      analysis: { perMigration },
    },
  } as unknown as PlanView
}

const finding = (over: Record<string, unknown> = {}) => ({
  rule: 'table_without_grant',
  level: 'warn',
  blocking: true,
  message: 'public.invoices has no explicit GRANT in this migration.‮',
  file: 'up.sql',
  statementIndex: 0,
  line: 3,
  remediation: 'Grant the table to the roles that read it.',
  ...over,
})

describe('the lint findings of a plan (UXT-1 F-02)', () => {
  it('reads the findings per migration, blocking first, and nothing for a plan without lint lists', () => {
    const findings = lintFindingsOf(
      plan([{ migrationId: ID, lint: [finding({ blocking: false, rule: 'a_rule' }), finding()] }]),
    )
    expect(findings?.map((f) => [f.rule, f.blocking])).toEqual([
      ['table_without_grant', true],
      ['a_rule', false],
    ])
    expect(findings?.[0]?.name).toBe('add_invoices')
    expect(lintFindingsOf(plan([{ migrationId: ID }]))).toBeUndefined()
    expect(lintFindingsOf(plan([], 'node.revoke'))).toBeUndefined()
  })

  it('shows rule, level, blocking, place, message and remediation as text, without axe violations', async () => {
    render(<PlanLintBlock plan={plan([{ migrationId: ID, lint: [finding()] }])} />)
    expect(screen.getByText('1 findings, 1 of them block this plan.')).toBeInTheDocument()
    expect(screen.getByText('Blocks the plan')).toBeInTheDocument()
    expect(screen.getByText('Warning')).toBeInTheDocument()
    expect(screen.getByText('table_without_grant')).toBeInTheDocument()
    expect(document.body.textContent).toContain('up.sql, line 3')
    expect(document.body.textContent).toContain('U+202E')
    expect(document.body.textContent).toContain('Grant the table to the roles that read it.')
    expect(await axeViolations()).toEqual([])
  })

  it('says none were found (empty) when every lint list is empty', () => {
    render(<PlanLintBlock plan={plan([{ migrationId: ID, lint: [] }])} />)
    expect(screen.getByText('The lint found nothing in these migrations.')).toBeInTheDocument()
  })
})
