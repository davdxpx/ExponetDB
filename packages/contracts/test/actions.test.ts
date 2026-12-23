import { describe, expect, it } from 'vitest'
import {
  ACTION_IDS,
  ACTIONS,
  type ActionDefinition,
  type ActionId,
  isActionId,
  isHighRiskAction,
  isScope,
  PERMISSION_IDS,
  PERMISSIONS,
  SCOPES,
  type Scope,
  type ScopeDefinition,
  tieredScope,
} from '../src/index.ts'
import { readDoc, section, tableRows } from './docs.ts'

const def = (id: ActionId): ActionDefinition => ACTIONS[id]

/** Scopes an action can require, resolved from its rule. */
function scopesOf(a: ActionDefinition): Scope[] {
  switch (a.scope.kind) {
    case 'fixed':
      return [a.scope.scope]
    case 'tiered': {
      const prod = tieredScope(a.scope.permission, 'prod')
      const nonprod = tieredScope(a.scope.permission, 'nonprod')
      if (prod === undefined || nonprod === undefined) {
        throw new Error(`missing tiered scope for ${a.scope.permission}`)
      }
      return [prod, nonprod]
    }
    default:
      return []
  }
}

describe('action registry', () => {
  it('has unique dotted ids', () => {
    expect(new Set(ACTION_IDS).size).toBe(ACTION_IDS.length)
    for (const id of ACTION_IDS) {
      expect(id).toMatch(/^[a-z][a-z_]*(\.[a-z][a-z_]*)+$/)
    }
  })

  it('references existing permissions and scopes; fixed scopes carry the action permission', () => {
    for (const id of ACTION_IDS) {
      const a = def(id)
      if (a.permission.kind === 'fixed') {
        expect(PERMISSION_IDS, id).toContain(a.permission.permission)
      } else if (a.permission.kind === 'self') {
        // Own credentials and sessions: the first-party Web App only, never a bypass scope.
        expect(a.subject, id).toBe('identity')
        expect(a.scope, id).toEqual({ kind: 'fixed', scope: 'api' })
        expect(a.clientKinds, id).toEqual(['web'])
        expect(a.humanOnly, id).toBe(true)
      } else if (a.permission.kind === 'public') {
        // A pre-session ceremony: no scope, Web App only, never a read of anything.
        expect(a.subject, id).toBe('identity')
        expect(a.scope, id).toEqual({ kind: 'none' })
        expect(a.clientKinds, id).toEqual(['web'])
        expect(a.effect, id).not.toBe('read')
      } else if (a.permission.kind === 'protocol') {
        // An OAuth protocol endpoint (Wave 3B): its own proof authorizes it; no
        // scope, any client kind, never consequential, never human-only, and
        // the only read is public metadata.
        expect(id, id).toMatch(/^oauth\./)
        expect(a.subject, id).toBe('access')
        expect(a.scope, id).toEqual({ kind: 'none' })
        expect(a.clientKinds, id).toEqual(['web', 'cli', 'mcp', 'ci'])
        expect(a.humanOnly, id).toBe(false)
        expect(a.effect, id).not.toBe('consequential')
        if (a.effect === 'read') {
          expect(id).toBe('oauth.metadata.get')
        }
      } else if (a.permission.kind === 'own_grant') {
        // A person's own step-up (ADR-0026) or authorization window (maturation
        // D-8): no scope, the person is the subject, human only, the first-party
        // CLI (and the Web App); never consequential.
        expect(id, id).toMatch(/^(step_up|authorization_window)\./)
        expect(a.subject, id).toBe('identity')
        expect(a.scope, id).toEqual({ kind: 'none' })
        expect(a.humanOnly, id).toBe(true)
        expect(
          a.clientKinds.every((c) => c === 'cli' || c === 'web'),
          id,
        ).toBe(true)
        expect(a.effect, id).not.toBe('consequential')
      } else {
        expect(['plan', 'operation'], id).toContain(a.subject)
      }
      if (a.scope.kind === 'none') {
        expect(['public', 'protocol', 'own_grant'], id).toContain(a.permission.kind)
      }
      for (const s of scopesOf(a)) {
        expect(isScope(s), `${id} → ${s}`).toBe(true)
        const sd: ScopeDefinition = SCOPES[s]
        if (a.permission.kind === 'fixed') {
          expect(sd.permission, id).toBe(a.permission.permission)
        }
      }
      if (a.scope.kind === 'tiered' && a.permission.kind === 'fixed') {
        expect(a.scope.permission, id).toBe(a.permission.permission)
      }
    }
  })

  it('states a re-authentication window exactly when re-authentication is required', () => {
    for (const id of ACTION_IDS) {
      const a = def(id)
      if (a.reauthentication) {
        expect(a.reauthWithinSeconds, id).toBeGreaterThan(0)
        expect(a.reauthWithinSeconds, id).toBeLessThanOrEqual(900)
      } else {
        expect(a.reauthWithinSeconds, id).toBeUndefined()
      }
    }
    expect(def('breakglass.activate').reauthWithinSeconds).toBe(120)
    expect(def('approval.approve').reauthWithinSeconds).toBe(300)
    expect(def('access.role_binding.create').reauthWithinSeconds).toBe(300)
  })

  it('never lets a human-only action list MCP or service accounts', () => {
    for (const id of ACTION_IDS) {
      const a = def(id)
      if (a.humanOnly) {
        expect(a.clientKinds, id).not.toContain('mcp')
        expect(a.clientKinds, id).not.toContain('ci')
        expect(a.clientKinds.length, id).toBeGreaterThan(0)
      }
      if (a.permission.kind === 'fixed' && PERMISSIONS[a.permission.permission].humanOnly) {
        expect(a.humanOnly, id).toBe(true)
      }
    }
  })

  it('allows a client kind only when every scope the action can need is grantable to it', () => {
    for (const id of ACTION_IDS) {
      const a = def(id)
      for (const s of scopesOf(a)) {
        const sd: ScopeDefinition = SCOPES[s]
        for (const kind of a.clientKinds) {
          expect(sd.clientKinds, `${id} via ${kind} needs ${s}`).toContain(kind)
          if (kind === 'mcp') {
            expect(sd.mcpGrantable, `${id} needs ${s}`).toBe(true)
          }
        }
      }
    }
  })

  it('classifies consistently (C-6): consequential actions are planned, verified and never class read', () => {
    for (const id of ACTION_IDS) {
      const a = def(id)
      const classes =
        a.class.kind === 'fixed'
          ? [a.class.class]
          : a.class.kind === 'by_tier'
            ? [a.class.nonprod, a.class.prod]
            : [...a.class.possible]
      if (a.effect === 'consequential') {
        expect(['inline_plan', 'stored_plan', 'plan_apply'], id).toContain(a.mechanism)
        expect(a.verification, id).toBe('required')
        expect(classes, id).not.toContain('read')
        if (a.mechanism !== 'plan_apply') {
          expect(a.operationKind, id).toBe(true)
        }
      } else {
        expect(a.mechanism, id).toBe('none')
        expect(classes, id).toEqual(['read'])
        expect(a.exclusivity, id).toEqual([])
        expect(a.operationKind, id).toBe(false)
      }
      if (a.mechanism === 'inline_plan') {
        expect(classes, id).toEqual(['low'])
      }
      if (a.mechanism === 'stored_plan') {
        expect(
          classes.every((c) => c === 'standard' || c === 'high' || c === 'critical'),
          id,
        ).toBe(true)
      }
      if (a.class.kind === 'fixed' && a.class.class === 'critical') {
        expect(a.humanOnly, id).toBe(true)
      }
      if (a.class.kind === 'by_tier') {
        expect(a.tierSemantics, id).not.toBe('none')
      }
      if (a.scope.kind === 'tiered') {
        expect(a.tierSemantics, id).not.toBe('none')
      }
    }
  })

  it('registers every operation kind of operations-engine.md §2', () => {
    const doc = section(readDoc('02-control-plane/operations-engine.md'), '## 2. Operation kinds')
    const kinds = tableRows(doc)
      .flatMap((r) => [...(r[0] ?? '').matchAll(/`([a-z][a-z_.]*)`/g)].map((m) => m[1] ?? ''))
      .filter((k) => /^[a-z_]+(\.[a-z_]+)+$/.test(k) && !k.endsWith('.sql'))
    expect(kinds.length).toBeGreaterThan(25)
    for (const k of kinds) {
      expect(ACTION_IDS, k).toContain(k)
      if (!isActionId(k)) {
        throw new Error(`${k} (operations-engine.md §2) is not a registered action`)
      }
      expect(def(k).operationKind, k).toBe(true)
    }
  })

  it('takes the target schema domain for every schema-changing kind (C-18)', () => {
    for (const id of [
      'migration.apply',
      'migration.rollback',
      'migration.baseline',
      'migration.resume',
      'migration.give_up',
      'ledger.reconcile',
    ] as const) {
      expect(def(id).exclusivity, id).toContain('target.schema')
    }
  })
})

