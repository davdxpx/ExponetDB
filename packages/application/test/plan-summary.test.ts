import type { Queryable } from '@exponetdb/control-store'
import type { PlanRecord } from '@exponetdb/operations'
import { describe, expect, it } from 'vitest'
import { planSummary } from '../src/plan-summary.ts'

/**
 * The summary of a migration plan names its migrations (maturation round 2,
 * UXT-5 N3): two production changes waiting for approval differ on the
 * queue without opening them. The migration branch reads nothing from the
 * database, so a refusing stub proves it.
 */
const refuse = {
  query: () => {
    throw new Error('no database read expected')
  },
} as unknown as Queryable

function migrationPlan(names: readonly string[]): PlanRecord {
  return {
    planId: 'pln_01M969TV2ZSQF76DTK1NA6PF2X',
    kind: 'migration.apply',
    kindVersion: 1,
    actionClass: 'high',
    state: 'active',
    decision: 'require',
    planHash: `sha256:${'a'.repeat(64)}`,
    policyVersion: `sha256:pv1:${'b'.repeat(64)}`,
    actor: { kind: 'human', identityId: null, client: 'mcp', clientId: null },
    expiresAt: new Date(0),
    body: {
      subject: { targetPath: 'demo/app/production' },
      content: {
        migrations: names.map((name, i) => ({
          migrationId: `01M969TV2ZSQF76DTK1NA6PF${i}X`,
          name,
        })),
      },
    },
  } as unknown as PlanRecord
}

describe('planSummary of a migration plan', () => {
  it('names the migrations and the target, each as untrusted data', async () => {
    const summary = await planSummary(refuse, migrationPlan(['add-order-note']))
    expect(summary.sentence).toBe(
      'Change the database {target} with prepared steps (migrations): {migrations}.',
    )
    expect(summary.facts).toEqual([
      { name: 'migrations', label: 'Migrations', value: 'add-order-note', data: true },
      { name: 'target', label: 'Target', value: 'demo/app/production', data: true },
      { name: 'count', label: 'Number of migrations', value: '1', data: false },
    ])
    const other = await planSummary(refuse, migrationPlan(['add-customer-tag']))
    expect(other.facts[0]?.value).toBe('add-customer-tag')
  })

  it('lists at most five names and counts the rest', async () => {
    const summary = await planSummary(refuse, migrationPlan(['a', 'b', 'c', 'd', 'e', 'f', 'g']))
    expect(summary.facts[0]?.value).toBe('a, b, c, d, e and 2 more')
    expect(summary.facts.find((f) => f.name === 'count')?.value).toBe('7')
  })
})

describe('planSummary of giving up a stopped migration', () => {
  const plan = (cleanup: unknown, stopped: Record<string, unknown>) =>
    ({
      ...migrationPlan(['add-order-index']),
      kind: 'migration.give_up',
      body: {
        ...migrationPlan(['add-order-index']).body,
        content: {
          migrations: [{ migrationId: '01M969TV2ZSQF76DTK1NA6PF0X', name: 'add-order-index' }],
          giveUp: { finishedCount: 2, cleanup, stopped },
        },
      },
    }) as unknown as PlanRecord

  it('says that it stays not applied, what stays and which index goes', async () => {
    const summary = await planSummary(
      refuse,
      plan({ indexOid: '4711', schema: 'app', name: 'orders_idx' }, { nothingElseLeft: true }),
    )
    expect(summary.sentence).toBe(
      'Give up the stopped migration {migration} on {target}: it stays not applied, and what finished ({finished} statements) stays; the invalid index {index} is dropped.',
    )
    expect(summary.facts.map((f) => [f.name, f.value, f.data])).toEqual([
      ['migration', 'add-order-index', true],
      ['target', 'demo/app/production', true],
      ['finished', '2', false],
      ['index', 'app.orders_idx', true],
    ])
  })

  it('names an INVALID index that stays', async () => {
    const summary = await planSummary(
      refuse,
      plan(null, { nothingElseLeft: true, invalidIndex: { schema: 'app', name: 'orders_idx' } }),
    )
    expect(summary.facts.at(-1)).toMatchObject({
      name: 'kept',
      value: 'app.orders_idx',
      data: true,
    })
  })

  it('says what cannot be proven', async () => {
    const summary = await planSummary(refuse, plan(null, { nothingElseLeft: false }))
    expect(summary.sentence).not.toContain('{index}')
    expect(summary.facts.at(-1)?.name).toBe('unproven')
  })
})

