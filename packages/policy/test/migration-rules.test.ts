import { fixedClock, type JsonObject } from '@exponetdb/kernel'
import { describe, expect, it } from 'vitest'
import {
  MIGRATION_RULES,
  type MigrationFacts,
  PolicyEngine,
  type PolicyRequest,
  RuleRegistry,
} from '../src/index.ts'

/** The Wave 6 migration rules (policy-engine.md §4 "Migrations", C-13 to C-16). */
const engine = new PolicyEngine({
  registry: new RuleRegistry(MIGRATION_RULES),
  providers: [],
  codeVersion: '0.1.0+test',
  clock: fixedClock(Date.UTC(2026, 9, 12)),
})

const CLEAN: MigrationFacts = {
  compatibility: 'additive',
  lockSeverity: 'low',
  nontransactional: false,
  blockingFindings: 0,
  consumerCode: 0,
  requirementsUnmet: [],
  evidence: 'present',
  lineage: 'match',
  dependenciesVerified: true,
  legacyProject: false,
  procedural: false,
  proceduralReasons: [],
}

function decide(
  tier: 'prod' | 'nonprod' | undefined,
  facts: Partial<MigrationFacts> | null,
  principal: PolicyRequest['principal'] = {
    kind: 'human',
    identityId: 'idn_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z',
    client: 'cli',
  },
  breakGlass?: PolicyRequest['breakGlass'],
  kind = 'migration.apply',
) {
  return engine.evaluate({
    request: {
      kind,
      principal,
      subject: tier === undefined ? {} : { tier },
      content: facts === null ? {} : { facts: { ...CLEAN, ...facts } },
      ...(breakGlass === undefined ? {} : { breakGlass }),
    },
    settings: [],
  })
}

