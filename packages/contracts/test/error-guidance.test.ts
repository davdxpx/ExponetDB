import { describe, expect, it } from 'vitest'
import {
  buildProblem,
  buildToolError,
  ERROR_CODES,
  ERROR_CODES_URI,
  ERROR_GUIDANCE,
  ERRORS,
  type ErrorDefinition,
  type ErrorGuidance,
  errorCatalogDocument,
  errorGuidance,
  RESOLUTION_KINDS,
  ResolutionSchema,
  remediationOf,
  resolutionOf,
  resourceRef,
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
    // REV-AGT P2-3: retryable exactly when the class is retry or wait, without exceptions; a
    // wait never asks to send the request again.
    for (const code of ERROR_CODES) {
      const kind: string = ERROR_GUIDANCE[code].resolution
      expect(['retry', 'wait'].includes(kind), code).toBe(
        (ERRORS[code] as ErrorDefinition).retryable,
      )
      if (kind === 'wait') expect(remediationOf(code), code).not.toMatch(/\b(repeat|again)\b/i)
      for (const [reason, g] of Object.entries(
        (ERROR_GUIDANCE[code] as ErrorGuidance).byReason ?? {},
      )) {
        expect(['retry', 'wait'].includes(g.resolution), `${code}/${reason}`).toBe(
          (ERRORS[code] as ErrorDefinition).retryable,
        )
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
    // An agent reads it whole: the steps are on the page of each code.
    expect(JSON.stringify(doc).length).toBeLessThan(32_000)
  })

  it('gives one code alone with its step per reason, and no page for anything else', () => {
    const read = (uri: string) => resourceRef(uri)
    for (const code of ERROR_CODES) {
      const ref = read(`${ERROR_CODES_URI}/${code}`)
      expect(ref?.kind, code).toBe('static')
      if (ref?.kind !== 'static') continue
      const page = JSON.parse(ref.resource.text()) as Record<string, unknown>
      expect(page['code']).toBe(code)
      expect(page['remediation']).toBe(remediationOf(code))
      expect(page['byReason']).toEqual(errorGuidance(code).byReason)
    }
    for (const uri of [
      '',
      '/',
      '/NOPE',
      '/plan_denied',
      '/PLAN_DENIED/',
      '/__proto__',
      '/PLAN_DENIED?x',
    ])
      expect(read(`${ERROR_CODES_URI}${uri}`)?.kind, uri).toBe(uri === '' ? 'static' : undefined)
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
      const from = (ERROR_GUIDANCE[code] as ErrorGuidance).reasonFrom
      for (const reason of Object.keys(byReason)) {
        const schema = (ERRORS[code] as ErrorDefinition).details
        // Round 2: the cause is read from details.state or a details.errors[].code for some codes.
        const accepted =
          from === 'state'
            ? schema?.safeParse({ state: reason }).success === true
            : from === 'issue'
              ? schema?.safeParse({ errors: [{ path: '', code: reason, message: 'x' }] })
                  .success === true
              : from === 'finding'
                ? schema?.safeParse({ findings: [{ rule: reason, level: 'error', message: 'x' }] })
                    .success === true
                : schema?.safeParse({ reason }).success === true ||
                  schema?.safeParse({ reason, action: 'plan.apply' }).success === true ||
                  schema?.safeParse({ reason, migrationId: '01JB2Z6G8M4Q7R9T1V3W5X7Y9Z' })
                    .success === true
        expect(accepted, `${code}/${reason}`).toBe(true)
      }
    }
  })

  it('guides PERMISSION_DENIED by the class of the refusal (REV-AGT P2-1)', () => {
    const kind = (reason?: string) => {
      const built = buildToolError('PERMISSION_DENIED', {
        requestId,
        ...(reason === undefined ? {} : { details: { action: 'plan.apply', reason } }),
      })
      return built.ok ? [built.value.resolution?.kind, built.value.remediation] : []
    }
    expect(kind('human_only')[0]).toBe('ask_human')
    expect(kind('human_only')[1]).toMatch(/Only a person/)
    expect(kind('client_kind')[0]).toBe('ask_human')
    expect(kind('grant_restriction')[0]).toBe('ask_human')
    expect(kind('tier_unknown')[0]).toBe('ask_admin')
    expect(kind('role')).toEqual([
      'ask_admin',
      'Ask an administrator for a role with this permission at this scope.',
    ])
    expect(kind()[0]).toBe('ask_admin')
  })

  it('says why an operation cannot be canceled by the state that refused it (round 2, UXT-5 N5)', () => {
    const text = (state: string) => remediationOf('OPERATION_NOT_CANCELABLE', { state })
    expect(text('canceled')).toBe('It was already canceled and never ran; nothing to cancel.')
    expect(text('succeeded')).toMatch(/^It already finished \(succeeded\); nothing to cancel/)
    expect(text('failed')).toMatch(/already finished \(failed\)/)
    // A started operation keeps the catalog text: it is never interrupted.
    for (const state of ['running', 'verifying']) {
      expect(text(state)).toBe(
        'A started operation is never interrupted. Observe it with operation_get until it finishes.',
      )
    }
    const built = buildToolError('OPERATION_NOT_CANCELABLE', {
      requestId,
      details: { state: 'canceled' },
    })
    expect(built.ok && built.value.remediation).toMatch(/already canceled/)
    expect(built.ok && built.value.resolution).toEqual({ kind: 'none' })
  })

  it('names the missing execution default instead of migration.yaml (round 2, UXT-4 F1)', () => {
    const issue = (code: string) => ({
      errors: [{ path: '/execution/role', code, message: 'x' }],
    })
    const role = remediationOf('MIGRATION_MANIFEST_INVALID', issue('unresolved_execution_role'))
    expect(role).toMatch(/defaults\.role/)
    expect(role).toMatch(/migration_validate/)
    expect(role).toMatch(/exponetdb\.project\.yaml/)
    expect(remediationOf('MIGRATION_MANIFEST_INVALID', issue('unresolved_search_path'))).toMatch(
      /defaults\.searchPath/,
    )
    // Any other manifest issue keeps the schema remediation.
    expect(remediationOf('MIGRATION_MANIFEST_INVALID', issue('invalid_type'))).toMatch(
      /^Correct migration\.yaml against the manifest schema/,
    )
    const built = buildProblem('MIGRATION_MANIFEST_INVALID', {
      requestId,
      details: issue('unresolved_execution_role'),
    })
    expect(built.ok && built.value.remediation).toBe(role)
  })

  it('gives each rollback refusal its own next step (round 2, UXT-1 N-09)', () => {
    const of = (reason: string) => {
      const built = buildToolError('MIGRATION_ROLLBACK_BLOCKED', {
        requestId,
        details: { migrationId: '01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', reason },
      })
      return built.ok ? [built.value.resolution?.kind, built.value.remediation] : []
    }
    expect(of('no_down_sql')[0]).toBe('fix_input')
    expect(of('no_down_sql')[1]).toMatch(/down\.sql/)
    expect(of('no_down_sql')[1]).not.toMatch(/dependent migrations first/)
    expect(of('not_latest')[1]).toMatch(/^Only the newest applied migration/)
    expect(of('dependents_applied')[1]).toMatch(/depend on it are applied/)
    // The way forward is a new bundle, which an agent writes itself.
    expect(of('not_latest')[0]).toBe('fix_input')
    expect(of('dependents_applied')[0]).toBe('fix_input')
  })

  it('names the manifest lines a file needs, and a plan that only holds too many bundles', () => {
    const text = (code: 'MIGRATION_BUNDLE_INVALID' | 'MIGRATION_LINT_BLOCKED', details: object) => {
      const built = buildToolError(code, { requestId, details: details as never })
      return built.ok ? built.value.remediation : undefined
    }
    expect(
      text('MIGRATION_BUNDLE_INVALID', { reason: 'rollback_file_mismatch', file: 'down.sql' }),
    ).toMatch(/script: down\.sql.*safety/)
    expect(
      text('MIGRATION_BUNDLE_INVALID', { reason: 'verify_file_mismatch', file: 'verify.sql' }),
    ).toMatch(/runtimeChecks: none/)
    const finding = (rule: string) => ({ findings: [{ rule, level: 'error', message: 'x' }] })
    expect(text('MIGRATION_LINT_BLOCKED', finding('nontransactional_not_alone'))).toMatch(
      /^The plan holds several bundles.*pending dependency/,
    )
    expect(text('MIGRATION_LINT_BLOCKED', finding('another_rule'))).toMatch(/^Run migration_lint/)
  })

  it('guides a refused registration and an adoption by their reason (UXT-2 round 2 F-N1, F-N8)', () => {
    const problem = (
      code: 'REGISTRY_CONFLICT' | 'TARGET_REGISTRATION_REFUSED',
      reason?: string,
    ) => {
      const built = buildProblem(code, {
        requestId,
        ...(reason === undefined ? {} : { details: { reason } }),
      })
      return built.ok ? [built.value.resolution?.kind, built.value.remediation] : []
    }
    const served = problem('REGISTRY_CONFLICT', 'node_not_served')
    expect(served[0]).toBe('ask_admin')
    expect(served[1]).toMatch(/node agent of this cluster's server is not live/)
    expect(served[1]).not.toMatch(/another name, path or address/)
    expect(problem('REGISTRY_CONFLICT', 'cluster_unmapped')[1]).toMatch(/Enroll a node agent/)
    // A naming conflict keeps the naming advice.
    expect(problem('REGISTRY_CONFLICT', 'path_taken')[1]).toMatch(/another name, path or address/)
    const grant = problem('TARGET_REGISTRATION_REFUSED', 'ledger_owner_cannot_create')
    expect(grant[0]).toBe('ask_admin')
    expect(grant[1]).toMatch(/bootstrap SQL again/)
  })

  it('guides OPERATION_NOT_CANCELABLE by the state it found (UXT-5 N5)', () => {
    const text = (state: string) => {
      const built = buildToolError('OPERATION_NOT_CANCELABLE', { requestId, details: { state } })
      return built.ok ? built.value.remediation : undefined
    }
    expect(text('canceled')).toMatch(/already canceled and never ran/)
    expect(text('succeeded')).toMatch(/already finished/)
    expect(text('running')).toMatch(/never interrupted/)
  })
})
