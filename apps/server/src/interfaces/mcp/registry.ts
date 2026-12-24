import {
  type Application,
  type Caller,
  idempotencyRequestHash,
  resumeFindingStep,
} from '@exponetdb/application'
import { AuthError, type oauth } from '@exponetdb/auth'
import {
  actionDefinition,
  buildToolError,
  type ErrorCode,
  isScope,
  MCP_CATALOG_TEXT_CAPS,
  MCP_SERVED_TOOL_LIST,
  type MCP_TOOLS,
  MCP_VERIFICATION_FAILURES_CAP,
  MCP_VERIFICATION_RUNS_CAP,
  type McpEra,
  type McpToolDefinition,
  mcpToolDefinition,
  type Scope,
  type ToolContract,
  type ToolError,
  type ToolRateClass,
} from '@exponetdb/contracts'
import { isId, type RequestId } from '@exponetdb/kernel'
import { describeError, type Logger } from '@exponetdb/observability'
import type * as z from 'zod'
import { existenceFloor, isExistenceRefusal } from '../existence.ts'
import { detailsOf, errorCodeOf, hasInternalCause } from '../http/request.ts'
import type { CursorCodec } from './cursor.ts'
import { preparedRestore } from './prepared-restore.ts'
import type { RequestStateBinding, RequestStateCodec } from './request-state.ts'
import { escapeValue, renderError, renderText, toolError } from './results.ts'
import {
  agentLockGraph,
  blockingFindingRules,
  deniedPlanLines,
  type LastRuns,
  serverLines,
} from './server-lines.ts'

/**
 * The tools of `/mcp` (Wave 7 order §19 to §22; ADR-0027 §3). One host lists
 * and calls them; every tool calls exactly one application use case, the one
 * the REST route of the same action calls (C-9). The host never decides
 * access: the engine does, inside the use case, on every call. Listing is
 * only a convenience for the agent and never a security control.
 */

/** What the edge knows about one request when a tool runs. */
export interface McpCallContext {
  readonly requestId: RequestId
  readonly era: McpEra
  readonly principal: oauth.DelegatedPrincipal
  readonly caller: Caller
  /** The request's declared client capabilities (modern era only; legacy declares them in `initialize`). */
  readonly clientCapabilities: Readonly<Record<string, unknown>> | undefined
  /** Aborted when the client goes away or cancels; a use case may stop reading, never undo an accepted operation. */
  readonly signal: AbortSignal
  /** Ties another cancellation source (the SDK's request signal) to {@link signal}. */
  readonly follow: (signal: AbortSignal) => void
  /**
   * Set by the host when a missing scope must become `403 insufficient_scope`:
   * the scope the action needs, and every scope of the challenge (the held
   * ones plus the needed one, since some clients replace rather than merge).
   */
  challenge?: { readonly required: Scope; readonly scopes: readonly Scope[] }
  /** For the request log: the tool, its version and the outcome code. */
  tool?: string
  toolVersion?: number
  /** For the request log of `tools/list`: the digest of the list served (rug-pull detection). */
  catalogDigest?: string
  outcome?: string
}

export type ToolOutcome =
  | {
      readonly kind: 'result'
      readonly structured: Record<string, unknown>
      readonly text: string
    }
  | { readonly kind: 'error'; readonly error: ToolError; readonly text: string }
  /**
   * The approval round of `plan_apply` (order §24, modern era, a client that
   * declared `elicitation.url`): the link as a URL elicitation, the
   * operation sealed in `requestState`. The retry answers the normal result.
   */
  | {
      readonly kind: 'input_required'
      readonly url: string
      readonly message: string
      readonly requestState: string
    }

/** What a retried request carries (modern era): the state the server sealed. */
export interface ToolRetry {
  readonly requestState?: string | undefined
}

export interface ToolHost {
  /** The definitions this request's grant can use, sorted by name. */
  list(ctx: McpCallContext): readonly McpToolDefinition[]
  /** Whether a served tool has this name (anything else is `-32602`). */
  has(name: string): boolean
  rateClass(name: string): ToolRateClass | undefined
  bundleBody(name: string): boolean
  call(ctx: McpCallContext, name: string, args: unknown, retry?: ToolRetry): Promise<ToolOutcome>
}

type Tool = (typeof MCP_TOOLS)[number]
type ToolName = Tool['name']
type ArgsOf<N extends ToolName> = z.output<Extract<Tool, { name: N }>['input']>
type Binding<N extends ToolName> = (
  app: Application,
  caller: Caller,
  args: ArgsOf<N>,
  ctx: McpCallContext,
) => Promise<unknown>

/** A served tool's idempotency key: REST's key rule, hashed over the tool and its other arguments. */
function idempotency(
  tool: string,
  args: { readonly idempotencyKey?: string | undefined },
): { key: string; requestHash: string } | undefined {
  const { idempotencyKey, ...rest } = args
  if (idempotencyKey === undefined) return undefined
  return {
    key: idempotencyKey,
    requestHash: idempotencyRequestHash(
      'MCP',
      `/mcp/tools/${tool}`,
      JSON.parse(JSON.stringify(rest)),
    ),
  }
}

