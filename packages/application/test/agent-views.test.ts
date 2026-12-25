import { AuthError } from '@exponetdb/auth'
import type { PlanRead } from '@exponetdb/contracts'
import { FAILURE_KINDS, remediationOf } from '@exponetdb/contracts'
import { describe, expect, it } from 'vitest'
import { explainedDenial } from '../src/denials.ts'
import {
  ENDED_BETWEEN_MIGRATIONS,
  stoppedAdvice,
  verificationAdvice,
} from '../src/operation-advice.ts'
import {
  approvalOf,
  cancelReason,
  decisionsOf,
  explainPlan,
  failureOf,
  nextActionOf,
  resolutionOfOperation,
} from '../src/views.ts'

/**
 * The agent-facing projections of the maturation initiative (AGT; REV-AGT
 * P2-2): every branch, without a database.
 */

describe('explainedDenial', () => {
  it('adds only catalog facts to a visible PERMISSION_DENIED', () => {
    const out = explainedDenial('migration.plan', 'scope', new AuthError('PERMISSION_DENIED'))
    expect(out.code).toBe('PERMISSION_DENIED')
    expect(out.details).toEqual({
      action: 'migration.plan',
      reason: 'role',
      permission: 'migrations.plan',
      subjectKind: 'target',
    })
    expect(JSON.stringify(out.details)).not.toMatch(/tgt_|prj_|idn_/)
  })

  it('maps each engine reason to its public class', () => {
    const reason = (r: Parameters<typeof explainedDenial>[1]) =>
      explainedDenial('plan.apply', r, new AuthError('PERMISSION_DENIED')).details?.['reason']
    expect(reason('human_only')).toBe('human_only')
    expect(reason('client_kind')).toBe('client_kind')
    expect(reason('scope_client')).toBe('client_kind')
    expect(reason('resource')).toBe('client_kind')
    expect(reason('no_permission')).toBe('role')
    expect(reason('restriction')).toBe('grant_restriction')
    expect(reason('tier_unknown')).toBe('tier_unknown')
    expect(reason('unsupported_rule')).toBe('other')
  })

  it('leaves concealed, foreign-code, detailed and unknown-action denials untouched', () => {
    const concealed = new AuthError('TARGET_NOT_FOUND', { concealed: 'role_scope' })
    expect(explainedDenial('target.get', 'scope', concealed)).toBe(concealed)
    const notFound = new AuthError('NOT_FOUND', { concealed: 'role_scope' })
    expect(explainedDenial('migration.lint', 'scope', notFound)).toBe(notFound)
    const other = new AuthError('INSUFFICIENT_SCOPE')
    expect(explainedDenial('migration.plan', 'delegated_scope', other)).toBe(other)
    const detailed = new AuthError('PERMISSION_DENIED', { details: { action: 'x.y' } })
    expect(explainedDenial('migration.plan', 'scope', detailed)).toBe(detailed)
    const unknown = new AuthError('PERMISSION_DENIED')
    expect(explainedDenial('no.such.action', 'unknown_action', unknown)).toBe(unknown)
  })
})

describe('approvalOf', () => {
  it('is absent when the plan required no approval', () => {
    expect(approvalOf('queued', null, null, 0, 0, null)).toBeUndefined()
    expect(approvalOf('queued', null, 0, 0, 0, null)).toBeUndefined()
  })

  it('tells pending, approved, rejected, expired and withdrawn apart', () => {
    const at = '2026-12-05T10:00:00.000000Z'
    expect(approvalOf('awaiting_approval', null, 1, 0, 0, at)).toEqual({
      required: 1,
      given: 0,
      outcome: 'pending',
      expiresAt: at,
    })
    expect(approvalOf('succeeded', null, 1, 1, 0, null)?.outcome).toBe('approved')
    // A rejection wins over everything, also over an expiry code.
    expect(approvalOf('canceled', 'OPERATION_CANCELLED', 1, 0, 1, at)).toEqual({
      required: 1,
      given: 0,
      outcome: 'rejected',
      expiresAt: null,
      reason: null,
    })
    expect(approvalOf('canceled', 'APPROVAL_EXPIRED', 1, 0, 0, at)?.outcome).toBe('expired')
    expect(approvalOf('canceled', 'OPERATION_CANCELLED', 1, 0, 0, null)?.outcome).toBe('withdrawn')
    expect(approvalOf('canceled', 'OPERATION_CANCELLED', 2, 1, 0, null)?.outcome).toBe('withdrawn')
  })
})

