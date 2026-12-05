import { describe, expect, it } from 'vitest'
import {
  buildProblem,
  buildToolError,
  ERROR_CODES,
  ERROR_GUIDANCE,
  ERRORS,
  type ErrorDefinition,
  type ErrorGuidance,
  errorCatalogDocument,
  RESOLUTION_KINDS,
  ResolutionSchema,
  remediationOf,
  resolutionOf,
  ToolErrorSchema,
} from '../src/index.ts'

const requestId = 'req_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z' as never

describe('error guidance (maturation AGT, error-model.md §3.1)', () => {
  it('gives every catalog code a resolution class and exactly one remediation', () => {
    const problems: string[] = []
    for (const code of ERROR_CODES) {
      const g = ERROR_GUIDANCE[code] as ErrorGuidance | undefined
      const own = (ERRORS[code] as ErrorDefinition).remediation
      if (g === undefined) {
        problems.push(`${code}: no guidance`)
        continue
      }
      if (!RESOLUTION_KINDS.includes(g.resolution)) problems.push(`${code}: unknown resolution`)
      if (own !== undefined && g.remediation !== undefined) {
        problems.push(`${code}: two remediation sources`)
      }
      const text = remediationOf(code)
      if (text === undefined || text.trim().length === 0) problems.push(`${code}: no remediation`)
      else if (text.length > 1024) problems.push(`${code}: remediation over 1024 characters`)
    }
    // No guidance for a code that is not in the catalog.
    for (const code of Object.keys(ERROR_GUIDANCE)) {
      if (!Object.hasOwn(ERRORS, code)) problems.push(`${code}: guidance without a catalog entry`)
    }
    expect(problems).toEqual([])
  })

  it('keeps the guidance free of secret-like material', () => {
    const text = JSON.stringify(Object.values(ERROR_GUIDANCE))
    expect(text).not.toMatch(/password|secret|token=|postgres:\/\/|BEGIN [A-Z ]*PRIVATE KEY/i)
  })

  it('puts the remediation and the resolution on every problem and tool error', () => {
    for (const code of ERROR_CODES) {
      const def = ERRORS[code] as ErrorDefinition
      // A code whose details are required gets a minimal valid value only where needed.
      if (def.details !== undefined && !def.details.safeParse(undefined).success) continue
      const problem = buildProblem(code, { requestId })
      const tool = buildToolError(code, { requestId })
      expect(problem.ok, code).toBe(true)
      expect(tool.ok, code).toBe(true)
      if (!problem.ok || !tool.ok) continue
      const parsed = ToolErrorSchema.parse(tool.value)
      expect(parsed.remediation, code).toBe(remediationOf(code))
      expect(parsed.resolution?.kind, code).toBe(ERROR_GUIDANCE[code].resolution)
      expect(problem.value.resolution?.kind, code).toBe(ERROR_GUIDANCE[code].resolution)
    }
  })

  it('classifies the refusals an agent cannot resolve alone as ask_human or ask_admin', () => {
    for (const code of [
      'APPROVAL_REQUIRED',
      'HUMAN_APPLY_REQUIRED',
      'BREAK_GLASS_REQUIRED',
      'REAUTH_REQUIRED',
      'OUTCOME_UNKNOWN',
      'INSUFFICIENT_SCOPE',
      'TARGET_NOT_IN_GRANT',
      'TIER_NOT_PERMITTED',
      'DATA_READ_NOT_PERMITTED',
    ] as const) {
      expect(ERROR_GUIDANCE[code].resolution, code).toBe('ask_human')
    }
    expect(ERROR_GUIDANCE.PERMISSION_DENIED.resolution).toBe('ask_admin')
    for (const code of [
      'PLAN_STALE',
      'PLAN_EXPIRED',
      'APPROVAL_EXPIRED',
      'OPERATION_CANCELLED',
      'PLAN_BINDING_ACTOR',
    ] as const) {
      expect(ERROR_GUIDANCE[code].resolution, code).toBe('replan')
    }
    // Every retryable code says retry or wait; a non-retryable one never says retry,
    // except a refresh of the credential itself.
    for (const code of ERROR_CODES) {
      const kind = ERROR_GUIDANCE[code].resolution
      if ((ERRORS[code] as ErrorDefinition).retryable) {
        // The audit clock is corrected by an administrator; requests then succeed unchanged.
        expect(code === 'AUDIT_CLOCK_SKEW' ? ['ask_admin'] : ['retry', 'wait'], code).toContain(
          kind,
        )
      } else if (kind === 'retry') {
        expect(
          [
            'TOKEN_EXPIRED',
            'CLIENT_METADATA_INVALID',
            'STAGING_EVIDENCE_UNREACHABLE',
            'NODE_OBSERVATION_STALE',
          ],
          code,
        ).toContain(code)
      }
    }
  })

  it('takes the poll interval of a rate limit from its details', () => {
    expect(resolutionOf('RATE_LIMITED', { retryAfterSeconds: 7 })).toEqual({
      kind: 'retry',
      pollAfterSeconds: 7,
    })
    const tool = buildToolError('RATE_LIMITED', { requestId, details: { retryAfterSeconds: 9 } })
    expect(tool.ok && tool.value.resolution).toEqual({ kind: 'retry', pollAfterSeconds: 9 })
    expect(ResolutionSchema.safeParse(resolutionOf('OPERATION_CONFLICT')).success).toBe(true)
  })

  it('sends PERMISSION_DENIED details only of the public catalog and the grant', () => {
    const ok = buildToolError('PERMISSION_DENIED', {
      requestId,
      details: {
        action: 'migration.plan',
        reason: 'role',
        permission: 'migrations.plan',
        subjectKind: 'target',
      },
    })
    expect(ok.ok).toBe(true)
    // A subject id or an identity is not part of the schema.
    expect(
      buildToolError('PERMISSION_DENIED', {
        requestId,
        details: { action: 'migration.plan', reason: 'role', targetId: 'tgt_x' },
      }).ok,
    ).toBe(false)
    expect(buildToolError('PERMISSION_DENIED', { requestId }).ok).toBe(true)
  })

  it('lists the resolution in the error-codes resource', () => {
    const doc = errorCatalogDocument() as { errors: { code: string; resolution: string }[] }
    expect(doc.errors.length).toBe(ERROR_CODES.length)
    for (const e of doc.errors) expect(RESOLUTION_KINDS).toContain(e.resolution)
  })

  it('guides DATA_READ_NOT_PERMITTED by its reason: no memory limit is an administrator task', () => {
    const memory = buildToolError('DATA_READ_NOT_PERMITTED', {
      requestId,
      details: { reason: 'target_memory_unlimited' },
    })
    expect(memory.ok).toBe(true)
    if (!memory.ok) return
    expect(memory.value.resolution).toEqual({ kind: 'ask_admin' })
    expect(memory.value.remediation).toMatch(/declare-memory-limit/)
    expect(memory.value.remediation).not.toMatch(/data\.read policy rule/)
    // Without a reason it is the policy's refusal: a person runs the read.
    const policy = buildToolError('DATA_READ_NOT_PERMITTED', { requestId })
    expect(policy.ok && policy.value.resolution).toEqual({ kind: 'ask_human' })
    expect(policy.ok && policy.value.remediation).toMatch(/data\.read policy rule/)
    // Every reason a code's details allow that has guidance is a reason its schema accepts.
    for (const code of ERROR_CODES) {
      const byReason = (ERROR_GUIDANCE[code] as ErrorGuidance).byReason ?? {}
      for (const reason of Object.keys(byReason)) {
        const schema = (ERRORS[code] as ErrorDefinition).details
        expect(schema?.safeParse({ reason }).success, `${code}/${reason}`).toBe(true)
      }
    }
  })
})