const page = (a: { readonly limit: number; readonly cursor?: string | undefined }) => ({
  limit: a.limit,
  ...(a.cursor === undefined ? {} : { cursor: a.cursor }),
})

/** The cluster a backup read is about: named itself, or the one a target runs on now. */
async function clusterOf(app: Application, caller: Caller, ref: string): Promise<string> {
  if (isId('cls', ref)) return ref
  const { placement } = await app.registry.target(caller, ref)
  if (placement === null) {
    throw Object.assign(new Error('placement'), { code: 'NOT_FOUND' as const })
  }
  return placement.clusterId
}

/** The items of `plan_list` with the migrations each plan holds, so a list says what is planned. */
export function withNamedMigrations<P extends { readonly change?: unknown }>(page: {
  readonly items: readonly P[]
  readonly nextCursor: string | null
}): {
  items: (P & { migrations?: { migrationId: unknown; name: unknown }[] })[]
  nextCursor: string | null
} {
  return {
    ...page,
    items: page.items.map((plan) => {
      const change = plan.change as { content?: { migrations?: unknown } } | undefined
      const migrations = change?.content?.migrations
      if (!Array.isArray(migrations)) return { ...plan }
      return {
        ...plan,
        migrations: migrations.map((m: { migrationId?: unknown; name?: unknown }) => ({
          migrationId: m.migrationId,
          name: m.name,
        })),
      }
    }),
  }
}

/** The objects of a target without a search term, and whether the snapshot holds all of them. */
async function listedObjects(
  app: Application,
  caller: Caller,
  target: string,
  kinds: readonly string[] | undefined,
  request: ReturnType<typeof page>,
) {
  try {
    const list = await app.registry.listSchemaObjects(caller, target, { kinds }, request)
    return { items: list.items, nextCursor: list.nextCursor, complete: list.complete }
  } catch (error) {
    // A page belongs to one state of the schema. The general advice of this code is for plans.
    if ((error as { code?: unknown }).code !== 'SCHEMA_FINGERPRINT_MISMATCH') throw error
    throw Object.assign(new Error('cursor'), {
      code: 'VALIDATION_FAILED' as const,
      details: {
        errors: [
          {
            path: '/cursor',
            code: 'schema_changed',
            message: 'The schema changed since the first page: list again without cursor.',
          },
        ],
      },
    })
  }
}

/**
 * The bindings: tool arguments to the same use case call the REST handler
 * of the tool's `restOperationId` makes. The parity suite runs each tool and
 * its REST route on the same fixture and compares the results.
 */