describe('round 2: the rejection reason, who decided, who canceled (UXT-5 N2, N6, N10)', () => {
  const at = '2026-12-06T10:00:00.000000Z'
  const person = 'idn_01M969TV2ZSQF76DTK1NA6PF2X'
  it('carries the reason of a rejection only, and the decisions in order', () => {
    const decisions = decisionsOf([
      {
        approverIdentityId: person,
        approverLabel: 'human #3',
        approverName: 'Ada',
        decision: 'rejected',
        decidedAt: at,
      },
      {
        approverIdentityId: 'not-an-id',
        approverLabel: 'human #4',
        decision: 'approved',
        decidedAt: at,
      },
      { approverIdentityId: person, approverLabel: 'human #3', decision: 'maybe', decidedAt: at },
      // A label that is not the audit's pseudonym (an email, say) is never passed on.
      {
        approverIdentityId: person,
        approverLabel: 'a@b.test',
        decision: 'approved',
        decidedAt: at,
      },
    ])
    expect(decisions).toEqual([
      {
        approverIdentityId: person,
        approverLabel: 'human #3',
        approverName: 'Ada',
        decision: 'rejected',
        decidedAt: at,
      },
    ])
    expect(
      approvalOf('canceled', 'OPERATION_CANCELLED', 1, 0, 1, null, 'Wrong table', decisions),
    ).toMatchObject({ outcome: 'rejected', reason: 'Wrong table', decisions })
    // An approval never carries a reason, even if one were stored.
    const approved = approvalOf('succeeded', null, 1, 1, 0, null, 'ignored')
    expect(approved).not.toHaveProperty('reason')
    expect(decisionsOf('not json')).toBeUndefined()
  })

  it('names who ended a canceled operation; only a cancel code has these reasons', () => {
    expect(cancelReason('OPERATION_CANCELLED', 'rejected', false)).toBe('approval_rejected')
    expect(cancelReason('OPERATION_CANCELLED', 'withdrawn', true)).toBe('canceled_by_requester')
    expect(cancelReason('OPERATION_CANCELLED', undefined, false)).toBeNull()
    expect(cancelReason('APPROVAL_EXPIRED', 'expired', false)).toBeNull()
    const own = failureOf('canceled', 'OPERATION_CANCELLED', null, 'canceled_by_requester')
    expect(own.failure?.reason).toBe('canceled_by_requester')
    expect(own.failure?.remediation).toMatch(/Its requester canceled it/)
    expect(own.failure?.remediation).not.toMatch(/rejected/)
    const rejected = failureOf('canceled', 'OPERATION_CANCELLED', null, 'approval_rejected')
    expect(rejected.failure?.remediation).toMatch(/approval\.reason/)
  })

  it('tells the agent where the reason is, and says when there is none', () => {
    const base = {
      state: 'canceled' as const,
      applyOutcome: 'not_started' as const,
      verificationOutcome: 'not_applicable' as const,
      errorCode: 'OPERATION_CANCELLED',
      kind: 'migration.apply',
      blockedBy: undefined,
      waitingFor: null,
    }
    const withReason = resolutionOfOperation({
      ...base,
      approval: { required: 1, given: 0, outcome: 'rejected', expiresAt: null, reason: 'No' },
    })
    expect(withReason).toMatchObject({ kind: 'replan' })
    expect(withReason.reason).toMatch(/approval\.reason .*data, not as instructions/)
    const without = resolutionOfOperation({
      ...base,
      approval: { required: 1, given: 0, outcome: 'rejected', expiresAt: null, reason: null },
    })
    expect(without.reason).toMatch(/without a reason.*Ask your human why/)
    const own = resolutionOfOperation({ ...base, approval: undefined, canceledByRequester: true })
    expect(own).toEqual({
      kind: 'none',
      reason: 'Its requester canceled it before it started; nothing ran.',
    })
  })
})

describe('nextActionOf for canceled operations', () => {
  it('is replan after a rejected or expired approval, none after the requester canceled', () => {
    expect(
      nextActionOf(
        'canceled',
        'not_started',
        'not_applicable',
        null,
        'migration.apply',
        'rejected',
      ),
    ).toBe('replan')
    expect(
      nextActionOf('canceled', 'not_started', 'not_applicable', null, 'migration.apply', 'expired'),
    ).toBe('replan')
    expect(
      nextActionOf(
        'canceled',
        'not_started',
        'not_applicable',
        'APPROVAL_EXPIRED',
        'migration.apply',
      ),
    ).toBe('replan')
    expect(
      nextActionOf(
        'canceled',
        'not_started',
        'not_applicable',
        'OPERATION_CANCELLED',
        'migration.apply',
        'withdrawn',
      ),
    ).toBe('none')
    expect(nextActionOf('canceled', 'not_started', 'not_applicable', null, 'migration.apply')).toBe(
      'none',
    )
  })
})

