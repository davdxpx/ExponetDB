import {
  MCP_SERVED_TOOL_LIST,
  mcpCatalogDigest,
  mcpToolDefinition,
  type Scope,
  type Tier,
} from '@exponetdb/contracts'
import { newId } from '@exponetdb/kernel'
import { describe, expect, it } from 'vitest'
import { HANDLERS, servedRoutes } from '../src/interfaces/http/api.ts'
import { BINDINGS, usable } from '../src/interfaces/mcp/registry.ts'

/**
 * The tool list per grant shape is pinned (Wave 7 order §16, G7 criterion
 * 12): the canonical (JCS) digest of what `tools/list` offers each shape.
 * Any change of a definition, of the served set or of the listing filter
 * shows up here as a visible diff; update a pin only together with the
 * change that explains it.
 */
const READ: Scope[] = [
  'targets.read',
  'schema.read',
  'diagnostics.read',
  'migrations.read',
  'nodes.read',
  'audit.read',
]

const SHAPES: Record<string, { scopes: Scope[]; tiers: Tier[] }> = {
  'baseline, nonprod': {
    scopes: ['targets.read', 'schema.read', 'diagnostics.read'],
    tiers: ['nonprod'],
  },
  'every read, nonprod': { scopes: READ, tiers: ['nonprod'] },
  'agent, nonprod': {
    scopes: [...READ, 'migrations.plan', 'migrations.apply:nonprod'],
    tiers: ['nonprod'],
  },
  'agent, both tiers': {
    scopes: [...READ, 'migrations.plan', 'migrations.apply:nonprod', 'migrations.apply:prod'],
    tiers: ['nonprod', 'prod'],
  },
  'data reader, nonprod': { scopes: [...READ, 'data.read:nonprod'], tiers: ['nonprod'] },
}

// Pinned 2026-10-12 (Wave 7 Phase 5), re-pinned in Phase 6 (audit_search filters by
// client and grant; an audit event names a denial) and in Phase 8 (a relaxed output
// enumeration names no count, so an added action no longer changes every tool that
// returns one); the data reader's list gained sql_query, sql_explain and sql_cancel
// when the data-read path was served (Phase 8). Re-pinned in Phase 9: wire schemas
// are single-typed (`anyOf` instead of `type` arrays) and a recursive JSON value names
// its six types, the portability findings of Inspector 2.10.1 `--strict`. Re-pinned
// after the Wave 7 review: output maxLength relaxed: escaping can lengthen a value.
// Re-pinned 2026-10-13: drift_check, migration_verify and audit_search at toolVersion 2
// (descriptions say what each records, enforces and audits). Re-pinned 2026-10-27
// (Wave 9 Part B): query_stats, table_stats and advisors_run are served (diagnostics.read).
// Re-pinned after the Wave 9 Part B reviews: advisors_run says it records its run and
// findings (F-4) and marks message and remediation untrusted (D-2); backups_list names
// wal_continuity_unproven (A-4). Both version-1 digests are new on this branch, not released.
// Re-pinned 2026-10-28: the tools that return an operation carry the L0 gate of a rolled-back
// migration (untrusted `first`, so openWorldHint and a description note); toolVersion raised.
// Re-pinned 2026-11-02 (OD-68 (b)): sql_query at toolVersion 2, its result names the warning
// target_memory_unlimited; only the data reader's list holds it.
// Re-pinned 2026-11-03 (ADR-0039): target_get at toolVersion 2, its result names the target's mode
// (managed or observed) and its description the refusal TARGET_OBSERVED_ONLY; every list holds it.
// Re-pinned 2026-12-05 (maturation AGT): the plan and operation tools carry operationId, approval,
// blockedBy, resolution, operation_get bounded verification results, operation_list a planId filter.
// Re-pinned 2026-12-05 (maturation AGT, wave M): whoami, plan_explain, findings_list, drift_checks_list
// for every reader; bundles_list, bundle_ingest and migration_resume_plan where migrations scopes are held
// (the project tools only for a grant covering both tiers: a restricted grant never covers a project).
// Re-pinned 2026-12-05 (maturation AGT): migration_plan, plan_apply, operation_get and operation_list
// describe the recovery path, idempotency keys, resolution and the own pending approvals.
// Re-pinned 2026-12-05 (maturation AGT, UXT-5 follow-up): plan_list for every plan reader; operations
// carry failure; shorter descriptions of the wave M tools.
// Re-pinned 2026-12-05 (REV-AGT, UXT-5 rest): migration_validate, operations carry clientId and filter
// by client, migration_status marks planned ids, plan_explain approval facts; shorter shared
// descriptions (timestamps, entity ids, observation source) to keep tool-list headroom (REV-AGT P3-3).
// Re-pinned 2026-12-05 (REV-AGT addendum): plan_list client filter, untrusted lint messages
// (migration_lint, migration_validate open-world), nextAction values described again.
// Re-pinned 2026-12-05 (maturation MIG after REV-MIG): the tools that return an operation carry a
// failed statement's condition and next steps (fix_forward added), no server message; toolVersion raised.
// Re-pinned 2026-12-05 (maturation ACC, F-3 and REV-ACC R-4): audit_search at toolVersion 4, its
// events carry `access` (who got what in an access change) and its description says access
// completions name the applier as actor; every list holding audit_search changes.
// Re-pinned 2026-12-06 (merge of maturation ACC into MIG): both changes together; no toolVersion changes.
// Re-pinned 2026-12-06 (merge of maturation DBX, REV-DBX R2-1): the operation failure carries the kind's
// reason (failure.reason); operation_get, operation_list, operation_cancel and plan_apply at toolVersion 5,
// migration_verify at 6, above MIG's pins.
// Re-pinned 2026-12-06 (maturation AGT, UXT-5 round 2): schema_diff takes a bare target per side,
// annotations follow what a tool does (advisors_run records, plan_explain carries untrusted text),
// plans and operations say whether an agent acted, and shared descriptions are shorter; every tool
// whose definition changed is one toolVersion above main's pins.
// Re-pinned 2026-12-06 (REV-AGT round 2 P3-3): migration_verify is no longer idempotentHint (a call
// without an idempotencyKey is a new operation); its unreleased toolVersion 7 carries it.
// Re-pinned 2026-12-06 (merge of maturation AGT into APR round 2): an operation's approval round
// carries a rejection's reason and who decided (pseudonym; the name only in a Web App session with
// access.read); plan_get carries that round; operation_get, operation_list, operation_cancel and
// plan_apply at toolVersion 7, migration_verify at 8, plan_get at 4, above AGT's pins.
const PINNED: Record<string, { tools: number; digest: string }> = {
  'baseline, nonprod': {
    tools: 20,
    digest: 'sha256:deb4292d38684e582bdcfc44e8511b8e121e5365c4c1367526acdc50131f6f1c',
  },
  'every read, nonprod': {
    tools: 25,
    digest: 'sha256:0ce177a3b15bfaacecb11df581d46a38727806d00b943e740e10923e841b762d',
  },
  'agent, nonprod': {
    tools: 32,
    digest: 'sha256:ccc55c1557e2e49e8ce804025e5a1783688c200ee5760d0b02f467bbf7411638',
  },
  'agent, both tiers': {
    tools: 35,
    digest: 'sha256:7cafa7c0ff1ba8acb5e44a628bcce1a84c0d7b75b940e7797fbc8a40bcdb4476',
  },
  'data reader, nonprod': {
    tools: 28,
    digest: 'sha256:78cb682f2f518d0d2f4f63da7d20c554a76eca7ae41450442aff68a26fe138a2',
  },
}

