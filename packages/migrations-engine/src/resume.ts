import type { ControlStore, Tx } from '@exponetdb/control-store'
import { canonicalBytes, isJsonObject, type JsonObject } from '@exponetdb/kernel'
import { sha256Hex } from '@exponetdb/kernel/hash'
import { normalizeSqlSource } from '@exponetdb/migrations/format'
import {
  type ChangedBinding,
  createPlan,
  type PlanRecord,
  readOperation,
  readPlan,
} from '@exponetdb/operations'
import type { MigrationFacts } from '@exponetdb/policy'
import {
  type CatalogReader,
  checkExpectations,
  executionRoleFacts,
  type IndexState,
  type MigrationEventRecord,
  pinSearchPath,
  readIndexByOid,
  readIndexDefinition,
  readIndexOn,
  readIndexState,
  readLedgerRows,
  readMigrationEvents,
  readStoredCode,
  type TargetSession,
} from '@exponetdb/postgres'
import {
  type AnalyzeOptions,
  analyzeMigrationSql,
  type CompatibilityClass,
  loadParser,
  mostSevere,
  planCode,
  proceduralReasons,
  type StatementFacts,
  worstSeverity,
} from '@exponetdb/postgres/parser'
import {
  evaluateRegistryPolicy,
  findTarget,
  isObserved,
  operationActor,
  type RegistryActor,
  RegistryError,
  type TargetRecord,
} from '@exponetdb/registry'
import {
  type PlanContent,
  type PlanItem,
  planContent,
  type Readback,
  type ResumeBinding,
} from './content.ts'
import { projectRegistry } from './deps.ts'
import { discardedIds, holdDiscardLockShared } from './discard.ts'
import { MigrationError } from './errors.ts'
import { executionRolesFor, roleUnder } from './execution-roles.ts'
import { DUPLICATE_RELATION } from './executor.ts'
import { type MigrationPlanContext, planGrant } from './planner.ts'
import { lastAttemptOf, stuckOperationOf } from './recovery.ts'
import { readRevision, type StoredRevision } from './store.ts'
import { codeOrNull, readTargetState, type TargetState } from './target.ts'

/**
 * `migration.resume` ([failure-and-recovery.md §2](../../../exponetdb-docs/04-migrations/failure-and-recovery.md#2-non-transactional-migrations),
 * G6 order §27): a non-transactional bundle that stopped part-way continues
 * only in a new, explicit plan. Nothing resumes on its own, and a missing
 * done event never proves a missing effect: the plan reads the target's
 * event log since the start, finds the first statement without a done
 * event and reads the catalog back for it:
 *
 * - `failed_without_effect`: the statement failed in autocommit (an SQLSTATE,
 *   or it never ran), so nothing of it took effect: it runs again;
 * - `present` / `absent`: after a crash gap the statement's structural
 *   expectations all hold (it took effect: recorded as done, the next one
 *   runs) or none does (it runs again);
 * - `invalid_index`: a `CREATE INDEX CONCURRENTLY` left an INVALID index;
 *   the plan continues only with an explicit cleanup (`DROP INDEX
 *   CONCURRENTLY` of exactly that index, by OID, as the execution role);
 * - `pieces`: a data change in pieces (ADR-0049); it goes on after the last bound in the log;
 * - `ambiguous` / `unreadable`: neither provable; a blocking finding, a
 *   person decides on the target.
 *
 * The plan binds the apply content of the original plan (checksum, bundle
 * digest, execution role, settings), the live partial fingerprint and
 * ledger hash, the event-log digest, the statement index, the readback and
 * the cleanup; apply re-reads all of them under the target lock.
 */
export type { Readback, ResumeBinding }

export interface ResumeLog {
  /** The operation that wrote the start. */
  readonly originalOperationId: string
  readonly startedSeq: string
  readonly digest: string
  readonly next: number
  /** The failure recorded for `next` after its last attempt, if any. */
  readonly failed: {
    readonly operationId: string
    readonly sqlstate: string | null
    readonly gate: JsonObject | null
  } | null
  /** Who made `next` the next statement: the start, or the done event of the one before it. */
  readonly nextBy: string
  /**
   * What the events say about the index that `next` creates (by OID): `before`, the one that
   * already bore its name; `left`, the INVALID one its last recorded failure left. null: none;
   * absent: the event says nothing (written by an earlier version, or another kind of statement).
   * `leftAs`: the digest of its definition, by which it is known again after a repair.
   */
  readonly index: {
    readonly before?: string | null
    readonly left?: string | null
    readonly leftAs?: string
  }
}