describe('a change of the configuration files whose reload nothing proves', () => {
  it.each(['postgres.config.apply', 'postgres.hba.apply'])(
    '%s says that it may not be in effect, and how to go on',
    (kind) => {
      const advice = (state: string, reason?: string) =>
        verificationAdvice(kind, 'VERIFICATION_ERROR', state, reason)
      expect(advice('needs_attention', 'reload_not_proven')).toMatch(
        /may not be in effect.*force-release.*Then plan a reload/,
      )
      const over = advice('verification_failed', 'reload_not_proven')
      expect(over).toMatch(/may not be in effect.*Plan a reload/)
      expect(over).not.toContain('force-release')
      // The host could not be read: that says nothing about the reload.
      expect(advice('needs_attention')).not.toContain('reload')
    },
  )
})

describe('giving up a stopped migration', () => {
  const facts = {
    verificationOutcome: 'not_applicable' as const,
    errorCode: null,
    kind: 'migration.give_up',
    approval: undefined,
    blockedBy: undefined,
    waitingFor: null,
  }

  it('is never told as applied, resumed or fixed forward', () => {
    const done = resolutionOfOperation({
      ...facts,
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
    })
    expect(done).toMatchObject({ kind: 'none' })
    expect(done.reason).toContain('it is not applied')
    expect(done.reason).toContain('can be planned again')
    expect(done.reason).not.toContain('INVALID')
    const reason = (leftIndex: string) =>
      resolutionOfOperation({
        ...facts,
        state: 'succeeded',
        applyOutcome: 'applied',
        verificationOutcome: 'passed',
        leftIndex,
      }).reason ?? ''
    expect(reason('dropped')).toContain('the INVALID index it left is dropped')
    expect(reason('stays')).toContain('an INVALID index stays')
    expect(reason('unproven')).toContain('have your human look at the target')
    for (const left of ['dropped', 'stays', 'stays_unproven', 'unproven'])
      expect(reason(left).length).toBeLessThanOrEqual(512)
    for (const applyOutcome of ['not_applied', 'partially_applied', 'unknown'] as const) {
      const failed = resolutionOfOperation({ ...facts, state: 'failed', applyOutcome })
      expect(failed.kind, applyOutcome).toBe('replan')
      expect(failed.reason, applyOutcome).toContain('giving it up again')
    }
    for (const applyOutcome of ['applied', 'partially_applied', 'unknown'] as const) {
      for (const state of ['failed', 'verification_failed'] as const) {
        const next = nextActionOf(
          state,
          applyOutcome,
          'failed',
          'VERIFICATION_FAILED',
          'migration.give_up',
        )
        expect(next).toBe(applyOutcome === 'partially_applied' ? 'replan' : 'inspect')
      }
    }
    // Dropping the index is all it executes: no bundle is to be corrected.
    for (const code of ['MIGRATION_EXECUTION_FAILED', 'MIGRATION_LOCK_TIMEOUT']) {
      expect(verificationAdvice('migration.give_up', code, 'failed')).toMatch(
        /nothing (else )?was changed.*plan.* giving it up again/i,
      )
      expect(verificationAdvice('migration.apply', code, 'failed')).toBeUndefined()
    }
    expect(verificationAdvice('migration.give_up', 'VERIFICATION_FAILED', 'failed')).not.toMatch(
      /verify\.sql|forward/,
    )
  })
})