function listFor(shape: { scopes: Scope[]; tiers: Tier[] }) {
  const delegation = {
    credential: {
      type: 'access_token' as const,
      grantId: newId('grt', 0),
      clientId: newId('cli', 0),
      grantKind: 'delegated' as const,
    },
    resource: 'mcp' as const,
    scopes: new Set(shape.scopes),
    restrictions: { targets: { kind: 'all' as const }, tiers: shape.tiers },
  }
  return [...MCP_SERVED_TOOL_LIST]
    .sort((a, b) => a.name.localeCompare(b.name))
    .filter((t) => usable(t, delegation))
    .map(mcpToolDefinition)
}

describe('the tool list per grant shape', () => {
  for (const [name, shape] of Object.entries(SHAPES)) {
    it(name, () => {
      const list = listFor(shape)
      const actual = { tools: list.length, digest: mcpCatalogDigest(list) }
      expect(actual, `${name}: ${list.map((d) => d.name).join(' ')}`).toEqual(PINNED[name])
    })
  }
})

describe('the served tool registration (Wave 7 order §19, C-9)', () => {
  it('binds every served tool to a use case and to a served REST route of the same action', () => {
    const routes = new Map(servedRoutes().map(({ route }) => [route.operationId, route]))
    for (const tool of MCP_SERVED_TOOL_LIST) {
      expect(Object.hasOwn(BINDINGS, tool.name), `${tool.name}: use case binding`).toBe(true)
      const route = routes.get(tool.restOperationId)
      expect(route, `${tool.name}: served route ${tool.restOperationId}`).toBeDefined()
      expect(HANDLERS[tool.restOperationId], tool.name).toBeDefined()
      // schema_inspect is the one tool whose route reads the object by another action id.
      expect(
        route?.action === tool.action ||
          (tool.name === 'schema_inspect' && route?.action === 'schema.object.get'),
        tool.name,
      ).toBe(true)
    }
  })

  it('binds nothing that is not a served tool (a planned tool has no binding yet)', () => {
    const served = new Set(MCP_SERVED_TOOL_LIST.map((t) => t.name))
    for (const name of Object.keys(BINDINGS)) {
      expect(served.has(name), name).toBe(true)
    }
  })
})