const oidIn = (detail: JsonObject, key: string): string | null | undefined => {
  const value = detail[key]
  return value === null || typeof value === 'string' ? value : undefined
}

/**
 * The log of an incomplete start: the latest `nontx_started` of the
 * migration not closed by `ledger_reconciled` (callers check that the
 * ledger has no row). Null when there is nothing to resume.
 */
export function resumeLog(events: readonly MigrationEventRecord[]): ResumeLog | null {
  const ordered = [...events].sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1))
  let start = -1
  for (const [i, e] of ordered.entries()) if (e.event === 'nontx_started') start = i
  const started = ordered[start]
  if (started === undefined) return null
  const since = ordered.slice(start)
  if (since.some((e) => e.event === 'ledger_reconciled' || e.event === 'applied')) return null
  let next = 0
  let failed: ResumeLog['failed'] = null
  let nextBy = started.operationId
  let before = oidIn(started.detail, 'indexBefore')
  let left: string | null | undefined
  let leftAs: string | null | undefined
  for (const e of since) {
    const index = e.detail['statementIndex']
    if (typeof index !== 'number') continue
    if (e.event === 'nontx_statement_done' && index + 1 > next) {
      next = index + 1
      failed = null
      nextBy = e.operationId
      before = oidIn(e.detail, 'indexBefore')
      left = undefined
      leftAs = undefined
    } else if (e.event === 'nontx_failed' && index === next) {
      const sqlstate = e.detail['sqlstate']
      const gate = e.detail['gate']
      failed = {
        operationId: e.operationId,
        sqlstate: typeof sqlstate === 'string' ? sqlstate : null,
        gate: isJsonObject(gate) ? gate : null,
      }
      left = oidIn(e.detail, 'indexLeft')
      leftAs = oidIn(e.detail, 'indexLeftAs')
    }
  }
  const bytes = canonicalBytes(
    since.map((e) => ({
      seq: e.seq,
      event: e.event,
      operationId: e.operationId,
      detail: e.detail,
    })),
  )
  // Ledger details are JSON objects read from jsonb: canonical form always exists.
  const digest = bytes.ok ? `sha256:${sha256Hex(bytes.value)}` : 'sha256:unreadable'
  return {
    originalOperationId: started.operationId,
    startedSeq: started.seq,
    digest,
    next,
    failed,
    nextBy,
    index: {
      ...(before === undefined ? {} : { before }),
      ...(left === undefined ? {} : { left }),
      ...(leftAs == null ? {} : { leftAs }),
    },
  }
}

/** The operation that ran last for the start, and what its plan read back when it was a resume. */
export interface LastAttempt {
  readonly operationId: string
  readonly resume?: Pick<ResumeBinding, 'readback' | 'cleanup'> | undefined
}

/**
 * Whether the stopped `CREATE INDEX CONCURRENTLY` made this index: only then is it the effect of
 * the statement, and may an INVALID one be dropped as what it left. An index of that name can have
 * been there before it. null: the events cannot tell. An index built by hand under the same name
 * after a session was lost cannot be told apart from the statement's own.
 */
export function madeByStatement(
  log: ResumeLog,
  last: LastAttempt,
  indexOid: string,
): boolean | null {
  if (log.index.left === indexOid) return true
  if (log.index.before === indexOid) return false
  // The last attempt read the catalog right after its failure.
  if (log.failed?.operationId === last.operationId)
    return log.index.left === undefined ? null : false
  // The last attempt was lost. It made the index if the events say that none bore the name
  // (another one than `before` can be that one after a repair) …
  if (last.operationId === log.nextBy || last.resume?.readback === 'absent') {
    return log.index.before === null ? true : null
  }
  // … or if the resume had the statement's own one dropped first. A plan of an earlier version
  // does not say that it could not tell whose that was.
  if (last.resume?.readback === 'invalid_index') {
    const { cleanup } = last.resume
    return cleanup === null || cleanup.unproven === true || log.index.before === undefined
      ? null
      : true
  }
  return null
}

