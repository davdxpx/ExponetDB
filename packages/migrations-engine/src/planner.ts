import type { MigrationPlanRequest, ProjectConfig } from '@exponetdb/contracts'
import type { Queryable, Tx } from '@exponetdb/control-store'
import { isJsonObject, type JsonObject, type JsonValue } from '@exponetdb/kernel'
import { normalizeSqlSource } from '@exponetdb/migrations/format'
import {
  buildGraph,
  type GraphFailure,
  type GraphMigration,
  isBaselineRef,
  type PendingFailure,
  selectionOrder,
} from '@exponetdb/migrations/graph'
import { type LintReport, lintBundles, onNewTable, prepareLint } from '@exponetdb/migrations/lint'
import { createPlan, type PlanRecord } from '@exponetdb/operations'
import type { MigrationFacts } from '@exponetdb/policy'
import {
  blocksExecution,
  type CatalogReader,
  type ExecutionRoleFacts,
  executionRoleFacts,
  type LedgerRecord,
  pieceTable,
  readStoredCode,
  readVerifications,
  resolveVerifyCatalog,
  sql,
  TargetError,
  type VerificationRecord,
  type VerifyResolution,
} from '@exponetdb/postgres'
import {
  analyzeMigrationSql,
  analyzeVerifyFile,
  COMPATIBILITY_ORDER,
  type CompatibilityClass,
  cutLockName,
  type LockSeverity,
  mergeProceduralReasons,
  outranks,
  type PieceTable,
  proceduralReasons,
  type StoredCodeCatalog,
  worstSeverity,
} from '@exponetdb/postgres/parser'
import {
  type Connector,
  evaluateRegistryPolicy,
  findTarget,
  grantUsableNow,
  isObserved,
  operationActor,
  type RegistryActor,
  RegistryError,
  type RegistryPolicyContext,
  readBreakGlassGrant,
  type TargetRecord,
} from '@exponetdb/registry'
import {
  evidenceRun,
  type LintEntry,
  lintEntry,
  migrationAnalysis,
  resolutionFinding,
} from './analysis.ts'
import { isCoveredRow } from './baseline-covers.ts'
import type { PlanContent, PlanItem } from './content.ts'
import { discardedRevisions, holdDiscardLockShared } from './discard.ts'
import { divergenceDetails, ledgerDivergence } from './divergence.ts'
import { MigrationError } from './errors.ts'
import {
  collectEvidence,
  type EvidenceRead,
  evidenceTargetOf,
  readEvidenceTarget,
} from './evidence.ts'
import {
  type ExceptionBinding,
  executionRolesFor,
  type ResolvedExecutionRoles,
  roleUnder,
} from './execution-roles.ts'
import { compareSource } from './hotfix.ts'
import { type LegacyLedgerDigest, legacyLedgerDigest } from './legacy-ledger.ts'
import {
  ingestBundles,
  readRevision,
  revisionInput,
  type StoredRevision,
  storedStream,
} from './store.ts'
import {
  assertWritable,
  incompleteStarts,
  type ObservedState,
  readObservedState,
  readTargetState,
} from './target.ts'
import { satisfies, serverVersion } from './versions.ts'

/**
 * Planning `migration.apply` ([planning-and-apply.md §3](../../../../exponetdb-docs/04-migrations/planning-and-apply.md#3-planning-algorithm)):
 *
 * 1. resolve the target from the registry (never from the request) and
 *    refuse a target that is not active; an observed one (ADR-0039 §3, W10-4)
 *    is planned as the observer from its evidence target's baseline and
 *    always denied by `migration.observed-target`;
 * 2. ingest submitted bundles (re-validated and re-hashed here) or take
 *    the named ids from the bundle store;
 * 3. read the target in one read-only snapshot as the observer: identity
 *    marker, ledger and `ls1`, fingerprint, extensions, sizes, the
 *    execution roles' facts and the verify.sql catalog resolution;
 * 4. order: the selected ids and their pending ancestors (never applied
 *    ids again, never a reverted id);
 * 5. lint and analyze the stored bytes with the target's major;
 * 6. collect evidence live from the evidence target (production);
 * 7. evaluate the policy and store the immutable plan, also when denied.
 *
 * Planning writes nothing to any target and takes no lock there. A refusal
 * is an error, never an empty plan.
 */
export interface MigrationPlanContext {
  readonly policy: RegistryPolicyContext
  readonly installationId: string
  /** serve's connector: observer sessions only. */
  readonly connector: Connector
  /** OD-70 (b): the configured Control Store volume; inline bundles are refused at 90 %. */
  readonly volumeBytes?: number | undefined
  /**
   * E18 (W10-3): receives the ids of a whole source (`sourceComplete`) once ingest validated every
   * bundle, also when the plan is refused afterwards; never for a refused bundle.
   */
  readonly onSourceValidated?: ((ids: readonly string[]) => void) | undefined
}

/** How many ids of each list a plan's source check shows. */
const SOURCE_CHECK_SHOWN = 64

interface ProjectSettings {
  readonly projectId: string
  readonly slug: string
  readonly productSlug: string
  readonly trustedExtensions: readonly string[]
  readonly managedScope: { readonly includeSchemas?: string[]; readonly excludeSchemas: string[] }
}

async function projectSettings(q: Queryable, projectId: string): Promise<ProjectSettings> {
  const { rows } = await q.query(
    'migrations.plan.project',
    `SELECT p.project_id, p.slug, pr.slug AS product_slug, p.trusted_extensions, p.managed_scope
       FROM registry.projects p JOIN registry.products pr ON pr.product_id = p.product_id
      WHERE p.project_id = $1`,
    [projectId],
  )
  const row = rows[0]
  if (row === undefined) {
    throw new MigrationError('NOT_FOUND')
  }
  const trusted = row.json('trusted_extensions') as JsonValue
  const scope = row.json('managed_scope') as JsonValue
  const s = isJsonObject(scope) ? scope : {}
  const include = Array.isArray(s['includeSchemas'])
    ? s['includeSchemas'].filter((x): x is string => typeof x === 'string')
    : undefined
  const exclude = Array.isArray(s['excludeSchemas'])
    ? s['excludeSchemas'].filter((x): x is string => typeof x === 'string')
    : []
  return {
    projectId: row.text('project_id'),
    slug: row.text('slug'),
    productSlug: row.text('product_slug'),
    trustedExtensions: Array.isArray(trusted)
      ? trusted.filter((x): x is string => typeof x === 'string')
      : [],
    managedScope: {
      ...(include === undefined ? {} : { includeSchemas: include }),
      excludeSchemas: exclude,
    },
  }
}

/**
 * The live ledger against the mirror (ledger.md §5), on every plan: a
 * difference no operation of this target explains stops schema plans. The
 * comparison is live; `ledger_state.divergent` only records what the worker
 * saw last.
 */
async function assertLedgerAgrees(
  q: Queryable,
  target: TargetRecord,
  ledger: readonly LedgerRecord[],
): Promise<void> {
  const divergence = await ledgerDivergence(q, target.targetId, target.generation, ledger)
  if (divergence !== null) {
    throw new MigrationError('LEDGER_DIVERGENCE', divergenceDetails(divergence))
  }
}

