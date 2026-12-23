import '@testing-library/jest-dom/vitest'
import { cleanup, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import {
  ApprovalWords,
  PlanChangeSummary,
  PlanSetImpactBlock,
  type PlanSetImpactView,
} from '../../src/plan/index.ts'
import { axeViolations } from '../support/axe.ts'
import { HASH, PLAN_ID, RLO, renderPlan } from './support.tsx'

afterEach(cleanup)

const fact = (value: string, data = true) => ({ name: 'x', label: 'X', value, data })

const RISKS = [
  { severity: 'danger', sentence: 'Deletes for good: {x}.', facts: [fact(`orders${RLO}`)] },
  { severity: 'warning', sentence: 'It takes long.', facts: [] },
  { severity: 'info', sentence: 'Connections stay open.', facts: [] },
]
const NO_WAY_BACK = { possible: 'no', sentence: 'It is final.', facts: [] }

function set(over: Partial<PlanSetImpactView['items'][number]> = {}): PlanSetImpactView {
  return {
    count: 1,
    digest: HASH,
    items: [
      {
        planId: PLAN_ID,
        planHash: HASH,
        operationId: null,
        kind: 'postgres.restart',
        class: 'high',
        tier: 'prod',
        actor: { identityId: null, kind: 'human', via: 'cli' },
        clientId: null,
        targetPath: null,
        lockSeverity: null,
        destructive: null,
        summary: {
          sentence: 'Restart PostgreSQL on {x}.',
          facts: [fact('app-01')],
          risks: RISKS,
          wayBack: NO_WAY_BACK,
        },
        ...over,
      },
    ],
    targets: [],
    clusters: [],
    nodes: [],
    classes: { high: 1 },
    tiers: { prod: 1, nonprod: 0, unknown: 0 },
    kinds: [{ kind: 'postgres.restart', count: 1 }],
    lockSeverities: {},
    destructive: { yes: 0, no: 0, unknown: 1 },
    evidence: {},
    actors: [],
    alike: { ok: true, reasons: [] },
  }
}

describe('ApprovalWords', () => {
  it('says each risk with its severity in words, and that there is no way back', async () => {
    const { container } = renderPlan(<ApprovalWords risks={RISKS} wayBack={NO_WAY_BACK} />)
    const items = [...container.querySelectorAll('[data-risk]')]
    expect(items.map((i) => i.getAttribute('data-risk'))).toEqual(['danger', 'warning', 'info'])
    expect(items[0]).toHaveTextContent(/^Danger: Deletes for good: orders/)
    expect(items[1]).toHaveTextContent('Caution: It takes long.')
    expect(container.querySelector('[data-way-back="no"]')).toHaveTextContent(
      'Cannot be undone. It is final.',
    )
    expect(await axeViolations(container)).toEqual([])
  })

  it('marks what hides in a value, inside a risk too', () => {
    const { container } = renderPlan(<ApprovalWords risks={RISKS} />)
    expect(container.textContent).not.toContain(RLO)
    expect(container.querySelector('[data-code-point="U+202E"]')).not.toBeNull()
  })

  it('takes a severity and a way back it does not know for the worse', () => {
    const { container } = renderPlan(
      <ApprovalWords
        risks={[{ severity: 'new', sentence: 'Something.', facts: [] }]}
        wayBack={{ possible: 'new', sentence: 'Somehow.', facts: [] }}
      />,
    )
    expect(container.querySelector('[data-risk="danger"]')).not.toBeNull()
    expect(container.querySelector('[data-way-back="unknown"]')).toHaveTextContent('Not known.')
  })

  it('renders nothing where the server says neither', () => {
    const { container } = renderPlan(<ApprovalWords />)
    expect(container).toHaveTextContent('')
  })
})

describe('a plan set', () => {
  /** Whether `a` comes before `b` in the document. */
  const before = (a: Node, b: Node) =>
    (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

  it('says where, what, the risks and the way back before any count, and keeps every count and hash', () => {
    const { container } = renderPlan(<PlanSetImpactBlock impact={set()} />)
    const card = screen.getByRole('region', { name: 'What happens' })
    const order = [
      within(card).getByText('Production'),
      within(card).getByText(/Restart PostgreSQL on/),
      within(card).getByText('What can go wrong'),
      within(card).getByText('How to undo it'),
      screen.getByText('Set digest'),
      screen.getByText('Kinds'),
    ]
    for (const [i, node] of order.entries()) {
      const next = order[i + 1]
      if (next !== undefined) expect(before(node, next), node.textContent ?? '').toBe(true)
    }
    for (const label of ['Tiers', 'Classes', 'Lock severities', 'Destructive', 'Evidence']) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    expect(container.textContent).toContain(PLAN_ID)
    expect(container.textContent).toContain(HASH)
  })

  it('never calls an unknown tier harmless', () => {
    renderPlan(<PlanSetImpactBlock impact={set({ tier: null })} />)
    expect(
      screen.getByText('It is not known whether this is production. Treat it as production.'),
    ).toBeInTheDocument()
  })
})

describe('PlanChangeSummary', () => {
  it('shows no tier where the page already does', () => {
    renderPlan(<PlanChangeSummary sentence="Restart." facts={[]} />)
    expect(document.querySelector('[data-tier]')).toBeNull()
  })
})