describe('migration rules', () => {
  it('allows a clean additive plan on both tiers', async () => {
    expect(
      (await decide('nonprod', { evidence: 'not_required', lineage: 'not_required' })).decision,
    ).toBe('allow')
    expect((await decide('prod', {})).decision).toBe('allow')
  })

  it('denies without readable facts, blocking findings or unmet requirements, whatever the tier', async () => {
    expect((await decide('nonprod', null)).decision).toBe('deny')
    expect((await decide('nonprod', { blockingFindings: 2 })).decision).toBe('deny')
    for (const r of ['postgres', 'extensions', 'execution_role']) {
      expect((await decide('nonprod', { requirementsUnmet: [r] })).decision, r).toBe('deny')
    }
  })

  it('denies production without evidence, also when the evidence target cannot be read; no override setting exists', async () => {
    for (const evidence of ['missing', 'unverified', 'unreachable'] as const) {
      const d = await decide('prod', { evidence })
      expect(d.decision, evidence).toBe('deny')
      expect(d.rules.find((r) => r.id === 'migration.staging-evidence')?.result).not.toBe('pass')
    }
    // Only a break-glass grant naming the rule overrides it (human-only, checked by the auth layer).
    const glass = await decide('prod', { evidence: 'missing' }, undefined, {
      grantId: 'brk_01M4A000000000000000000001',
      rules: ['migration.staging-evidence'],
    })
    expect(glass.decision).not.toBe('deny')
    expect(glass.overriddenRules).toEqual(['migration.staging-evidence'])
    // The lint rule is not overridable.
    const lint = await decide('prod', { blockingFindings: 1 }, undefined, {
      grantId: 'brk_01M4A000000000000000000001',
      rules: ['migration.lint-errors'],
    })
    expect(lint.decision).toBe('deny')
  })

  it('requires approvals on production for non-additive, high-lock, agent and lineage cases', async () => {
    for (const facts of [
      { compatibility: 'potentially_breaking' },
      { lockSeverity: 'high' },
      { lineage: 'mismatch' as const },
      { lineage: 'unknown' as const },
    ]) {
      const d = await decide('prod', facts)
      expect(d.decision, JSON.stringify(facts)).toBe('require')
      expect(d.requirements).toContainEqual({
        kind: 'approval',
        count: 1,
        permission: 'plans.approve',
      })
    }
    const agent = await decide('prod', {}, { kind: 'service', identityId: null, client: 'mcp' })
    expect(agent.decision).toBe('require')
    // A verification run again by an agent too (Wave 7): verify.sql reads production data.
    const person = { kind: 'human' as const, identityId: 'idn_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z' }
    const verify = (tier: 'prod' | 'nonprod', client: 'mcp' | 'cli') =>
      decide(tier, {}, { ...person, client }, undefined, 'migration.verify')
    const byAgent = await verify('prod', 'mcp')
    expect(byAgent.decision).toBe('require')
    expect(byAgent.rules.find((r) => r.id === 'migration.agent-production')).toMatchObject({
      result: 'fail',
    })
    expect((await verify('prod', 'cli')).decision).toBe('allow')
    expect((await verify('nonprod', 'mcp')).decision).toBe('allow')
    // Imported legacy history: a lineage difference is a warning only (OD-14 (a)).
    expect((await decide('prod', { lineage: 'mismatch', legacyProject: true })).decision).toBe(
      'allow',
    )
  })

  it('requires a backup for destructive production changes (unmet before Wave 9) and a re-authentication for non-transactional ones', async () => {
    const destructive = await decide('prod', { compatibility: 'destructive' })
    expect(destructive.requirements).toContainEqual({
      kind: 'backup',
      newerThan: 'PT24H',
      verified: true,
    })
    const nontx = await decide('prod', { nontransactional: true })
    expect(nontx.requirements).toContainEqual({ kind: 'reauth', withinSeconds: 300 })
    // Nonprod: neither.
    expect(
      (
        await decide('nonprod', {
          compatibility: 'destructive',
          nontransactional: true,
          evidence: 'not_required',
        })
      ).decision,
    ).toBe('allow')
  })

  it('requires an approval for consumer code in verify.sql on every tier', async () => {
    expect((await decide('nonprod', { consumerCode: 1, evidence: 'not_required' })).decision).toBe(
      'require',
    )
    expect((await decide('prod', { consumerCode: 1 })).decision).toBe('require')
  })

  it('passes a declared forward fix on production and names it, and still needs break-glass without one', async () => {
    const rule = async (facts: Partial<MigrationFacts>) =>
      (await decide('prod', facts)).rules.find((r) => r.id === 'migration.dependencies-verified')
    expect(await rule({ dependenciesVerified: false })).toMatchObject({ result: 'fail' })
    const fix = await rule({
      dependenciesVerified: true,
      forwardFixFor: ['01M76JKS9J8RSPSP0861X70T1P'],
    })
    expect(fix).toMatchObject({ result: 'pass' })
    expect(fix?.message).toContain('Forward fix for 01M76JKS9J8RSPSP0861X70T1P')
    // A malformed claim makes the facts unreadable (fail closed).
    const bad = await decide('prod', { forwardFixFor: [1] as never })
    expect(bad.decision).toBe('deny')
  })

  it('treats an unknown tier like production', async () => {
    expect((await decide(undefined, { evidence: 'missing' })).decision).toBe('deny')
  })

  it('runs an explicit rollback on production only after an approval and a re-authentication; a lossy one also needs a backup', async () => {
    const human = undefined
    const nonprod = await decide(
      'nonprod',
      { evidence: 'not_required', lineage: 'not_required' },
      human,
      undefined,
      'migration.rollback',
    )
    expect(nonprod.decision).toBe('allow')
    const prod = await decide(
      'prod',
      { evidence: 'not_required', lineage: 'not_required' },
      human,
      undefined,
      'migration.rollback',
    )
    expect(prod.decision).toBe('require')
    expect(prod.requirements).toContainEqual({ kind: 'reauth', withinSeconds: 300 })
    const lossy = await decide(
      'prod',
      { compatibility: 'destructive', evidence: 'not_required', lineage: 'not_required' },
      human,
      undefined,
      'migration.rollback',
    )
    expect(lossy.requirements).toContainEqual({
      kind: 'backup',
      newerThan: 'PT24H',
      verified: true,
    })
    // down.sql passes the same lint gate as up.sql.
    expect(
      (
        await decide(
          'nonprod',
          { blockingFindings: 1, evidence: 'not_required', lineage: 'not_required' },
          human,
          undefined,
          'migration.rollback',
        )
      ).decision,
    ).toBe('deny')
  })

  it('adopts a target ledger as the truth (ledger.reconcile, TC-007) on production only after an approval and a re-authentication', async () => {
    const rule = (d: Awaited<ReturnType<typeof decide>>, id: string) =>
      d.rules.find((r) => r.id === id)
    // The plan carries no migration facts: the rule reads only the tier the planner resolved.
    const nonprod = await decide('nonprod', null, undefined, undefined, 'ledger.reconcile')
    expect(nonprod.decision).toBe('allow')
    expect(rule(nonprod, 'migration.ledger-reconcile-production')?.result).toBe('not_applicable')
    const prod = await decide('prod', null, undefined, undefined, 'ledger.reconcile')
    expect(prod.decision).toBe('require')
    expect(rule(prod, 'migration.ledger-reconcile-production')).toMatchObject({ result: 'fail' })
    expect(prod.requirements).toContainEqual({ kind: 'reauth', withinSeconds: 300 })
    expect(prod.requirements).toContainEqual({
      kind: 'approval',
      count: 1,
      permission: 'plans.approve',
    })
    // An unknown tier requires what production requires, and no break-glass grant overrides it.
    const unknown = await decide(undefined, null, undefined, undefined, 'ledger.reconcile')
    expect(unknown.decision).toBe('require')
    const granted = await decide(
      'prod',
      null,
      undefined,
      {
        grantId: 'brk_01M4A000000000000000000001',
        rules: ['migration.ledger-reconcile-production'],
      },
      'ledger.reconcile',
    )
    expect(granted.decision).toBe('require')
    // It is not part of the decision of any migration kind.
    expect(rule(await decide('prod', {}), 'migration.ledger-reconcile-production')).toBeUndefined()
  })

  it('re-verifies freely, unless verify.sql calls consumer code', async () => {
    const facts = { evidence: 'not_required', lineage: 'not_required' } as const
    expect((await decide('prod', facts, undefined, undefined, 'migration.verify')).decision).toBe(
      'allow',
    )
    expect(
      (
        await decide(
          'prod',
          { ...facts, consumerCode: 2 },
          undefined,
          undefined,
          'migration.verify',
        )
      ).decision,
    ).toBe('require')
  })

  it('resumes a non-transactional bundle on production only after an approval and a re-authentication; a blocking readback denies', async () => {
    const facts = {
      nontransactional: true,
      evidence: 'not_required',
      lineage: 'not_required',
    } as const
    const prod = await decide('prod', facts, undefined, undefined, 'migration.resume')
    expect(prod.decision).toBe('require')
    expect(prod.requirements).toContainEqual({ kind: 'reauth', withinSeconds: 300 })
    expect(
      (await decide('nonprod', facts, undefined, undefined, 'migration.resume')).decision,
    ).toBe('allow')
    expect(
      (
        await decide(
          'nonprod',
          { ...facts, blockingFindings: 1 },
          undefined,
          undefined,
          'migration.resume',
        )
      ).decision,
    ).toBe('deny')
  })
})