describe('node trust actions (Wave 5, ADR-0024 §6)', () => {
  it('need registry.manage, a human and re-authentication within 300 s', () => {
    for (const id of [
      'node.enroll',
      'node.revoke',
      'node.decommission',
      'node.agent.update',
      'node.config.update',
    ] as const) {
      const a = def(id)
      expect(a.permission, id).toEqual({ kind: 'fixed', permission: 'registry.manage' })
      expect(a.humanOnly, id).toBe(true)
      expect(a.reauthentication, id).toBe(true)
      expect(a.reauthWithinSeconds, id).toBe(300)
      expect(a.class, id).toEqual({ kind: 'fixed', class: 'high' })
      expect(a.operationKind, id).toBe(true)
    }
    expect(readDoc('07-node-agent/enrollment.md')).toContain(
      'Enrollment requires `registry.manage` and re-authentication',
    )
  })
})

describe('operation.force_release (owner decision before G1)', () => {
  const a = def('operation.force_release')

  it('needs operations.recover, a human session and re-authentication', () => {
    expect(a.permission).toEqual({ kind: 'fixed', permission: 'operations.recover' })
    expect(a.scope).toEqual({ kind: 'fixed', scope: 'operations.recover' })
    expect(a.humanOnly).toBe(true)
    expect(a.reauthentication).toBe(true)
    expect([...a.clientKinds].sort()).toEqual(['cli', 'web'])
    expect(a.clientKinds).not.toContain('mcp')
    expect(a.clientKinds).not.toContain('ci')
  })

  it('stays a high, consequential, verified Operations Engine kind', () => {
    expect(a.class).toEqual({ kind: 'fixed', class: 'high' })
    expect(a.effect).toBe('consequential')
    expect(a.mechanism).toBe('stored_plan')
    expect(a.verification).toBe('required')
    expect(a.operationKind).toBe(true)
  })

  it('takes the tier of the owning operation, never tier-neutral', () => {
    expect(a.subject).toBe('operation')
    expect(a.tierSemantics).toBe('subject')
  })

  it('is the only action that needs operations.recover', () => {
    const users = ACTION_IDS.filter((id) => {
      const d = def(id)
      return (
        (d.permission.kind === 'fixed' && d.permission.permission === 'operations.recover') ||
        (d.scope.kind === 'fixed' && d.scope.scope === 'operations.recover')
      )
    })
    // VC-006: the plan of the release needs the same permission; OD-70 (d): the purge of
    // never-planned bundle revisions and its plan, recovery of the Control Store; nothing else.
    expect([...users].sort()).toEqual([
      'migration.revisions.purge',
      'migration.revisions.purge.plan',
      'operation.force_release',
      'operation.force_release.plan',
    ])
  })

  it('no longer uses registry.manage, which stays with registry writes and credential.rotate', () => {
    expect(a.permission).not.toEqual({ kind: 'fixed', permission: 'registry.manage' })
    expect(def('credential.rotate').permission).toEqual({
      kind: 'fixed',
      permission: 'registry.manage',
    })
    for (const id of ['migration.resume', 'migration.give_up'] as const) {
      expect(def(id).permission, id).toEqual({ kind: 'fixed', permission: 'migrations.apply' })
      expect(def(id).scope, id).toEqual({ kind: 'tiered', permission: 'migrations.apply' })
    }
  })
})