function graphRefusal(failure: GraphFailure | PendingFailure): MigrationError {
  switch (failure.code) {
    case 'cycle':
      return new MigrationError('MIGRATION_DEPENDENCY_CYCLE', {
        cycle: [...failure.cycle].slice(0, 256),
      })
    case 'unknown_dependency':
      return new MigrationError('MIGRATION_DEPENDENCY_UNKNOWN', {
        migrationId: failure.from,
        missing: [...failure.missing].slice(0, 256),
      })
    case 'dependency_missing':
      return new MigrationError('MIGRATION_DEPENDENCY_MISSING', {
        missing: [...failure.missing].slice(0, 256),
      })
    case 'baseline_missing':
      return new MigrationError('MIGRATION_DEPENDENCY_MISSING', { missing: [failure.baseline] })
    case 'unanchored_root':
      return new MigrationError('MIGRATION_DEPENDENCY_MISSING', { missing: [failure.id] })
    case 'duplicate_id':
      return new MigrationError('MIGRATION_BUNDLE_INVALID', { reason: 'duplicate_migration_id' })
    case 'unknown_applied':
      return new MigrationError('LEDGER_DIVERGENCE')
    case 'unknown_selection':
      return new MigrationError('NOT_FOUND')
    default:
      return new MigrationError('MIGRATION_DEPENDENCY_UNKNOWN')
  }
}

/** Which of the roles may create a schema in this database. */
const DATABASE_CREATE = sql`SELECT r.role, pg_catalog.has_database_privilege(r.role, pg_catalog.current_database(), 'CREATE') AS can_create
  FROM pg_catalog.jsonb_array_elements_text($1::jsonb) AS r(role)
 WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles x WHERE x.rolname = r.role)`

const EXTENSION_TRUST = sql`SELECT n.name, a.default_version,
       (SELECT v.trusted FROM pg_catalog.pg_available_extension_versions v
         WHERE v.name = n.name AND v.version = a.default_version) AS trusted
  FROM pg_catalog.jsonb_array_elements_text($1::jsonb) AS n(name)
  LEFT JOIN pg_catalog.pg_available_extensions a ON a.name = n.name`

/**
 * An observed target's plan (W10-4): pending means "not applied by ExponetDB", anchored on the
 * evidence target's baseline; production's legacy ledger is bound by digest, never matched.
 */
interface ObservedFacts {
  readonly anchor: { readonly evidenceTargetId: string | null; readonly baselineId: string | null }
  readonly legacyLedger: LegacyLedgerDigest
}

interface Live {
  readonly state: ObservedState
  /** The baseline the plan is ordered from: the target's own, or the evidence target's (observed). */
  readonly baselineId: string | null
  readonly observed: ObservedFacts | null
  readonly order: readonly StoredRevision[]
  /** The evidence target's apply sequence the order follows (round-2 UXT-5 N4), or null. */
  readonly evidenceOrder: ReadonlyMap<string, number> | null
  /** The evidence target's live read the order came from, reused by the evidence rule. */
  readonly evidenceRead: EvidenceRead | undefined
  readonly verifications: readonly VerificationRecord[]
  /** Per execution role: its facts for the migrator, its problem under the exceptions, the exception it relies on. */
  readonly roleChecks: ReadonlyMap<
    string,
    {
      readonly facts: ExecutionRoleFacts
      readonly problem: string | null
      readonly binding: ExceptionBinding | null
    }
  >
  readonly verify: ReadonlyMap<
    string,
    { checks: ReturnType<typeof checksOf>; resolution: VerifyResolution | null }
  >
  readonly untrustedExtensions: readonly string[]
  readonly storedCode: StoredCodeCatalog
  /** By migration id: the table a data change in pieces is for (ADR-0049). */
  readonly pieces: ReadonlyMap<string, PieceTable | null>
  readonly incomplete: readonly string[]
}

function checksOf(major: 16 | 17 | 18, revision: StoredRevision) {
  const bytes = revision.files['verify.sql']
  if (bytes === null) return { ok: true as const, checks: [] }
  const text = normalizeSqlSource(bytes)
  if (!text.ok) return { ok: false as const, checks: [] }
  const file = analyzeVerifyFile(major, text.value)
  return file.ok
    ? { ok: true as const, checks: [...file.checks] }
    : { ok: false as const, checks: [] }
}

/**
 * The apply sequence of the plan's bundles on the evidence target (round-2 UXT-5 N4), from the
 * evidence target's **live** ledger (review REV-MIG round 5 P3-1: the read the evidence rule then
 * uses too, so order and evidence come from one read; the Control Store mirror is not asked).
 * The sequence is null unless the target has an evidence target, it could be read, **every**
 * bundle of the plan is applied (unreverted) there with the same checksum, and the plan has two
 * or more. The checksum match keeps a rewritten bundle out; whether the evidence is verified and
 * trusted is still decided by the evidence rule on the same read. An unreadable evidence target
 * gives no read (the evidence rule reads it again and reports it unreachable).
 */
async function evidenceSequence(
  q: Queryable,
  ctx: MigrationPlanContext,
  target: TargetRecord,
  order: readonly StoredRevision[],
): Promise<{ sequence: ReadonlyMap<string, number> | null; read: EvidenceRead | undefined }> {
  const none = { sequence: null, read: undefined }
  // Production reads its evidence target anyway (the evidence rule); elsewhere only for an order.
  if (order.length < 2 && target.tier !== 'prod') return none
  const evidence = await evidenceTargetOf(q, target)
  if (evidence === undefined) return none
  let read: EvidenceRead
  try {
    read = await readEvidenceTarget(
      ctx.connector,
      ctx.installationId,
      evidence,
      `evidence/${target.targetId}`,
      { sizes: target.tier === 'prod' },
    )
  } catch (error) {
    if (
      error instanceof TargetError ||
      error instanceof RegistryError ||
      (error instanceof MigrationError && error.code === 'TARGET_IDENTITY_MISMATCH')
    ) {
      return none
    }
    throw error
  }
  if (order.length < 2) return { sequence: null, read }
  const checksums = new Map(order.map((r) => [r.migrationId, r.checksum]))
  const sequence = new Map<string, number>()
  for (const row of read.ledger) {
    if (row.revertedAt !== null) continue
    if (checksums.get(row.migrationId) === row.checksum) {
      sequence.set(row.migrationId, Number(row.appliedSeq))
    }
  }
  return { sequence: sequence.size === order.length ? sequence : null, read }
}

/**
 * The plan's bundles in the evidence target's apply order. That order already met every
 * dependsOn there; it is checked again here, and the graph order is kept if it does not.
 */
function followEvidence(
  order: readonly StoredRevision[],
  sequence: ReadonlyMap<string, number>,
): StoredRevision[] {
  const sorted = [...order].sort(
    (a, b) => (sequence.get(a.migrationId) ?? 0) - (sequence.get(b.migrationId) ?? 0),
  )
  const planned = new Set(order.map((r) => r.migrationId))
  const seen = new Set<string>()
  for (const r of sorted) {
    if (r.dependsOn.some((d) => planned.has(d) && !seen.has(d))) return [...order]
    seen.add(r.migrationId)
  }
  return sorted
}