export const BINDINGS: { readonly [N in ToolName]?: Binding<N> } = {
  targets_list: (app, caller, a) =>
    app.registry.targets(
      caller,
      {
        product: a.product,
        project: a.project,
        environment: a.environment,
        tier: a.tier,
        state: a.state,
      },
      page(a),
    ),
  target_get: (app, caller, a) => app.registry.target(caller, a.target),
  target_health: (app, caller, a) => app.registry.targetHealth(caller, a.target),
  schema_inspect: async (app, caller, a) => {
    if (a.object === undefined) {
      return {
        overview: await app.registry.schemaOverview(caller, a.target),
        object: null,
        omitted: [],
        truncated: [],
      }
    }
    if (a.kind === undefined) {
      throw Object.assign(new Error('kind'), {
        code: 'VALIDATION_FAILED' as const,
        details: {
          errors: [
            {
              path: '/kind',
              code: 'required',
              message: 'Name the kind of the object (table, view, function, …).',
            },
          ],
        },
      })
    }
    const object = await app.registry.schemaObject(caller, a.target, a.kind, a.object)
    return { overview: null, ...capCatalogText(object, a.include ?? []) }
  },
  schema_search: (app, caller, a) =>
    a.q === undefined
      ? listedObjects(app, caller, a.target, a.kinds, page(a))
      : app.registry.searchSchema(caller, a.target, { q: a.q, kinds: a.kinds }, page(a)),
  // UXT-5 F13: a bare target string is the side {target}.
  schema_diff: (app, caller, a) =>
    app.registry.schemaDiff(caller, {
      left: typeof a.left === 'string' ? { target: a.left } : a.left,
      right: typeof a.right === 'string' ? { target: a.right } : a.right,
    }),
  drift_check: (app, caller, a) => app.registry.runDriftCheck(caller, a.target),
  // Data reads (ADR-0028): a closed stream cancels the read on the worker; sql_cancel names one.
  sql_query: (app, caller, a, ctx) =>
    app.queries.run(
      caller,
      a.target,
      {
        sql: a.sql,
        params: a.params,
        maxRows: a.maxRows,
        ...(a.queryId === undefined ? {} : { queryId: a.queryId }),
      },
      { requestId: ctx.requestId, signal: ctx.signal },
    ),
  sql_explain: (app, caller, a, ctx) =>
    app.queries.explain(
      caller,
      a.target,
      {
        sql: a.sql,
        params: a.params,
        analyze: a.analyze,
        ...(a.queryId === undefined ? {} : { queryId: a.queryId }),
      },
      { requestId: ctx.requestId, signal: ctx.signal },
    ),
  sql_cancel: (app, caller, a) => app.queries.cancel(caller, a.target, a.queryId),
  migration_lint: (app, caller, a) =>
    app.migrations.lint(caller, a.project, {
      bundles: a.bundles,
      ...(a.defaults === undefined ? {} : { defaults: a.defaults }),
      ...(a.postgresMajor === undefined ? {} : { postgresMajor: a.postgresMajor }),
    }),
  migration_status: (app, caller, a) => app.migrations.status(caller, a.target),
  migration_plan: (app, caller, a) => {
    if ((a.bundles?.length ?? 0) === 0 && (a.migrationIds?.length ?? 0) === 0) {
      throw Object.assign(new Error('nothing to plan'), {
        code: 'VALIDATION_FAILED' as const,
        details: {
          errors: [
            { path: '', code: 'required', message: 'Name bundles or migrationIds to plan.' },
          ],
        },
      })
    }
    return app.migrations.plan(
      caller,
      a.target,
      {
        ...(a.bundles === undefined ? {} : { bundles: a.bundles }),
        ...(a.migrationIds === undefined ? {} : { migrationIds: a.migrationIds }),
        ...(a.defaults === undefined ? {} : { defaults: a.defaults }),
        ...(a.source === undefined ? {} : { source: a.source }),
        ...(a.lockWaitSeconds === undefined ? {} : { lockWaitSeconds: a.lockWaitSeconds }),
      },
      idempotency('migration_plan', a),
    )
  },
  migration_rollback_plan: (app, caller, a) =>
    app.migrations.planRollback(
      caller,
      a.target,
      a.migrationId,
      idempotency('migration_rollback_plan', a),
    ),
  migration_verify: (app, caller, a) =>
    app.migrations.verify(
      caller,
      a.target,
      a.migrationId,
      { ...(a.revision === undefined ? {} : { revision: a.revision }) },
      idempotency('migration_verify', a),
    ),
  plan_get: (app, caller, a) => app.plan(caller, a.planId),
  plan_apply: (app, caller, a) => app.apply(caller, a.planId),
  plan_withdraw: (app, caller, a) => app.withdraw(caller, a.planId),
  operation_get: async (app, caller, a, ctx) => {
    const first = await app.operation(caller, a.operationId)
    const deadline = Date.now() + (a.waitSeconds ?? 0) * 1000
    const signature = (o: { state: string; applyOutcome: string; verificationOutcome: string }) =>
      `${o.state}|${o.applyOutcome}|${o.verificationOutcome}`
    // Observe instead of guessing (order §25): the same read, repeated, until something changed.
    let current = first
    while (!FINAL_STATES.has(current.state) && Date.now() < deadline && !ctx.signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, deadline - Date.now())))
      current = await app.operation(caller, a.operationId)
      if (signature(current) !== signature(first)) break
    }
    return current
  },
  operation_list: (app, caller, a) =>
    app.operations(caller, {
      target: a.target,
      kind: a.kind,
      state: a.state,
      actor: a.actor,
      planId: a.planId,
      client: a.client,
      ...page(a),
    }),
  operation_cancel: (app, caller, a) => app.cancelOperation(caller, a.operationId),
  sessions_list: (app, caller, a) =>
    app.registry.sessions(caller, a.target, {
      state: a.state,
      minAgeSeconds: a.minAgeSeconds,
      application: a.application,
      limit: a.limit,
    }),
  locks_list: async (app, caller, a) => agentLockGraph(await app.registry.locks(caller, a.target)),
  // Wave 9 Part B: the performance reads (the REST routes' use cases).
  query_stats: (app, caller, a) =>
    app.performance.queryStats(caller, a.target, {
      from: a.from,
      to: a.to,
      order: a.order,
      limit: a.limit,
    }),
  table_stats: (app, caller, a) =>
    app.performance.tableStats(caller, a.target, { schema: a.schema, limit: a.limit }),
  advisors_run: (app, caller, a, ctx) =>
    app.performance.runAdvisors(caller, a.target, a.categories, { requestId: ctx.requestId }),
  // Wave 9 Part B: the backup catalog of a cluster (the REST route's use case).
  backups_list: async (app, caller, a) =>
    app.backups.catalog(caller, await clusterOf(app, caller, a.cluster), { limit: a.limit }),
  restore_plan: async (app, caller, a) =>
    preparedRestore(
      await app.backups.planRecovery(caller, a.target, {
        purpose: 'recovery',
        repositoryId: a.repositoryId,
        source:
          a.backupId !== undefined
            ? { backupId: a.backupId }
            : a.pointInTime !== undefined
              ? { pointInTime: a.pointInTime }
              : { latest: true },
        destination: { kind: 'new_cluster', nodeId: a.nodeId },
        reason: a.reason,
      }),
    ),
  nodes_list: (app, caller, a) => app.nodes.nodes(caller, page(a)),
  node_status: (app, caller, a) => app.nodes.node(caller, a.node),
  // Maturation AGT: where an agent stands, and the paths it lacked (tool-catalog.md §13).
  whoami: (app, caller) => app.currentCredential(caller),
  plan_explain: (app, caller, a) => app.planExplanation(caller, a.planId),
  plan_list: async (app, caller, a) =>
    withNamedMigrations(
      await app.plans(caller, {
        target: a.target,
        kind: a.kind,
        state: a.state,
        actor: a.actor,
        client: a.client,
        ...page(a),
      }),
    ),
  migration_validate: (app, caller, a) =>
    app.migrations.validate(caller, a.target, {
      ...(a.bundles === undefined ? {} : { bundles: a.bundles }),
      ...(a.defaults === undefined ? {} : { defaults: a.defaults }),
      ...(a.postgresMajor === undefined ? {} : { postgresMajor: a.postgresMajor }),
    }),
  bundle_ingest: (app, caller, a) =>
    app.migrations.ingestRef(caller, a.project, {
      bundles: a.bundles,
      ...(a.defaults === undefined ? {} : { defaults: a.defaults }),
      ...(a.source === undefined ? {} : { source: a.source }),
    }),
  bundles_list: (app, caller, a) => app.migrations.bundles(caller, a.project, page(a)),
  migration_resume_plan: (app, caller, a) =>
    app.migrations.planResume(
      caller,
      a.target,
      a.migrationId,
      {
        ...(a.cleanup === undefined ? {} : { cleanup: a.cleanup }),
        ...(a.giveUp === undefined ? {} : { giveUp: a.giveUp }),
      },
      idempotency('migration_resume_plan', a),
    ),
  findings_list: (app, caller, a) =>
    app.registry.targetFindings(
      caller,
      a.target,
      {
        includeResolved: a.includeResolved === true,
        ...(a.kind === undefined ? {} : { kind: a.kind }),
        ...(a.severity === undefined ? {} : { severity: a.severity }),
      },
      page(a),
    ),
  drift_checks_list: (app, caller, a) => app.registry.driftChecks(caller, a.target, page(a)),
  audit_search: async (app, caller, a) =>
    app.auditEvents(caller, {
      from: a.from,
      to: a.to,
      // An id goes through as it is: a grant that reads audit only needs no target read for it.
      target:
        a.target === undefined || isId('tgt', a.target)
          ? a.target
          : (await app.registry.target(caller, a.target)).id,
      action: a.action,
      actor: a.actor,
      result: a.result,
      client: a.client,
      grant: a.grant,
      ...page(a),
    }),
}