describe('migration.give-up-production', () => {
  const decideGiveUp = (tier: 'prod' | 'nonprod', client: 'web' | 'mcp') =>
    engine.evaluate({
      request: {
        kind: 'migration.give_up',
        principal: { kind: 'human', identityId: 'idn_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', client },
        subject: { tier },
        content: {},
      },
      settings: [],
    })

  it('needs an approval and a re-authentication on production, whoever asks', async () => {
    for (const client of ['web', 'mcp'] as const) {
      const d = await decideGiveUp('prod', client)
      expect(d.decision, client).toBe('require')
      expect(d.requirements, client).toContainEqual({ kind: 'reauth', withinSeconds: 300 })
      expect(d.requirements, client).toContainEqual({
        kind: 'approval',
        count: 1,
        permission: 'plans.approve',
      })
      expect(d.rules.find((r) => r.id === 'migration.give-up-production')).toMatchObject({
        result: 'fail',
        overridableByBreakGlass: false,
      })
    }
  })

  it('is free on a target that is not production', async () => {
    expect((await decideGiveUp('nonprod', 'web')).decision).toBe('allow')
  })
})

describe('migration.import-execution-role', () => {
  const replay = (content: JsonObject) =>
    engine.evaluate({
      request: {
        kind: 'migration.import.replay',
        principal: { kind: 'human', identityId: 'idn_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', client: 'web' },
        subject: { tier: 'nonprod' },
        content,
      },
      settings: [],
    })
  const rule = async (content: JsonObject) =>
    (await replay(content)).rules.find((r) => r.id === 'migration.import-execution-role')

  it('allows a replay whose execution role is usable, and one excused by a declared exception', async () => {
    const usable = await replay({ executionRoleCheck: { role: 'acme_owner', problem: null } })
    expect(usable.decision).toBe('allow')
    expect(
      (await rule({ executionRoleCheck: { role: 'acme_owner', problem: 'declared_exception' } }))
        ?.result,
    ).toBe('pass')
  })

  it('denies any other problem, and a plan without the check, never overridable', async () => {
    for (const problem of [
      'privileged_attribute',
      'can_login',
      'reaches_protected_role',
      'missing',
    ]) {
      const d = await replay({ executionRoleCheck: { role: 'acme_owner', problem } })
      expect(d.decision, problem).toBe('deny')
      expect(d.rules.find((r) => r.id === 'migration.import-execution-role')).toMatchObject({
        result: 'fail',
        overridableByBreakGlass: false,
        facts: { role: 'acme_owner', problem },
      })
    }
    expect((await replay({})).decision).toBe('deny')
    expect((await rule({ executionRoleCheck: { role: 7, problem: null } }))?.result).toBe('unknown')
  })
})