/**
 * The strongest lock mode of the plan with the plan's lock severity (round-2 UXT-5 N8), the first
 * of equal ones, counted like the
 * severity: a lock on a table the same transaction created is left out. Null when none.
 */
function lockBehind(
  order: readonly StoredRevision[],
  report: LintReport,
  severity: LockSeverity,
): NonNullable<MigrationFacts['lockDetail']> | null {
  let found: (NonNullable<MigrationFacts['lockDetail']> & { severity: LockSeverity }) | null = null
  for (const [i, r] of order.entries()) {
    const statements = report.bundles[i]?.statements ?? []
    const path = searchPathOf(r)
    for (const s of statements) {
      for (const l of s.locks) {
        if (r.transactional && onNewTable(statements, path, s.index, l)) continue
        if (l.severity !== severity || (found !== null && !outranks(l, found))) continue
        found = {
          severity,
          migrationId: r.migrationId,
          statement: s.index + 1,
          mode: l.mode,
          on: cutLockName(l.on, 130),
          duration: l.duration,
        }
      }
    }
  }
  if (found === null) return null
  const { severity: _, ...detail } = found
  return detail
}

/**
 * The strongest lock of the plan whether it counts or not (round-2 UXT-1 N-07): with
 * `onNewTable` when it is on a table the same transaction created, so a reader sees why the
 * counted severity can be lower than a statement's lock. Of equal severity the stronger mode wins, then the first.
 */
function strongestLockOf(order: readonly StoredRevision[], report: LintReport) {
  let best: {
    migrationId: string
    statement: number
    mode: string
    severity: LockSeverity
    on: string
    onNewTable: boolean
  } | null = null
  for (const [i, r] of order.entries()) {
    const statements = report.bundles[i]?.statements ?? []
    const path = searchPathOf(r)
    for (const s of statements) {
      for (const l of s.locks) {
        if (best !== null && !outranks(l, best)) continue
        best = {
          migrationId: r.migrationId,
          statement: s.index + 1,
          mode: l.mode.slice(0, 40),
          severity: l.severity,
          on: cutLockName(l.on, 130),
          onNewTable: r.transactional && onNewTable(statements, path, s.index, l),
        }
      }
    }
  }
  return best
}

function executionAlias(revision: StoredRevision): string {
  const execution = revision.manifest['execution']
  const role = isJsonObject(execution) ? execution['role'] : undefined
  return typeof role === 'string' ? role : ''
}

function manifestNumber(
  revision: StoredRevision,
  field: 'lockTimeout' | 'statementTimeout',
): number {
  const execution = revision.manifest['execution']
  const value = isJsonObject(execution) ? execution[field] : undefined
  return typeof value === 'number' ? value : 0
}

function searchPathOf(revision: StoredRevision): string[] {
  const execution = revision.manifest['execution']
  const path = isJsonObject(execution) ? execution['searchPath'] : undefined
  return Array.isArray(path) ? path.filter((p): p is string => typeof p === 'string') : []
}

function requires(revision: StoredRevision): {
  postgres: string | null
  extensions: { name: string; version: string | null }[]
} {
  const r = revision.manifest['requires']
  const postgres = isJsonObject(r) && typeof r['postgres'] === 'string' ? r['postgres'] : null
  const list = isJsonObject(r) && Array.isArray(r['extensions']) ? r['extensions'] : []
  return {
    postgres,
    extensions: list.filter(isJsonObject).map((e) => ({
      name: String(e['name']),
      version: typeof e['version'] === 'string' ? e['version'] : null,
    })),
  }
}

/**
 * The ids reachable from `start` through `dependsOn`, with their dependencies, as far as `lookup`
 * knows them. A plan's graph is made of these and of the ledger, not of the whole stored stream:
 * another bundle that names an unknown id is that bundle's problem. It refuses the plan of itself
 * and of what depends on it, and no other plan of the project (TC-008, MIG-04).
 */
function reachable(
  start: Iterable<string>,
  lookup: (id: string) => readonly string[] | undefined,
): Map<string, readonly string[]> {
  const out = new Map<string, readonly string[]>()
  const queue = [...start]
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (out.has(id)) continue
    const dependsOn = lookup(id)
    if (dependsOn === undefined) continue
    out.set(id, dependsOn)
    queue.push(...dependsOn)
  }
  return out
}

/** Order the selection against the target's ledger with the project's stream (store and ledger). */
async function planOrder(
  q: Queryable,
  project: ProjectSettings,
  targetId: string,
  ledger: readonly LedgerRecord[],
  baselineId: string | null,
  chosen: ReadonlyMap<string, StoredRevision>,
  /** An observed target: the baseline is the evidence target's, applied by definition (W10-4). */
  anchored = false,
): Promise<StoredRevision[]> {
  const stream = await storedStream(q, project.projectId)
  const applied = new Set<string>()
  const reverted = new Set<string>()
  const baselines = new Set<string>()
  if (baselineId !== null) baselines.add(baselineId)
  // An observed target has no ledger row for the baseline it is anchored on: it stands for the
  // history before ExponetDB there. A managed target's baseline is applied by its ledger row.
  if (anchored && baselineId !== null) applied.add(baselineId)
  const nodes = new Map<string, GraphMigration>()
  for (const r of ledger) {
    // An imported history file is no bundle; a covered bundle (ADR-0040) is an applied one.
    if (r.origin === 'legacy_import' && !isCoveredRow(r)) continue
    if (r.origin === 'baseline' || isBaselineRef(r.migrationId)) {
      baselines.add(r.migrationId)
      applied.add(r.migrationId)
      continue
    }
    if (r.revertedAt !== null) reverted.add(r.migrationId)
    else applied.add(r.migrationId)
    nodes.set(r.migrationId, { id: r.migrationId, dependsOn: [...r.dependencies] })
  }
  // The graph of this plan is the ledger, what is chosen and the stored bundles they depend on,
  // however far (the chosen revision's own dependencies win over the stream's).
  for (const [id, dependsOn] of reachable(
    chosen.keys(),
    (id) => chosen.get(id)?.dependsOn ?? nodes.get(id)?.dependsOn ?? stream.get(id)?.dependsOn,
  )) {
    nodes.set(id, { id, dependsOn: [...dependsOn] })
  }
  for (const b of baselines) nodes.delete(b)
  // The target's ledger is the truth: a chosen id it has applied is a no-op or a mismatch.
  for (const [id, r] of chosen) {
    const row = ledger.find((l) => l.migrationId === id)
    if (row !== undefined && row.checksum !== r.checksum) {
      throw new MigrationError('MIGRATION_CHECKSUM_MISMATCH', {
        migrationId: id,
        knownChecksum: row.checksum,
        where: { kind: 'target_ledger', targetId },
      })
    }
  }
  const graph = buildGraph({ migrations: [...nodes.values()], baselines: [...baselines] })
  if (!graph.ok) throw graphRefusal(graph.error)
  // Reverted ids are neither applied nor pending: selecting one is a refusal.
  const selected = [...chosen.keys()]
  const again = selected.find((id) => reverted.has(id))
  if (again !== undefined) {
    throw new MigrationError('MIGRATION_REVERTED', { migrationId: again })
  }
  const order = selectionOrder(graph.value, new Set([...applied, ...reverted]), selected)
  if (!order.ok) throw graphRefusal(order.error)
  if (order.value.length === 0) {
    throw new MigrationError('MIGRATION_ALREADY_APPLIED')
  }
  const out: StoredRevision[] = []
  for (const id of order.value) {
    const explicit = chosen.get(id)
    const revision = explicit ?? (await readRevision(q, project.projectId, id))
    if (revision === undefined) {
      throw new MigrationError('MIGRATION_DEPENDENCY_MISSING', { missing: [id] })
    }
    out.push(revision)
  }
  // A dependency an ancestor pulls in must also be pending or applied (checked by the graph);
  // a dependency on a reverted migration is missing.
  for (const r of out) {
    const missing = r.dependsOn.filter((d) => reverted.has(d))
    if (missing.length > 0) {
      throw new MigrationError('MIGRATION_DEPENDENCY_MISSING', { missing })
    }
  }
  return out
}

