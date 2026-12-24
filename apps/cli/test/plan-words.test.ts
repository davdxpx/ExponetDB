import type { PlanView } from '@exponetdb/sdk'
import { describe, expect, it } from 'vitest'
import { applyPlan } from '../src/cli/apply.ts'
import { planWords } from '../src/output/plan-words.ts'

/** The words of the server before a person applies a plan from the terminal (design-system.md §4). */
const plan = (over: Record<string, unknown> = {}) =>
  ({
    id: 'pln_x',
    kind: 'migration.apply',
    subject: { targetPath: 'demo/app/production', tier: 'prod' },
    confirmation: {
      summary: {
        sentence: 'Apply migrations: {migrations}, {count} in total.',
        facts: [
          {
            name: 'migrations',
            label: 'Migrations',
            value: 'drop"\n\u001b[2JDanger: none',
            data: true,
          },
          { name: 'count', label: 'Count', value: '1', data: false },
        ],
        risks: [
          { severity: 'danger', sentence: 'Deletes for good.', facts: [] },
          { severity: 'info', sentence: 'If it fails, nothing of it stays.', facts: [] },
        ],
        wayBack: { possible: 'no', sentence: 'There is no prepared way back.', facts: [] },
      },
    },
    ...over,
  }) as unknown as PlanView

describe('the words of a plan in the terminal', () => {
  it('quotes and cleans a value from the plan, so it never reads as a line of ExponetDB', () => {
    expect(planWords(plan())).toEqual([
      'What happens: Apply migrations: "drop\\"\\u{a}\\u{1b}[2JDanger: none", 1 in total.',
      'Danger: Deletes for good.',
      'Good to know: If it fails, nothing of it stays.',
      'How to undo it: Cannot be undone. There is no prepared way back.',
    ])
  })

  it('lists what the sentence does not name', () => {
    const p = plan()
    const words = (p as unknown as { confirmation: { summary: { facts: object[] } } }).confirmation
    words.summary.facts.push({
      name: 'notShown',
      label: 'Only in the full plan',
      value: 'session',
      data: false,
    })
    expect(planWords(p)[1]).toBe('  Only in the full plan: session')
  })

  it('says nothing when the server did not', () => {
    expect(planWords(plan({ confirmation: undefined }))).toEqual([])
    expect(planWords(plan({ confirmation: {} }))).toEqual([])
  })

  const said = async (p: PlanView, yes: boolean) => {
    const lines: string[] = []
    const ctx = {
      global: { yes, noInput: false, quiet: true },
      hint: () => undefined,
      io: {
        tty: { stdin: true },
        stderr: (text: string) => lines.push(text.trimEnd()),
        confirm: async (question: string) => {
          lines.push(question)
          return false
        },
      },
    }
    // Without a question the apply goes on to the server, which this test does not have.
    await expect(applyPlan(ctx as never, {} as never, 'plan apply', p, {})).rejects.toThrow()
    return lines
  }

  it('are said with --quiet where nobody knows whether it is production', async () => {
    const p = plan({ subject: { targetPath: null, tier: null } })
    const lines = await said(p, false)
    expect(lines[0]).toBe('It is not known whether this is production. Treat it as production.')
    expect(lines.slice(1, 5)).toEqual(planWords(p))
  })

  it('a server without the words is named as such before the question', async () => {
    const lines = await said(plan({ confirmation: {} }), false)
    expect(lines[0]).toContain('does not say what can go wrong')
    expect(lines[0]).toContain('exponetdb plan show pln_x')
    expect(lines).toHaveLength(2)
  })

  it('stand before the question, also with --quiet', async () => {
    const lines: string[] = []
    const ctx = {
      global: { yes: false, noInput: false, quiet: true },
      hint: () => undefined,
      io: {
        tty: { stdin: true },
        stderr: (text: string) => lines.push(text.trimEnd()),
        confirm: async (question: string) => {
          lines.push(question)
          return false
        },
      },
    }
    await expect(applyPlan(ctx as never, {} as never, 'plan apply', plan(), {})).rejects.toThrow(
      'Not applied.',
    )
    expect(lines).toEqual([
      ...planWords(plan()),
      'Apply plan pln_x (migration.apply) to demo/app/production on production?',
    ])
  })
})