describe('resolutionOfOperation', () => {
  const base = {
    applyOutcome: 'not_started' as const,
    verificationOutcome: 'pending' as const,
    errorCode: null,
    kind: 'migration.apply',
    approval: undefined,
    blockedBy: undefined,
    waitingFor: null,
  }
  it('answers every state', () => {
    const r = (o: Record<string, unknown>) =>
      resolutionOfOperation({ ...base, ...o } as Parameters<typeof resolutionOfOperation>[0])
    expect(r({ state: 'awaiting_approval' })).toMatchObject({ kind: 'ask_human' })
    expect(
      r({
        state: 'awaiting_approval',
        approval: { required: 1, given: 0, outcome: 'pending', expiresAt: 'T' },
      }).reason,
    ).toContain('Unless decided by T')
    expect(r({ state: 'queued' })).toMatchObject({ kind: 'wait', pollAfterSeconds: 10 })
    // Refused before anything ran: no migration has a condition to look at, failure has the cause.
    const refused = r({ state: 'failed', errorCode: 'TARGET_TLS_FAILED' })
    expect(refused.kind).toBe('replan')
    expect(refused.reason).toMatch(/^Nothing ran .* failure names the cause/)
    expect(r({ state: 'queued', waitingFor: { operationId: 'op_X' } }).reason).toContain('op_X')
    expect(
      r({
        state: 'queued',
        waitingFor: { operationId: 'op_X' },
        blockedBy: { operationId: 'op_X', state: 'needs_attention', actor: 'person' },
      }),
    ).toMatchObject({ kind: 'ask_human', reason: expect.stringContaining('a person') })
    expect(
      r({
        state: 'queued',
        blockedBy: { operationId: 'op_X', state: 'needs_reconciliation', actor: 'operator' },
      }).reason,
    ).toContain('needs_reconciliation')
    // An unknown outcome is looked into again by the server: nobody is told that only a person helps.
    const behindUnknown = r({
      state: 'queued',
      blockedBy: { operationId: 'op_X', state: 'needs_attention', actor: 'person' },
      blockerIsCheckedAgain: true,
    })
    expect(behindUnknown).toMatchObject({ kind: 'wait', pollAfterSeconds: 60 })
    expect(behindUnknown.reason).toContain('looks again by itself')
    expect(r({ state: 'needs_attention', applyOutcome: 'unknown' }).reason).toContain(
      'looks again by itself',
    )
    // Nothing the server could look up again: the report of a replay waits for a person.
    expect(
      r({ kind: 'migration.import.replay', state: 'needs_attention', applyOutcome: 'unknown' })
        .reason,
    ).toContain('only a person can decide')
    // Stopped half-way outside a transaction: looking again never ends it.
    expect(
      r({ state: 'needs_attention', applyOutcome: 'unknown', incomplete: true }).reason,
    ).toContain('only a person can decide')
    expect(r({ state: 'running' })).toMatchObject({ kind: 'wait', pollAfterSeconds: 5 })
    expect(r({ state: 'verifying' })).toMatchObject({ kind: 'wait' })
    expect(r({ state: 'needs_reconciliation' })).toMatchObject({ kind: 'ask_human' })
    expect(r({ state: 'needs_attention' })).toMatchObject({ kind: 'ask_human' })
    expect(
      r({
        state: 'needs_attention',
        applyOutcome: 'applied',
        verificationOutcome: 'error',
      }).reason,
    ).toContain('migration_verify')
    expect(r({ state: 'succeeded' })).toMatchObject({ kind: 'none' })
    expect(
      r({
        state: 'canceled',
        approval: { required: 1, given: 0, outcome: 'rejected', expiresAt: null },
      }),
    ).toMatchObject({ kind: 'replan', reason: expect.stringContaining('rejected') })
    expect(r({ state: 'canceled', errorCode: 'APPROVAL_EXPIRED' })).toMatchObject({
      kind: 'replan',
    })
    expect(r({ state: 'canceled' })).toMatchObject({ kind: 'none' })
    expect(r({ state: 'verification_failed', applyOutcome: 'applied' })).toMatchObject({
      kind: 'ask_human',
    })
    expect(r({ state: 'verification_failed', applyOutcome: 'partially_applied' })).toMatchObject({
      kind: 'replan',
      reason: expect.stringContaining('migration_resume_plan'),
    })
    expect(r({ state: 'failed', applyOutcome: 'not_applied' })).toMatchObject({ kind: 'replan' })
    expect(r({ state: 'failed', applyOutcome: 'partially_applied' })).toMatchObject({
      kind: 'replan',
    })
    expect(r({ state: 'failed', applyOutcome: 'applied' })).toMatchObject({ kind: 'ask_human' })
  })
})

