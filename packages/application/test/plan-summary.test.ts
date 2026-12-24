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
    expect(summary.sentence).toBe('Apply migrations: {migrations} on {target}.')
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

describe('planSummary of a change of the members of a cluster', () => {
  const factsOf = async (kind: string, analysis: object) =>
    (
      await planSummary(
        { query: async () => ({ rows: [] }) } as never,
        {
          ...migrationPlan([]),
          kind,
          body: { subject: { clusterId: 'cls_01M969TV2ZSQF76DTK1NA6PF2X' }, content: {}, analysis },
        } as unknown as PlanRecord,
      )
    ).facts

  it.each([
    [
      'reported',
      '2026-12-24T06:00:00.000Z',
      'Its node reported the cluster when it last connected (2026-12-24T06:00:00.000Z). The removal leaves the data on the server.',
    ],
    [
      'not_reported',
      '2026-12-24T06:00:00.000Z',
      'Its node did not report the cluster when it last connected (2026-12-24T06:00:00.000Z). That does not prove that the data is gone.',
    ],
    ['unknown', null, 'Unknown: no node of the server answers.'],
  ])('says whether the cluster is still on the server (%s)', async (state, reportedAt, value) => {
    const facts = await factsOf('registry.cluster.member.remove', {
      clusterOnServer: { state, nodeId: null, reportedAt },
    })
    expect(facts).toContainEqual({
      name: 'clusterOnServer',
      label: 'Cluster still on the server',
      value,
      data: false,
    })
  })

  it('says that drills do not run on the new member, when the policy names it', async () => {
    const names = async (restoreDrillsRefused: boolean) =>
      (await factsOf('registry.cluster.member.add', { restoreDrillsRefused })).map((f) => f.name)
    expect(await names(true)).toContain('restoreDrillsRefused')
    expect(await names(false)).not.toContain('restoreDrillsRefused')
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