describe('execution-role exceptions and parity (ADR-0034)', () => {
  it('warns in every plan that uses a declared exception, never blocking', async () => {
    for (const tier of ['nonprod', 'prod'] as const) {
      const d = await decide(tier, { executionRoleExceptions: 1, executionRoleParity: 'match' })
      expect(d.decision, tier).toBe('allow')
      expect(d.rules.find((r) => r.id === 'migration.execution-role-exception')).toMatchObject({
        result: 'fail',
        severity: 'warn',
      })
    }
    const none = await decide('nonprod', { executionRoleExceptions: 0 })
    expect(none.rules.find((r) => r.id === 'migration.execution-role-exception')?.result).toBe(
      'not_applicable',
    )
  })

  it('warns on production when the evidence ran under other execution roles or that is not known', async () => {
    for (const parity of ['mismatch', 'unknown'] as const) {
      const d = await decide('prod', { executionRoleParity: parity })
      expect(d.decision, parity).toBe('allow')
      expect(d.rules.find((r) => r.id === 'migration.execution-role-parity')).toMatchObject({
        result: 'fail',
        severity: 'warn',
        facts: { parity },
      })
    }
    expect(
      (await decide('prod', { executionRoleParity: 'match' })).rules.find(
        (r) => r.id === 'migration.execution-role-parity',
      )?.result,
    ).toBe('pass')
    expect(
      (await decide('nonprod', {})).rules.find((r) => r.id === 'migration.execution-role-parity')
        ?.result,
    ).toBe('not_applicable')
  })
})