async function readLive(
  tx: Tx,
  rtx: CatalogReader,
  ctx: MigrationPlanContext,
  target: TargetRecord,
  project: ProjectSettings,
  resolved: ResolvedExecutionRoles,
  chosen: ReadonlyMap<string, StoredRevision>,
  anchor: ObservedFacts['anchor'] | null,
): Promise<Live> {
  const placement = target.placement
  let state: ObservedState
  let baselineId: string | null
  let observed: ObservedFacts | null = null
  if (anchor !== null) {
    // ADR-0039: no marker and no exponetdb schema there; identity by cluster and database oid.
    state = await readObservedState(
      rtx,
      {
        systemIdentifier: placement?.systemIdentifier ?? null,
        databaseOid: placement?.databaseOid ?? null,
      },
      project.managedScope,
    )
    baselineId = anchor.baselineId
    observed = { anchor, legacyLedger: await legacyLedgerDigest(rtx) }
  } else {
    const managed = await readTargetState(
      rtx,
      {
        installationId: ctx.installationId,
        targetId: target.targetId,
        generation: target.generation,
        systemIdentifier: placement?.systemIdentifier ?? null,
      },
      project.managedScope,
    )
    if (managed.meta.projectId !== target.projectId) {
      throw new MigrationError('LEDGER_DIVERGENCE')
    }
    state = managed
    baselineId = managed.meta.baselineId
  }
  // Before anything is planned: a standby, or a copy of the database that took the name (VC-071, VC-073).
  assertWritable(state, placement?.databaseOid ?? null)
  // Before the graph: a row the mirror never had is reported as such, with its id.
  if (observed === null) await assertLedgerAgrees(tx, target, state.ledger)
  const graphOrder = await planOrder(
    tx,
    project,
    target.targetId,
    state.ledger,
    baselineId,
    chosen,
    observed !== null,
  )
  // Round-2 UXT-5 N4: bundles the evidence target applied are run here in the order they were
  // applied there, and that order counts as theirs (the lint asks for no dependsOn between them).
  const { sequence: evidenceOrder, read: evidenceRead } = await evidenceSequence(
    tx,
    ctx,
    target,
    graphOrder,
  )
  const order = evidenceOrder === null ? graphOrder : followEvidence(graphOrder, evidenceOrder)
  // Maturation F-10: a discarded revision is never planned again; a newer revision revives it.
  // The discard lock, shared, until this plan commits (REV-MIG P2-2).
  await holdDiscardLockShared(tx, project.projectId)
  const discards = await discardedRevisions(tx, project.projectId)
  const refused = order.filter((r) => r.revision <= (discards.get(r.migrationId) ?? 0))
  if (refused.length > 0) {
    throw new RegistryError('VALIDATION_FAILED', {
      errors: refused.slice(0, 20).map((r) => ({
        path: '/migrationIds',
        code: 'bundle_discarded',
        message: `${r.migrationId} (revision ${r.revision}) was discarded; submit a new revision of it to plan it again.`,
      })),
    })
  }
  const verifications = observed === null ? await readVerifications(rtx) : []
  const roles = [
    ...new Set(order.map((r) => resolved.roles[executionAlias(r)]).filter((r) => r !== undefined)),
  ]
  // An observed target has no migrator: its execution roles are not checked for one.
  const facts = observed === null ? await executionRoleFacts(rtx, roles, 'exponetdb_migrator') : []
  const roleChecks = new Map<
    string,
    { facts: ExecutionRoleFacts; problem: string | null; binding: ExceptionBinding | null }
  >()
  for (const f of facts) roleChecks.set(f.role, { facts: f, ...roleUnder(f, resolved.exceptions) })
  const verify = new Map<
    string,
    { checks: ReturnType<typeof checksOf>; resolution: VerifyResolution | null }
  >()
  // What the plan's own migrations create (parsed), cumulatively: a verify.sql may read a
  // relation or call a function an earlier statement of the plan creates.
  const plannedRelations = new Map<string, string>()
  const pieces = new Map<string, PieceTable | null>()
  const plannedFunctions = new Set<string>()
  // CREATE EXTENSION in up.sql (parsed): declared trusted (the analyzer forbids it otherwise),
  // trusted in PostgreSQL, and every execution role may create it.
  const created = new Set<string>()
  const RELKIND: Readonly<Record<string, string>> = {
    table: 'r',
    materialized_view: 'm',
    view: 'v',
    sequence: 'S',
  }
  for (const r of order) {
    const text = normalizeSqlSource(r.files['up.sql'])
    const analysis = text.ok
      ? analyzeMigrationSql(rtx.facts.major, text.value, {
          trustedExtensions: project.trustedExtensions,
          pieces: true,
        })
      : null
    const form = analysis?.ok
      ? analysis.statements.find((s) => s.details.pieces !== undefined)?.details.pieces
      : undefined
    if (form !== undefined) {
      const role = resolved.roles[executionAlias(r)] ?? null
      const context = { searchPath: searchPathOf(r), role, links: state.links }
      pieces.set(r.migrationId, await pieceTable(rtx, form, context))
    }
    const schemaOf = (schema: string | null) => schema ?? searchPathOf(r)[0] ?? 'public'
    for (const s of analysis?.ok === true ? analysis.statements : []) {
      for (const o of s.objects) {
        if (o.action !== 'create') continue
        if (o.kind === 'extension') created.add(o.name)
        const kind = RELKIND[o.kind]
        if (kind !== undefined) plannedRelations.set(`${schemaOf(o.schema)}.${o.name}`, kind)
        if (o.kind === 'function') plannedFunctions.add(`${schemaOf(o.schema)}.${o.name}`)
      }
    }
    const checks = checksOf(rtx.facts.major, r)
    const resolution =
      checks.ok && checks.checks.length > 0
        ? await resolveVerifyCatalog(rtx, checks.checks, {
            relations: plannedRelations,
            functions: plannedFunctions,
          })
        : null
    verify.set(r.migrationId, { checks, resolution })
  }
  const untrustedExtensions: string[] = []
  if (created.size > 0) {
    const trust = await rtx.query(EXTENSION_TRUST, [JSON.stringify([...created])])
    const canCreate = await rtx.query(DATABASE_CREATE, [JSON.stringify(roles)])
    const rolesCreate =
      canCreate.every((r) => r.bool('can_create')) && canCreate.length === roles.length
    for (const t of trust) {
      const name = t.text('name')
      if (
        !project.trustedExtensions.includes(name) ||
        t.boolOrNull('trusted') !== true ||
        !rolesCreate
      ) {
        untrustedExtensions.push(name)
      }
    }
  }
  const storedCode = await readStoredCode(rtx)
  const incomplete = observed === null ? await incompleteStarts(rtx) : []
  return {
    state,
    baselineId,
    observed,
    order,
    evidenceOrder,
    evidenceRead,
    verifications,
    roleChecks,
    verify,
    untrustedExtensions,
    storedCode,
    pieces,
    incomplete,
  }
}