describe('planSummary of a role in one product or project', () => {
  const PERSON = 'idn_01M969TV2ZSQF76DTK1NA6PF2X'
  const HELPER = 'idn_01M969TV2ZSQF76DTK1NA6PF3X'
  const PROJECT = 'prj_01M969TV2ZSQF76DTK1NA6PF4X'

  /** Names as the database gives them: a person without a name shows the address when asked to. */
  const names = {
    query: async (_name: string, sql: string, [id]: readonly string[]) => {
      const person = id === PERSON ? 7 : 8
      const name = sql.includes('registry.projects')
        ? 'shop/web'
        : sql.includes('email')
          ? `person${person}@example.test`
          : `human #${person}`
      return {
        rows: sql.includes('auth.role_bindings')
          ? []
          : [{ textOrNull: () => name, text: () => 'human' }],
      }
    },
  } as unknown as Queryable

  const rolePlan = (
    kind: string,
    subject: Record<string, unknown>,
    analysis: Record<string, unknown>,
  ) =>
    ({
      ...migrationPlan([]),
      kind,
      body: {
        subject,
        content: {
          identityId: PERSON,
          roleId: 'admin',
          scope: { kind: 'project', projectId: PROJECT },
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
        analysis,
      },
    }) as unknown as PlanRecord

  it('says who has to approve it and why it ends, without an address', async () => {
    const summary = await planSummary(
      names,
      rolePlan(
        'access.role_binding.create',
        { projectId: PROJECT },
        { needsApprovalAbove: true, endsWithGiver: true },
      ),
    )
    const value = (name: string) => summary.facts.find((f) => f.name === name)?.value
    expect(value('person')).toBe('human #7')
    expect(value('approvedAbove')).toContain('somebody whose role reaches further')
    expect(value('endReason')).toContain('own role ends then')
    expect(JSON.stringify(summary)).not.toContain('@example.test')
  })

  it('names the roles a person gave there and warns that they stay', async () => {
    const rolesGiven = Array.from({ length: 12 }, () => ({
      identityId: HELPER,
      roleId: 'viewer',
      scopeKind: 'project',
      scopeId: PROJECT,
    }))
    const plan = (subject: Record<string, unknown>, more: boolean) =>
      rolePlan('access.role_binding.delete', subject, { rolesGiven, moreRolesGiven: more })
    const summary = await planSummary(names, plan({ projectId: PROJECT }, false))
    expect(summary.facts).toHaveLength(12)
    expect(summary.facts.find((f) => f.name === 'rolesGiven1')?.value).toBe(
      'human #8: viewer on project shop/web',
    )
    const stays = summary.risks?.find((r) => r.sentence.includes('stay: {rolesGiven}'))
    expect(stays).toMatchObject({ severity: 'warning', facts: [{ value: '12', data: false }] })
    expect(JSON.stringify(summary)).not.toContain('@example.test')

    const many = await planSummary(names, plan({ projectId: PROJECT }, true))
    expect(JSON.stringify(many.risks)).toContain('more than 12')
    // The plan of an administrator of the whole installation keeps showing addresses.
    expect(JSON.stringify(await planSummary(names, plan({}, false)))).toContain('@example.test')
  })

  it('warns of no roles that stay when there are none', async () => {
    const summary = await planSummary(names, rolePlan('access.role_binding.delete', {}, {}))
    expect(JSON.stringify(summary.risks)).not.toContain('rolesGiven')
  })
})