/**
 * The bounded verification results of one operation for an agent
 * (maturation AGT, S8): the newest runs and their first failing
 * expectations, from the REST read's full list, which the MCP schema drops.
 */
export function withVerificationResults(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  const runs = (value as Record<string, unknown>)['verifications']
  if (!Array.isArray(runs) || runs.length === 0) return value
  let truncated = runs.length > MCP_VERIFICATION_RUNS_CAP
  const newest = runs.slice(-MCP_VERIFICATION_RUNS_CAP).reverse()
  const layers = ['structural', 'runtime', 'engine'] as const
  const summary = newest.map((run: Record<string, unknown>) => {
    const failures: Record<string, unknown>[] = []
    let failedChecks = 0
    for (const layer of layers) {
      const l = run[layer] as Record<string, unknown> | undefined
      if (l === undefined) continue
      failedChecks += typeof l['failed'] === 'number' ? l['failed'] : 0
      const list = Array.isArray(l['failures']) ? (l['failures'] as Record<string, unknown>[]) : []
      const total = typeof l['failuresTotal'] === 'number' ? l['failuresTotal'] : list.length
      if (total > list.length) truncated = true
      for (const f of list) {
        if (failures.length === MCP_VERIFICATION_FAILURES_CAP) {
          truncated = true
          break
        }
        failures.push({
          layer,
          kind: f['kind'],
          object: f['object'],
          failed: f['failed'],
          excused: f['excused'] === true,
        })
      }
    }
    return {
      verificationId: run['verificationId'],
      migrationId: run['migrationId'],
      status: run['status'],
      finishedAt: run['finishedAt'],
      failedChecks,
      failures,
    }
  })
  return { ...value, verificationResults: { runs: summary, truncated } }
}

/**
 * The items of a list with the migrations named and their outcome, so a list says what each
 * operation changes; gates, next steps and verifications stay on operation_get (UXT-5 F16).
 */
