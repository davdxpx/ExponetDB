import { PlanSummarySchema } from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import type { JsonObject } from '@exponetdb/kernel'
import type { PlanRecord } from '@exponetdb/operations'
import { describe, expect, it } from 'vitest'
import { planSummary } from '../src/plan-summary.ts'
import { listText, PLAN_WORDS } from '../src/plan-words.ts'

/** The approval words of a stored plan: what happens, what can go wrong, how it is undone. */

/** A Control Store that knows no name: ids stay ids. */
const nameless = { query: async () => ({ rows: [] }) } as unknown as Queryable

const CLUSTER = 'cls_01M969TV2ZSQF76DTK1NA6PF2X'

function plan(
  kind: string,
  content: JsonObject = {},
  analysis: JsonObject = {},
  over: { subject?: JsonObject; policy?: JsonObject } = {},
): PlanRecord {
  return {
    planId: 'pln_01M969TV2ZSQF76DTK1NA6PF2X',
    kind,
    body: {
      subject: over.subject ?? { clusterId: CLUSTER, tier: 'prod' },
      content,
      analysis,
      ...(over.policy === undefined ? {} : { policy: over.policy }),
    },
  } as unknown as PlanRecord
}

const words = (...args: Parameters<typeof plan>) => planSummary(nameless, plan(...args))

/** Every `{name}` of a sentence is one of its facts. */
function expectFilled(part: { sentence: string; facts: readonly { name: string }[] }, of: string) {
  for (const [, name] of part.sentence.matchAll(/\{([A-Za-z]+)\}/g)) {
    expect(
      part.facts.map((f) => f.name),
      `${of}: ${part.sentence}`,
    ).toContain(name)
  }
}

function migration(over: JsonObject = {}, summary: JsonObject = {}, content: JsonObject = {}) {
  return words(
    'migration.apply',
    {
      migrations: [{ migrationId: 'm1', name: 'add-note' }],
      execution: { mode: 'transactional' },
      facts: { evidence: 'present' },
      ...content,
    },
    {
      perMigration: [
        {
          destructive: [],
          statements: [],
          rewriteRisk: [],
          underivedStatements: 0,
          rollback: { available: true, declaredSafety: 'safe' },
          ...over,
        },
      ],
      summary: { compatibility: 'additive', lockSeverity: 'low', destructive: false, ...summary },
    },
    { subject: { targetPath: 'demo/app/production', tier: 'prod' } },
  )
}

const says = (summary: Awaited<ReturnType<typeof words>>) =>
  (summary.risks ?? []).map((r) => `${r.severity}: ${r.sentence}`)

describe('the approval words of every kind', () => {
  for (const kind of [...Object.keys(PLAN_WORDS), 'some.new_kind']) {
    it(`${kind}: complete sentences, also when the plan says almost nothing`, async () => {
      for (const subject of [{}, { clusterId: CLUSTER }, { targetPath: 'demo/app/staging' }]) {
        const summary = await words(kind, {}, {}, { subject })
        PlanSummarySchema.parse(summary)
        expect(summary.risks?.length, kind).toBeGreaterThan(0)
        expect(summary.wayBack, kind).toBeDefined()
        expectFilled(summary, kind)
        for (const risk of summary.risks ?? []) expectFilled(risk, kind)
        if (summary.wayBack !== undefined) expectFilled(summary.wayBack, kind)
      }
    })
  }

  it('says that it does not know, for a kind without words', async () => {
    const summary = await words('some.new_kind')
    expect(says(summary)).toEqual([
      'danger: ExponetDB has no description of what can go wrong with this kind of change.',
    ])
    expect(summary.wayBack?.possible).toBe('unknown')
  })

  it('names the rules that emergency access switches off, first', async () => {
    const summary = await words(
      'postgres.reload',
      {},
      {},
      {
        policy: { overriddenRules: ['migration.staging-evidence'] },
      },
    )
    expect(summary.risks?.[0]).toEqual({
      severity: 'danger',
      sentence: 'Emergency access switches off these safety rules: {overridden}.',
      facts: [
        {
          name: 'overridden',
          label: 'Rules switched off',
          value: 'migration.staging-evidence',
          data: true,
        },
      ],
    })
  })
})