describe('procedural SQL (OD-55 (c) and (d))', () => {
  const person = { kind: 'human' as const, identityId: 'idn_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z' }
  const agents: PolicyRequest['principal'][] = [
    { ...person, client: 'mcp' },
    { ...person, client: 'rest' },
    { kind: 'service', identityId: null, client: 'ci' },
  ]
  const rule = (d: Awaited<ReturnType<typeof decide>>, id: string) =>
    d.rules.find((r) => r.id === id)

  it('requires a person for an agent plan with procedural SQL on every tier, nonprod included', async () => {
    for (const tier of ['nonprod', 'prod'] as const) {
      for (const principal of agents) {
        for (const kind of ['migration.apply', 'migration.rollback', 'migration.resume']) {
          const d = await decide(
            tier,
            {
              procedural: true,
              proceduralReasons: ['do_block', 'dynamic_sql'],
              ...(kind === 'migration.resume' ? { nontransactional: false } : {}),
            },
            principal,
            undefined,
            kind,
          )
          const label = `${tier} ${principal.client} ${kind}`
          expect(d.decision, label).toBe('require')
          expect(d.requirements, label).toContainEqual({
            kind: 'approval',
            count: 1,
            permission: 'plans.approve',
          })
          expect(rule(d, 'migration.agent-procedural'), label).toMatchObject({
            result: 'fail',
            severity: 'require',
            overridableByBreakGlass: false,
            facts: { reasons: ['do_block', 'dynamic_sql'] },
          })
        }
      }
    }
  })

  it('lets an agent plan without procedural SQL through on nonprod, and a person plan with it', async () => {
    const agent = await decide('nonprod', { procedural: false }, agents[0])
    expect(agent.decision).toBe('allow')
    expect(rule(agent, 'migration.agent-procedural')?.result).toBe('pass')
    for (const client of ['web', 'cli'] as const) {
      const d = await decide('nonprod', { procedural: true }, { ...person, client })
      expect(d.decision, client).toBe('allow')
      expect(rule(d, 'migration.agent-procedural')?.result, client).toBe('not_applicable')
    }
  })

  it('counts a plan without the classification, or a malformed one, as procedural (fail closed)', async () => {
    for (const procedural of [undefined, 'yes', null]) {
      const d = await engine.evaluate({
        request: {
          kind: 'migration.apply',
          principal: agents[0] as PolicyRequest['principal'],
          subject: { tier: 'nonprod' },
          content: {
            facts: {
              ...CLEAN,
              evidence: 'not_required',
              lineage: 'not_required',
              procedural: procedural as never,
            } as unknown as JsonObject,
          },
        },
        settings: [],
      })
      expect(d.decision, String(procedural)).toBe('require')
      expect(rule(d, 'migration.agent-procedural')).toMatchObject({
        result: 'fail',
        facts: { reasons: ['unclassified'] },
      })
    }
    // A legacy replay carries no classification: an agent's replay always needs a person.
    const replay = await engine.evaluate({
      request: {
        kind: 'migration.import.replay',
        principal: agents[0] as PolicyRequest['principal'],
        subject: { tier: 'nonprod' },
        content: { executionRoleCheck: { role: 'app_owner', problem: null } },
      },
      settings: [],
    })
    expect(rule(replay, 'migration.agent-procedural')?.result).toBe('fail')
    expect(replay.decision).toBe('require')
  })

  it('denies procedural SQL in a non-transactional bundle for every principal, never overridable', async () => {
    for (const principal of [{ ...person, client: 'cli' as const }, agents[0]]) {
      for (const kind of ['migration.apply', 'migration.resume']) {
        const d = await decide(
          'nonprod',
          { nontransactional: true, procedural: true, proceduralReasons: ['do_block'] },
          principal,
          {
            grantId: 'brk_01M4A000000000000000000001',
            rules: ['migration.procedural-nontransactional'],
          },
          kind,
        )
        expect(d.decision, kind).toBe('deny')
        expect(rule(d, 'migration.procedural-nontransactional')).toMatchObject({
          result: 'fail',
          severity: 'deny',
        })
        expect(d.overriddenRules).toEqual([])
      }
    }
    // Without the classification it counts as procedural; without procedural SQL it passes.
    expect(
      (await decide('nonprod', { nontransactional: true, procedural: undefined as never }))
        .decision,
    ).toBe('deny')
    const plain = await decide('nonprod', { nontransactional: true, procedural: false })
    expect(plain.decision).toBe('allow')
    expect(rule(plain, 'migration.procedural-nontransactional')?.result).toBe('pass')
    expect(
      rule(await decide('nonprod', { procedural: true }), 'migration.procedural-nontransactional')
        ?.result,
    ).toBe('not_applicable')
  })
})