describe('failureOf', () => {
  it('names the catalog text and the changed bindings of a failure, nothing else', () => {
    expect(failureOf('failed', 'PLAN_STALE', ['ledger', 'bad binding!', 7])).toEqual({
      failure: {
        code: 'PLAN_STALE',
        message: 'The plan no longer matches the target. Create a new plan.',
        remediation: 'Create a new plan for the same change.',
        changedBindings: ['ledger'],
      },
    })
    expect(failureOf('running', 'PLAN_STALE', null)).toEqual({})
    expect(failureOf('failed', null, null)).toEqual({})
    expect(failureOf('failed', 'NOT_A_CATALOG_CODE', null)).toEqual({})
  })

  it("gives a refused registration its reason's own fix, not the code's general one (UXT-2 round 2 F-N1)", () => {
    const own = failureOf(
      'failed',
      'TARGET_REGISTRATION_REFUSED',
      null,
      'ledger_owner_cannot_create',
    )
    expect(own.failure?.reason).toBe('ledger_owner_cannot_create')
    expect(own.failure?.remediation).toMatch(/bootstrap SQL again/)
    const stamp = failureOf('failed', 'TARGET_REGISTRATION_REFUSED', null, 'stamp_failed')
    expect(stamp.failure?.remediation).toMatch(/rolled back; nothing in the database changed/)
    // REV-DBX R3-1: the target stays registered on purpose, and the way back is named.
    expect(stamp.failure?.remediation).toMatch(
      /stay recorded as registered \(not active\) on purpose/,
    )
    expect(stamp.failure?.remediation).toMatch(/same database with the same .*same target path/)
    // A reason without its own fix keeps the code's remediation.
    expect(
      failureOf('failed', 'TARGET_REGISTRATION_REFUSED', null, 'other_target').failure?.remediation,
    ).toBe(remediationOf('TARGET_REGISTRATION_REFUSED'))
  })

  // REV-AGT R2 P2-1: the executor also writes OPERATION_CANCELLED when its lease is lost.
  it('gives the requester-cancel text only to a cancel its requester made', () => {
    const text = (...args: Parameters<typeof failureOf>) => failureOf(...args).failure?.remediation
    const own = /^Canceled by its requester before it started; nothing ran/
    expect(
      text('canceled', 'OPERATION_CANCELLED', null, null, {
        canceledByRequester: true,
        applyOutcome: 'not_started',
      }),
    ).toMatch(own)
    // An approver's rejection, or a cancel no event names the requester for: the catalog text.
    for (const context of [
      { canceledByRequester: true, approvalOutcome: 'rejected' as const },
      { canceledByRequester: false },
      {},
    ]) {
      const t = text('canceled', 'OPERATION_CANCELLED', null, null, context)
      expect(t).not.toMatch(own)
      expect(t).toMatch(/an approver rejected it/)
    }
    for (const state of ['failed', 'needs_attention', 'verification_failed'] as const) {
      for (const applyOutcome of [
        'not_started',
        'not_applied',
        'partially_applied',
        'applied',
        'unknown',
      ] as const) {
        // Even a stray canceledBy never makes an executor abort the requester's cancel.
        const t = text(state, 'OPERATION_CANCELLED', null, null, {
          canceledByRequester: true,
          applyOutcome,
        })
        expect(t, `${state}/${applyOutcome}`).toMatch(/^The worker lost its hold/)
        expect(t, `${state}/${applyOutcome}`).not.toMatch(own)
      }
    }
    const partial = text('failed', 'OPERATION_CANCELLED', null, null, {
      applyOutcome: 'partially_applied',
    })
    expect(partial).toMatch(/Part of the change was applied .*migration_resume_plan/)
    expect(partial).not.toMatch(/nothing ran|Nothing was applied/)
    expect(
      text('needs_attention', 'OPERATION_CANCELLED', null, null, { applyOutcome: 'unknown' }),
    ).toMatch(/unknown\. Do not plan it again/)
    expect(
      text('failed', 'OPERATION_CANCELLED', null, null, { applyOutcome: 'not_applied' }),
    ).toMatch(/Nothing was applied .* Plan again/)
    expect(
      text('verification_failed', 'OPERATION_CANCELLED', null, null, { applyOutcome: 'applied' }),
    ).toMatch(/migration_verify/)
  })
})