export interface StoppedAt {
  readonly state: Readback
  readonly index: IndexState | null
  /** The events cannot tell whether the statement made the INVALID index `index`. */
  readonly unproven?: boolean
}

/**
 * The catalog readback of the first unfinished statement (runs inside a read-only transaction).
 * `last` is the operation that ran last for the start ({@link lastAttemptOf}): a recorded
 * failure proves nothing about a later attempt, which may have run the statement and lost its
 * session before it could write that down.
 */
export async function readBack(
  reader: CatalogReader,
  statements: readonly StatementFacts[],
  log: ResumeLog,
  last: LastAttempt,
  searchPath: readonly string[],
): Promise<StoppedAt> {
  const s = statements[log.next]
  if (s === undefined) return { state: 'all_done', index: null }
  // Every finished piece is in the log, written in its own transaction: nothing is left to prove.
  if (s.details.pieces !== undefined) return { state: 'pieces', index: null }
  await pinSearchPath(reader, searchPath)
  const indexExpectation = s.expectations.find((e) => e.kind === 'index')
  const f = log.failed !== null && log.failed.operationId === last.operationId ? log.failed : null
  if (s.autocommitOnly && s.type === 'IndexStmt') {
    // The name was taken before the statement ran: whatever bears it is not the statement's.
    if (f?.sqlstate === DUPLICATE_RELATION) return { state: 'failed_without_effect', index: null }
    if (indexExpectation?.kind !== 'index') return { state: 'ambiguous', index: null }
    const index = await readIndexOn(reader, indexExpectation, searchPath)
    // Not under that name any more: what the failure left is named, but not dropped.
    const elsewhere = async () => {
      const left = log.index.left == null ? null : await readIndexByOid(reader, log.index.left)
      return left?.valid === false ? left : null
    }
    if (index === null) return { state: 'absent', index: await elsewhere() }
    const made = madeByStatement(log, last, index.oid)
    // Valid or not: what was there before the statement does not say that it ran.
    const notRun = f === null ? 'absent' : 'failed_without_effect'
    if (index.oid === log.index.before) return { state: notRun, index: await elsewhere() }
    if (index.valid && index.ready) {
      // Its own, or built like the one it left (repaired, or built anew by hand). Any other index
      // of that name may be a different one: neither finished nor free to run again.
      const { leftAs } = log.index
      const same = made === true || (await readIndexDefinition(reader, index.oid)) === leftAs
      return same ? { state: 'present', index } : { state: 'ambiguous', index: await elsewhere() }
    }
    if (made === false) return { state: notRun, index: await elsewhere() }
    return { state: 'invalid_index', index, ...(made === null ? { unproven: true } : {}) }
  }
  if (s.autocommitOnly && s.type === 'DropStmt' && indexExpectation?.kind === 'index') {
    const index = await readIndexState(
      reader,
      indexExpectation.schema,
      indexExpectation.name,
      searchPath,
    )
    // Gone: it took effect. Still there (also INVALID): DROP INDEX CONCURRENTLY runs again.
    return { state: index === null ? 'present' : 'absent', index }
  }
  // DETACH PARTITION … CONCURRENTLY runs as two transactions: a cancel or timeout in the second
  // leaves the partition pending (`pg_inherits.inhdetachpending`) and a rerun is refused. The
  // catalog read for that is not built, so a person decides (the review of group F).
  if (s.autocommitOnly && s.type === 'AlterTableStmt') return { state: 'ambiguous', index: null }
  if (f !== null) {
    const guard = f.gate?.['guard']
    // An SQLSTATE: the autocommit statement rolled back. Neither SQLSTATE nor
    // guard: it never ran (cancelled before). A current_user guard: refused before it ran.
    if (f.sqlstate !== null || guard === undefined || guard === 'current_user') {
      return { state: 'failed_without_effect', index: null }
    }
  }
  // A crash gap (or a statement that ran with changed guards): only the catalog can tell.
  if (s.expectations.length === 0 || s.procedural) return { state: 'ambiguous', index: null }
  try {
    const results = await checkExpectations(
      reader,
      s.expectations.map((expectation) => ({ statement: s.index, expectation })),
    )
    const ok = results.filter((r) => r.ok).length
    if (ok === results.length) return { state: 'present', index: null }
    if (ok === 0) return { state: 'absent', index: null }
    return { state: 'ambiguous', index: null }
  } catch {
    return { state: 'unreadable', index: null }
  }
}

