import { PlanSummarySchema } from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import type { JsonObject } from '@exponetdb/kernel'
import type { PlanRecord } from '@exponetdb/operations'
import { describe, expect, it } from 'vitest'
import { planSummary } from '../src/plan-summary.ts'
import { listText, PLAN_WORDS, statementsText } from '../src/plan-words.ts'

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
      label: 'What it does',
      value: 'change the structure of app.orders (ALTER TABLE) (2 times), CREATE TYPE',
      data: true,
    })
  })

  const said = async (over: JsonObject) => {
    const summary = await migration(over, { lockSeverity: 'high' })
    const risk = summary.risks?.find((r) =>
      /measured|test environment the whole|wait is usually/.test(r.sentence),
    )
    if (risk === undefined) return undefined
    return `${risk.severity}: ${risk.sentence.replace(/\{(\w+)\}/g, (_, name) => risk.facts.find((f) => f.name === name)?.value ?? '?')}`
  }
  const items = (bytes: number | null) => ({
    items: [{ statement: 1, relation: 'app.orders', work: 'read', bytes, blocks: 'everything' }],
    more: 0,
  })

  it.each([
    [
      'measured on less data',
      { rowWork: items(5 * 1024 ** 3), evidenceRun: { durationMs: 12_300, bytes: 1024 ** 2 } },
      'warning: On the test environment the whole change took 12 seconds. The tables it works on hold 1.0 MiB there today and 5.0 GiB here. Expect it to take longer here; nobody has measured how much longer.',
    ],
    [
      'measured on more data',
      { rowWork: items(1_048_575), evidenceRun: { durationMs: 9_000, bytes: 4096 * 1024 } },
      'info: On the test environment the whole change took 9 seconds. The tables it works on hold 4.0 MiB there today and 1.0 MiB here.',
    ],
    [
      'a size here that is not known',
      { rowWork: items(null), evidenceRun: { durationMs: 200, bytes: 4096 } },
      'warning: On the test environment the whole change took less than 1 second. How large its tables are here is not known, so it can take longer.',
    ],
    [
      'never measured',
      { rowWork: items(2048) },
      'warning: How long this change takes is not known: the plan has no measured time. The tables it works on hold 2.0 KiB here.',
    ],
    [
      'more tables than the plan lists',
      { rowWork: { ...items(2048), more: 3 } },
      'warning: How long this change takes is not known: the plan has no measured time. How large its tables are here is not known.',
    ],
    [
      'no existing rows',
      { rowWork: { items: [], more: 0 } },
      'info: It does not go through the rows that are already there, so the wait is usually short. A running query can make it longer.',
    ],
    [
      'no existing rows, yet slow on the test environment',
      { rowWork: { items: [], more: 0 }, evidenceRun: { durationMs: 2_700_000, bytes: null } },
      'warning: On the test environment the whole change took 45 min. Here it can take longer.',
    ],
    [
      'a copy from a table nobody counted',
      {
        rowWork: { items: [], more: 0 },
        statements: [
          { kind: 'ALTER TABLE', compatibility: 'compatible' },
          { kind: 'INSERT', compatibility: 'compatible' },
        ],
      },
      'warning: How long this change takes is not known: the plan has no measured time. How much data it reads here is not known, so it can take longer.',
    ],
    [
      'an update that reads another table too',
      {
        rowWork: items(8192),
        evidenceRun: { durationMs: 200, bytes: 8192 },
        statements: [{ kind: 'UPDATE', compatibility: 'data_rewrite' }],
      },
      'warning: On the test environment the whole change took less than 1 second. The tables it works on hold 8.0 KiB there today and 8.0 KiB here. Other tables that it reads are not counted. It can take longer here.',
    ],
    [
      'a large table that is as large on the test environment today',
      { rowWork: items(10 * 1024 ** 3), evidenceRun: { durationMs: 900, bytes: 12 * 1024 ** 3 } },
      'warning: On the test environment the whole change took less than 1 second. The tables it works on hold 12.0 GiB there today and 10.0 GiB here. It can take longer here.',
    ],
    [
      'one table under two names',
      {
        rowWork: {
          items: [...items(2048).items, { ...items(2048).items[0], relation: 'orders' }],
          more: 0,
        },
        evidenceRun: { durationMs: 200, bytes: 2048 },
      },
      'info: On the test environment the whole change took less than 1 second. The tables it works on hold 2.0 KiB there today and 2.0 KiB here.',
    ],
    [
      'a statement nobody can read',
      {
        rowWork: { items: [], more: 0 },
        statements: [{ kind: 'DO', compatibility: 'unknown' }],
      },
      undefined,
    ],
    ['a plan made before these numbers', {}, undefined],
  ])('says how long applications wait: %s', async (_, over, expected) => {
    expect(await said(over)).toBe(expected)
  })

  it('says where the test environment was not like this database, and never who did it', async () => {
    const summary = await migration(
      {},
      {},
      {
        facts: {
          evidence: 'present',
          lineage: 'mismatch',
          lineageDifference: { openDrift: { here: 3, evidence: 1, objects: ['app.a', 'b, c'] } },
        },
      },
    )
    const facts = (summary.risks ?? []).flatMap((r) => r.facts)
    const said = says(summary)
      .join(' ')
      .replace(/\{(\w+)\}/g, (_, name) => facts.find((f) => f.name === name)?.value ?? '?')
    expect(said).toContain(
      'differed from what its migrations made: app.a, "b, c" and 1 more. The test environment may not have had that.',
    )
    expect(said).toContain('had a different structure when this ran there')
    expect(said).toContain('at its last check: 1 object.')
    expect(said).not.toContain('by hand')
  })

  it.each([
    ['present', { lineage: 'unknown' }, 'had the same structure when this ran there is not known'],
    ['present', { executionRoleParity: 'mismatch' }, 'has other rights here'],
    ['present', { executionRoleParity: 'unknown' }, 'has the same rights here as on'],
    ['missing', { lineage: 'unknown', executionRoleParity: 'unknown' }, undefined],
  ])('says what the test there does not prove: %s %j', async (evidence, facts, expected) => {
    const said = says(await migration({}, {}, { facts: { evidence, ...facts } })).join(' ')
    if (expected === undefined) expect(said).not.toMatch(/same structure|rights/)
    else expect(said).toContain(expected)
  })

  it('never says that nothing had finished when nobody can prove it', async () => {
    const summary = await words('migration.give_up', {
      giveUp: { finishedCount: 0, stopped: { nothingElseLeft: false } },
    })
    expect(summary.sentence).toContain('what is proven to have finished ({finished} statements)')
    expect(says(summary).join(' ')).not.toContain('No statement of it had finished')
  })

  it.each([
    [
      { kind: 'ALTER TABLE', lock: { objects: ['public.orders', 'public.customers'] } },
      'change the structure of public.orders (ALTER TABLE, also locks public.customers)',
    ],
    [
      { kind: 'INSERT WITH DELETE', lock: { objects: ['public.small', 'public.orders'] } },
      'add rows to public.small and delete rows (INSERT WITH DELETE, also locks public.orders)',
    ],
    [
      { kind: 'DROP TABLE', lock: { objects: ['public.orders', 'public.customers'] } },
      'remove a table (DROP TABLE, locks public.orders and public.customers)',
    ],
    [{ kind: 'TRUNCATE', lock: { objects: ['a.b', 'a.c'] } }, 'empty a.b and a.c (TRUNCATE)'],
    [
      { kind: 'ALTER TABLE OWNER', lock: { objects: ['a.b'] } },
      'change who controls or sees a.b (ALTER TABLE OWNER)',
    ],
    [
      { kind: 'ALTER INDEX', lock: { objects: ['table of public.i', 'x, y'] } },
      'ALTER INDEX on table of public.i and "x, y"',
    ],
    [{ kind: 'UPDATE', lock: null }, 'change rows of a table (UPDATE)'],
    [
      { kind: 'ALTER TABLE TRIGGER OFF', lock: { objects: ['a.b'] } },
      'make changes to a.b and switch triggers off (ALTER TABLE TRIGGER OFF)',
    ],
    [
      { kind: 'ALTER TABLE CASCADE ROW SECURITY OFF OWNER AND MORE', lock: { objects: ['a.b'] } },
      'change who controls or sees a.b and do more than that (ALTER TABLE CASCADE ROW SECURITY OFF OWNER AND MORE)',
    ],
  ])('a statement speaks of its own table only: %j', (statement, expected) => {
    expect(statementsText({ perMigration: [{ statements: [statement] }] })).toBe(expected)
  })

  it.each([
    ['ALTER TABLE TRIGGER OFF', 'danger', 'Switches triggers or rules off: {off}.'],
    ['ALTER TABLE RULE OFF', 'danger', 'Switches triggers or rules off: {off}.'],
    ['ALTER TABLE TRIGGER ON', 'warning', 'Switches triggers or rules on: {on}.'],
    ['CREATE OR REPLACE TRIGGER', 'warning', 'Writes over a trigger or function'],
    ['CREATE OR REPLACE FUNCTION SECURITY DEFINER', 'warning', 'Writes over a trigger or function'],
    ['ALTER TABLE OWNER AND MORE', 'danger', 'Does more than this short name says: {more}.'],
  ])('says it of %s', async (kind, severity, sentence) => {
    const summary = await migration({
      statements: [
        { kind, compatibility: 'potentially_breaking', lock: { objects: ['public.orders'] } },
      ],
    })
    const found = summary.risks?.filter((r) => r.sentence.startsWith(sentence))
    expect(found).toMatchObject([
      { severity, facts: [{ value: `${kind} on public.orders`, data: true }] },
    ])
    // What the name leaves out can delete data too.
    if (kind.endsWith('AND MORE')) expect(summary.wayBack?.possible).toBe('partly')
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
    ['missing', 'never ran there, was taken back'],
    ['unverified', 'its check failed or is missing'],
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
      'app gets the rights of pg_read_all_data and may pass them on, change web (ignores row security: yes)',
    )
    expect(summary.risks?.[0]?.facts[0]?.value).toBe(
      'app gets the rights of pg_read_all_data and may pass them on',
    )
  })

  it('says the numbers of a role change, with those before where the plan has them', async () => {
    const content = {
      change: {
        steps: [
          { op: 'alter_role', role: 'app', attributes: { connectionLimit: 12, login: null } },
          { op: 'alter_role', role: 'web', attributes: { connectionLimit: -1 } },
          { op: 'set_role_setting', role: 'app', setting: 'work_mem', value: '64MB' },
          { op: 'reset_role_setting', role: 'a, drop b', setting: 'work_mem' },
        ],
      },
    }
    const steps = async (analysis: JsonObject) =>
      (await words('postgres.roles.apply', content, analysis)).facts.find((f) => f.name === 'steps')
        ?.value
    expect(
      await steps({
        steps: [
          { before: { connectionLimit: 7 } },
          { before: { connectionLimit: 5 } },
          { before: { value: '4MB' } },
          {},
        ],
      }),
    ).toBe(
      'change app (connection limit: from 7 to 12), change web (connection limit: from 5 to none), app: work_mem = 64MB (before: 4MB), "a, drop b": work_mem back to the default',
    )
    const long = await steps({
      steps: [
        {},
        {},
        { before: { value: 'schema_a, '.repeat(30) } },
        { before: { withheld: true } },
      ],
    })
    expect(long).toContain('app: work_mem = 64MB (before: "schema_a, ')
    const withheld = await words(
      'postgres.roles.apply',
      { change: { steps: [{ op: 'set_role_setting', role: 'app', setting: 'a.b', value: 'x' }] } },
      { steps: [{ before: { withheld: true } }] },
    )
    expect(withheld.facts.find((f) => f.name === 'steps')?.value).toBe(
      'app: a.b = x (the value before is not shown)',
    )
    expect(await steps({})).toContain('change app (connection limit: 12)')
  })

  it.each([
    [{ finishedCount: 0, cleanup: null, stopped: null }, 'info: No statement of it had finished.'],
    [
      { finishedCount: 2, cleanup: null, stopped: { nothingElseLeft: false } },
      'danger: ExponetDB cannot prove whether the statement it stopped at finished or left something behind. Look at the database before you approve.',
    ],
    [
      {
        finishedCount: 2,
        cleanup: null,
        stopped: { nothingElseLeft: true, invalidIndex: { schema: 'a', name: 'b' } },
      },
      'warning: An unusable index stays. Until a migration drops it, the check of every migration fails.',
    ],
    [
      { finishedCount: 3, statements: 3, cleanup: null, stopped: null },
      'warning: All its statements had finished and stay, but the migration counts as not applied.',
    ],
    [undefined, 'danger: The plan does not say what the stopped migration left behind.'],
  ])('giving up a stopped migration says what stays: %j', async (giveUp, expected) => {
    const summary = await words('migration.give_up', giveUp === undefined ? {} : { giveUp })
    expect(says(summary)).toContain(expected)
    expect(summary.wayBack?.possible).toBe('partly')
  })

  it.each([
    ['target.decommission', 'cannot be registered again while it has it'],
    ['node.config.update', 'cannot be accepted again'],
  ])('%s promises no way back that ExponetDB refuses', async (kind, expected) => {
    const summary = await words(kind)
    expect(summary.wayBack?.possible).toBe('no')
    expect(summary.wayBack?.sentence).toContain(expected)
  })

  it('an agent update names both versions, what waits, and where the way back ends', async () => {
    const summary = await words(
      'node.agent.update',
      { fromVersion: '0.10.0', toVersion: '0.11.0', clusterIds: [CLUSTER] },
      { postgres: 'not_touched' },
    )
    expect(summary.sentence).toBe('Update the agent {subject} from version {from} to {to}.')
    expect(summary.facts.map((f) => [f.name, f.value])).toEqual(
      expect.arrayContaining([
        ['from', '0.10.0'],
        ['to', '0.11.0'],
        ['clusters', '1'],
      ]),
    )
    // Only the first minutes undo themselves; ExponetDB installs no older version.
    expect(summary.wayBack?.possible).toBe('partly')
    expect(summary.wayBack?.sentence).toContain('only a person on the server')
    expect(says(summary).join()).toContain('PostgreSQL is not restarted')
    // One worker carries out one operation at a time, and it follows the update to its end.
    expect(says(summary).join()).toContain('also those of other servers')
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

  it('says that a recorded check rests on the word of a person, and what a failed one means', async () => {
    const content = {
      check: 'deletion_lock',
      outcome: 'passed',
      observed: 'delete refused',
      checkedAt: '2026-12-20T10:00:00Z',
    }
    const passed = await words('backup.repository.record_check', content)
    const failed = await words('backup.repository.record_check', { ...content, outcome: 'failed' })
    expect(passed.risks?.[0]?.severity).toBe('danger')
    expect(passed.risks?.map((r) => r.sentence).join(' ')).toContain('for a year')
    expect(failed.sentence).toContain('did not pass')
    expect(failed.risks?.[0]?.sentence).toContain('at risk')
    for (const summary of [passed, failed]) {
      expectFilled(summary, 'backup.repository.record_check')
      for (const risk of summary.risks ?? []) {
        expectFilled({ sentence: risk.sentence, facts: [...summary.facts, ...risk.facts] }, 'risk')
      }
      expect(summary.facts).toContainEqual(
        expect.objectContaining({ name: 'observed', value: 'delete refused', data: true }),
      )
      expect(summary.wayBack?.possible).toBe('no')
    }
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