// D0-01 (verification campaign): a verification run that names a stuck operation closes it; on
// production that close needs an approval and a fresh re-authentication, as migration.resume does.
describe('a production verification that closes a stuck operation', () => {
  const verify = (tier: 'prod' | 'nonprod', supersedes?: string) =>
    engine.evaluate({
      request: {
        kind: 'migration.verify',
        principal: { kind: 'human', identityId: 'idn_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', client: 'cli' },
        subject: { tier },
        content: {
          facts: { ...CLEAN } as unknown as JsonObject,
          ...(supersedes === undefined ? {} : { supersedes }),
        },
      },
      settings: [],
    })

  it('requires an approval and a fresh re-authentication on production only', async () => {
    const closing = await verify('prod', 'op_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z')
    expect(closing.decision).toBe('require')
    expect(closing.requirements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'approval', count: 1 }),
        expect.objectContaining({ kind: 'reauth', withinSeconds: 300 }),
      ]),
    )
    expect((await verify('prod')).decision).toBe('allow')
    expect((await verify('nonprod', 'op_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z')).decision).toBe('allow')
  })
})

// W10-4 (ADR-0039 §3 amendment 2026-11-04): a migration plan for an observed target is built,
// shown and denied; neither a break-glass grant nor a setting lets it through.
describe('migration.observed-target', () => {
  const glass = { grantId: 'brk_01M4A000000000000000000001', rules: ['migration.observed-target'] }
  const rule = (d: Awaited<ReturnType<typeof decide>>, id: string) =>
    d.rules.find((r) => r.id === id)

  it('denies a plan for an observed target on every tier and passes a managed one', async () => {
    for (const tier of ['prod', 'nonprod'] as const) {
      const d = await decide(tier, { targetMode: 'observed' })
      expect(d.decision, tier).toBe('deny')
      expect(rule(d, 'migration.observed-target')).toMatchObject({
        result: 'fail',
        severity: 'deny',
        overridableByBreakGlass: false,
      })
    }
    // Plans made before W10-4 carry no target mode: they were made for managed targets.
    expect(rule(await decide('prod', {}), 'migration.observed-target')?.result).toBe(
      'not_applicable',
    )
    expect(
      rule(await decide('prod', { targetMode: 'managed' }), 'migration.observed-target')?.result,
    ).toBe('not_applicable')
  })

  it('denies a plan whose content names an observed target although the fact is missing (review M2)', async () => {
    const d = await engine.evaluate({
      request: {
        kind: 'migration.apply',
        principal: { kind: 'human', identityId: 'idn_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', client: 'cli' },
        subject: { tier: 'prod' },
        content: {
          target: { mode: 'observed' },
          facts: { ...CLEAN } as unknown as JsonObject,
        },
      },
      settings: [],
    })
    expect(d.decision).toBe('deny')
    expect(rule(d, 'migration.observed-target')?.result).toBe('fail')
  })

  it('denies a malformed target mode (fail closed)', async () => {
    const d = await decide('prod', { targetMode: 'readonly' as never })
    expect(d.decision).toBe('deny')
    expect(rule(d, 'migration.observed-target')?.result).toBe('unknown')
  })

  it('is overridden neither by a break-glass grant naming it nor by a setting', async () => {
    const d = await decide('prod', { targetMode: 'observed' }, undefined, glass)
    expect(d.decision).toBe('deny')
    expect(d.overriddenRules).toEqual([])
    const configured = await engine.evaluate({
      request: {
        kind: 'migration.apply',
        principal: { kind: 'human', identityId: 'idn_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', client: 'cli' },
        subject: { tier: 'prod' },
        content: { facts: { ...CLEAN, targetMode: 'observed' } as unknown as JsonObject },
      },
      settings: [
        {
          scopeKind: 'installation',
          scopeId: 'installation',
          ruleId: 'migration.observed-target',
          revision: 1,
          params: { enabled: false },
        },
      ],
    })
    expect(configured.decision).toBe('deny')
    expect(MIGRATION_RULES.find((r) => r.id === 'migration.observed-target')).toMatchObject({
      severity: 'deny',
      overridableByBreakGlass: false,
      defaults: {},
    })
  })
})