/** Where a resume continues for a readback; null when it cannot. */
export function resumeStart(
  log: ResumeLog,
  readback: Readback,
  statements: number,
  cleanup: boolean,
): number | null {
  switch (readback) {
    case 'all_done':
      return statements
    case 'present':
      return log.next + 1
    case 'absent':
    case 'failed_without_effect':
    case 'pieces':
      return log.next
    case 'invalid_index':
      return cleanup ? log.next : null
    default:
      return null
  }
}

/** Where the migration began: a resume's own expected state is the partial schema. */
export const fingerprintBefore = (content: PlanContent): string | null =>
  content.resume === undefined
    ? content.expectedState.schemaFingerprint
    : content.resume.fingerprintBeforeMigration

/** The plan of an operation that ran a non-transactional migration on this target. */
async function planOf(
  tx: Pick<Tx, 'query'>,
  { targetId, generation }: { readonly targetId: string; readonly generation: number },
  migrationId: string,
  operationId: string,
): Promise<{ readonly content: PlanContent; readonly item: PlanItem }> {
  const operation = await readOperation(tx, operationId)
  const plan = operation === undefined ? undefined : await readPlan(tx, operation.planId as string)
  const subject = plan?.body['subject']
  if (
    plan === undefined ||
    (plan.kind !== 'migration.apply' && plan.kind !== 'migration.resume') ||
    !isJsonObject(subject) ||
    subject['targetId'] !== targetId
  ) {
    throw new MigrationError('NOT_FOUND')
  }
  const content = planContent(plan)
  if (content.target.generation !== generation) throw new MigrationError('NOT_FOUND')
  const item = content.migrations.find((m) => m.migrationId === migrationId)
  if (item === undefined || item.transactional) throw new MigrationError('NOT_FOUND')
  return { content, item }
}

/** A non-transactional migration that stopped part-way, as the target and the Control Store know it. */
export interface StoppedRun {
  readonly state: TargetState
  readonly log: ResumeLog
  /** The operation that ran last for the start. */
  readonly continues: string
  /** What that operation's plan bound, and its item. */
  readonly before: PlanContent
  readonly item: PlanItem
  readonly revision: StoredRevision
  /** The reviewed statements of `up.sql`; null when this version does not accept the text. */
  readonly statements: readonly StatementFacts[] | null
  readonly back: StoppedAt
  /** Whether the code the target keeps could be read; without it nothing is proven harmless. */
  readonly codeRead: boolean
}

/**
 * Reads the stopped run a resume continues or a give-up closes; a refusal when there is none, or
 * when the target's event log and the Control Store do not tell the same story.
 */