export function withoutMigrationDetail(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  const items = (value as Record<string, unknown>)['items']
  if (!Array.isArray(items)) return value
  return {
    ...value,
    items: items.map((item) => {
      if (typeof item !== 'object' || item === null) return item
      const { migrations, verifications: _verifications, ...rest } = item as Record<string, unknown>
      if (!Array.isArray(migrations) || migrations.length === 0) return rest
      return {
        ...rest,
        migrations: migrations.map((m: unknown) => {
          if (typeof m !== 'object' || m === null) return m
          const { gate: _gate, nextSteps: _nextSteps, ...named } = m as Record<string, unknown>
          return named
        }),
      }
    }),
  }
}

/** The tools that create a plan (their denied plans answer as PLAN_DENIED). */
const PLAN_CREATING_TOOLS: ReadonlySet<string> = new Set([
  'migration_plan',
  'migration_rollback_plan',
  'migration_resume_plan',
])

/** The denying rule ids of a plan read (catalog values only). */
function denyingRules(plan: Record<string, unknown>): string[] {
  const rules = Array.isArray(plan['policyRules'])
    ? (plan['policyRules'] as Record<string, unknown>[])
    : []
  return rules
    .filter((r) => r['severity'] === 'deny' && typeof r['id'] === 'string')
    .map((r) => String(r['id']))
    .filter((r) => /^[a-z][a-z0-9_]*(\.[a-z0-9-]+)+$/.test(r))
    .slice(0, 32)
}

/** A just-created denied plan as the refusal PLAN_DENIED, with its id and blockers on top. */
function deniedPlan(
  ctx: McpCallContext,
  plan: Record<string, unknown>,
  planId: string,
): ToolOutcome | undefined {
  const rules = denyingRules(plan)
  const built = buildToolError('PLAN_DENIED', {
    requestId: ctx.requestId,
    planId: planId as never,
    ...(rules.length === 0 ? {} : { details: { rules } }),
  })
  if (!built.ok) return undefined
  // A denied resume is not corrected in the bundle: the step of its finding, as plan_explain says.
  const [finding] = plan['kind'] === 'migration.resume' ? blockingFindingRules(plan) : []
  const step = finding === undefined ? undefined : resumeFindingStep(finding)
  const error = escapeValue(
    step === undefined
      ? built.value
      : { ...built.value, remediation: step.remediation, resolution: { kind: step.kind } },
  ) as ToolError
  const [head, ...body] = renderError(error).split('\n')
  ctx.outcome = error.code
  return {
    kind: 'error',
    error,
    text: [head, ...deniedPlanLines(plan, planId, rules), ...body].join('\n'),
  }
}

const GIVE_UP = 'migration.give_up'
const FINISHES_MIGRATION: ReadonlySet<string> = new Set([
  'migration.apply',
  'migration.resume',
  GIVE_UP,
])

/**
 * The operations that ran last for the unfinished migrations of a status, for its first lines.
 * A second read of what this grant may list; without an answer the lines say where to look.
 */
export async function lastRunsOf(
  application: Pick<Application, 'operations'>,
  caller: Caller,
  status: Record<string, unknown>,
): Promise<LastRuns> {
  const unfinished = status['incompleteNontransactional']
  const settled = new Set<string>()
  const runs = new Map<string, { ran?: string; open?: { id: string; state: string } }>()
  if (!Array.isArray(unfinished) || unfinished.length === 0) return runs
  const { items } = await application.operations(caller, {
    target: String(status['targetId']),
    routine: 'exclude',
    limit: 50,
  })
  // Newest first. One that did nothing says nothing about where the migration stands, and once an
  // open one has started, an older one is no longer the last.
  for (const o of items) {
    if (!FINISHES_MIGRATION.has(o.kind)) continue
    const open = !FINAL_STATES.has(o.state)
    const waits = o.state === 'awaiting_approval' || o.state === 'queued'
    const ran =
      !open &&
      o.kind !== GIVE_UP &&
      o.applyOutcome !== 'not_started' &&
      o.applyOutcome !== 'not_applied'
    if (!open && !ran) continue
    for (const { migrationId } of o.migrations ?? []) {
      if (!unfinished.includes(migrationId) || settled.has(migrationId)) continue
      const known = runs.get(migrationId)
      runs.set(migrationId, {
        ...(ran ? { ran: o.id } : {}),
        ...(open ? { open: { id: o.id, state: o.state } } : {}),
        ...known,
      })
      if (!waits) settled.add(migrationId)
    }
  }
  return runs
}

/** Operation states that never change again (a wait ends at once). */
const FINAL_STATES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'verification_failed',
  'canceled',
])

/** Subjects a restricted grant cannot address (authorization.md §1). */
const CONTAINER_SUBJECTS: ReadonlySet<string> = new Set(['product', 'project', 'environment'])

/**
 * Catalog text of one schema object as an agent receives it
 * (schema-fingerprints.md §9): definitions and policy expressions only when
 * asked for, every long text cut at its MCP cap, each cut named by its JSON
 * pointer. Presentation only: the use case decided what may be read.
 */