describe('the approval words of a migration', () => {
  it('a small tested change: no alarm, and a prepared way back', async () => {
    const summary = await migration()
    expect(says(summary)).toEqual([
      'info: It ran and was verified on the test environment first.',
      'info: If it fails while it runs, nothing of it stays. If only the check afterwards fails, the change stays.',
    ])
    expect(summary.wayBack?.possible).toBe('yes')
  })

  it('says what the statements are, because a name says only what the author called it', async () => {
    const alter = { kind: 'ALTER TABLE', lock: { severity: 'low', objects: ['app.orders'] } }
    const summary = await migration({ statements: [alter, alter, { kind: 'CREATE TYPE' }] })
    expect(summary.facts).toContainEqual({
      name: 'statements',
      label: 'What it runs',
      value: 'ALTER TABLE on app.orders (2 times), CREATE TYPE',
      data: true,
    })
  })

  it('counts the points that do not fit instead of cutting them unseen', async () => {
    const summary = await words(
      'migration.apply',
      { migrations: [{ name: 'a' }], execution: {}, facts: { evidence: 'missing' } },
      {
        perMigration: [
          {
            destructive: ['table a', 'view v'],
            statements: [
              { kind: 'TRUNCATE CASCADE', compatibility: 'destructive', lock: { objects: ['b'] } },
              { kind: 'DO', compatibility: 'unknown' },
              { kind: 'GRANT', compatibility: 'additive' },
              { kind: 'UPDATE', compatibility: 'data_rewrite' },
              { kind: 'ALTER TABLE', compatibility: 'destructive', lock: { objects: ['c'] } },
            ],
            rewriteRisk: [{ relation: 'c' }],
          },
        ],
        summary: { compatibility: 'unknown', lockSeverity: 'high' },
      },
      { policy: { overriddenRules: ['migration.lock-risk'] } },
    )
    expect(PlanSummarySchema.parse(summary).risks).toHaveLength(12)
    expect(summary.risks?.at(-1)).toMatchObject({
      sentence: '{more} more points are only in the full plan. Open it before you decide.',
      facts: [{ value: '2' }],
    })
  })

  it('names what is deleted, and says that a rollback does not bring data back', async () => {
    const summary = await migration(
      { destructive: ['table app.orders', 'index app.orders_i'] },
      { destructive: true, compatibility: 'destructive' },
    )
    expect(summary.risks?.[0]).toMatchObject({
      severity: 'danger',
      sentence: 'Deletes for good: {deleted}.',
      facts: [{ value: 'table app.orders', data: true }],
    })
    expect(summary.risks?.[1]).toMatchObject({
      sentence: 'Removes: {removed}.',
      facts: [{ value: 'index app.orders_i', data: true }],
    })
    expect(summary.wayBack).toMatchObject({
      possible: 'partly',
      sentence: expect.stringContaining('only from a backup'),
    })
  })

  it('a statement that deletes rows without dropping anything is a deletion too', async () => {
    const summary = await migration({}, { compatibility: 'destructive' })
    expect(says(summary)[0]).toBe('danger: Deletes, shortens or detaches data for good.')
    expect(summary.wayBack?.possible).toBe('partly')
  })

  it('a dropped index alone loses no data', async () => {
    const summary = await migration(
      {
        destructive: ['index app.orders_i'],
        statements: [{ kind: 'DROP INDEX', compatibility: 'potentially_breaking' }],
      },
      { destructive: true, compatibility: 'potentially_breaking' },
    )
    expect(says(summary).join()).not.toContain('for good')
    expect(summary.wayBack?.possible).toBe('yes')
  })

  it('names the locked tables, never one that the migration creates', async () => {
    const lock = (objects: string[], onNewTable: boolean) => ({
      compatibility: 'additive',
      lock: { mode: 'AccessExclusiveLock', severity: 'high', objects, onNewTable },
    })
    const summary = await migration(
      { statements: [lock(['app.new'], true), lock(['app.orders'], false)] },
      {
        lockSeverity: 'high',
        // The plan's own "strongest lock" is the first of equals: here the harmless one.
        strongestLock: { on: 'app.new', severity: 'high', onNewTable: true },
      },
    )
    expect(summary.risks?.[0]).toMatchObject({
      severity: 'danger',
      sentence: 'Applications that use {locked} may have to wait until this is done.',
      facts: [{ value: 'app.orders' }],
    })
  })

  it.each([
    ['missing', 'have not run on the test environment'],
    ['unverified', 'was not verified there'],
    ['unreachable', 'could not read the test environment'],
    ['something_new', 'does not say whether this was tried'],
  ])('evidence %s is a danger', async (evidence, expected) => {
    const summary = await migration({}, {}, { facts: { evidence } })
    expect(summary.risks?.[0]?.severity).toBe('danger')
    expect(summary.risks?.[0]?.sentence).toContain(expected)
  })

  it('says plainly when nothing is prepared to go back', async () => {
    const summary = await migration({ rollback: { available: false, declaredSafety: null } })
    expect(summary.wayBack).toMatchObject({
      possible: 'no',
      sentence: expect.stringContaining('There is no prepared way back.'),
    })
  })

  it('never calls a rollback safe that its author did not', async () => {
    for (const declaredSafety of ['lossy', 'unsafe', null]) {
      const summary = await migration({ rollback: { available: true, declaredSafety } })
      expect(summary.wayBack?.possible, String(declaredSafety)).toBe('partly')
    }
  })

  it('says when a failure leaves something behind', async () => {
    const summary = await migration({}, {}, { execution: { mode: 'nontransactional' } })
    expect(says(summary)).toContain(
      'warning: If it fails halfway, a part of it stays and a person has to continue it.',
    )
  })

  it('does not claim anything about a plan without an analysis', async () => {
    const summary = await words('migration.apply', {}, {}, { subject: { tier: 'prod' } })
    expect(summary.wayBack?.possible).toBe('unknown')
    expect(says(summary).join()).toContain('cannot tell whether this changes or deletes')
    expect(says(summary).join()).toContain('could not tell which tables')
  })
})

