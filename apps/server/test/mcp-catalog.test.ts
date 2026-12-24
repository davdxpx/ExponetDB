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
// Re-pinned 2026-12-07 (merge of main with BG into maturation APR, round 2): the approval round of an
// operation carries a rejection's reason (untrusted) but no deciders over MCP; plan_get carries the
// round; operation_get, operation_list, operation_cancel and plan_apply at 7, migration_verify at 8,
// plan_get at 6, one above BG's and AGT's pins.
// Re-pinned 2026-12-07 (merge of APR and ACC into MIG): MIG's changed tools one above main's pins.
// Re-pinned 2026-12-23: shorter descriptions of shared result fields (the list was 14 characters below its
// bound); 23 tools one toolVersion higher, no input, output shape or limit changed.
// Re-pinned 2026-12-23 (giving a stopped migration up): migration_resume_plan at toolVersion 7 takes
// giveUp, migration_status at 5 names both ways out.
// Re-pinned 2026-12-23 (a migration that was given up says so): migration_status at 6 carries
// pending[].givenUp.
// Re-pinned 2026-12-23 (texts only): plan_apply at 10 names migration_resume_plan, sql_query at 5 the
// schema a table needs; shorter texts of audit_search 7, bundle_ingest 4, query_stats 4 and sql_cancel 4.
// Re-pinned 2026-12-24: locks_list at toolVersion 4, waits behind a prepared transaction in a
// field of their own; every list holds it.
// Re-pinned 2026-12-24 (texts only): an output schema does not repeat in words what `format` or
// `x-extensible-enum` says; 30 tools one toolVersion higher.
const PINNED: Record<string, { tools: number; digest: string }> = {
  'baseline, nonprod': {
    tools: 20,
    digest: 'sha256:80ba5d5af8d09f693e878ea92540057a2198be6d8eed3e258cec4308033bf56b',
  },
  'every read, nonprod': {
    tools: 25,
    digest: 'sha256:e8059cb2a69b04b18ac92cb78003d9f17450b12900a0ce8d26cbf2b2190ba59a',
  },
  'agent, nonprod': {
    tools: 32,
    digest: 'sha256:45c5b604a6e139901728fd6ca7c95b9cdc5a4f6d51b2b7a64045e748d8e806bb',
  },
  'agent, both tiers': {
    tools: 35,
    digest: 'sha256:c00eadeafa007bc5531126dabb146bee28b3975266db203c4a4d123fbfa846a9',
  },
  'data reader, nonprod': {
    tools: 28,
    digest: 'sha256:df9a749f34114beaceb2e99ebf973979fab5e5cb4c8d6dac9f036876fa7c3ff8',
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