export function capCatalogText(
  object: Record<string, unknown>,
  include: readonly ('definition' | 'policy_expressions')[],
): {
  object: Record<string, unknown>
  omitted: ('definition' | 'policy_expressions')[]
  truncated: string[]
} {
  const truncated: string[] = []
  const omitted = new Set<'definition' | 'policy_expressions'>()
  const cap = (value: unknown, max: number, pointer: string): unknown => {
    if (typeof value !== 'string' || value.length <= max) return value
    truncated.push(pointer)
    return value.slice(0, max)
  }
  const list = (key: string): Record<string, unknown>[] | null => {
    const value = object[key]
    return Array.isArray(value) ? (value as Record<string, unknown>[]) : null
  }
  const out: Record<string, unknown> = { ...object }
  out['comment'] = cap(object['comment'], MCP_CATALOG_TEXT_CAPS.comment, '/object/comment')
  if (object['definition'] !== null && object['definition'] !== undefined) {
    if (include.includes('definition')) {
      out['definition'] = cap(
        object['definition'],
        MCP_CATALOG_TEXT_CAPS.definition,
        '/object/definition',
      )
    } else {
      out['definition'] = null
      omitted.add('definition')
    }
  }
  const columns = list('columns')
  if (columns !== null) {
    out['columns'] = columns.map((c, i) => ({
      ...c,
      default: cap(
        c['default'],
        MCP_CATALOG_TEXT_CAPS.columnExpression,
        `/object/columns/${i}/default`,
      ),
      generated: cap(
        c['generated'],
        MCP_CATALOG_TEXT_CAPS.columnExpression,
        `/object/columns/${i}/generated`,
      ),
    }))
  }
  const constraints = list('constraints')
  if (constraints !== null) {
    out['constraints'] = constraints.map((c, i) => ({
      ...c,
      definition: cap(
        c['definition'],
        MCP_CATALOG_TEXT_CAPS.constraintDefinition,
        `/object/constraints/${i}/definition`,
      ),
    }))
  }
  const indexes = list('indexes')
  if (indexes !== null) {
    out['indexes'] = indexes.map((x, i) => ({
      ...x,
      definition: cap(
        x['definition'],
        MCP_CATALOG_TEXT_CAPS.indexDefinition,
        `/object/indexes/${i}/definition`,
      ),
    }))
  }
  const policies = list('policies')
  if (policies !== null) {
    out['policies'] = policies.map((p, i) => {
      if (!include.includes('policy_expressions')) {
        if (p['using'] !== null || p['withCheck'] !== null) omitted.add('policy_expressions')
        return { ...p, using: null, withCheck: null }
      }
      return {
        ...p,
        using: cap(
          p['using'],
          MCP_CATALOG_TEXT_CAPS.policyExpression,
          `/object/policies/${i}/using`,
        ),
        withCheck: cap(
          p['withCheck'],
          MCP_CATALOG_TEXT_CAPS.policyExpression,
          `/object/policies/${i}/withCheck`,
        ),
      }
    })
  }
  return { object: out, omitted: [...omitted].sort(), truncated: truncated.slice(0, 400) }
}

/** The domain read scopes `read_of_kind` accepts (OD-26). */
const KIND_READ_SCOPES: readonly Scope[] = [
  'targets.read',
  'migrations.read',
  'nodes.read',
  'backups.read',
]

/**
 * Whether a grant could use a tool at all (the listing filter, never a
 * decision): the client kind `mcp` may call the action, and the grant holds
 * a scope the action can need at one of its tiers. The engine decides every
 * call again with RBAC, the subject, the tier and the policy.
 */
export function usable(
  tool: ToolContract,
  delegation: oauth.DelegatedPrincipal['delegation'],
): boolean {
  const action = actionDefinition(tool.action)
  if (!action.clientKinds.includes('mcp') || action.humanOnly) {
    return false
  }
  const held = delegation.scopes
  const tiers = delegation.restrictions.tiers
  // A restricted grant never covers a container subject (delegation.ts): the
  // engine would refuse every call, so the tool is not offered.
  const restricted =
    delegation.restrictions.targets.kind === 'list' ||
    !(tiers.includes('prod') && tiers.includes('nonprod'))
  if (restricted && CONTAINER_SUBJECTS.has(action.subject)) {
    return false
  }
  const tiered = (permission: string) =>
    tiers.some((t) => {
      const scope = `${permission}:${t}`
      return isScope(scope) && held.has(scope)
    })
  switch (action.scope.kind) {
    case 'fixed':
      return held.has(action.scope.scope)
    case 'tiered':
      return tiered(action.scope.permission)
    case 'of_plan_kind':
      // The plan kinds an MCP client can create are migration kinds.
      return tiered('migrations.apply')
    case 'read_of_kind':
      return KIND_READ_SCOPES.some((s) => held.has(s))
    case 'none':
      return false
  }
}

/** The grant (or API key) a call is made with: what cursors are bound to. */
export function grantOf(principal: oauth.DelegatedPrincipal): string {
  const credential = principal.delegation.credential
  return credential.type === 'access_token' ? credential.grantId : credential.keyId
}

