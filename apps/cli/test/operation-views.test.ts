import type { Operation, PlanView } from '@exponetdb/sdk'
import { describe, expect, it } from 'vitest'
import { operationBlocks, operationNext, planBlocks } from '../src/output/views.ts'

/**
 * `operation show` for a migration the pre-commit gate (L0) rolled back: the
 * human output names the gate's counts and the first failing object, which
 * the operation's error code alone does not.
 */
const MIGRATION = '01M61YZHRC4XMS29N5NTJ2HK8A'

type Progress = NonNullable<Operation['migrations']>[number]

function failedByGate(gate?: Progress['gate']): Operation {
  return {
    id: 'op_01M61X63D5HKCSD5HSRY5JH14P',
    kind: 'migration.apply',
    planId: null,
    state: 'failed',
    applyOutcome: 'not_applied',
    verificationOutcome: 'not_applicable',
    subject: { targetId: null, targetPath: null, clusterId: null, nodeId: null, tier: 'nonprod' },
    actor: { identityId: null, kind: 'system', via: 'system' },
    createdAt: '2026-10-28T10:00:00.000Z',
    updatedAt: '2026-10-28T10:00:01.000Z',
    waitingFor: null,
    approvalUrl: null,
    errorCode: 'VERIFICATION_FAILED',
    steps: [],
    migrations: [
      {
        migrationId: MIGRATION,
        name: 'contacts',
        applyOutcome: 'not_applied',
        verificationOutcome: 'failed',
        statementIndex: null,
        sqlstate: null,
        errorCode: 'VERIFICATION_FAILED',
        ...(gate === undefined ? {} : { gate }),
      },
    ],
  }
}

const linesOf = (o: Operation) =>
  operationBlocks(o).flatMap((b) => (b.kind === 'text' ? b.lines : []))

describe('operation show: the L0 gate of a rolled-back migration', () => {
  it('names the layer, the failed and total assertions and the first failing object', () => {
    const lines = linesOf(
      failedByGate({ layer: 'L0', checks: 13, failed: 4, first: 'constraint "k" on "public"."t"' }),
    )
    expect(lines).toContain(
      `${MIGRATION}: the L0 gate failed 4 of 13 assertions; first: constraint "k" on "public"."t"`,
    )
  })

  it('counts statements from 1, as the Web App does', () => {
    const o = failedByGate()
    const [migration] = o.migrations ?? []
    if (migration === undefined) throw new Error('no migration')
    const row = (statementIndex: number | null) =>
      operationBlocks({ ...o, migrations: [{ ...migration, statementIndex }] }).flatMap((b) =>
        b.kind === 'table' ? b.rows.filter((r) => String(r[0]).startsWith(MIGRATION)) : [],
      )[0]?.[3]
    expect([row(0), row(2), row(null)]).toEqual(['1', '3', '-'])
  })

  it('says nothing about a gate when none was recorded', () => {
    expect(linesOf(failedByGate()).filter((l) => l.includes('L0 gate'))).toEqual([])
  })
})

// VC-049: the hint sent the operator to retry-verification for kinds the server refuses (409).
describe('the next step of an operation that needs attention', () => {
  const stuck = (
    over: Partial<Operation & { retryable: boolean }>,
  ): Operation & { retryable?: boolean } => ({
    ...failedByGate(),
    kind: 'backup.run',
    state: 'needs_attention',
    applyOutcome: 'applied',
    verificationOutcome: 'error',
    nextAction: 'inspect',
    ...over,
  })

  it('offers retry-verification only when the server says the operation is retryable', () => {
    const id = 'op_01M61X63D5HKCSD5HSRY5JH14P'
    expect(operationNext(stuck({ retryable: true }))).toContain(
      `exponetdb operation retry-verification ${id}`,
    )
    for (const retryable of [false, undefined]) {
      const next = operationNext(stuck({ ...(retryable === undefined ? {} : { retryable }) }))
      expect(next.join('\n')).not.toContain('retry-verification')
      expect(next).toContain(
        `exponetdb operation force-release ${id} --outcome <applied|not_applied|unknown> --reason "<why>"`,
      )
    }
  })
})

describe('operation show: the approval round (maturation round 2, UXT-5 N2 and N10)', () => {
  const at = '2026-12-06T10:00:00.000Z'
  const person = 'idn_01M969TV2ZSQF76DTK1NA6PF2X'
  const canceled = (approval: Operation['approval']): Operation => ({
    ...failedByGate(),
    state: 'canceled',
    applyOutcome: 'not_started',
    errorCode: 'OPERATION_CANCELLED',
    migrations: [],
    ...(approval === undefined ? {} : { approval }),
  })
  const fieldsOf = (o: Operation) =>
    operationBlocks(o).flatMap((b) => (b.kind === 'fields' ? b.rows : []))

  it('says who rejected and quotes the reason line by line, as the person wrote it', () => {
    const o = canceled({
      required: 1,
      given: 0,
      outcome: 'rejected',
      expiresAt: null,
      reason: 'Wrong environment.\nUse staging first.',
      decisions: [
        {
          approverIdentityId: person,
          approverLabel: 'human #3',
          approverName: 'Ada',
          decision: 'rejected',
          decidedAt: at,
        },
      ],
    })
    expect(fieldsOf(o)).toContainEqual(['Approvals', '0 of 1 given, rejected'])
    expect(fieldsOf(o)).toContainEqual(['Rejected by', `Ada at ${at}`])
    expect(linesOf(o)).toEqual(
      expect.arrayContaining([
        'Reason given (written by the person who rejected):',
        '  > Wrong environment.',
        '  > Use staging first.',
      ]),
    )
  })

  it('says when a rejection gave no reason, names an approver without a visible name by label, and shows nothing without a round', () => {
    const o = canceled({
      required: 1,
      given: 0,
      outcome: 'rejected',
      expiresAt: null,
      reason: null,
      decisions: [
        {
          approverIdentityId: person,
          approverLabel: 'human #3',
          approverName: null,
          decision: 'rejected',
          decidedAt: at,
        },
      ],
    })
    expect(linesOf(o)).toContain('The rejection gave no reason.')
    expect(fieldsOf(o)).toContainEqual(['Rejected by', `human #3 at ${at}`])
    expect(fieldsOf(canceled(undefined)).some(([k]) => k === 'Approvals')).toBe(false)
  })
})