describe('lint and lineage messages (maturation F-02, F-12)', () => {
  const rule = async (tier: 'prod' | 'nonprod', facts: Partial<MigrationFacts>, id: string) =>
    (await decide(tier, facts)).rules.find((r) => r.id === id)

  it('names the blocking rules and how to fix them', async () => {
    const r = await rule(
      'prod',
      { blockingFindings: 1, blockingRules: ['table_without_grant'] },
      'migration.lint-errors',
    )
    expect(r).toMatchObject({ result: 'fail', facts: { rules: ['table_without_grant'] } })
    expect(r?.message).toContain('table_without_grant')
    expect(r?.remediation).toContain('same migration id')
    expect(r?.remediation).toContain('perMigration[].lint')
  })

  it('tells a staging plan what production will refuse, without denying it', async () => {
    const d = await decide('nonprod', {
      evidence: 'not_required',
      lineage: 'not_required',
      productionBlockingFindings: 1,
    })
    expect(d.decision).toBe('allow')
    const r = d.rules.find((x) => x.id === 'migration.lint-errors')
    expect(r).toMatchObject({ result: 'pass', facts: { productionBlockingFindings: 1 } })
    expect(r?.message).toContain('will block the production plan')
  })

  it('stays silent about production on a clean plan and on production itself', async () => {
    expect((await rule('prod', {}, 'migration.lint-errors'))?.message).toBe('No blocking finding.')
    expect(
      (await rule('nonprod', { productionBlockingFindings: 0 }, 'migration.lint-errors'))?.message,
    ).toBe('No blocking finding.')
  })

  it('names the statement and the lock behind a lock-risk approval (round 2, UXT-5 N8)', async () => {
    const id = '01M76JKS9J8RSPSP0861X70T1P'
    const lock = {
      migrationId: id,
      statement: 2,
      mode: 'ACCESS EXCLUSIVE',
      on: 'public.orders',
      duration: 'brief' as const,
    }
    const named = await rule(
      'prod',
      { lockSeverity: 'high', lockDetail: lock },
      'migration.lock-risk',
    )
    expect(named).toMatchObject({ result: 'fail' })
    expect(named?.message).toBe(
      `Lock severity high: statement 2 of ${id} takes ACCESS EXCLUSIVE on public.orders (brief: a catalog change, no rewrite or scan). Even a brief ACCESS EXCLUSIVE lock waits behind open transactions and blocks every read and write of the table while it waits, up to the bundle's lockTimeout.`,
    )
    const rewrite = await rule(
      'prod',
      { lockSeverity: 'critical', lockDetail: { ...lock, duration: 'rewrite' } },
      'migration.lock-risk',
    )
    expect(rewrite?.message).toContain('(held while the table is rewritten)')
    // The approval itself is unchanged; a plan made before has no detail and the old text.
    expect((await decide('prod', { lockSeverity: 'high', lockDetail: lock })).decision).toBe(
      'require',
    )
    expect((await rule('prod', { lockSeverity: 'high' }, 'migration.lock-risk'))?.message).toBe(
      'Lock severity high.',
    )
    // A malformed detail is ignored, never read as something else.
    const bad = await rule(
      'prod',
      { lockSeverity: 'high', lockDetail: { ...lock, duration: 'forever' } as never },
      'migration.lock-risk',
    )
    expect(bad?.message).toBe('Lock severity high.')
  })

  it('names the migrations production lacks on a lineage mismatch', async () => {
    const r = await rule(
      'prod',
      {
        lineage: 'mismatch',
        lineageDifference: { missingHere: ['01JB2Z6G8M4Q7R9T1V3W5X0001'], onlyHere: [] },
      },
      'migration.fingerprint-lineage',
    )
    expect(r?.result).toBe('fail')
    expect(r?.message).toContain('not on production: 01JB2Z6G8M4Q7R9T1V3W5X0001')
    expect(r?.facts).toMatchObject({ missingHere: ['01JB2Z6G8M4Q7R9T1V3W5X0001'] })
  })

  it('calls equal ledgers with different fingerprints drift', async () => {
    const r = await rule(
      'prod',
      { lineage: 'mismatch', lineageDifference: { missingHere: [], onlyHere: [] } },
      'migration.fingerprint-lineage',
    )
    expect(r?.message).toContain('drift')
  })

  it('says what the drift checks found', async () => {
    const message = async (openDrift: object | undefined) => {
      const r = await rule(
        'prod',
        {
          lineage: 'mismatch',
          lineageDifference: {
            missingHere: [],
            onlyHere: [],
            ...(openDrift === undefined ? {} : { openDrift: openDrift as never }),
          },
        },
        'migration.fingerprint-lineage',
      )
      return `${r?.message} ${r?.remediation}`
    }
    const named = await message({ here: 3, objects: ['table public.a', 'index b'], evidence: 2 })
    expect(named).toContain(
      'At its last drift check production had 3 open drift findings: table public.a, index b and 1 more. The evidence target had 2 open drift findings at its last check.',
    )
    const none = { here: 0, objects: [], evidence: 0 }
    // Nothing known, a plan made before, and a malformed count read the same.
    for (const d of [none, undefined, { here: 'x' }]) {
      expect(await message(d)).toContain('(drift). Run a drift check on both targets')
    }
  })

  it('keeps the message readable however long the lists are', async () => {
    const id = (n: number) => `legacy:${String(n).padStart(193, 'x')}`
    const lists = [0, 1, 8, 32].map((n) => Array.from({ length: n }, (_, i) => id(i)))
    const ulids = Array.from({ length: 32 }, (_, i) => `01JB2Z6G8M4Q7R9T1V3W5X${1000 + i}`)
    const objects = Array.from({ length: 5 }, (_, i) => `table ${String(i).repeat(124)}`)
    for (const missingHere of [...lists, ulids]) {
      for (const onlyHere of [...lists, ulids]) {
        for (const openDrift of [
          { here: 0, objects: [], evidence: 0 },
          { here: 123_456, objects, evidence: 123_456 },
        ]) {
          const r = await rule(
            'prod',
            { lineage: 'mismatch', lineageDifference: { missingHere, onlyHere, openDrift } },
            'migration.fingerprint-lineage',
          )
          expect(r?.result).toBe('fail')
          expect(r?.message).toMatch(/^Production and the evidence target diverged/)
          if (missingHere.length > 0) expect(r?.message).toContain(`: ${missingHere[0]}`)
          if (openDrift.here > 0) expect(r?.message).toContain(objects[0])
        }
      }
    }
  })

  it('counts what it leaves out, and does not claim to know all of a full list', async () => {
    const said = async (n: number, name = (i: number) => `01JB2Z6G8M4Q7R9T1V3W5X${1000 + i}`) =>
      (
        await rule(
          'prod',
          {
            lineage: 'mismatch',
            lineageDifference: {
              missingHere: Array.from({ length: n }, (_, i) => name(i)),
              onlyHere: [],
            },
          },
          'migration.fingerprint-lineage',
        )
      )?.message
    expect(await said(31)).toMatch(/X1021 and 9 more\.$/)
    expect(await said(32)).toMatch(/X1021 and at least 10 more\.$/)
    expect(await said(32, (i) => `legacy:${i}`)).toMatch(/legacy:31, possibly more\.$/)
    expect(await said(2)).toMatch(/X1000, 01JB2Z6G8M4Q7R9T1V3W5X1001\.$/)
  })

  it('treats a malformed lineage difference as unreadable facts', async () => {
    const d = await decide('prod', {
      lineage: 'mismatch',
      lineageDifference: { missingHere: 'x' } as never,
    })
    expect(d.decision).toBe('deny')
  })
})