/** Whether the request's declared capabilities include URL-mode elicitation (an empty `elicitation` is form only). */
export function declaresUrlElicitation(
  capabilities: Readonly<Record<string, unknown>> | undefined,
): boolean {
  const elicitation = capabilities?.['elicitation']
  return (
    typeof elicitation === 'object' &&
    elicitation !== null &&
    typeof (elicitation as Record<string, unknown>)['url'] === 'object' &&
    (elicitation as Record<string, unknown>)['url'] !== null
  )
}

/**
 * The message of the approval elicitation: fixed server text from facts the
 * server checked (the plan's kind, target path, tier and a shortened plan
 * hash), never the agent's text, plan content or database text.
 */
export function approvalMessage(plan: {
  readonly kind: string
  readonly planHash: string
  readonly subject: { readonly targetPath: string | null; readonly tier: string | null }
}): string {
  const where =
    plan.subject.targetPath === null
      ? ''
      : ` on ${plan.subject.targetPath}${plan.subject.tier === null ? '' : ` (${plan.subject.tier})`}`
  return `ExponetDB: a person must approve ${plan.kind}${where}, plan hash ${plan.planHash.slice(0, 27)}…. Open the link, review the plan and decide there; the agent cannot approve it.`
}

/** The request state's binding: the principal, the tool and the call's arguments. */
function stateBinding(ctx: McpCallContext, tool: string, args: unknown): RequestStateBinding {
  const credential = ctx.principal.delegation.credential
  return {
    identityId: ctx.principal.identityId,
    clientId: credential.type === 'access_token' ? credential.clientId : null,
    grantId: credential.type === 'access_token' ? credential.grantId : null,
    tool,
    args,
  }
}