function lintConfig(
  project: ProjectSettings,
  roles: Readonly<Record<string, string>>,
  request: MigrationPlanRequest,
  defaults: JsonObject,
): ProjectConfig {
  return {
    schema: 'exponetdb.project/v1',
    project: `${project.productSlug}/${project.slug}`,
    layout: 'bundles',
    defaults: defaults as ProjectConfig['defaults'],
    executionRoles: Object.keys(roles).length > 0 ? roles : { owner: 'none' },
    managedScope: {
      includeSchemas: project.managedScope.includeSchemas ?? '*',
      excludeSchemas: project.managedScope.excludeSchemas,
    },
    trustedExtensions: [...project.trustedExtensions],
    lintProfile: request.lintProfile ?? 'strict',
    ...(request.lint === undefined ? {} : { lint: request.lint }),
    ...(request.invariants === undefined ? {} : { invariants: request.invariants }),
  } as ProjectConfig
}

function worstCompatibility(classes: readonly CompatibilityClass[]): CompatibilityClass {
  if (classes.includes('unknown')) return 'unknown'
  let worst: CompatibilityClass = 'additive'
  for (const c of classes) {
    if (COMPATIBILITY_ORDER.indexOf(c as never) > COMPATIBILITY_ORDER.indexOf(worst as never))
      worst = c
  }
  return worst
}

/**
 * Dependencies already applied on this target have a passing latest
 * verification, and so has the target's baseline (Part A follow-up 4): it
 * stands for the whole history before ExponetDB, so every later migration
 * builds on it, whether it names it or not.
 */
type RunFact = Pick<VerificationRecord, 'migrationId' | 'status' | 'finishedAt'>

export function dependenciesVerified(
  order: readonly Pick<StoredRevision, 'migrationId' | 'dependsOn'>[],
  ledger: readonly LedgerRecord[],
  verifications: readonly RunFact[],
  forwardFixFor: ReadonlySet<string> = new Set(),
): boolean {
  const planned = new Set(order.map((r) => r.migrationId))
  const deps = new Set(
    order.flatMap((r) => r.dependsOn).filter((d) => !planned.has(d) && !isBaselineRef(d)),
  )
  const passed = (migrationId: string) => latestRun(verifications, migrationId) === 'passed'
  for (const d of deps) {
    if (ledger.find((l) => l.migrationId === d && l.origin === 'exponetdb') === undefined) continue
    // A forward fix names its failed dependency on purpose; forwardFixProblems() checked it.
    if (forwardFixFor.has(d)) continue
    if (!passed(d)) return false
  }
  const baseline = ledger.find((l) => l.origin === 'baseline' && l.revertedAt === null)
  return baseline === undefined || passed(baseline.migrationId)
}

function latestRun(verifications: readonly RunFact[], migrationId: string) {
  return verifications
    .filter((v) => v.migrationId === migrationId)
    .sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : -1))[0]?.status
}

/**
 * Why a plan's `forwardFixFor` cannot stand (failure-and-recovery.md E2, owner decision of
 * 2026-11-17): every id must be a migration this target applied through ExponetDB whose latest
 * verification failed, and a migration of the plan must name it directly in `dependsOn`. A
 * dependency that was never verified, a baseline, or one reached only through other migrations
 * stays under `migration.dependencies-verified`. Empty: the claim holds.
 */
export function forwardFixProblems(
  order: readonly Pick<StoredRevision, 'migrationId' | 'dependsOn'>[],
  ledger: readonly LedgerRecord[],
  verifications: readonly RunFact[],
  forwardFixFor: readonly string[],
): { readonly path: string; readonly code: string; readonly message: string }[] {
  const named = new Set(order.flatMap((r) => r.dependsOn))
  return forwardFixFor.flatMap((id, i) => {
    const path = `/forwardFixFor/${i}`
    if (isBaselineRef(id)) {
      return [{ path, code: 'baseline', message: 'A baseline is never repaired by a forward fix.' }]
    }
    if (!named.has(id)) {
      return [
        {
          path,
          code: 'not_a_direct_dependency',
          message: 'No migration of the plan names it in dependsOn.',
        },
      ]
    }
    const row = ledger.find((l) => l.migrationId === id && l.origin === 'exponetdb')
    if (row === undefined || row.revertedAt !== null) {
      return [{ path, code: 'not_applied', message: 'Not applied on this target.' }]
    }
    if (latestRun(verifications, id) !== 'failed') {
      return [
        {
          path,
          code: 'not_failed',
          message: 'Its latest verification on this target did not fail.',
        },
      ]
    }
    return []
  })
}

/**
 * The verification runs the production rule weighs, the baseline's taken
 * from the Control Store's mirror instead of the target: a migration's
 * procedural code can write the target's runs (OD-55), and one passed row
 * for the baseline would vouch for the whole history (follow-up 4 review).
 */
async function withMirroredBaselineRuns(
  tx: Tx,
  target: { readonly targetId: string; readonly generation: number },
  ledger: readonly LedgerRecord[],
  verifications: readonly RunFact[],
): Promise<RunFact[]> {
  const baseline = ledger.find((l) => l.origin === 'baseline' && l.revertedAt === null)
  if (baseline === undefined) return [...verifications]
  const { rows } = await tx.query(
    'migrations.plan.baseline_runs',
    `SELECT status,
            to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS finished_at
       FROM migrations.verification_mirror
      WHERE target_id = $1 AND generation = $2 AND migration_id = $3`,
    [target.targetId, target.generation, baseline.migrationId],
  )
  return [
    ...verifications.filter((v) => v.migrationId !== baseline.migrationId),
    ...rows.map((r) => ({
      migrationId: baseline.migrationId,
      status: r.text('status') as RunFact['status'],
      finishedAt: r.text('finished_at'),
    })),
  ]
}

/** Whether the target's registration took its schema snapshot (an observed target's drift reference). */
async function hasRegistrationSnapshot(q: Queryable, target: TargetRecord): Promise<boolean> {
  const { rows } = await q.query(
    'migrations.plan.registration_snapshot',
    `SELECT 1 FROM observation.schema_snapshots
      WHERE target_id = $1 AND generation = $2 AND purpose = 'registration' LIMIT 1`,
    [target.targetId, target.generation],
  )
  return rows.length > 0
}

/**
 * An observed target's anchor (W10-4): the baseline of its evidence target as the Control Store
 * recorded it, at the evidence target's generation; none without an evidence target.
 */
