import '@testing-library/jest-dom/vitest'
import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import {
  type MigrationAnalysisView,
  PlanAnalysisBlock,
} from '../../src/plan/plan-analysis-block.tsx'
import { axeViolations } from '../support/axe.ts'
import { RLO, renderPlan, ZWSP } from './support.tsx'

afterEach(cleanup)

const MIGRATION: MigrationAnalysisView = {
  migrationId: '01JABCDEFGHJKMNPQRSTVWXYZ0',
  name: `add_orders${RLO}`,
  compatibility: { declared: 'additive', observed: 'destructive', disagree: true },
  lockSeverity: 'critical',
  statements: [
    {
      index: 0,
      line: 1,
      kind: 'CREATE TABLE',
      lock: 'none',
      compatibility: 'additive',
      rewrite: 'none',
      transactional: true,
      coverage: 'derived',
    },
    {
      index: 1,
      line: 4,
      kind: 'DROP TABLE',
      lock: { mode: 'ACCESS EXCLUSIVE', severity: 'critical' },
      compatibility: 'destructive',
      rewrite: 'none',
      transactional: true,
      coverage: 'derived',
    },
    {
      index: 2,
      line: 7,
      kind: 'CREATE INDEX CONCURRENTLY',
      lock: 'none',
      compatibility: 'unknown',
      rewrite: 'possible',
      transactional: false,
      coverage: 'underived',
    },
  ],
  drops: [`public.users${ZWSP}`],
  rewrites: [{ relation: 'public.orders', rows: 1_200_000, bytes: null }],
  rollback: { available: false },
  checksum: `sha256:c1:${'0f'.repeat(32)}`,
}

function statementRow(index: number): HTMLTableRowElement {
  const row = document.querySelector(`tr[data-statement="${index}"]`)
  if (!(row instanceof HTMLTableRowElement)) throw new Error(`no statement ${index}`)
  return row
}

