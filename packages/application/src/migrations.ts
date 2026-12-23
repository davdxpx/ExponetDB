import { appendAuditEvent } from '@exponetdb/audit'
import { AuthError } from '@exponetdb/auth'
import type {
  BundleDiscardRequest,
  BundleDiscardResult,
  BundleFile,
  BundleIngestRequest,
  BundleIngestResult,
  BundleSummary,
  BundleView,
  ImportReport,
  MigrationDetail,
  MigrationLintRequest,
  MigrationLintResult,
  MigrationNumberReleaseResult,
  MigrationNumberReservation,
  MigrationNumberReserveRequest,
  MigrationNumberReserveResult,
  MigrationPlanRequest,
  MigrationStatus,
  MigrationStream,
  MigrationValidateRequest,
  MigrationValidation,
  OperationView,
  PlanView,
  ScratchCheck,
} from '@exponetdb/contracts'
import { EXDB_HASHED_LOCK_NAMESPACE, type Tx } from '@exponetdb/control-store'
import { namedMigrationIds, recordMigrationFinding } from '@exponetdb/diagnostics'
import { newUlid } from '@exponetdb/kernel'
import {
  bundleFile,
  bundleView,
  compareSource,
  decideImportItem,
  discardBundle,
  type ImportAnalysisInput,
  type ImportItemState,
  importReportView,
  ingestBundles,
  type LedgerReconcileRequest,
  lintProject,
  migrationDetail,
  migrationNumbers,
  migrationStatus,
  planBaseline,
  planImportAnalysis,
  planLedgerReconcile,
  planMigrationApply,
  planMigrationGiveUp,
  planMigrationResume,
  planMigrationRollback,
  planMigrationVerify,
  projectStream,
  refuseOversizedLegacyFiles,
  releaseNumber,
  reserveNumber,
  scratchCheck,
  sourceFindingList,
} from '@exponetdb/migrations-engine'
import {
  findTarget,
  getProject,
  getProjectByPath,
  isObserved,
  projectExecutionRoles,
  RegistryError,
  type TargetRecord,
  targetIdsOf,
} from '@exponetdb/registry'
import type { CallerLike, Idempotency, RegistryHost } from './registry.ts'
import { hasCheckDetail, withholdCheckDetails } from './views.ts'

/**
 * The migration use cases of Wave 6 ([planning-and-apply.md §1](../../../exponetdb-docs/04-migrations/planning-and-apply.md#1-the-two-calls)):
 * bundle ingestion, the project lint, planning `migration.apply` (applied
 * through `plan.apply` like every plan), and the live reads of a target's
 * migrations. The central engine decides first on a subject the server
 * resolves from the registry, never from the request; the engine package
 * does the rest.
 */
export class MigrationUseCases {
  readonly #h: RegistryHost
  readonly #volumeBytes: number | undefined

  /** `volumeBytes`: the configured Control Store volume (OD-70 (b)); absent: not checked. */
  readonly #rowsReadable: (caller: CallerLike, target: TargetRecord) => Promise<boolean>

  /**
   * `volumeBytes`: the configured Control Store volume (OD-70 (b)); absent: not checked.
   * `rowsReadable`: whether a caller may read a target's row values (D-MIG-5); absent: never.
   */
  constructor(
    host: RegistryHost,
    options: {
      readonly volumeBytes?: number | undefined
      readonly rowsReadable?: (caller: CallerLike, target: TargetRecord) => Promise<boolean>
    } = {},
  ) {
    this.#h = host
    this.#volumeBytes = options.volumeBytes
    this.#rowsReadable = options.rowsReadable ?? (async () => false)
  }