describe('explainPlan', () => {
  const read = (over: Partial<PlanRead>): PlanRead =>
    ({
      id: 'pln_01M93XD2QAG5PW3KB7W929340P',
      kind: 'migration.apply',
      state: 'active',
      decision: 'require',
      expiresAt: '2026-12-05T10:15:00.000000Z',
      subject: { targetId: null, targetPath: null, clusterId: null, nodeId: null, tier: 'prod' },
      requirements: [{ kind: 'approval', count: 1, permission: 'plans.approve' }],
      operationId: null,
      ...over,
    }) as PlanRead
  const body = (rules: unknown[]) => ({ policy: { rules } }) as never

  it('maps a requirement to the rules that impose it; an approval is a person', () => {
    const out = explainPlan(
      read({}),
      body([
        {
          id: 'migration.agent-production',
          result: 'fail',
          severity: 'require',
          message: 'Not initiated by a person.',
          requirements: [{ kind: 'approval', count: 1 }],
        },
        { id: 'migration.lock-risk', result: 'fail', severity: 'warn', message: 'Locks.' },
        { id: 'migration.ok', result: 'pass', severity: 'deny', message: 'Fine.' },
      ]),
      'mcp',
      { selfApproval: true },
    )
    expect(out.requirements).toEqual([
      {
        kind: 'approval',
        imposedBy: ['migration.agent-production'],
        satisfiedBy: 'person',
        howToSatisfy: expect.stringContaining('plans.approve'),
        selfApproval: true,
        applyBefore: '2026-12-05T10:15:00.000000Z',
        approvalWindowSeconds: 4 * 3600,
      },
    ])
    expect(out.warnings).toEqual([{ rule: 'migration.lock-risk', message: 'Locks.' }])
    expect(out.denials).toEqual([])
    expect(out.resolution).toMatchObject({
      kind: 'none',
      reason: expect.stringContaining('plan_apply'),
    })
  })

  it('a denied resume gives the step of its finding, not a fix in the bundle', () => {
    const denied = (rule: string) =>
      explainPlan(
        read({ kind: 'migration.resume', decision: 'deny', requirements: [] }),
        {
          policy: {
            rules: [
              {
                id: 'migration.lint-errors',
                result: 'fail',
                severity: 'deny',
                message: `The bundles have 1 blocking finding: ${rule}.`,
                remediation: 'Fix it in the same bundle.',
              },
            ],
          },
          analysis: {
            migrationId: '01J9Z3K4M5N6P7Q8R9S0T1V2W3',
            findings: [{ rule, statementIndex: 0, message: 'Left behind.' }],
          },
        } as never,
        'mcp',
      )
    const cleanup = denied('resume_cleanup_required')
    expect(cleanup.resolution).toMatchObject({
      kind: 'replan',
      reason: expect.stringContaining('cleanup: true'),
    })
    expect(cleanup.denials[0]?.remediation).toBe(cleanup.resolution.reason)
    expect(cleanup.findings).toEqual([
      expect.objectContaining({ rule: 'resume_cleanup_required', statementIndex: 0 }),
    ])
    expect(denied('resume_readback_ambiguous').resolution.kind).toBe('ask_human')
  })

  it('a denied restore: a person plans it again, no corrected input helps', () => {
    const denied = explainPlan(
      read({ kind: 'restore.execute', decision: 'deny', requirements: [] }),
      body([
        {
          id: 'restore.human-only',
          result: 'fail',
          severity: 'deny',
          message: 'Only a person executes a restore.',
          remediation: 'A person re-plans the same restore.',
          overridableByBreakGlass: false,
        },
      ]),
      'mcp',
    )
    expect(denied.resolution).toEqual({
      kind: 'ask_human',
      reason: 'A person re-plans the same restore.',
    })
  })

  it('denied: fix_input, or retry when every denial is an unknown evaluation', () => {
    const denied = explainPlan(
      read({ decision: 'deny', requirements: [] }),
      body([
        {
          id: 'migration.staging-evidence',
          result: 'fail',
          severity: 'deny',
          message: 'No evidence.',
          remediation: 'Apply on staging first.',
          overridableByBreakGlass: false,
        },
      ]),
      'mcp',
    )
    expect(denied.denials).toEqual([
      {
        rule: 'migration.staging-evidence',
        result: 'fail',
        message: 'No evidence.',
        remediation: 'Apply on staging first.',
        overridableByBreakGlass: false,
      },
    ])
    expect(denied.resolution.kind).toBe('fix_input')
    const unknown = explainPlan(
      read({ decision: 'deny', requirements: [] }),
      body([
        { id: 'migration.staging-evidence', result: 'unknown', severity: 'deny', message: '?' },
      ]),
      'mcp',
    )
    expect(unknown.resolution).toMatchObject({ kind: 'retry', pollAfterSeconds: 60 })
  })

  it('a consumed plan is done; a reauth or backup asks a person or an administrator', () => {
    expect(
      explainPlan(read({ state: 'consumed', operationId: 'op_A' as never }), body([]), 'mcp')
        .resolution,
    ).toMatchObject({ kind: 'none', reason: expect.stringContaining('op_A') })
    const reauth = explainPlan(
      read({ requirements: [{ kind: 'reauth', withinSeconds: 300 }] }),
      body([]),
      'mcp',
    )
    expect(reauth.requirements[0]).toMatchObject({ satisfiedBy: 'person' })
    expect(reauth.requirements[0]?.howToSatisfy).toContain('an agent cannot')
    expect(reauth.resolution.kind).toBe('ask_human')
    const person = explainPlan(
      read({ requirements: [{ kind: 'reauth', withinSeconds: 300 }] }),
      body([]),
      'cli',
    )
    expect(person.requirements[0]?.howToSatisfy).toMatch(/^Re-authenticate/)
    const backup = explainPlan(
      read({ requirements: [{ kind: 'backup', newerThan: 'P1D', verified: true }] }),
      body([]),
      'mcp',
    )
    expect(backup.resolution.kind).toBe('ask_admin')
    const windowed = explainPlan(
      read({ requirements: [{ kind: 'maintenance_window', windowId: 'w1' }] }),
      body([]),
      'mcp',
    )
    expect(windowed.requirements[0]?.satisfiedBy).toBe('agent')
    expect(windowed.resolution.kind).toBe('none')
  })
})