export function createToolHost(
  application: Application,
  logger: Logger,
  codecs: { readonly cursors: CursorCodec; readonly states: RequestStateCodec },
  bindings: typeof BINDINGS = BINDINGS,
): ToolHost {
  const { cursors, states } = codecs
  const served = new Map<string, ToolContract>(
    MCP_SERVED_TOOL_LIST.filter((t) => Object.hasOwn(bindings, t.name)).map((t) => [t.name, t]),
  )
  const definitions = new Map<string, McpToolDefinition>(
    [...served.values()].map((t) => [t.name, mcpToolDefinition(t)]),
  )
  const sorted = [...served.values()].sort((a, b) => a.name.localeCompare(b.name))

  const refuse = (ctx: McpCallContext, code: ErrorCode, details?: unknown): ToolOutcome => {
    const error = toolError({ code, requestId: ctx.requestId, details })
    ctx.outcome = error.code
    return { kind: 'error', error, text: renderError(error) }
  }

  return {
    list: (ctx) =>
      sorted
        .filter((t) => usable(t, ctx.principal.delegation))
        .map((t) => definitions.get(t.name))
        .filter((d): d is McpToolDefinition => d !== undefined),
    has: (name) => served.has(name),
    rateClass: (name) => served.get(name)?.rateClass,
    bundleBody: (name) => served.get(name)?.bundleBody === true,
    async call(ctx, name, args, retry) {
      const started = performance.now()
      const tool = served.get(name)
      const binding = bindings[name as ToolName] as Binding<ToolName> | undefined
      if (tool === undefined || binding === undefined) {
        return refuse(ctx, 'INTERNAL')
      }
      ctx.tool = name
      ctx.toolVersion = tool.toolVersion
      const parsed = tool.input.safeParse(args ?? {})
      if (!parsed.success) {
        return refuse(ctx, 'VALIDATION_FAILED', {
          errors: parsed.error.issues.slice(0, 50).map((issue) => ({
            path: `/${issue.path.map(String).join('/')}`,
            code: issue.code.replace(/[^a-z0-9_]/g, '_').slice(0, 64) || 'invalid',
            message: issue.message.slice(0, 512),
          })),
        })
      }
      // A list cursor is sealed to this grant, tool and filters (cursor.ts); the
      // use case only ever sees its own cursor.
      let input = parsed.data as Record<string, unknown>
      const { cursor, limit: _limit, ...filters } = input
      const binding_ = { grant: grantOf(ctx.principal), tool: name, filters }
      if (typeof cursor === 'string') {
        const inner = await cursors.open(binding_, cursor)
        if (inner === undefined) {
          return refuse(ctx, 'VALIDATION_FAILED', {
            errors: [
              {
                path: '/cursor',
                code: 'invalid',
                message: 'Unknown or expired cursor: list again without a cursor.',
              },
            ],
          })
        }
        input = { ...input, cursor: inner }
      }
      // A retry of the approval round reads the operation it sealed; any other
      // request state, or one that does not open, is refused the same way.
      let sealedOperation: string | undefined
      if (retry?.requestState !== undefined) {
        sealedOperation =
          name === 'plan_apply'
            ? await states.open(stateBinding(ctx, name, args ?? {}), retry.requestState)
            : undefined
        if (sealedOperation === undefined) {
          return refuse(ctx, 'VALIDATION_FAILED', {
            errors: [
              {
                path: '/requestState',
                code: 'invalid',
                message: 'Call the tool again without a request state.',
              },
            ],
          })
        }
      }
      let value: unknown
      try {
        // The tool travels with the caller for a denial's audit (never decided on).
        const caller: Caller =
          ctx.caller.kind === 'bearer' ? { ...ctx.caller, tool: name } : ctx.caller
        value =
          sealedOperation === undefined
            ? await binding(application, caller, input as ArgsOf<ToolName>, ctx)
            : await application.operation(caller, sealedOperation)
      } catch (error) {
        const code = errorCodeOf(error)
        if (hasInternalCause(error)) {
          logger.error('mcp.tool_failed', { ...describeError(error), tool: name })
        }
        // As REST (api.ts): a refusal that answers like an unknown object keeps its true
        // reason in the log (request id and reason, never the argument), not in the answer.
        if (error instanceof AuthError && error.concealed !== undefined) {
          logger.info('authz.denial_concealed', {
            route: '/mcp',
            tool: name,
            requestId: ctx.requestId,
            reason: error.concealed,
          })
        }
        if (code === 'INSUFFICIENT_SCOPE') {
          const details =
            error instanceof Error && 'details' in error
              ? (error as { details?: unknown }).details
              : undefined
          const required =
            typeof details === 'object' && details !== null
              ? (details as Record<string, unknown>)['requiredScope']
              : undefined
          if (typeof required === 'string' && isScope(required)) {
            const scopes = new Set<Scope>(ctx.principal.delegation.scopes).add(required)
            ctx.challenge = { required, scopes: [...scopes].sort() }
          }
        }
        // One time class for "not there", concealed or real (existence.ts).
        if (isExistenceRefusal(code)) await existenceFloor(started)
        // The same details REST gives (request.ts detailsOf): a stale plan names what changed.
        const planId = typeof input['planId'] === 'string' ? input['planId'] : undefined
        return refuse(ctx, code, detailsOf(error, code, planId === undefined ? {} : { planId }))
      }
      if (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as Record<string, unknown>)['nextCursor'] === 'string'
      ) {
        const next = (value as Record<string, unknown>)['nextCursor'] as string
        value = { ...value, nextCursor: await cursors.seal(binding_, next) }
      }
      // operation_get alone carries the bounded summary (REV-AGT P3-4).
      if (name === 'operation_get') value = withVerificationResults(value)
      // UXT-5 F16: a list an agent polls names the migrations only (operation_get has the detail).
      if (name === 'operation_list') value = withoutMigrationDetail(value)
      const output = tool.output.safeParse(value)
      if (!output.success) {
        logger.error('mcp.output_contract_violation', { tool: name })
        return refuse(ctx, 'INTERNAL')
      }
      const structured = escapeValue(output.data) as Record<string, unknown>
      ctx.outcome = 'ok'
      const approvalUrl = structured['approvalUrl']
      if (
        name === 'plan_apply' &&
        sealedOperation === undefined &&
        ctx.era === 'modern' &&
        declaresUrlElicitation(ctx.clientCapabilities) &&
        structured['state'] === 'awaiting_approval' &&
        typeof approvalUrl === 'string' &&
        typeof structured['id'] === 'string' &&
        typeof structured['planId'] === 'string'
      ) {
        // The operation exists before the link is shown; the round never waits for the person.
        try {
          const plan = await application.plan(ctx.caller, structured['planId'])
          ctx.outcome = 'input_required'
          return {
            kind: 'input_required',
            url: approvalUrl,
            message: approvalMessage(plan),
            requestState: await states.seal(stateBinding(ctx, name, args ?? {}), structured['id']),
          }
        } catch (error) {
          // Without the plan's facts there is no elicitation: the link stays in the result.
          logger.warn('mcp.elicitation_skipped', { ...describeError(error), tool: name })
          ctx.outcome = 'ok'
        }
      }
      // Maturation AGT (UXT-5 F2): a plan a tool just created and the policy denies is stored for
      // explanation, but for the agent it is a refusal: an error with its id and blockers on top.
      if (
        PLAN_CREATING_TOOLS.has(name) &&
        structured['decision'] === 'deny' &&
        typeof structured['id'] === 'string'
      ) {
        const denied = deniedPlan(ctx, structured, structured['id'])
        if (denied !== undefined) return denied
      }
      let lastRuns: LastRuns | undefined
      if (name === 'migration_status') {
        try {
          lastRuns = await lastRunsOf(application, ctx.caller, structured)
        } catch (error) {
          logger.warn('mcp.last_runs_skipped', { ...describeError(error), tool: name })
        }
      }
      return {
        kind: 'result',
        structured,
        text: renderText(
          serverLines(tool, structured, ctx.principal.delegation.scopes, lastRuns),
          structured,
        ),
      }
    },
  }
}