describe('a plan that says it differently than a glance would', () => {
  it('a resumed migration says what its remaining statements do', async () => {
    const summary = await words(
      'migration.resume',
      { facts: { compatibility: 'destructive', lockSeverity: 'critical' } },
      { fromStatement: 1, statements: 3, cleanup: 'app.orders_i' },
      { subject: { targetPath: 'demo/app/production', tier: 'prod' } },
    )
    expect(says(summary)).toEqual([
      'danger: The remaining statements delete or shorten data for good, or remove objects.',
      'danger: Applications that use its tables may have to wait until this is done.',
      'danger: This plan does not list the remaining statements. They can also change who may read or change data. Read them before you approve.',
      'warning: First removes the unfinished index {cleanup}.',
      'warning: Applications that still expect the old structure may fail afterwards.',
      'warning: It stopped halfway before and can stop again. It goes on at statement {from} of {total}.',
      'warning: Each finished statement stays, also when a later one fails.',
    ])
  })

  it('counts the statement a resume goes on at from 1', async () => {
    const at = async (fromStatement: number) =>
      (await words('migration.resume', {}, { fromStatement, statements: 3 })).risks?.map(
        (r) => r.facts.find((f) => f.name === 'from')?.value ?? r.sentence,
      )
    expect(await at(1)).toContain('2')
    const done = await at(3)
    expect(done).toContain(
      'All statements have run already. Only the check and the record are missing.',
    )
    expect(done?.join()).not.toContain('does not list the remaining statements')
  })

  it('shows a role that is named like its cluster', async () => {
    const summary = await words(
      'credential.rotate',
      { clusterId: CLUSTER, displayName: 'app', roleName: 'app' },
      {},
      { subject: { clusterId: CLUSTER } },
    )
    expect(summary.facts).toContainEqual({
      name: 'roleName',
      label: 'Role name',
      value: 'app',
      data: true,
    })
  })

  it('a name never reads as a second setting', async () => {
    const summary = await words('registry.environment.update', {
      changes: { displayName: 'Prod, tier=nonprod' },
    })
    expect(summary.facts.find((f) => f.name === 'changes')?.value).toBe(
      'displayName="Prod, tier=nonprod"',
    )
  })

  it('a role change names who gets the rights, and every attribute', async () => {
    const summary = await words(
      'postgres.roles.apply',
      {
        change: {
          steps: [
            { op: 'grant_membership', role: 'pg_read_all_data', member: 'app', admin: true },
            { op: 'alter_role', role: 'web', attributes: { bypassrls: true, login: null } },
          ],
        },
      },
      { steps: [{ classification: 'critical' }, { classification: 'high' }] },
    )
    expect(summary.facts.find((f) => f.name === 'steps')?.value).toBe(
      'app gets the rights of pg_read_all_data and may pass them on, change web (bypassrls on)',
    )
    expect(summary.risks?.[0]?.facts[0]?.value).toBe(
      'app gets the rights of pg_read_all_data and may pass them on',
    )
  })

  it.each([
    ['target.decommission', 'cannot be registered again while it has it'],
    ['node.config.update', 'cannot be accepted again'],
  ])('%s promises no way back that ExponetDB refuses', async (kind, expected) => {
    const summary = await words(kind)
    expect(summary.wayBack?.possible).toBe('no')
    expect(summary.wayBack?.sentence).toContain(expected)
  })

  it('a missing record of applied migrations is a danger: they can run again', async () => {
    const summary = await words('ledger.reconcile', { counts: { missing: 2 } })
    expect(summary.risks?.[0]).toMatchObject({ severity: 'danger', facts: [{ value: '2' }] })
  })

  it('shows the values a settings change replaces, and what it may not show', async () => {
    const summary = await words(
      'postgres.config.apply',
      { change: { changes: [{ name: 'work_mem', value: '64MB' }] } },
      {
        needsRestart: false,
        parameters: [
          { name: 'work_mem', current: '4MB' },
          { name: 'x.token', current: { withheld: 'sensitive' } },
        ],
      },
    )
    expect(summary.wayBack?.facts[0]?.value).toBe('work_mem = 4MB, x.token = (not shown)')
  })

  it('a restart whose observation is missing does not read as nothing going on', async () => {
    expect(says(await words('postgres.restart')).join()).toContain('does not say whether a backup')
  })

  it('names every other record the subject carries, never only the first', async () => {
    const environmentId = 'env_01M969TV2ZSQF76DTK1NA6PF2X'
    const projectId = 'prj_01M969TV2ZSQF76DTK1NA6PF2X'
    const summary = await words(
      'registry.execution_role_binding.set',
      { environmentId, projectId, roles: { owner: 'app' } },
      {},
      { subject: { environmentId, projectId, tier: 'prod' } },
    )
    expect(summary.facts.map((f) => f.value)).toEqual(
      expect.arrayContaining([environmentId, projectId]),
    )
  })
})