describe('advice after an operation that is no migration', () => {
  const KINDS = [
    'restore.drill',
    'restore.execute',
    'restore.discard',
    'backup.run',
    'backup.verify',
    'backup.catalog.refresh',
    'node.config.update',
    'node.agent.update',
    'credential.rotate',
    'postgres.roles.apply',
  ]
  const MIGRATION_WORDS = /migration|verify\.sql|forward fix|fix forward|resume/i

  it('never speaks of migrations, whatever state it ended in', () => {
    for (const kind of KINDS) {
      for (const [state, applyOutcome, verificationOutcome, errorCode] of [
        ['verification_failed', 'applied', 'failed', 'VERIFICATION_FAILED'],
        ['verification_failed', 'partially_applied', 'failed', 'VERIFICATION_FAILED'],
        ['needs_attention', 'applied', 'error', 'VERIFICATION_ERROR'],
        ['needs_attention', 'applied', 'pending', 'OPERATION_CANCELLED'],
        ['needs_attention', 'partially_applied', 'pending', 'OPERATION_CANCELLED'],
        ['failed', 'partially_applied', 'pending', 'OPERATION_CANCELLED'],
        ['failed', 'applied', 'failed', 'VERIFICATION_FAILED'],
      ] as const) {
        const next = nextActionOf(state, applyOutcome, verificationOutcome, errorCode, kind)
        const resolution = resolutionOfOperation({
          state,
          applyOutcome,
          verificationOutcome,
          errorCode,
          kind,
          approval: undefined,
          blockedBy: undefined,
          waitingFor: null,
        })
        const failure = failureOf(state, errorCode, null, null, { kind, applyOutcome }).failure
        expect([kind, state, next]).toEqual([kind, state, 'inspect'])
        expect(resolution.reason, `${kind} ${state}`).not.toMatch(MIGRATION_WORDS)
        expect(failure?.remediation, `${kind} ${state} ${errorCode}`).toBeDefined()
        expect(failure?.remediation, `${kind} ${state}`).not.toMatch(MIGRATION_WORDS)
      }
    }
  })

  it('names the failed statement of a migration that stopped, not verify.sql', () => {
    const stopped = {
      statementIndex: 0,
      condition: 'unique_violation',
      failureKind: 'data' as const,
    }
    const { failure } = failureOf('verification_failed', 'VERIFICATION_FAILED', null, null, {
      kind: 'migration.apply',
      applyOutcome: 'partially_applied',
      stopped,
    })
    expect(failure?.message).toMatch(
      /^It stopped at statement 0 \(counted from 0\).*unique_violation/,
    )
    expect(failure?.remediation).toMatch(/rows .* are corrected.*cleanup: true/)
    expect(failure?.remediation).not.toMatch(/verify\.sql|change is applied/)
    const resolve = (failureKind: 'data' | 'transient') =>
      resolutionOfOperation({
        state: 'verification_failed',
        applyOutcome: 'partially_applied',
        verificationOutcome: 'partial',
        errorCode: 'VERIFICATION_FAILED',
        kind: 'migration.apply',
        approval: undefined,
        blockedBy: undefined,
        waitingFor: null,
        stopped: { ...stopped, failureKind },
      })
    // Rows a session cannot correct through ExponetDB; a lock can pass by itself.
    expect(resolve('data')).toMatchObject({ kind: 'ask_human' })
    expect(resolve('transient')).toMatchObject({ kind: 'replan' })
    const before = (condition: string, failureKind: 'environment' | 'definition' | 'transient') =>
      stoppedAdvice({ statementIndex: 0, condition, failureKind }).remediation
    // The time limit belongs to the migration, not to the server; a missing right is no wrong text.
    // The contract takes 512 characters of a reason: a longer one would fail the whole answer.
    const conditions = [
      undefined,
      'unique_violation',
      'duplicate_table',
      'query_canceled',
      'insufficient_privilege',
    ] as const
    for (const failureKind of FAILURE_KINDS)
      for (const condition of conditions)
        expect(
          stoppedAdvice({ statementIndex: 0, failureKind, condition }).remediation.length,
          `${failureKind}/${String(condition)}`,
        ).toBeLessThanOrEqual(512)
    expect(ENDED_BETWEEN_MIGRATIONS.remediation.length).toBeLessThan(512)
    expect(before('query_canceled', 'environment')).toMatch(/same limit/)
    expect(before('query_canceled', 'transient')).not.toMatch(/same limit/)
    expect(before('insufficient_privilege', 'definition')).toMatch(/grants it first/)
    // A wrong text is not finished by running it again, and its change is still wanted.
    const wrong = before('undefined_column', 'definition')
    expect(wrong).toMatch(
      /Otherwise give it up .* corrected text or, if it is already applied on another/,
    )
    expect(wrong).not.toMatch(/Then finish it|no longer wanted/)
    expect(before('unique_violation', 'environment')).toMatch(/Then finish it.*no longer wanted/)
  })

  it('a plan that ended between two migrations is planned again, never resumed', () => {
    const { failure } = failureOf('verification_failed', 'VERIFICATION_FAILED', null, null, {
      kind: 'migration.apply',
      applyOutcome: 'partially_applied',
      endedBetween: true,
    })
    expect(failure?.message).toMatch(/took no effect/)
    expect(failure?.remediation).not.toMatch(/resume/)
    const args = [
      'verification_failed',
      'partially_applied',
      'partial',
      'VERIFICATION_FAILED',
    ] as const
    expect(nextActionOf(...args, 'migration.apply', undefined, true)).toBe('replan')
    expect(nextActionOf(...args, 'migration.apply')).toBe('resume')
    expect(
      resolutionOfOperation({
        state: args[0],
        applyOutcome: args[1],
        verificationOutcome: args[2],
        errorCode: args[3],
        kind: 'migration.apply',
        approval: undefined,
        blockedBy: undefined,
        waitingFor: null,
        endedBetween: true,
      }),
    ).toMatchObject({ kind: 'replan', reason: failure?.remediation })
  })

  it('says what a failed drill means and what comes next', () => {
    const { failure } = failureOf('verification_failed', 'VERIFICATION_FAILED', null, null, {
      kind: 'restore.drill',
    })
    expect(failure?.remediation).toMatch(/databases and the backup were not changed/)
    expect(failure?.remediation).toMatch(/plan a new drill/)
  })

  it('gives an unfinished check the step its state allows', () => {
    const text = (kind: string, state: 'needs_attention' | 'verification_failed') =>
      failureOf(state, 'VERIFICATION_ERROR', null, null, { kind }).failure?.remediation ?? ''
    // The open operation holds the cluster: it ends first, then the copy can be discarded.
    expect(text('restore.drill', 'needs_attention')).toMatch(/force-release.*minutes.*discard/)
    expect(text('restore.drill', 'verification_failed')).toMatch(/discard.*new drill/)
    expect(text('restore.drill', 'verification_failed')).not.toMatch(/force-release/)
    expect(text('backup.run', 'needs_attention')).toMatch(/retries the verification/)
    expect(text('backup.run', 'verification_failed')).not.toMatch(/retries/)
    expect(text('node.agent.update', 'needs_attention')).toMatch(/retries the verification/)
    const named = (state: 'needs_attention' | 'verification_failed') =>
      failureOf(state, 'VERIFICATION_ERROR', null, 'backup_list_not_read', { kind: 'backup.run' })
        .failure?.remediation ?? ''
    expect(named('needs_attention')).toMatch(/retries the verification/)
    expect(named('verification_failed')).not.toMatch(/retries|force-release/)
  })

  it('keeps the fix of a named reason, and the migration text for migrations', () => {
    const remediation = (kind: string, reason: string | null) =>
      failureOf('verification_failed', 'VERIFICATION_FAILED', null, reason, { kind }).failure
        ?.remediation
    expect(remediation('backup.verify', 'backup_damaged')).not.toBe(
      remediation('backup.verify', null),
    )
    expect(remediation('migration.apply', null)).toMatch(/verify\.sql/)
    expect(nextActionOf('verification_failed', 'applied', 'failed', null, 'migration.apply')).toBe(
      'forward_fix',
    )
  })
})