describe('operation show: a drill that did not pass', () => {
  it('shows the server’s next step and nothing about a migration', () => {
    const op: Operation = {
      ...failedByGate(),
      kind: 'restore.drill',
      state: 'verification_failed',
      applyOutcome: 'applied',
      verificationOutcome: 'failed',
      errorCode: 'VERIFICATION_FAILED',
      migrations: [],
      nextAction: 'inspect',
      failure: {
        code: 'VERIFICATION_FAILED',
        message: 'Verification ran and failed.',
        remediation: 'Correct the cause; then plan a new drill.',
      },
    }
    const text = JSON.stringify([operationBlocks(op), operationNext(op)])
    expect(text).toContain('then plan a new drill')
    expect(text).not.toMatch(/migration|forward|committed/)
    // A server of an earlier release still sends the text for migrations.
    const older: Operation = {
      ...op,
      nextAction: 'forward_fix',
      failure: {
        code: 'VERIFICATION_FAILED',
        message: 'Verification ran and failed.',
        remediation: 'Correct verify.sql or write a forward-fix migration.',
      },
    }
    const stuck: Operation = {
      ...op,
      state: 'needs_attention',
      verificationOutcome: 'error',
      errorCode: 'VERIFICATION_ERROR',
      failure: {
        code: 'VERIFICATION_ERROR',
        message: 'Verification could not run.',
        remediation: 'Verification could not run. Run migration_verify again later.',
      },
    }
    for (const o of [older, stuck])
      expect(JSON.stringify([operationBlocks(o), operationNext(o)])).not.toMatch(
        /migration|forward|verify\.sql/,
      )
  })
})

describe('giving a stopped migration up', () => {
  const plan = (giveUp: unknown): PlanView =>
    ({
      id: 'pln_01M61X63D5HKCSD5HSRY5JH14P',
      kind: 'migration.give_up',
      class: 'high',
      state: 'active',
      decision: 'allow',
      expiresAt: '2026-12-23T10:00:00.000Z',
      planHash: 'sha256:x',
      subject: { targetPath: 'demo/app/staging', tier: 'nonprod' },
      requirements: [],
      approvals: { required: 0, given: 0 },
      overriddenRules: [],
      change: {
        content: { migrations: [{ migrationId: MIGRATION, name: 'contacts' }], giveUp },
        analysis: {},
      },
    }) as unknown as PlanView
  const rowsOf = (p: PlanView) =>
    planBlocks(p).flatMap((b) => (b.kind === 'fields' ? b.rows.map((r) => [...r]) : []))
  const textOf = (p: PlanView) =>
    planBlocks(p)
      .flatMap((b) => (b.kind === 'text' ? b.lines : []))
      .join(' ')

  it('shows what stays, what is dropped and where it stopped, and no columns of an apply', () => {
    const p = plan({
      finished: [{ statementIndex: 0, kind: 'CREATE TABLE' }],
      finishedCount: 1,
      statements: 4,
      cleanup: { indexOid: '7', schema: 'app', name: 'orders_idx' },
      stopped: {
        statementIndex: 1,
        kind: 'CREATE INDEX',
        nothingElseLeft: true,
        invalidIndex: null,
      },
    })
    expect(rowsOf(p)).toEqual(
      expect.arrayContaining([
        ['Migration', `${MIGRATION}_contacts`],
        ['Stays', 'statement 1 (CREATE TABLE)'],
        ['Is dropped', 'app.orders_idx'],
        ['Stopped at', 'statement 2 (CREATE INDEX)'],
        ['Never ran', '2 later statements'],
      ]),
    )
    expect(planBlocks(p).some((b) => b.kind === 'table')).toBe(false)
    expect(textOf(p)).not.toContain('cannot be proven')
  })

  it('names an index that stays, warns about what nobody can prove, and never guesses', () => {
    const p = plan({
      finished: [],
      finishedCount: 0,
      cleanup: null,
      stopped: {
        statementIndex: 0,
        kind: 'REINDEX',
        nothingElseLeft: false,
        invalidIndex: { schema: 'app', name: 'orders_idx' },
      },
    })
    expect(rowsOf(p)).toEqual(
      expect.arrayContaining([
        ['Stays', 'no statement had finished'],
        ['Stays invalid', 'index app.orders_idx (drop it with your next migration)'],
        ['Is dropped', 'nothing'],
      ]),
    )
    expect(textOf(p)).toContain('cannot be proven')
    expect(textOf(plan(undefined))).toContain('cannot be read from this plan')
  })

  it('ends as given up, never as applied, and says when nothing ran', () => {
    const given = (over: Partial<Operation>) =>
      ({
        ...failedByGate(),
        kind: 'migration.give_up',
        errorCode: null,
        migrations: [],
        ...over,
      }) as Operation
    const done = operationBlocks(given({ state: 'succeeded', applyOutcome: 'applied' }))
    expect(done[0]).toMatchObject({ word: 'Succeeded (given up and verified)' })
    expect(linesOf(given({ state: 'failed', applyOutcome: 'not_started' }))).toContain(
      'The migration was not given up; nothing was changed.',
    )
  })
})