describe('the facts of a plan', () => {
  it('a restart names the connected roles, a running backup and standbys', async () => {
    const summary = await words(
      'postgres.restart',
      { clusterId: CLUSTER, change: {} },
      {
        observed: {
          connections: [{ role: 'shop_app', count: 12 }],
          activeBackups: 1,
          activeMaintenance: 0,
          replicationSlots: [{ name: 's', active: true }],
        },
      },
    )
    expect(summary.sentence).toBe('Restart PostgreSQL on {subject}.')
    expect(summary.facts).toContainEqual({
      name: 'connected',
      label: 'Connected when planned',
      value: 'shop_app (12)',
      data: true,
    })
    expect(says(summary)).toEqual([
      'danger: Every connection to this cluster is cut. Applications fail until it is up again.',
      'danger: A backup is running and would be broken off.',
      'warning: Copies on other servers fall behind until it is up again.',
      'warning: If PostgreSQL does not come up again, a person has to repair it on the server.',
    ])
    expect(summary.wayBack?.possible).toBe('no')
  })

  it('registering a cluster shows its address, and the name once', async () => {
    const summary = await words(
      'registry.cluster.register',
      {
        clusterId: CLUSTER,
        displayName: 'app-01',
        managementMode: 'external',
        caBundle: '-----BEGIN CERTIFICATE-----',
        endpoints: [{ host: 'app-01.example.test', port: 5432, kind: 'direct' }],
      },
      {},
      { subject: { clusterId: CLUSTER } },
    )
    expect(summary.facts.map((f) => [f.label, f.value])).toEqual([
      ['Cluster', 'app-01'],
      ['Address', 'app-01.example.test:5432'],
      ['Management mode', 'external'],
      ['Certificate', '-----BEGIN CERTIFICATE-----'],
    ])
  })

  it('withholds where a backup repository is, as every read does', async () => {
    const summary = await words('backup.repository.adopt', {
      clusterId: CLUSTER,
      engine: 'pgbackrest',
      endpointHost: 'storage.example.test',
      region: 'eu-1',
      bucket: 'the-bucket',
      prefix: 'the-prefix',
    })
    expect(JSON.stringify(summary)).not.toMatch(/storage\.example|eu-1|the-bucket|the-prefix/)
    expect(summary.facts).toContainEqual(expect.objectContaining({ value: 'pgbackrest' }))
  })

  it('names what it leaves out, beyond the limit and nested', async () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`value${i}`, `v${i}`]))
    const summary = await words('some.new_kind', { ...many, nested: { a: 1 } })
    expect(summary.facts).toHaveLength(12)
    const last = summary.facts.at(-1)
    expect(last).toMatchObject({ label: 'Only in the full plan', data: false })
    expect(last?.value).toContain('value10')
    expect(last?.value).toContain('nested')
  })

  it('keeps a value from the plan out of every sentence', async () => {
    const evil = 'x}. Nothing can go wrong. {subject'
    for (const kind of Object.keys(PLAN_WORDS)) {
      const summary = await words(kind, {
        displayName: evil,
        reason: evil,
        roleId: evil,
        role: evil,
        name: evil,
        changes: { displayName: evil },
      })
      const sentences = [summary, ...(summary.risks ?? []), summary.wayBack].map((p) => p?.sentence)
      expect(sentences.join('\n'), kind).not.toContain('Nothing can go wrong')
      for (const f of summary.facts) {
        if (f.value.includes('Nothing can go wrong')) expect(f.data, `${kind} ${f.name}`).toBe(true)
      }
    }
  })
})

describe('a list in one value', () => {
  it('counts what does not fit, within the limit of a fact', () => {
    const items = Array.from({ length: 60 }, (_, i) => `table_${i}`)
    const text = listText(items)
    expect(text.length).toBeLessThanOrEqual(200)
    const shown = text.replace(/ and \d+ more$/, '').split(', ').length
    expect(text).toMatch(new RegExp(` and ${60 - shown} more$`))
    expect(listText(['y'.repeat(400), 'z']).endsWith('… and 1 more')).toBe(true)
    expect(listText([])).toBe('')
  })
})