describe('tier of consequential actions on plans and operations', () => {
  it('is never tier-neutral: an action on a production plan or operation is a production action', () => {
    for (const id of ACTION_IDS) {
      const d = def(id)
      if (d.effect === 'consequential' && (d.subject === 'plan' || d.subject === 'operation')) {
        expect(d.tierSemantics, id).toBe('subject')
      }
    }
  })
})

describe('high-risk denials (authz.denied, audit.md §2)', () => {
  it('applying, planning, deciding, changing access and reading data are high-risk', () => {
    for (const id of [
      'plan.apply',
      'migration.plan',
      'migration.rollback.plan',
      'access.policy_settings.update.plan',
      'approval.approve',
      'approval.reject',
      'breakglass.activate',
      'query.run',
      'query.explain',
      'oauth.grant.revoke',
      'oauth.grant.revoke_own',
      'api_key.create',
      'service_account.grant.create',
      'access.role_binding.create',
      'statement.raw.get',
    ] as const) {
      expect(isHighRiskAction(id), id).toBe(true)
    }
  })

  it('metadata reads, withdrawals and ceremonies are not', () => {
    for (const id of [
      'target.get',
      'schema.search',
      'audit.search',
      'operation.get',
      'plan.withdraw',
      'operation.cancel',
      'auth.login',
      'oauth.token',
      'oauth.authorize',
    ] as const) {
      expect(isHighRiskAction(id), id).toBe(false)
    }
  })

  it('every consequential action is high-risk unless it is a ceremony or a protocol step', () => {
    for (const id of ACTION_IDS) {
      const d = def(id)
      if (
        d.effect === 'consequential' &&
        d.permission.kind !== 'public' &&
        d.permission.kind !== 'protocol'
      ) {
        expect(isHighRiskAction(id), id).toBe(true)
      }
    }
  })
})