  #services() {
    const s = this.#h.services
    if (s === undefined) {
      throw new AuthError('CONTROL_PLANE_DEGRADED')
    }
    return s
  }

  async #target(action: string, caller: CallerLike, ref: string): Promise<TargetRecord> {
    await this.#h.admit(this.#h.store, action, caller)
    const target = await findTarget(this.#h.store, ref)
    if (target === undefined) {
      throw new RegistryError('TARGET_NOT_FOUND')
    }
    await this.#h.authorize(this.#h.store, action, caller, {
      kind: 'target',
      targetId: target.targetId,
    })
    return target
  }

  async #project(action: string, caller: CallerLike, projectId: string): Promise<void> {
    await this.#h.admit(this.#h.store, action, caller)
    if ((await getProject(this.#h.store, projectId)) === undefined) {
      throw new RegistryError('NOT_FOUND')
    }
    await this.#h.authorize(this.#h.store, action, caller, { kind: 'project', projectId })
  }

  /**
   * The project's own source reads (lint of submitted bundles, a stored bundle and its files)
   * for a caller whose bindings cover the project, or at least one of its targets with
   * `migration.status.get` (the same `migrations.read` permission, maturation F-07/F-08): a
   * developer bound to staging may check and read the project's bundles, which are project
   * source, never the state of a target. Nothing that shows other targets or tiers of the
   * project (the promotion stream, a discard whose refusal names where a bundle is applied)
   * uses this: those stay on `#project`, so a person who reads one target only gets the
   * project's refusal. Without either, the refusal is the project's own (NOT_FOUND where the
   * project is concealed), so existence is not revealed. A delegation restricted to tiers or
   * targets gets no fallback (it never addresses a project).
   */
  async #projectRead(action: string, caller: CallerLike, projectId: string): Promise<void> {
    await this.#h.admit(this.#h.store, action, caller)
    if ((await getProject(this.#h.store, projectId)) === undefined) {
      throw new RegistryError('NOT_FOUND')
    }
    const project = { kind: 'project', projectId } as const
    if (await this.#h.allowed(this.#h.store, action, caller, project)) return
    // A delegation restricted to tiers or targets never addresses a project (resources.md); it
    // keeps the project's refusal (the MCP catalog does not offer it the project tools either).
    const restricted = this.#h.restrictions(caller)
    const narrowed =
      restricted !== undefined &&
      (restricted.targetIds !== undefined || (restricted.tiers?.length ?? 0) < 2)
    for (const targetId of narrowed ? [] : await targetIdsOf(this.#h.store, projectId)) {
      if (
        await this.#h.allowed(this.#h.store, 'migration.status.get', caller, {
          kind: 'target',
          targetId,
        })
      ) {
        return
      }
    }
    await this.#h.authorize(this.#h.store, action, caller, project)
  }

  /** `migration.bundle.ingest`: stores bundles (validated and hashed here) without planning. */
  async ingest(
    caller: CallerLike,
    projectId: string,
    request: BundleIngestRequest,
  ): Promise<BundleIngestResult> {
    await this.#project('migration.bundle.ingest', caller, projectId)
    const items = await this.#h.store.transaction('application.migrations.ingest', async (tx) => {
      await this.#h.authorize(tx, 'migration.bundle.ingest', caller, { kind: 'project', projectId })
      const ingested = await ingestBundles(tx, {
        projectId,
        bundles: request.bundles,
        defaults: request.defaults ?? {},
        ...(request.source === undefined ? {} : { source: request.source }),
        identityId: this.#h.identityOf(caller),
        ...(this.#volumeBytes === undefined ? {} : { volumeBytes: this.#volumeBytes }),
      })
      // Stored revisions are permanent: the write is audited with it, or not made (VC-001).
      // Nothing stored is no change, and no event (the chain is permanent too).
      const fresh = ingested.filter((i) => i.status !== 'unchanged')
      if (fresh.length === 0) return ingested
      await appendAuditEvent(
        tx,
        {
          action: 'migration.bundle.ingested',
          phase: 'completed',
          ...this.#h.auditParties(caller),
          refs: { migrationIds: ingested.map((i) => i.revision.migrationId as never) },
          changes: {
            projectId,
            stored: fresh.length,
            unchanged: ingested.length - fresh.length,
            bytes: fresh.reduce((n, i) => n + revisionBytes(i.revision), 0),
          },
          result: { status: 'succeeded' },
        },
        { clock: this.#h.clock },
      )
      return ingested
    })
    return {
      items: items.map((i) => ({
        migrationId: i.revision.migrationId,
        name: i.revision.name,
        checksum: i.revision.checksum,
        revision: i.revision.revision,
        status: i.status,
      })),
    } as unknown as BundleIngestResult
  }

  /**
   * `migration.validate` (maturation AGT, UXT-5 F1): decided on the target, so
   * a grant restricted to targets or a tier can learn the aliases its bundle
   * names and lint it. The lint is the project lint (`migration.lint`);
   * reads no target database and stores nothing.
   */
  async validate(
    caller: CallerLike,
    ref: string,
    request: MigrationValidateRequest,
  ): Promise<MigrationValidation> {
    const target = await this.#target('migration.validate', caller, ref)
    const roles = await projectExecutionRoles(this.#h.store, target.projectId)
    const environment = roles.environments.find((e) => e.environmentId === target.environmentId)
    const aliases = Object.keys(environment?.effective ?? roles.defaults)
      .sort()
      .slice(0, 64)
    const bundles = request.bundles ?? []
    const lint =
      bundles.length === 0
        ? null
        : await lintProject(
            this.#h.store,
            target.projectId,
            {
              bundles,
              ...(request.defaults === undefined ? {} : { defaults: request.defaults }),
              ...(request.postgresMajor === undefined
                ? {}
                : { postgresMajor: request.postgresMajor }),
            },
            // Round-2 UXT-5 N1: an alias the target does not resolve is the plan's finding.
            Object.keys(environment?.effective ?? roles.defaults),
          )
    return { targetId: target.targetId, executionRoleAliases: aliases, lint } as MigrationValidation
  }

  /**
   * `migration.bundle.ingest` for a project path or id (maturation AGT, the
   * `bundle_ingest` tool): resolves a path like `migration_lint`, then the
   * same ingest as REST and the CLI.
   */
  async ingestRef(
    caller: CallerLike,
    projectRef: string,
    request: BundleIngestRequest,
  ): Promise<BundleIngestResult> {
    const projectId = await this.#projectRef('migration.bundle.ingest', caller, projectRef)
    await this.#project('migration.bundle.ingest', caller, projectId)
    return this.ingest(caller, projectId, request)
  }

  /**
   * `migration.bundle.get` as a list (maturation AGT, `listBundles`): the
   * newest revision of each stored bundle of a project, newest id first,
   * paged by migration id. Metadata only, never a file's text.
   */
  async bundles(
    caller: CallerLike,
    projectRef: string,
    request: { readonly limit?: number | undefined; readonly cursor?: string | undefined },
  ): Promise<{ items: BundleSummary[]; nextCursor: string | null }> {
    const projectId = await this.#projectRef('migration.bundle.get', caller, projectRef)
    await this.#project('migration.bundle.get', caller, projectId)
    const limit = Math.min(Math.max(request.limit ?? 50, 1), 200)
    // A cursor that is not ours is refused, never read as "from the start" (truthful reads).
    if (request.cursor !== undefined && !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(request.cursor)) {
      throw new RegistryError('VALIDATION_FAILED', {
        errors: [
          { path: '/cursor', code: 'invalid', message: 'Unknown cursor: list again without one.' },
        ],
      })
    }
    const after = request.cursor ?? null
    const { rows } = await this.#h.store.query(
      'application.migrations.bundles',
      `SELECT DISTINCT ON (migration_id) migration_id, revision, name, checksum, transactional, depends_on,
              to_char(ingested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ingested_at
         FROM migrations.bundle_revisions
        WHERE project_id = $1 AND ($2::text IS NULL OR migration_id < $2)
        ORDER BY migration_id DESC, revision DESC
        LIMIT $3`,
      [projectId, after, limit + 1],
    )
    const items = rows.slice(0, limit).map((r) => ({
      migrationId: r.text('migration_id'),
      name: r.text('name'),
      checksum: r.text('checksum'),
      revision: r.int('revision'),
      transactional: r.bool('transactional'),
      dependsOn: r.textArray('depends_on'),
      ingestedAt: r.text('ingested_at'),
    })) as unknown as BundleSummary[]
    const last = items.at(-1)
    return {
      items,
      nextCursor: rows.length > limit && last !== undefined ? last.migrationId : null,
    }
  }

  /** A project path `<product>/<project>` or a `prj_` id, resolved after admitting `action`. */
  async #projectRef(action: string, caller: CallerLike, ref: string): Promise<string> {
    const path = /^([a-z][a-z0-9-]{0,38})\/([a-z][a-z0-9-]{0,38})$/.exec(ref)
    if (path === null) return ref
    await this.#h.admit(this.#h.store, action, caller)
    const project = await getProjectByPath(this.#h.store, path[1] ?? '', path[2] ?? '')
    if (project === undefined) throw new RegistryError('NOT_FOUND')
    return project.projectId
  }

  /**
   * `migration.lint`: the shared linter on submitted bundles (read-only,
   * offline facts). The project is a `prj_` id or a `<product>/<project>`
   * path (MCP); a path is resolved here, and an unknown path answers like an
   * unknown id.
   */
  async lint(
    caller: CallerLike,
    projectRef: string,
    request: MigrationLintRequest,
  ): Promise<MigrationLintResult> {
    const projectId = await this.#projectId(caller, projectRef)
    await this.#projectRead('migration.lint', caller, projectId)
    return (await lintProject(this.#h.store, projectId, request)) as unknown as MigrationLintResult
  }

  async #projectId(caller: CallerLike, ref: string): Promise<string> {
    const path = /^([a-z][a-z0-9-]{0,38})\/([a-z][a-z0-9-]{0,38})$/.exec(ref)
    if (path === null) {
      return ref
    }
    await this.#h.admit(this.#h.store, 'migration.lint', caller)
    const project = await getProjectByPath(this.#h.store, path[1] ?? '', path[2] ?? '')
    if (project === undefined) {
      throw new RegistryError('NOT_FOUND')
    }
    return project.projectId
  }

  /** `migration.plan`: a stored, immutable plan bound to the live target (also when denied). */
  async plan(
    caller: CallerLike,
    ref: string,
    request: MigrationPlanRequest,
    idem?: Idempotency,
  ): Promise<PlanView> {
    const target = await this.#target('migration.plan', caller, ref)
    // E18 (W10-3): the planner hands over the ids of a whole source once ingest validated it.
    let validated: readonly string[] | undefined
    const context = {
      ...this.#context(),
      onSourceValidated: (ids: readonly string[]) => {
        validated = ids
      },
    }
    let failure: { readonly error: unknown } | undefined
    let plan: PlanView | undefined
    try {
      plan = await this.#h.plan(
        caller,
        'migration.plan',
        idem,
        async () => ({ kind: 'target', targetId: target.targetId }),
        (tx, actor) => planMigrationApply(tx, context, actor, target.targetId, request),
      )
    } catch (error) {
      failure = { error }
    }
    // Recorded after the plan's own transaction, so a plan refused after ingest (nothing pending)
    // still reports a lost bundle; the plan's refusal wins over a failure to record.
    // An observed target has no ExponetDB ledger to compare a source with (W10-4).
    if (request.sourceComplete === true && validated !== undefined && !isObserved(target)) {
      const recording = this.#recordSource(caller, target, validated)
      if (failure === undefined) await recording
      // shortcut: a failed write after a refused plan is dropped (the use cases have no logger); the
      // next whole-source plan writes it again. Log it once the application gets a logger.
      else await recording.catch(() => undefined)
    }
    if (failure !== undefined) throw failure.error
    if (plan === undefined) throw new AuthError('INTERNAL')
    return plan
  }

  /**
   * One transaction per target at a time (an advisory lock): the mirror read and the finding write
   * of E18 agree, and a slower plan never writes a result the faster one's finding no longer
   * holds (review of W10-3, H2).
   */
  async #recordSource(
    caller: CallerLike,
    target: TargetRecord,
    ids: readonly string[],
  ): Promise<void> {
    await this.#h.store.transaction('application.migrations.source_check', async (tx) => {
      await tx.query(
        'application.migrations.source_check.lock',
        `SELECT pg_advisory_xact_lock(${EXDB_HASHED_LOCK_NAMESPACE}, hashtext($1))`,
        [`source-check/${target.targetId}`],
      )
      const comparison = await compareSource(tx, target, ids)
      const named = await namedMigrationIds(tx, target.targetId, 'applied_not_in_source')
      const list = sourceFindingList(comparison, named)
      const parties = this.#h.auditParties(caller)
      await recordMigrationFinding(
        tx,
        this.#h.clock,
        target.targetId,
        'applied_not_in_source',
        list.length === 0
          ? null
          : {
              migrations: list.map((r) => ({ migrationId: r.migrationId, name: r.name })),
              details: {
                sourceNewestId: comparison.newestId,
                actor: { kind: parties.actor.kind, identityId: parties.actor.identityId ?? null },
              },
            },
        parties,
      )
    })
  }

  #context() {
    const { plans } = this.#services()
    return {
      policy: plans.policy,
      installationId: plans.installationId,
      connector: plans.connector,
      volumeBytes: this.#volumeBytes,
    }
  }

  /** `migration.verify`: verification of an applied migration again (inline low plan; never up.sql). */
  async verify(
    caller: CallerLike,
    ref: string,
    migrationId: string,
    request: { readonly revision?: number | undefined },
    idem?: Idempotency,
  ): Promise<OperationView> {
    const target = await this.#target('migration.verify', caller, ref)
    return this.#h.inline(
      caller,
      'migration.verify',
      idem,
      async () => ({ kind: 'target', targetId: target.targetId }),
      (tx, actor) =>
        planMigrationVerify(tx, this.#context(), actor, target.targetId, migrationId, request),
    )
  }

  /** `migration.rollback.plan`: an explicit rollback plan (down.sql), applied through `plan.apply`. */
  async planRollback(
    caller: CallerLike,
    ref: string,
    migrationId: string,
    idem?: Idempotency,
    request: { readonly breakGlassGrantId?: string | undefined } = {},
  ): Promise<PlanView> {
    const target = await this.#target('migration.rollback.plan', caller, ref)
    return this.#h.plan(
      caller,
      'migration.rollback.plan',
      idem,
      async () => ({ kind: 'target', targetId: target.targetId }),
      (tx, actor) =>
        planMigrationRollback(tx, this.#context(), actor, target.targetId, migrationId, request),
    )
  }

  /**
   * `migration.resume.plan`: an explicit plan that continues a non-transactional
   * bundle that stopped part-way (event log and catalog readback bound; an
   * INVALID concurrent index only with `cleanup`), applied through `plan.apply`.
   * With `giveUp` the plan ends the migration instead (`migration.give_up`);
   * `cleanup: false` then leaves the INVALID index where it is.
   */
  async planResume(
    caller: CallerLike,
    ref: string,
    migrationId: string,
    request: {
      readonly cleanup?: boolean | undefined
      readonly giveUp?: boolean | undefined
      readonly breakGlassGrantId?: string | undefined
    },
    idem?: Idempotency,
  ): Promise<PlanView> {
    const giveUp = request.giveUp === true
    if (giveUp && (request.cleanup === true || request.breakGlassGrantId !== undefined)) {
      throw new RegistryError('VALIDATION_FAILED', {
        errors: [
          {
            path: 'giveUp',
            code: 'custom',
            message:
              'giveUp drops the invalid index by itself (cleanup: false keeps it), and it takes no break-glass grant',
          },
        ],
      })
    }
    const target = await this.#target('migration.resume.plan', caller, ref)
    return this.#h.plan(
      caller,
      'migration.resume.plan',
      idem,
      async () => ({ kind: 'target', targetId: target.targetId }),
      (tx, actor) =>
        giveUp
          ? planMigrationGiveUp(tx, this.#context(), actor, target.targetId, migrationId, {
              keepIndex: request.cleanup === false,
            })
          : planMigrationResume(tx, this.#context(), actor, target.targetId, migrationId, request),
    )
  }

  /**
   * `migration.import.analyze`: plans the replay of legacy files on an explicit
   * scratch target (the person needs `migrations.import` on both targets);
   * `plan.apply` runs it and writes the import report.
   */
  async planImportAnalysis(
    caller: CallerLike,
    ref: string,
    request: ImportAnalysisInput,
    idem?: Idempotency,
  ): Promise<PlanView> {
    const target = await this.#target('migration.import.analyze', caller, ref)
    const scratch = await this.#target('migration.import.analyze', caller, request.scratchTarget)
    return this.#h.plan(
      caller,
      'migration.import.analyze',
      idem,
      async (tx) => {
        await this.#h.authorize(tx, 'migration.import.analyze', caller, {
          kind: 'target',
          targetId: scratch.targetId,
        })
        return { kind: 'target', targetId: target.targetId }
      },
      (tx, actor) =>
        planImportAnalysis(tx, this.#context(), actor, target.targetId, {
          ...request,
          scratchTarget: scratch.targetId,
        }),
    )
  }

  /**
   * `migration.import.scratch_check`: read only, whether a scratch target can take this
   * target's legacy replay (legacy-import.md §2.5). The caller holds the action on both.
   */
  async scratchCheck(
    caller: CallerLike,
    ref: string,
    scratchRef: string,
    alias?: string,
    files?: readonly { readonly name: string; readonly text: string }[],
    notApplicable: readonly string[] = [],
  ): Promise<ScratchCheck> {
    const { observation } = this.#services()
    const target = await this.#target('migration.import.scratch_check', caller, ref)
    if (files !== undefined) refuseOversizedLegacyFiles(files)
    const scratch = await findTarget(this.#h.store, scratchRef)
    if (scratch !== undefined) {
      await this.#h.authorize(this.#h.store, 'migration.import.scratch_check', caller, {
        kind: 'target',
        targetId: scratch.targetId,
      })
    }
    return scratchCheck(
      this.#h.store,
      { connector: observation.connector, installationId: observation.installationId },
      target,
      scratch?.targetId ?? scratchRef,
      alias,
      // The replay skips what the hints call not applicable; so does the check.
      files?.filter((f) => !notApplicable.includes(f.name.slice(0, -'.sql'.length))),
    )
  }

  /** `migration.import.report.get`: one import report with its items and decisions. */
  async importReport(caller: CallerLike, ref: string, reportId: string): Promise<ImportReport> {
    const target = await this.#target('migration.import.report.get', caller, ref)
    return (await importReportView(
      this.#h.store,
      target.targetId,
      reportId,
    )) as unknown as ImportReport
  }

  /** `migration.import.decide`: a person resolves one item, with a note. */
  async decideImportItem(
    caller: CallerLike,
    ref: string,
    reportId: string,
    itemId: number,
    request: { readonly state: Exclude<ImportItemState, 'ambiguous'>; readonly note: string },
  ): Promise<ImportReport> {
    const target = await this.#target('migration.import.decide', caller, ref)
    return this.#h.store.transaction('application.migrations.decide', async (tx) => {
      await this.#h.authorize(tx, 'migration.import.decide', caller, {
        kind: 'target',
        targetId: target.targetId,
      })
      return (await decideImportItem(tx, {
        targetId: target.targetId,
        reportId,
        itemId,
        state: request.state,
        note: request.note,
        identityId: this.#h.identityOf(caller),
      })) as unknown as ImportReport
    })
  }

  /** `migration.baseline.plan`: a resolved import report becomes the target's baseline. */
  async planBaseline(
    caller: CallerLike,
    ref: string,
    request: { readonly importReportId: string; readonly covers?: readonly string[] | undefined },
    idem?: Idempotency,
  ): Promise<PlanView> {
    const target = await this.#target('migration.baseline.plan', caller, ref)
    return this.#h.plan(
      caller,
      'migration.baseline.plan',
      idem,
      async () => ({ kind: 'target', targetId: target.targetId }),
      (tx, actor) =>
        planBaseline(
          tx,
          this.#context(),
          actor,
          target.targetId,
          request.importReportId,
          request.covers ?? [],
        ),
    )
  }

  /**
   * `ledger.reconcile.plan` (TC-007, E25): after a restore or a hand change, a person adopts the
   * target's ledger as the truth; `plan.apply` moves the mirror rows that differ to the history.
   */
  async planLedgerReconcile(
    caller: CallerLike,
    ref: string,
    request: LedgerReconcileRequest,
    idem?: Idempotency,
  ): Promise<PlanView> {
    const target = await this.#target('ledger.reconcile.plan', caller, ref)
    return this.#h.plan(
      caller,
      'ledger.reconcile.plan',
      idem,
      async () => ({ kind: 'target', targetId: target.targetId }),
      (tx, actor) => planLedgerReconcile(tx, this.#context(), actor, target.targetId, request),
    )
  }

  /** `migration.status.get`: the target's migrations, live. */
  async status(caller: CallerLike, ref: string): Promise<MigrationStatus> {
    const { observation } = this.#services()
    const target = await this.#target('migration.status.get', caller, ref)
    return (await migrationStatus(
      {
        store: this.#h.store,
        connector: observation.connector,
        installationId: observation.installationId,
      },
      target,
    )) as unknown as MigrationStatus
  }

  /** `migration.get`: one migration's history on the target, live. */
  async detail(caller: CallerLike, ref: string, migrationId: string): Promise<MigrationDetail> {
    const { observation } = this.#services()
    const target = await this.#target('migration.get', caller, ref)
    const detail = (await migrationDetail(
      {
        store: this.#h.store,
        connector: observation.connector,
        installationId: observation.installationId,
      },
      target,
      migrationId,
    )) as unknown as MigrationDetail
    // D-MIG-5: a failing check's detail is a value read from the target; on production it
    // follows the data-read policy.
    if (
      target.tier === 'nonprod' ||
      !hasCheckDetail(detail.verifications) ||
      (await this.#rowsReadable(caller, target))
    ) {
      return detail
    }
    return { ...detail, verifications: withholdCheckDetails(detail.verifications) }
  }

  /**
   * `migration.stream.get` (Wave 8): the promotion stream of a project from
   * the Control Store mirrors (never a live read of a target). The engine
   * decides on the project first; each target is then shown only when the
   * engine would let the caller read its migrations, and one it refuses is
   * left out with no count (a count would say what the caller may not see).
   */
  async stream(caller: CallerLike, projectId: string): Promise<MigrationStream> {
    await this.#project('migration.stream.get', caller, projectId)
    return this.#h.store.transaction(
      'application.migrations.stream',
      (tx) =>
        projectStream(tx, projectId, (targetId) =>
          this.#h.allowed(tx, 'migration.stream.get', caller, { kind: 'target', targetId }),
        ),
      { readOnly: true, isolation: 'repeatable read' },
    )
  }

  /**
   * `migration.bundle.discard` (maturation F-10): a pending bundle that was applied nowhere and
   * will never be applied leaves the pending list, by an append-only record written with its
   * audit event. `migrations.plan` on the project itself: its refusal reasons (applied,
   * partially applied, in use) speak of every target of the project, so a person bound to one
   * target only gets the project's refusal (NOT_FOUND where the project is concealed).
   */
  async discard(
    caller: CallerLike,
    projectId: string,
    migrationId: string,
    request: BundleDiscardRequest,
  ): Promise<BundleDiscardResult> {
    await this.#project('migration.bundle.discard', caller, projectId)
    return this.#h.store.transaction('application.migrations.discard', async (tx) => {
      const result = await discardBundle(tx, {
        projectId,
        migrationId,
        identityId: this.#h.identityOf(caller),
        reason: request.reason ?? null,
      })
      if (result.status === 'discarded') {
        await appendAuditEvent(
          tx,
          {
            action: 'migration.bundle.discarded',
            phase: 'completed',
            ...this.#h.auditParties(caller),
            refs: { migrationIds: [migrationId as never] },
            // The reason is a person's text: its length is audited, not the text.
            changes: {
              projectId,
              revision: result.revision,
              reasonChars: request.reason?.length ?? 0,
            },
            result: { status: 'succeeded' },
          },
          { clock: this.#h.clock },
        )
      }
      return result as unknown as BundleDiscardResult
    })
  }

  /**
   * `migration.number.reserve`: the next number of a project's migrations with the migration id
   * its bundle must have, given out once. The same migration id gets the same number again, so a
   * retry after a lost answer changes nothing and writes no event.
   */
  async reserveNumber(
    caller: CallerLike,
    projectId: string,
    request: MigrationNumberReserveRequest,
  ): Promise<MigrationNumberReserveResult> {
    await this.#project('migration.number.reserve', caller, projectId)
    return this.#h.store.transaction('application.migrations.reserve_number', async (tx) => {
      const result = await reserveNumber(tx, {
        projectId,
        name: request.name,
        migrationId: request.migrationId,
        newMigrationId: () => newUlid(this.#h.clock.nowMs()),
        after: request.after,
        note: request.note ?? null,
        identityId: this.#h.identityOf(caller),
      })
      if (result.status === 'reserved') {
        await this.#numberEvent(tx, caller, projectId, 'reserved', result.reservation)
      }
      const { migrationId, name } = result.reservation
      return {
        ...result,
        directory: `${migrationId}_${name}`,
      } as unknown as MigrationNumberReserveResult
    })
  }

  /** `migration.number.reserve`, the other way: a number nobody needs is given back for good. */
  async releaseNumber(
    caller: CallerLike,
    projectId: string,
    number: number,
  ): Promise<MigrationNumberReleaseResult> {
    await this.#project('migration.number.reserve', caller, projectId)
    return this.#h.store.transaction('application.migrations.release_number', async (tx) => {
      const identityId = this.#h.identityOf(caller)
      const result = await releaseNumber(tx, { projectId, number, identityId })
      if (result.status === 'released') {
        await this.#numberEvent(tx, caller, projectId, 'released', result.reservation)
      }
      return result as unknown as MigrationNumberReleaseResult
    })
  }

  async #numberEvent(
    tx: Tx,
    caller: CallerLike,
    projectId: string,
    what: 'reserved' | 'released',
    reservation: { readonly number: number; readonly migrationId: string },
  ): Promise<void> {
    await appendAuditEvent(
      tx,
      {
        action: `migration.number.${what}`,
        phase: 'completed',
        ...this.#h.auditParties(caller),
        refs: { migrationIds: [reservation.migrationId as never] },
        changes: { projectId, number: reservation.number },
        result: { status: 'succeeded' },
      },
      { clock: this.#h.clock },
    )
  }

  /** The migration numbers of a project, highest first; `open` for those without a bundle. */
  async numbers(
    caller: CallerLike,
    projectId: string,
    request: {
      readonly limit?: number | undefined
      readonly cursor?: string | undefined
      readonly open?: boolean
    },
  ): Promise<{ items: MigrationNumberReservation[]; nextCursor: string | null }> {
    await this.#project('migration.bundle.get', caller, projectId)
    if (request.cursor !== undefined && !/^[1-9][0-9]{0,6}$/.test(request.cursor)) {
      throw new RegistryError('VALIDATION_FAILED', {
        errors: [
          { path: '/cursor', code: 'invalid', message: 'Unknown cursor: list again without one.' },
        ],
      })
    }
    const { items, more } = await migrationNumbers(this.#h.store, projectId, {
      limit: Math.min(Math.max(request.limit ?? 50, 1), 200),
      ...(request.cursor === undefined ? {} : { before: Number(request.cursor) }),
      open: request.open === true,
    })
    const last = items.at(-1)
    return {
      items: items as unknown as MigrationNumberReservation[],
      nextCursor: more && last !== undefined ? String(last.number) : null,
    }
  }

  async bundle(caller: CallerLike, projectId: string, migrationId: string): Promise<BundleView> {
    await this.#projectRead('migration.bundle.get', caller, projectId)
    return (await bundleView(this.#h.store, projectId, migrationId)) as unknown as BundleView
  }

  async bundleFile(
    caller: CallerLike,
    projectId: string,
    migrationId: string,
    revision: number,
    file: 'migration.yaml' | 'up.sql' | 'verify.sql' | 'down.sql',
  ): Promise<BundleFile> {
    await this.#projectRead('migration.bundle.get', caller, projectId)
    return (await bundleFile(
      this.#h.store,
      projectId,
      migrationId,
      revision,
      file,
    )) as unknown as BundleFile
  }
}

/** The bytes a stored revision holds (its four files). */
function revisionBytes(r: { readonly files: Readonly<Record<string, Uint8Array | null>> }): number {
  return Object.values(r.files).reduce((n, f) => n + (f?.byteLength ?? 0), 0)
}