describe('PlanAnalysisBlock', () => {
  it('lists every statement with its line, kind, lock, compatibility, rewrite and classes', async () => {
    renderPlan(
      <PlanAnalysisBlock
        overall={{
          compatibility: 'destructive',
          lockSeverity: 'critical',
          destructive: true,
          nontransactional: true,
        }}
        migrations={[MIGRATION]}
      />,
    )
    const drop = statementRow(1)
    expect(drop).toHaveTextContent('#2')
    expect(drop).toHaveTextContent('4')
    expect(drop).toHaveTextContent('DROP TABLE')
    expect(drop).toHaveTextContent('ACCESS EXCLUSIVE')
    expect(drop).toHaveTextContent('Destructive')
    expect(drop).toHaveAttribute('data-destructive')
    expect(drop.querySelector('[data-classification="destructive"]')).not.toBeNull()
    const concurrent = statementRow(2)
    expect(concurrent).toHaveTextContent('Rewrite')
    expect(concurrent).toHaveTextContent('Non-transactional')
    expect(screen.getByText('Yes: the plan drops objects')).toBeInTheDocument()
    expect(await axeViolations()).toEqual([])
  })

  it('says a lock on a table the migration creates waits for nobody (MIG F-12)', () => {
    renderPlan(
      <PlanAnalysisBlock
        overall={null}
        migrations={[
          {
            ...MIGRATION,
            statements: [
              {
                index: 0,
                line: 3,
                kind: 'CREATE INDEX',
                lock: { mode: 'SHARE', severity: 'medium', onNewTable: true },
                compatibility: 'additive',
                rewrite: 'none',
                transactional: true,
                coverage: 'derived',
              },
            ],
          },
        ]}
      />,
    )
    const row = statementRow(0)
    expect(row).toHaveTextContent('SHARE')
    expect(row.querySelector('[data-lock-on-new-table]')).toHaveTextContent(
      'on a table this migration creates; waits for nobody',
    )
    cleanup()
    renderPlan(<PlanAnalysisBlock overall={null} migrations={[MIGRATION]} />)
    expect(document.querySelector('[data-lock-on-new-table]')).toBeNull()
  })

  it('never shows a lock or a class it could not derive as safe', () => {
    renderPlan(<PlanAnalysisBlock overall={null} migrations={[MIGRATION]} />)
    // A derived statement without a lock: none.
    expect(statementRow(0).cells[3]).toHaveTextContent('None')
    // A statement the analysis could not derive: its missing lock is not known, not "none".
    expect(statementRow(2).cells[3]).toHaveTextContent('not known (not fully analyzed)')
    expect(statementRow(2).cells[4]).toHaveTextContent('not known')
    expect(statementRow(2).cells[4]).not.toHaveTextContent('Additive')
  })

  it('shows the migration name, the drops and the rewrites as untrusted text', () => {
    renderPlan(<PlanAnalysisBlock overall={null} migrations={[MIGRATION]} />)
    const section = document.querySelector('section[data-migration]') as HTMLElement
    expect(section).toHaveTextContent('⟨U+202E⟩')
    expect(section).toHaveTextContent('⟨U+200B⟩')
    expect(section.textContent).not.toContain(RLO)
    expect(section.textContent).not.toContain(ZWSP)
    expect(section.querySelector('li.destructive')).toHaveTextContent('public.users')
    expect(section).toHaveTextContent('about 1,200,000 rows, size not known (estimate)')
    expect(section).toHaveTextContent('(they disagree)')
    expect(section).toHaveTextContent('None: a failure is not undone automatically')
    expect(section.querySelector('code')?.textContent).toBe(MIGRATION.checksum)
  })

  it('shows the work on existing rows, who waits, and the measured time', async () => {
    renderPlan(
      <PlanAnalysisBlock
        overall={null}
        migrations={[
          {
            ...MIGRATION,
            rowWork: {
              items: [
                {
                  statement: 1,
                  relation: `public.orders${ZWSP}`,
                  work: 'rewrite',
                  bytes: 1_610_612_736,
                  rows: 1_200_000,
                  extraBytes: 2_147_483_648,
                  blocks: 'everything',
                },
                {
                  statement: 2,
                  relation: 'public.items',
                  work: 'index',
                  bytes: null,
                  rows: null,
                  extraBytes: null,
                  blocks: 'writes',
                },
              ],
              more: 3,
            },
            evidenceRun: { appliedAt: '2026-12-22T10:00:00.000Z', durationMs: 3240, bytes: 1024 },
          },
        ]}
      />,
    )
    const [first, second] = [...document.querySelectorAll('[data-row-work]')]
    expect(first).toHaveTextContent(
      'Statement 1 rewrites all of public.orders⟨U+200B⟩ hidden character U+200B, zero width space 1.5 GiB, about 1,200,000 rows; needs about 2.0 GiB more space until COMMIT (estimate); reads and writes of the table wait meanwhile',
    )
    expect(second).toHaveTextContent(
      'Size not known; the size of the new index is not known; writes to the table wait meanwhile, reads go on',
    )
    const section = document.querySelector('section[data-migration]') as HTMLElement
    expect(section).toHaveTextContent('and 3 more')
    expect(section).toHaveTextContent('3.2 s (its tables there: 1.0 KiB today)')
    expect(section).not.toHaveTextContent('Table rewrites (estimate)')
    expect(await axeViolations()).toEqual([])
  })

  it('says "not known" for every value the analysis does not have', async () => {
    renderPlan(
      <PlanAnalysisBlock
        overall={{
          compatibility: 'unknown',
          lockSeverity: null,
          destructive: null,
          nontransactional: null,
        }}
        migrations={[
          {
            migrationId: '01JABCDEFGHJKMNPQRSTVWXYZ1',
            name: null,
            compatibility: null,
            lockSeverity: 'unknown',
            statements: [
              {
                index: 0,
                line: null,
                kind: null,
                lock: null,
                compatibility: null,
              },
            ],
            drops: null,
            rewrites: null,
            rollback: null,
            checksum: null,
          },
        ]}
      />,
    )
    const facts = document.querySelectorAll('[data-fact] dd')
    for (const fact of facts) expect(fact).toHaveTextContent('not known')
    const row = statementRow(0)
    for (const cell of [...row.cells].slice(1)) expect(cell).toHaveTextContent('not known')
    expect(screen.queryByText('Nothing')).toBeNull()
    expect(screen.queryByText('No objects dropped')).toBeNull()
    expect(await axeViolations()).toEqual([])
  })

  it('says "not known" when the whole analysis is missing', () => {
    renderPlan(<PlanAnalysisBlock overall={null} migrations={null} />)
    expect(screen.getByText(/The overall analysis is/)).toHaveTextContent('not known')
    expect(screen.getByText(/The analysis per migration is/)).toHaveTextContent('not known')
  })

  it('says "Nothing" only when the server listed no drops', () => {
    renderPlan(<PlanAnalysisBlock overall={null} migrations={[{ ...MIGRATION, drops: [] }]} />)
    const drops = document.querySelector('[data-fact="drops"] dd')
    expect(drops).toHaveTextContent('Nothing')
  })

  it('names the lock behind the strongest lock, and why one on a new table does not count (N-07)', async () => {
    const overall = {
      compatibility: 'additive',
      lockSeverity: 'none',
      destructive: false,
      nontransactional: false,
      strongestLock: {
        migrationId: MIGRATION.migrationId,
        statement: 2,
        mode: 'SHARE',
        severity: 'high',
        on: `public.notes${RLO}`,
        onNewTable: true,
      },
    }
    renderPlan(<PlanAnalysisBlock overall={overall} migrations={[MIGRATION]} />)
    const taken = document.querySelector('[data-fact="overall-lock-taken"] dd') as HTMLElement
    expect(taken).toHaveTextContent('SHARE')
    expect(taken).toHaveTextContent('statement 2')
    expect(taken).toHaveTextContent('does not count toward the strongest lock')
    expect(taken.querySelector('[data-strongest-lock="new-table"]')).not.toBeNull()
    expect(taken.textContent).not.toContain(RLO)
    expect(await axeViolations()).toEqual([])
    cleanup()

    renderPlan(
      <PlanAnalysisBlock overall={{ ...overall, strongestLock: null }} migrations={[MIGRATION]} />,
    )
    expect(document.querySelector('[data-fact="overall-lock-taken"] dd')).toHaveTextContent(
      'No statement takes a lock',
    )
    cleanup()
    // A plan made before carries no strongestLock: no row at all.
    const { strongestLock: _omit, ...older } = overall
    renderPlan(<PlanAnalysisBlock overall={older} migrations={[MIGRATION]} />)
    expect(document.querySelector('[data-fact="overall-lock-taken"]')).toBeNull()
  })

  it('says when the relation sizes were not read, so a missing estimate is not "no rewrite"', () => {
    renderPlan(
      <PlanAnalysisBlock
        overall={null}
        migrations={[{ ...MIGRATION, sizes: { read: false, reason: 'size_read_failed' } }]}
      />,
    )
    const sizes = document.querySelector('[data-fact="sizes"] dd') as HTMLElement
    expect(sizes).toHaveTextContent('not known')
    expect(sizes).toHaveTextContent('size_read_failed')
    cleanup()
    renderPlan(<PlanAnalysisBlock overall={null} migrations={[MIGRATION]} />)
    expect(document.querySelector('[data-fact="sizes"]')).toBeNull()
  })

  describe('a rollback plan (REV-WEB1 R5-1, R5-2)', () => {
    const safetyText = () =>
      document.querySelector('[data-fact="rollback-safety"] dd') as HTMLElement
    const dependentsText = () =>
      document.querySelector('[data-fact="rollback-dependents"] dd') as HTMLElement

    for (const [safety, words] of [
      ['safe', 'Safe: reverses the structure without losing data'],
      ['lossy', 'Lossy: reverses the structure but discards data'],
      ['unsafe', 'Unsafe: cannot restore the previous state'],
    ] as const) {
      it(`names the declared safety ${safety} as the approver reads it`, async () => {
        renderPlan(
          <PlanAnalysisBlock
            overall={null}
            migrations={[MIGRATION]}
            rollback={{ safety, dependents: 0 }}
          />,
        )
        expect(safetyText()).toHaveTextContent(words)
        expect(safetyText().querySelector(`[data-rollback-safety="${safety}"]`)).not.toBeNull()
        expect(await axeViolations()).toEqual([])
      })
    }

    it('counts the dependents, and says when there are none or it is not known', () => {
      renderPlan(
        <PlanAnalysisBlock
          overall={null}
          migrations={[]}
          rollback={{ safety: null, dependents: 2 }}
        />,
      )
      expect(dependentsText()).toHaveTextContent('2 applied migrations depend on this one')
      expect(safetyText()).toHaveTextContent('Not declared by the bundle')
      cleanup()
      renderPlan(
        <PlanAnalysisBlock
          overall={null}
          migrations={[]}
          rollback={{ safety: 'safe', dependents: 0 }}
        />,
      )
      expect(dependentsText()).toHaveTextContent('None: no applied migration depends on this one')
      cleanup()
      renderPlan(
        <PlanAnalysisBlock
          overall={null}
          migrations={[]}
          rollback={{ safety: 'safe', dependents: null }}
        />,
      )
      expect(dependentsText()).toHaveTextContent('not known')
    })

    it('shows no rollback facts on a plan that is not a rollback', () => {
      renderPlan(<PlanAnalysisBlock overall={null} migrations={[MIGRATION]} />)
      expect(document.querySelector('[data-fact="rollback-safety"]')).toBeNull()
      expect(document.querySelector('[data-fact="rollback-dependents"]')).toBeNull()
    })

    it('says nothing about an agreement the rollback contract does not have', () => {
      const unknown = {
        ...MIGRATION,
        compatibility: { declared: 'destructive', observed: 'destructive', disagree: null },
      }
      renderPlan(
        <PlanAnalysisBlock
          overall={null}
          migrations={[
            { ...unknown, compatibility: { ...unknown.compatibility, agreementApplies: false } },
          ]}
          rollback={{ safety: 'lossy', dependents: 0 }}
        />,
      )
      const compatibility = document.querySelector('[data-fact="compatibility"] dd') as HTMLElement
      expect(compatibility).not.toHaveTextContent('agreement')
      cleanup()
      // Other kinds keep the wording.
      renderPlan(<PlanAnalysisBlock overall={null} migrations={[unknown]} />)
      expect(document.querySelector('[data-fact="compatibility"] dd')).toHaveTextContent(
        '(agreement not known)',
      )
    })
  })
})