export async function readStoppedRun(
  tx: Tx,
  ctx: Pick<MigrationPlanContext, 'installationId'>,
  target: TargetRecord,
  project: Awaited<ReturnType<typeof projectRegistry>>,
  migrationId: string,
  session: TargetSession,
): Promise<StoppedRun> {
  const major = session.facts.major
  await loadParser(major)
  const read = await session.readOnly(
    async (rtx) => {
      const state = await readTargetState(
        rtx,
        {
          installationId: ctx.installationId,
          targetId: target.targetId,
          generation: target.generation,
          systemIdentifier: target.placement?.systemIdentifier ?? null,
        },
        project.scope,
        { sizes: false },
      )
      const rows = await readLedgerRows(rtx)
      const events = await readMigrationEvents(rtx, { migrationId })
      return { state, rows, events }
    },
    { statementTimeoutMs: 60_000 },
  )
  if (read.rows.some((r) => r.migrationId === migrationId)) {
    throw new MigrationError('MIGRATION_ALREADY_APPLIED')
  }
  const log = resumeLog(read.events)
  if (log === null) throw new MigrationError('NOT_FOUND')
  // VC-106: the operation id comes out of the target's own events, which are data of the managed
  // database. It must be an operation of this target in the Control Store. Which one ran last,
  // and so the item, comes from the Control Store alone, and nothing else may be stuck on it.
  const started = await planOf(tx, target, migrationId, log.originalOperationId)
  const continues = (await lastAttemptOf(tx, target, migrationId)) ?? log.originalOperationId
  const stuck = await stuckOperationOf(tx, target.targetId, migrationId)
  if (stuck !== undefined && stuck !== continues) throw new MigrationError('NOT_FOUND')
  // The plan that ran last: its item (checksum, bundle digest, role, settings) and the fingerprint
  // before the migration, which each resume carries on from the plan it continued. It must be
  // the item the start was written with.
  const { content: before, item } = await planOf(tx, target, migrationId, continues)
  if (
    item.revision !== started.item.revision ||
    item.bundleDigest !== started.item.bundleDigest ||
    item.executionRole !== started.item.executionRole ||
    fingerprintBefore(before) !== fingerprintBefore(started.content)
  ) {
    throw new MigrationError('NOT_FOUND')
  }
  const revision = await readRevision(tx, target.projectId, migrationId, item.revision)
  if (
    revision === undefined ||
    revision.bundleDigest !== item.bundleDigest ||
    revision.checksum !== item.checksum
  ) {
    throw new MigrationError('PLAN_STALE')
  }
  const stored = await codeOrNull(() =>
    session.readOnly((rtx) => readStoredCode(rtx), { statementTimeoutMs: 60_000 }),
  )
  const statements = statementsOfRevision(major, revision, project.trustedExtensions, {
    ...(stored === null ? {} : { code: planCode(major, stored) }),
    searchPath: item.searchPath,
  })
  const back =
    statements === null
      ? ({ state: 'unreadable', index: null } as const)
      : await session.readOnly(
          (rtx) =>
            readBack(
              rtx,
              statements,
              log,
              { operationId: continues, resume: before.resume },
              item.searchPath,
            ),
          { statementTimeoutMs: 60_000 },
        )
  return {
    state: read.state,
    log,
    continues,
    before,
    item,
    revision,
    statements,
    back,
    codeRead: stored !== null,
  }
}

function statementsOfRevision(
  major: TargetSession['facts']['major'],
  revision: StoredRevision,
  trustedExtensions: readonly string[],
  live: Pick<AnalyzeOptions, 'code' | 'searchPath'> = {},
): readonly StatementFacts[] | null {
  const up = normalizeSqlSource(revision.files['up.sql'])
  const analysis = up.ok
    ? analyzeMigrationSql(major, up.value, { trustedExtensions, pieces: true, ...live })
    : null
  return analysis?.ok === true ? analysis.statements : null
}

/** The event log and the readback again, on the migrator session under the target lock. */
export async function stoppedRunChanges(
  store: ControlStore,
  operationId: string,
  session: TargetSession,
  content: Pick<PlanContent, 'projectId' | 'migrations'> & {
    readonly target: Pick<PlanContent['target'], 'targetId' | 'generation'>
  },
  bound: Pick<ResumeBinding, 'eventLogDigest' | 'originalOperationId' | 'readback' | 'cleanup'>,
  trustedExtensions: readonly string[],
): Promise<ChangedBinding[]> {
  const item = content.migrations[0]
  if (item === undefined) return [{ binding: 'content', actual: 'invalid' }]
  const revision = await readRevision(store, content.projectId, item.migrationId, item.revision)
  if (revision === undefined) return [{ binding: 'content', actual: 'invalid' }]
  await loadParser(session.facts.major)
  const statements = statementsOfRevision(session.facts.major, revision, trustedExtensions)
  return session.readOnly(async (tx) => {
    const log = resumeLog(await readMigrationEvents(tx, { migrationId: item.migrationId }))
    if (log === null || log.digest !== bound.eventLogDigest) {
      return [{ binding: 'event_log', actual: 'changed' }]
    }
    // Another resume may have run since and left no event: what this plan read back is void.
    const last =
      (await lastAttemptOf(store, content.target, item.migrationId, operationId)) ??
      log.originalOperationId
    if (last !== bound.originalOperationId) {
      return [{ binding: 'event_log', actual: 'resumed_since' }]
    }
    const { content: ran } = await planOf(store, content.target, item.migrationId, last)
    const attempt = { operationId: last, resume: ran.resume }
    const back =
      statements === null
        ? ({ state: 'unreadable', index: null } as const)
        : await readBack(tx, statements, log, attempt, item.searchPath)
    if (
      back.state !== bound.readback ||
      (bound.cleanup !== null &&
        (back.index?.oid !== bound.cleanup.indexOid ||
          (back.unproven === true) !== (bound.cleanup.unproven === true)))
    ) {
      return [{ binding: 'readback', actual: back.state }]
    }
    return []
  })
}