async function evidenceAnchor(tx: Tx, target: TargetRecord): Promise<ObservedFacts['anchor']> {
  const evidence = await evidenceTargetOf(tx, target)
  if (evidence === undefined) return { evidenceTargetId: null, baselineId: null }
  const { rows } = await tx.query(
    'migrations.plan.evidence_baseline',
    'SELECT baseline_id FROM migrations.ledger_state WHERE target_id = $1 AND generation = $2',
    [evidence.targetId, evidence.generation],
  )
  return {
    evidenceTargetId: evidence.targetId,
    baselineId: rows[0]?.textOrNull('baseline_id') ?? null,
  }
}

export async function planMigrationApply(
  tx: Tx,
  ctx: MigrationPlanContext,
  actor: RegistryActor,
  targetRef: string,
  request: MigrationPlanRequest,
): Promise<PlanRecord> {
  const target = await findTarget(tx, targetRef)
  if (target === undefined) {
    throw new MigrationError('TARGET_NOT_FOUND')
  }
  // ADR-0039 §3 (amended 2026-11-04, W10-4): an observed target's apply plan is built and denied
  // by migration.observed-target; it stays registered and needs its registration snapshot.
  const observed = isObserved(target)
  if (observed) {
    if (target.state !== 'registered' || !(await hasRegistrationSnapshot(tx, target))) {
      throw new MigrationError('TARGET_UNAVAILABLE')
    }
  } else if (target.state !== 'active') {
    throw new MigrationError('TARGET_SUSPENDED', {
      reason:
        target.state === 'suspended' && target.stateReason !== null
          ? target.stateReason
          : 'administrator',
    })
  }
  if (target.placement === null) {
    throw new MigrationError('TARGET_UNAVAILABLE')
  }
  const project = await projectSettings(tx, target.projectId)
  // The roles of this target's environment and the exceptions there (ADR-0034).
  const resolved = await executionRolesFor(tx, target)
  const chosen = new Map<string, StoredRevision>()
  if ((request.bundles?.length ?? 0) > 0) {
    const ingested = await ingestBundles(tx, {
      projectId: project.projectId,
      bundles: request.bundles ?? [],
      defaults: request.defaults ?? {},
      ...(request.source === undefined ? {} : { source: request.source }),
      identityId: actor.identityId,
      ...(ctx.volumeBytes === undefined ? {} : { volumeBytes: ctx.volumeBytes }),
    })
    for (const item of ingested) chosen.set(item.revision.migrationId, item.revision)
  }
  // E18: the whole source against what this installation applied here, on validated ids only.
  let sourceCheck: JsonObject | undefined
  if (request.sourceComplete === true && chosen.size > 0) {
    const ids = [...chosen.keys()]
    ctx.onSourceValidated?.(ids)
    const c = await compareSource(tx, target, ids)
    const newestFirst = (refs: readonly { migrationId: string }[]) =>
      refs
        .map((r) => r.migrationId)
        .sort()
        .reverse()
        .slice(0, SOURCE_CHECK_SHOWN)
    sourceCheck = {
      newestId: c.newestId,
      appliedNotInSource: newestFirst(c.older),
      behind: newestFirst(c.newer),
    }
  }
  for (const id of request.migrationIds ?? []) {
    if (chosen.has(id)) continue
    const revision = await readRevision(tx, project.projectId, id)
    if (revision === undefined) {
      throw new MigrationError('NOT_FOUND')
    }
    chosen.set(id, revision)
  }

  // ----- the target, live, as the observer -----
  const anchor = observed ? await evidenceAnchor(tx, target) : null
  const opened = await ctx.connector.forTarget(target, 'observer', `plan/${target.targetId}`)
  let live: Live
  try {
    await prepareLint(opened.session.facts.major)
    live = await opened.session.readOnly(
      (rtx) => readLive(tx, rtx, ctx, target, project, resolved, chosen, anchor),
      {
        statementTimeoutMs: 60_000,
      },
    )
  } finally {
    await opened.session.close()
  }
  const { state, order } = live
  const incomplete = live.incomplete[0]
  if (incomplete !== undefined) {
    // A started non-transactional migration blocks every schema plan until resume or cleanup.
    throw new MigrationError('MIGRATION_INCOMPLETE', { migrationId: incomplete })
  }
  const major = Math.floor(state.serverVersionNum / 10000) as 16 | 17 | 18
  const nontransactional = order.some((r) => !r.transactional)
  if (nontransactional && order.length > 1) {
    const nameOf = (r: StoredRevision) => `${r.migrationId} (${r.name})`
    throw new MigrationError('MIGRATION_LINT_BLOCKED', {
      findings: order
        .filter((r) => !r.transactional)
        .slice(0, 32)
        .map((r) => {
          const others = order.filter((o) => o !== r)
          const more = others.length > 5 ? ` and ${others.length - 5} more` : ''
          return {
            rule: 'nontransactional_not_alone',
            level: 'error',
            message: `${nameOf(r)} is not transactional and is planned alone. This plan also has ${others.slice(0, 5).map(nameOf).join(', ')}${more}: plan and apply what it depends on first, the rest after it.`,
          }
        }),
    })
  }

  // ----- lint and analysis of the stored bytes -----
  const defaults = order[0]?.defaults ?? {}
  const applied = new Map(
    state.ledger.map((r) => [
      r.migrationId,
      { checksum: r.checksum, name: r.name, sourceDigest: r.sourceDigest },
    ]),
  )
  const stream = await storedStream(tx, project.projectId)
  const report: LintReport = lintBundles(order.map(revisionInput), {
    major,
    project: lintConfig(project, resolved.roles, request, defaults),
    tier: target.tier,
    stream: [
      ...reachable(
        order.map((r) => r.migrationId),
        (id) => stream.get(id)?.dependsOn,
      ),
    ].map(([id, dependsOn]) => ({ id, dependsOn })),
    baselines: live.baselineId === null ? [] : [live.baselineId],
    applied,
    ...(live.evidenceOrder === null ? {} : { orderedBy: live.evidenceOrder }),
    catalog: {
      source: 'live',
      observedAt: state.observedAt,
      relations: state.relations,
      provenNotNull: state.provenNotNull,
      storedCode: live.storedCode,
      links: state.links,
      pieces: live.pieces,
    },
  })
  const requirementsUnmet = new Set<'postgres' | 'extensions' | 'execution_role'>()
  const judged = order.map((r, i) => {
    const bundle = report.bundles[i]
    if (bundle === undefined) throw new MigrationError('INTERNAL')
    const verify = live.verify.get(r.migrationId)
    const extra: LintEntry[] = []
    const resolution = verify?.resolution ?? null
    const finding = resolution === null ? null : resolutionFinding(resolution)
    if (finding !== null) extra.push(finding)
    const role = resolved.roles[executionAlias(r)]
    const problem =
      role === undefined
        ? 'unmapped_alias'
        : live.observed !== null
          ? null
          : live.roleChecks.has(role)
            ? (live.roleChecks.get(role)?.problem ?? null)
            : 'missing'
    if (problem !== null && blocksExecution(problem as never)) {
      requirementsUnmet.add('execution_role')
      extra.push({
        rule: 'execution_role',
        level: 'error' as const,
        blocking: true,
        message: `Execution role alias ${executionAlias(r)}: ${problem}.`,
        file: 'migration.yaml' as const,
        statementIndex: null,
        line: null,
        remediation:
          'Map the alias to a NOLOGIN owner in the project registry and grant it to exponetdb_migrator WITH INHERIT FALSE, SET TRUE.',
      })
    }
    const req = requires(r)
    if (req.postgres !== null && !satisfies(req.postgres, serverVersion(state.serverVersionNum))) {
      requirementsUnmet.add('postgres')
    }
    for (const e of req.extensions) {
      const installed = state.extensions[e.name]
      if (installed === undefined || (e.version !== null && !satisfies(e.version, installed))) {
        requirementsUnmet.add('extensions')
      }
    }
    for (const name of live.untrustedExtensions) {
      extra.push({
        rule: 'extension_not_trusted',
        level: 'error' as const,
        blocking: true,
        message: `CREATE EXTENSION ${name}: not declared trusted by the project, not trusted in PostgreSQL, or the execution role may not create it.`,
        file: 'up.sql' as const,
        statementIndex: null,
        line: null,
        remediation: 'Install the extension with a node operation (postgres.extensions.apply).',
      })
    }
    for (const s of bundle.statements) {
      // In quotes: a name of the database can hold a line break, or words that read like ours.
      const runs = (s.details.runsExisting ?? []).map((name) => JSON.stringify(name))
      if (runs.length === 0) continue
      extra.push({
        rule: 'runs_existing_code',
        level: 'info' as const,
        blocking: false,
        message: `${s.kind} runs code the database already has: ${runs.join(', ')}. Nothing proves that it only reads and adds rows, so the statement counts as one whose effect is unknown.`,
        file: 'up.sql' as const,
        statementIndex: s.index,
        line: s.line,
        remediation: 'Read that code before approving: it can change or delete other rows.',
      })
    }
    return migrationAnalysis(
      bundle,
      { checks: verify?.checks.checks ?? [], resolution },
      searchPathOf(r),
      extra,
    )
  })
  const blockingFindings =
    judged.reduce((n, a) => n + a.lint.filter((l) => l.blocking).length, 0) +
    report.findings.filter((f) => f.blocking).length +
    (report.graph.valid ? 0 : 1)
  // Maturation F-02: the rules that block, and what a production plan of the same bundles would
  // refuse (on a production plan the same count), so a staging plan already says it.
  const allLint = [...judged.flatMap((a) => a.lint), ...report.findings.map(lintEntry)]
  const blockingRules = [...new Set(allLint.filter((l) => l.blocking).map((l) => l.rule))].sort()
  const productionBlockingFindings =
    allLint.filter((l) => l.blocksProduction ?? l.blocking).length + (report.graph.valid ? 0 : 1)
  const compatibility = worstCompatibility(judged.map((a) => a.compatibility.observed))
  const lockSeverity: LockSeverity = worstSeverity(judged.map((a) => a.lockSeverity))
  const lockDetail = lockBehind(order, report, lockSeverity)
  const strongestLock = strongestLockOf(order, report)
  const consumerCode = [...live.verify.values()].reduce(
    (n, v) => n + (v.resolution?.ok === true ? v.resolution.consumer.length : 0),
    0,
  )
  // OD-55 (c): whether the stored up.sql is procedural; a bundle without parsed statements
  // counts as procedural.
  const procedural = mergeProceduralReasons(
    order.map((_, i) => proceduralReasons(report.bundles[i]?.statements ?? null)),
  )

  // ----- evidence, live -----
  const evidence = await collectEvidence(
    tx,
    ctx.connector,
    ctx.installationId,
    target,
    order.map((r) => ({
      migrationId: r.migrationId,
      checksum: r.checksum,
      verifyDigest: r.verifyDigest,
    })),
    state.fingerprint,
    state.ledger,
    live.evidenceRead,
  )
  const perMigration = judged.map((analysis, i) => {
    const r = order[i]
    const status = evidence.items[i]?.status
    if (r === undefined || status === undefined || status === 'missing') return analysis
    const run = evidenceRun(
      live.evidenceRead?.ledger.find((row) => row.migrationId === r.migrationId),
      analysis.rowWork,
      live.evidenceRead?.sizes,
      searchPathOf(r),
    )
    return run === null ? analysis : { ...analysis, evidenceRun: run }
  })

  const executionRoles: Record<string, string> = {}
  // The declared exceptions the plan relies on (ADR-0034 §3): bound, shown, counted.
  const executionRoleExceptions: Record<string, ExceptionBinding> = {}
  for (const r of order) {
    const alias = executionAlias(r)
    const role = resolved.roles[alias]
    if (role === undefined) continue
    executionRoles[alias] = role
    const binding = live.roleChecks.get(role)?.binding ?? null
    if (binding !== null) executionRoleExceptions[role] = binding
  }
  const exceptionsUsed = Object.keys(executionRoleExceptions).sort()
  const parity = await roleParity(tx, ctx, target, live, executionRoles)
  const items: PlanItem[] = order.map((r) => {
    const verify = live.verify.get(r.migrationId)
    const resolution = verify?.resolution
    return {
      migrationId: r.migrationId,
      name: r.name,
      revision: r.revision,
      checksum: r.checksum,
      verifyDigest: r.verifyDigest,
      rollbackDigest: r.rollbackDigest,
      sourceDigest: r.sourceDigest,
      bundleDigest: r.bundleDigest,
      transactional: r.transactional,
      executionRole: resolved.roles[executionAlias(r)] ?? '',
      searchPath: searchPathOf(r),
      lockTimeoutMs: manifestNumber(r, 'lockTimeout'),
      statementTimeoutMs: manifestNumber(r, 'statementTimeout'),
      dependsOn: [...r.dependsOn],
      source:
        r.source === null
          ? null
          : Object.fromEntries(
              Object.entries(r.source).filter(
                (e): e is [string, string] => typeof e[1] === 'string',
              ),
            ),
      verifyChecks: verify?.checks.checks.length ?? 0,
      consumerCode: resolution?.ok === true ? [...resolution.consumer] : [],
    }
  })
  const weighedRuns = await withMirroredBaselineRuns(tx, target, state.ledger, live.verifications)
  const forwardFixFor = [...new Set(request.forwardFixFor ?? [])]
  if (forwardFixFor.length > 0) {
    const errors = forwardFixProblems(order, state.ledger, weighedRuns, forwardFixFor)
    if (errors.length > 0) throw new RegistryError('VALIDATION_FAILED', { errors })
  }
  const facts: MigrationFacts = {
    compatibility,
    lockSeverity,
    nontransactional,
    blockingFindings,
    ...(blockingRules.length === 0 ? {} : { blockingRules: blockingRules.slice(0, 32) }),
    productionBlockingFindings,
    ...(lockDetail === null ? {} : { lockDetail }),
    consumerCode,
    requirementsUnmet: [...requirementsUnmet].sort(),
    evidence: evidence.fact,
    lineage: evidence.lineage,
    ...(evidence.lineageDifference === undefined
      ? {}
      : {
          lineageDifference: {
            missingHere: [...evidence.lineageDifference.missingHere],
            onlyHere: [...evidence.lineageDifference.onlyHere],
            openDrift: evidence.lineageDifference.openDrift,
          },
        }),
    dependenciesVerified: dependenciesVerified(
      order,
      state.ledger,
      weighedRuns,
      new Set(forwardFixFor),
    ),
    ...(forwardFixFor.length === 0 ? {} : { forwardFixFor: [...forwardFixFor].sort() }),
    legacyProject: live.baselineId !== null,
    executionRoleExceptions: exceptionsUsed.length,
    executionRoleParity: parity,
    procedural: procedural.length > 0,
    proceduralReasons: procedural,
    ...(live.observed === null ? {} : { targetMode: 'observed' as const }),
  }
  // A break-glass grant names the rules it may override; the engine decides which it does.
  const breakGlass = await planGrant(tx, ctx, actor, target.targetId, request.breakGlassGrantId)
  const content: PlanContent = {
    projectId: project.projectId,
    migrations: items,
    execution: {
      mode: nontransactional ? 'nontransactional' : 'transactional',
      lockWaitSeconds: request.lockWaitSeconds ?? 30,
      stopOnVerificationFailure: true,
    },
    target: {
      targetId: target.targetId,
      path: target.path,
      tier: target.tier,
      generation: target.generation,
      clusterSystemIdentifier: state.systemIdentifier,
      databaseOid: state.databaseOid,
      serverVersionNum: state.serverVersionNum,
      ...(live.observed === null ? {} : { mode: 'observed' as const }),
    },
    expectedState: {
      schemaFingerprint: state.fingerprint,
      ledgerStateHash: state.ledgerStateHash,
      ...(state.givenUpSeq === null ? {} : { givenUpSeq: state.givenUpSeq }),
      extensions: { ...state.extensions },
      executionRoles,
      ...(exceptionsUsed.length === 0 ? {} : { executionRoleExceptions }),
      ...(live.observed === null ? {} : { ...live.observed }),
    },
    evidence: evidence.binding,
    facts,
    ...(breakGlass === undefined ? {} : { breakGlass }),
  }
  const analysis = {
    perMigration,
    summary: {
      compatibility,
      lockSeverity,
      destructive: perMigration.some((a) => a.destructive.length > 0),
      nontransactional,
      consumerCodeChecks: consumerCode,
      blockingLints: blockingFindings,
      productionBlockingLints: productionBlockingFindings,
      strongestLock,
    },
    evidence: [...evidence.items],
    executionRoleExceptions: exceptionsUsed.map((role) => {
      const e = resolved.exceptions.get(role)
      return {
        role,
        exceptionId: e?.exceptionId ?? null,
        revision: e?.revision ?? null,
        // The reason (a person's untrusted text) stays in the registry view, out of a plan
        // agents read.
        declaredBy: e?.declaredBy ?? null,
        reviewBy: e?.reviewBy ?? null,
      }
    }),
    executionRoleParity: parity,
    ...(sourceCheck === undefined ? {} : { sourceCheck }),
    ...(live.observed === null
      ? {}
      : {
          observed: {
            pending: 'not_applied_by_exponetdb',
            ...live.observed,
            lineage: evidence.lineage,
          },
        }),
  }
  const subject = {
    productId: target.productId,
    projectId: target.projectId,
    environmentId: target.environmentId,
    targetId: target.targetId,
    tier: target.tier,
  }
  const policy = await evaluateRegistryPolicy(tx, ctx.policy, {
    kind: 'migration.apply',
    actor,
    subject,
    content: content as unknown as JsonObject,
    ...(breakGlass === undefined ? {} : { breakGlass }),
  })
  return createPlan(
    tx,
    {
      kind: 'migration.apply',
      kindVersion: 1,
      // Production is at least `high`, with or without a declared exception (ADR-0034 §3).
      actionClass: target.tier === 'prod' ? 'high' : 'standard',
      actor: operationActor(actor),
      subject: {
        targetId: target.targetId,
        targetPath: target.path,
        tier: target.tier,
        generation: target.generation,
        clusterId: target.placement.clusterId,
        productId: target.productId,
        projectId: target.projectId,
        environmentId: target.environmentId,
      },
      content: content as unknown as JsonObject,
      analysis: analysis as unknown as JsonObject,
      evidence: evidence.items as unknown as JsonObject[],
      policy,
    },
    { clock: ctx.policy.clock },
  )
}

