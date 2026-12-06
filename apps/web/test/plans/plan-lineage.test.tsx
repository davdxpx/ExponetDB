import '@testing-library/jest-dom/vitest'
import type { PlanView } from '@exponetdb/sdk/operations'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import { lineageDifferenceOf, PlanLineageBlock } from '../../src/features/plans/plan-lineage.tsx'

afterEach(cleanup)

const PROJECT = 'prj_00000000000000000000000001'
const MISSING = '01M4S9000000000000000000AB'
const ONLY = '01M4S9000000000000000000AC'

function plan(lineageDifference: unknown, kind = 'migration.apply'): PlanView {
  return {
    kind,
    subject: { targetPath: 'shop/platform/production' },
    change: {
      content: {
        projectId: PROJECT,
        migrations: [{ migrationId: MISSING, name: 'x', revision: 1 }],
        facts: { lineageDifference },
      },
      analysis: {},
    },
  } as unknown as PlanView
}

describe('the lineage difference of a plan (MIG F-12)', () => {
  it('reads both lists, and nothing when there is no difference', () => {
    expect(lineageDifferenceOf(plan({ missingHere: [MISSING], onlyHere: [] }))).toEqual({
      missingHere: [MISSING],
      onlyHere: [],
    })
    expect(lineageDifferenceOf(plan({ missingHere: [], onlyHere: [] }))).toBeUndefined()
    expect(lineageDifferenceOf(plan(undefined))).toBeUndefined()
    expect(lineageDifferenceOf(plan({ missingHere: [MISSING] }, 'node.revoke'))).toBeUndefined()
  })

  it('names the migrations each side lacks, links what it can, and keeps ledger ids as text', async () => {
    render(
      <PlanLineageBlock
        plan={plan({ missingHere: [MISSING], onlyHere: [ONLY, 'legacy:0042_old‮'] })}
      />,
    )
    const missing = document.querySelector('[data-lineage="missing-here"]') as HTMLElement
    expect(missing).toHaveTextContent(MISSING)
    expect(
      screen.getByRole('link', { name: 'Compare the environments in the promotion view' }),
    ).toHaveAttribute('href', `/changes/promotion?project=${PROJECT}`)
    const only = document.querySelector('[data-lineage="only-here"]') as HTMLElement
    expect(screen.getByRole('link', { name: ONLY })).toHaveAttribute(
      'href',
      `/t/shop/platform/production/migrations?view=history&q=${ONLY}`,
    )
    expect(only.textContent).toContain('U+202E')
    expect(await axeViolations()).toEqual([])
  })
})