/** The plan of a resume. */
export async function planMigrationResume(
  tx: Tx,
  ctx: MigrationPlanContext,
  actor: RegistryActor,
  targetRef: string,
  migrationId: string,
  request: {
    readonly cleanup?: boolean | undefined
    readonly breakGlassGrantId?: string | undefined
  },
): Promise<PlanRecord> {
  const target = await findTarget(tx, targetRef)
  if (target === undefined) throw new MigrationError('TARGET_NOT_FOUND')
  // ADR-0039 §3: an observed target is never written to, and has no ExponetDB ledger.
  if (isObserved(target)) throw new MigrationError('TARGET_OBSERVED_ONLY')
  if (target.state !== 'active') {
    throw new MigrationError('TARGET_SUSPENDED', { reason: target.stateReason ?? 'administrator' })
  }
  if (target.placement === null) throw new MigrationError('TARGET_UNAVAILABLE')
  const project = await projectRegistry(tx, target.projectId)
  // A resume plan of a discarded revision is refused like an apply plan (REV-MIG P2-2).
  await holdDiscardLockShared(tx, target.projectId)
  if ((await discardedIds(tx, target.projectId)).has(migrationId)) {
    throw new RegistryError('VALIDATION_FAILED', {
      errors: [
        {
          path: '/migrationId',
          code: 'bundle_discarded',
          message: `${migrationId} was discarded; submit a new revision of it to plan it again.`,
        },
      ],
    })
  }
  const opened = await ctx.connector.forTarget(target, 'observer', `resume-plan/${target.targetId}`)
  try {
    const { state, log, continues, item, before, revision, statements, back, codeRead } =
      await readStoppedRun(tx, ctx, target, project, migrationId, opened.session)
    if (statements === null) throw new MigrationError('MIGRATION_STATEMENT_FORBIDDEN')
    const wantsCleanup = request.cleanup === true && back.state === 'invalid_index'
    const from = resumeStart(log, back.state, statements.length, wantsCleanup)
    const remaining = statements.slice(from ?? log.next)
    const findings: JsonObject[] = []
    if (back.state === 'invalid_index' && !wantsCleanup) {
      findings.push({
        rule: 'resume_cleanup_required',
        statementIndex: log.next,
        message: 'An INVALID concurrent index is left; plan the resume with cleanup.',
      })
    }
    if (back.state === 'ambiguous' || back.state === 'unreadable') {
      findings.push({
        rule: 'resume_readback_ambiguous',
        statementIndex: log.next,
        message: 'The catalog cannot prove whether the statement took effect.',
      })
    }
    for (const s of remaining) {
      if (s.forbidden !== null) {
        findings.push({ rule: 'statement_forbidden', statementIndex: s.index, message: s.kind })
      }
    }
    // The execution role is still resolved the same way for the target's environment and
    // still usable, under the exceptions declared there now (ADR-0034).
    const alias = (revision.manifest['execution'] as { role?: string } | undefined)?.role ?? ''
    const roleFacts = await opened.session.readOnly((rtx) =>
      executionRoleFacts(rtx, [item.executionRole], 'exponetdb_migrator'),
    )
    const resolved = await executionRolesFor(tx, target)
    const checks = roleFacts.map((f) => roleUnder(f, resolved.exceptions))
    const roleUsable =
      resolved.roles[alias] === item.executionRole &&
      checks.every((c) => c.problem === null || c.problem === 'declared_exception')
    const resumeExceptions = Object.fromEntries(
      checks.flatMap((c, i) =>
        c.binding === null ? [] : [[roleFacts[i]?.role ?? '', c.binding] as const],
      ),
    )
    const flags: CompatibilityClass[] = remaining.flatMap((s) => [...s.compatibility])
    if (!codeRead && remaining.length > 0) flags.push('unknown')
    const facts: MigrationFacts = {
      // Dropping an INVALID index loses no data; the remaining statements decide.
      compatibility:
        flags.length === 0 ? 'additive' : flags.includes('unknown') ? 'unknown' : mostSevere(flags),
      lockSeverity: worstSeverity(remaining.flatMap((s) => s.locks.map((l) => l.severity))),
      nontransactional: true,
      blockingFindings: findings.length,
      // The rules, so the refusal names them (review REV-MIG P3-5).
      ...((rules) => (rules.length === 0 ? {} : { blockingRules: rules }))(
        [...new Set(findings.map((f) => String(f['rule'])))].sort(),
      ),
      consumerCode: 0,
      requirementsUnmet: roleUsable ? [] : ['execution_role'],
      evidence: 'not_required',
      lineage: 'not_required',
      dependenciesVerified: true,
      legacyProject: state.meta.baselineId !== null,
      executionRoleExceptions: Object.keys(resumeExceptions).length,
      executionRoleParity: 'not_required',
      // OD-55: the whole bundle, as at its apply (what already ran is procedural too).
      procedural: proceduralReasons(statements).length > 0,
      proceduralReasons: proceduralReasons(statements),
    }
    const resume: ResumeBinding = {
      originalOperationId: continues,
      startedSeq: log.startedSeq,
      eventLogDigest: log.digest,
      nextStatement: log.next,
      fromStatement: from ?? log.next,
      statements: statements.length,
      readback: back.state,
      cleanup:
        wantsCleanup && back.index !== null
          ? {
              indexOid: back.index.oid,
              schema: back.index.schema,
              name: back.index.name,
              ...(back.unproven === true ? { unproven: true } : {}),
            }
          : null,
      fingerprintBeforeMigration: fingerprintBefore(before),
    }
    const breakGlass = await planGrant(tx, ctx, actor, target.targetId, request.breakGlassGrantId)
    const content: PlanContent & { readonly resume: ResumeBinding } = {
      projectId: target.projectId,
      migrations: [item] as readonly PlanItem[],
      execution: { mode: 'nontransactional', lockWaitSeconds: 30, stopOnVerificationFailure: true },
      target: {
        targetId: target.targetId,
        path: target.path,
        tier: target.tier,
        generation: target.generation,
        clusterSystemIdentifier: state.systemIdentifier,
        databaseOid: state.databaseOid,
        serverVersionNum: state.serverVersionNum,
      },
      expectedState: {
        schemaFingerprint: state.fingerprint,
        ledgerStateHash: state.ledgerStateHash,
        ...(state.givenUpSeq === null ? {} : { givenUpSeq: state.givenUpSeq }),
        extensions: { ...state.extensions },
        executionRoles: { ...before.expectedState.executionRoles },
        ...(Object.keys(resumeExceptions).length === 0
          ? {}
          : { executionRoleExceptions: resumeExceptions }),
      },
      evidence: null,
      facts,
      resume,
      ...(breakGlass === undefined ? {} : { breakGlass }),
    }
    const policy = await evaluateRegistryPolicy(tx, ctx.policy, {
      kind: 'migration.resume',
      ...(breakGlass === undefined ? {} : { breakGlass }),
      actor,
      subject: {
        productId: target.productId,
        projectId: target.projectId,
        environmentId: target.environmentId,
        targetId: target.targetId,
        tier: target.tier,
      },
      content: content as unknown as JsonObject,
    })
    return createPlan(
      tx,
      {
        kind: 'migration.resume',
        kindVersion: 1,
        actionClass: 'high',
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
        analysis: {
          migrationId,
          nextStatement: log.next,
          fromStatement: resume.fromStatement,
          statements: statements.length,
          readback: back.state,
          cleanup:
            resume.cleanup === null ? null : `${resume.cleanup.schema}.${resume.cleanup.name}`,
          findings,
        },
        policy,
      },
      { clock: ctx.policy.clock },
    )
  } finally {
    await opened.session.close()
  }
}