/**
 * Production only (ADR-0034 §4): the evidence environment's execution role
 * of every alias the plan uses has the same attributes and the same
 * exception status as production's, or the evidence of staging says less
 * than it seems. `unknown` when the evidence target cannot be read.
 */
async function roleParity(
  tx: Tx,
  ctx: MigrationPlanContext,
  target: TargetRecord,
  live: Live,
  executionRoles: Readonly<Record<string, string>>,
): Promise<'match' | 'mismatch' | 'unknown' | 'not_required'> {
  if (target.tier !== 'prod') return 'not_required'
  const evidence = await evidenceTargetOf(tx, target)
  if (evidence === undefined || evidence.placement === null) return 'unknown'
  const theirs = await executionRolesFor(tx, evidence)
  const aliases = Object.keys(executionRoles)
  // An alias the evidence environment does not map at all ran as nothing there.
  if (aliases.some((a) => theirs.roles[a] === undefined)) return 'mismatch'
  const roles = [...new Set(aliases.map((a) => theirs.roles[a] as string))]
  let facts: ExecutionRoleFacts[]
  try {
    const opened = await ctx.connector.forTarget(evidence, 'observer', `parity/${target.targetId}`)
    try {
      facts = await opened.session.readOnly((rtx) =>
        executionRoleFacts(rtx, roles, 'exponetdb_migrator'),
      )
    } finally {
      await opened.session.close()
    }
  } catch {
    return 'unknown'
  }
  const attributes = (f: ExecutionRoleFacts) =>
    [f.exists, f.canLogin, f.superuser, f.createRole, f.createDb, f.replication, f.bypassRls].join()
  for (const alias of aliases) {
    const ours = live.roleChecks.get(executionRoles[alias] ?? '')
    const role = theirs.roles[alias]
    const other = facts.find((f) => f.role === role)
    if (ours === undefined || other === undefined || role === undefined) return 'unknown'
    const otherException = roleUnder(other, theirs.exceptions).problem === 'declared_exception'
    if (
      attributes(ours.facts) !== attributes(other) ||
      (ours.problem === 'declared_exception') !== otherException
    ) {
      return 'mismatch'
    }
  }
  return 'match'
}

/**
 * The break-glass grant a plan request names (migration apply, rollback and resume; break-glass.md
 * §8.6): only a person's own usable grant on the target, never from an agent (MCP) or a service
 * account; undefined when the request names none.
 */
export async function planGrant(
  tx: Tx,
  _ctx: Pick<MigrationPlanContext, 'policy'>,
  actor: RegistryActor,
  targetId: string,
  grantId: string | undefined,
): Promise<{ readonly grantId: string; readonly rules: readonly string[] } | undefined> {
  if (grantId === undefined) return undefined
  const grant = await readBreakGlassGrant(tx, grantId)
  if (
    (actor.kind ?? 'human') !== 'human' ||
    actor.client === 'mcp' ||
    grant === undefined ||
    // The grant's end is judged at the database's clock (REV-SEC R-05).
    !(await grantUsableNow(tx, grant.grantId, actor.identityId, targetId))
  ) {
    throw new MigrationError('BREAK_GLASS_UNAVAILABLE', { reason: 'grant_not_usable' })
  }
  return { grantId: grant.grantId, rules: [...grant.rules] }
}
