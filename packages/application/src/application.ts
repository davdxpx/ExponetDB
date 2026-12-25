import { appendAuditEvent } from '@exponetdb/audit'
import {
  type AccessPolicyContext,
  type Admission,
  type AuditRequest,
  type AuthDeps,
  AuthError,
  type Authorization,
  type Authorizer,
  accessReview,
  applyAccessPlan,
  approvalQueue,
  approve,
  approveBatch,
  auditRequest,
  cancelStepUp,
  changeResponsible,
  confirmStepUp,
  coolingOperationOfPlan,
  createStepUp,
  createWindow,
  deliveryStatus,
  disableIdentity,
  dispatchNotifications,
  enrollment,
  evaluateAccessPolicy,
  finishPasskeyLogin,
  finishPasskeyReauth,
  freshProof,
  getIdentity,
  holds,
  inviteIdentity,
  isPartialRolePlan,
  isStepUpAction,
  listIdentities,
  listRoles,
  listWindows,
  loadGrants,
  loadSession,
  logout,
  lookUpPerson,
  managesPartly,
  matchingReceipt,
  matchingWindow,
  mayApprove,
  me,
  NOT_WINDOWABLE,
  type Outcome,
  oauth,
  oneStepSelfApproval,
  ownApprovalAllowed,
  ownCliGrant,
  type Page,
  type PageRequest,
  type PlanActor,
  type PlanSetEntry,
  type Principal,
  pageRoleBindings,
  pageScopeRoles,
  passwordLogin,
  planIdentityChange,
  planPolicySettingsUpdate,
  planRoleBindingCreate,
  planRoleBindingDelete,
  planSetDigest,
  planSetImpact,
  policySettingsView,
  type RequestMeta,
  readPage,
  readResponsibilities,
  readStepUp,
  recoveryCodeLogin,
  redeemReceipt,
  refusal,
  reissueInvitation,
  reject,
  releaseAfterCooling,
  revokeWindow,
  roleView,
  type ScopeRole,
  type SessionContext,
  type StepUpAction,
  type StepUpBinding,
  type StepUpReader,
  type SubjectRef,
  scopeChain,
  scopeOfBinding,
  selfService,
  startPasskeyLogin,
  startPasskeyReauth,
  totpLogin,
  totpReauth,
  touchSession,
  unrestricted,
  useWindow,
  type WindowClient,
  type WindowProof,
  windowCovering,
  withPolicy,
} from '@exponetdb/auth'
import { EXECUTION_DISABLED, type ExecutionSettings } from '@exponetdb/backups'
import {
  type AccessReview,
  type ActionId,
  type ApiKeyView,
  type ApplyPlanRequest,
  type ApprovalBatchRequest,
  type ApprovalBatchResult,
  type ApprovalQueueItem,
  type ApprovalView,
  AuditAccessDetailSchema,
  type AuditChain,
  AuditEventSchema,
  type AuthenticationCredential,
  type AuthorizationServerMetadata,
  type AuthorizationWindowRequest,
  type AuthorizationWindowView,
  actionDefinition,
  type BindingScope,
  type BuiltInRoleId,
  type CallerCredential,
  type ClientRegistrationResponse,
  type ConsentView,
  type CreationOptions,
  type DeviceAuthorizationResponse,
  type DisableIdentityRequest,
  type EnrollmentComplete,
  type EnrollmentState,
  type FactorView,
  type Fleet,
  type GrantView,
  type IdentityView,
  type Installation,
  type InstallationHealth,
  type InvitationResponse,
  isActionId,
  isHighRiskAction,
  type Me,
  MIN_CLI_VERSION,
  type OAuthClientView,
  type OAuthResource,
  OperationSchema,
  type PlanExplanation,
  type PlanSetImpact,
  type PlanView,
  type PolicySettingsView,
  type ProtectedResourceMetadata,
  type PublicJwk,
  REVIEW_SOURCE_MAX_CHARS,
  type ReauthResult,
  type RecoveryCodesView,
  type RegistrationCredential,
  type RequestOptions,
  type Responsibilities,
  type RoleBindingView,
  readPermissionOfKind,
  type Scope,
  type SecondFactorStep,
  type ServiceAccountView,
  type SessionView,
  type SignedIn,
  type SqlClassification,
  type SqlClassificationRequest,
  type StepUpView,
  type StepUpWithPlans,
  TargetPathSchema,
  type TargetRestriction,
  type Tier,
  type TokenResponse,
  type TotpSetup,
} from '@exponetdb/contracts'
import type { Queryable, Row, Tx } from '@exponetdb/control-store'
import {
  type ApiKeyId,
  type AuthFactorId,
  type GrantId,
  type IdentityId,
  isId,
  isJsonObject,
  type JsonObject,
  type JsonValue,
  newId,
  type OAuthClientId,
  type OperationId,
  type RequestId,
  type RoleBindingId,
  type SessionId,
  toJsonValue,
} from '@exponetdb/kernel'
import {
  PURGE_AGE_DAYS,
  purgeableRevisions,
  REVISION_PURGE_KIND,
  type ReviewFile,
  reviewFiles,
} from '@exponetdb/migrations-engine'
import {
  APPROVAL_WINDOW_SECONDS,
  type AssertedOutcome,
  approvalWindowStart,
  beginIdempotent,
  completeIdempotent,
  createPlan,
  FORCE_RELEASE_KIND,
  heldLocks,
  type KindRegistry,
  OperationError,
  type PlanRecord,
  type PlanState,
  type PlanSubject,
  readOperation,
  readPlan,
  readPolicySettings,
  releaseIdempotent,
  requestVerificationRetry,
  type StoredActionClass,
  sameCaller,
  transitionOperation,
  withdrawPlan,
} from '@exponetdb/operations'
import {
  authorizationWindowLimits,
  PolicyEngine,
  principalFacts,
  resolveParams,
} from '@exponetdb/policy'
import {
  applyRegistryPlan,
  breakGlassGrantEnded,
  findTarget,
  getProject,
  holdRows,
  lockBreakGlassGrants,
  planBreakGlass,
  type RegistryAcceptContext,
  type RegistryActor,
  RegistryError,
  operationActor as registryOperationActor,
  type TargetRecord,
  targetIdsOf,
} from '@exponetdb/registry'
import { AuditChainReader } from './audit-chain.ts'
import { type AuditExportQuery, auditExportNdjson, readAuditExport } from './audit-export.ts'
import { AUDIT_TARGET } from './audit-target.ts'
import { BackupUseCases } from './backups.ts'
import { activationDigest, activationSummary, BreakGlassUseCases } from './breakglass.ts'
import { confirmationOf, productionWrite } from './confirmation.ts'
import { explainedDenial } from './denials.ts'
import { type InstallationHealthSources, readInstallationHealth } from './installation-health.ts'
import { MigrationUseCases } from './migrations.ts'
import { NodeUseCases } from './nodes.ts'
import { PerformanceUseCases } from './performance.ts'
import { planSummary } from './plan-summary.ts'
import { ProfileUseCases, profileView, readProfiles } from './profiles.ts'
import { QueryUseCases, type ReadParties } from './queries.ts'
import { RawStatementUseCases } from './raw-statements.ts'
import {
  type OpenOperation,
  type RegistryHost,
  type RegistryServices,
  RegistryUseCases,
  registryActor,
  type TargetVisibilityRestriction,
} from './registry.ts'
import { SavedQueryUseCases } from './saved-queries.ts'
import { classifySubmittedSql } from './sql-classification.ts'
import {
  breakGlassOfPlan,
  explainPlan,
  hasCheckDetail,
  type OperationRead,
  type OperationView,
  operationRead,
  operationsOfPlans,
  operationView,
  type PlanRead,
  planRead,
  planView,
  requirementsOf,
  verificationRetryable,
  withholdCheckDetails,
} from './views.ts'

/**
 * The use cases of Wave 3A. Every interface (the `/auth` ceremonies and the
 * `/api/v1` resources of the Web App today; CLI, MCP and SDK later) calls
 * these and nothing else (C-9). Each one asks the central authorization
 * engine first (no handler decides access), then runs the auth or
 * operations service, and dispatches notifications only after the
 * transaction committed.
 *
 * Refusals are `AuthError` or `OperationError` with a catalog code, or an
 * `Outcome` refusal for ceremonies (whose failure accounting must commit).
 */
export interface ApplicationDeps {
  readonly auth: AuthDeps
  readonly authorizer: Authorizer
  readonly policy: AccessPolicyContext
  /** The access kinds bound to serve's login, for acceptance checks only; the worker executes. */
  readonly kinds: KindRegistry
  /** Rules shown in the policy settings view. */
  readonly ruleIds: readonly string[]
  /**
   * Wave 4: the registry, schema, health and drift services as `serve`, and
   * the acceptance context of registry plans (their kinds bound to serve's
   * login, for acceptance checks only; the worker executes).
   */
  readonly registry?: RegistryServices & { readonly accept: RegistryAcceptContext }
  /**
   * Wave 8: what `GET /installation/health` needs from the serving process
   * (its readiness report and the keyring it loaded). Without it the read
   * answers `CONTROL_PLANE_DEGRADED`: nothing is invented.
   */
  readonly health?: InstallationHealthSources
  /**
   * Wave 9 Part B: whether backup and restore runs may execute
   * (`EXPONETDB_BACKUP_EXECUTION`, `EXPONETDB_RESTORE_EXECUTION`); read at
   * each plan. Absent: both disabled.
   */
  readonly backupExecution?: () => ExecutionSettings
  /**
   * OD-70 (b): the Control Store's volume size (`EXPONETDB_CONTROL_STORE_VOLUME_BYTES`). Ingest
   * is refused at 90 %; installation health warns at 80 %. Absent: neither, and health says so.
   */
  readonly controlStoreVolumeBytes?: number
  /** The running release (`GET /installation`). */
  readonly installation: {
    readonly version: string
    readonly features: readonly string[]
    /** This installation's id (public metadata, Wave 6). */
    readonly installationId?: string
    /** How new OAuth clients are admitted (OD-5; Wave 8, shown on the OAuth clients page). */
    readonly oauthClientRegistration?: 'open' | 'review'
  }
  /**
   * Authorization server extensions: the hardened network for client
   * metadata documents (CIMD), client assertions and further grants.
   */
  readonly oauth?: {
    readonly network?: oauth.FetchNetwork
    readonly fetch?: { readonly timeoutMs?: number; readonly maxBytes?: number }
    readonly assertions?: oauth.ClientAssertionVerifier
    readonly grants?: oauth.ExtraGrants
  }
  /** Reports a failed background write (a denial's audit event); never changes a decision. */
  readonly onBackgroundError?: (event: string, error: unknown) => void
}

/**
 * Denials of high-risk actions that are security signals (audit.md §2):
 * missing permission, scope, client kind, resource or restriction, a
 * human-only action by an agent, policy. A missing re-authentication, an
 * unknown subject or an unauthenticated request is an ordinary refusal.
 */
const AUDITED_DENIALS: ReadonlySet<string> = new Set([
  'client_kind',
  'resource',
  'delegated_scope',
  'restriction',
  'human_only',
  'recovery_session',
  'no_permission',
  'not_self',
  'scope',
  'scope_client',
  'tier_unknown',
  'policy',
])

/**
 * The bundle files a migration plan runs, as stored: `up.sql` and
 * `verify.sql` for an apply or a resume, `down.sql` for a rollback, and
 * `verify.sql` for a verification run again (it reads the target, so the
 * person sees what it asks). At most 64 files.
 */
const REVIEW_FILES: Readonly<Record<string, readonly ReviewFile[]>> = {
  'migration.apply': ['up.sql', 'verify.sql'],
  'migration.resume': ['up.sql', 'verify.sql'],
  'migration.rollback': ['down.sql'],
  'migration.verify': ['verify.sql'],
}

async function reviewSources(
  q: Queryable,
  plan: PlanRecord,
): Promise<NonNullable<ApprovalQueueItem['review']>['sources']> {
  const files = REVIEW_FILES[plan.kind]
  if (files === undefined) return []
  const content = plan.body['content']
  if (typeof content !== 'object' || content === null || Array.isArray(content)) return []
  const c = content as Record<string, unknown>
  const projectId = c['projectId']
  if (typeof projectId !== 'string') return []
  // A verification run names one migration; the other kinds list theirs.
  const listed = plan.kind === 'migration.verify' ? [c] : c['migrations']
  if (!Array.isArray(listed)) return []
  const items: { migrationId: string; revision: number }[] = []
  for (const item of listed.slice(0, 64)) {
    const migrationId = (item as Record<string, unknown> | null)?.['migrationId']
    const revision = (item as Record<string, unknown> | null)?.['revision']
    if (typeof migrationId !== 'string' || typeof revision !== 'number') continue
    items.push({ migrationId, revision })
  }
  const read = await reviewFiles(q, projectId, items, files)
  return read.slice(0, 64).map((f) => {
    const truncated = f.text.length > REVIEW_SOURCE_MAX_CHARS
    return {
      migrationId: f.migrationId as never,
      revision: f.revision,
      file: f.file,
      text: truncated ? f.text.slice(0, REVIEW_SOURCE_MAX_CHARS) : f.text,
      bytes: f.bytes,
      truncated,
    }
  })
}

/** The audit event of a denied high-risk action (an audit event name, not a contract action). */
const DENIAL_EVENT = 'authz.denied'

/** The audit's actor and client of a denied caller (no argument values). */
function denialParties(caller: Caller) {
  if (caller.kind === 'session') {
    return {
      actor: {
        kind: 'human' as const,
        identityId: caller.session.identityId,
        label: caller.session.label as never,
      },
      client: { clientId: null, kind: 'web' as const, sessionId: caller.session.sessionId },
    }
  }
  const { principal } = caller
  const credential = principal.delegation.credential
  return {
    actor: {
      kind: principal.identityKind,
      identityId: principal.identityId,
      label: principal.label as never,
    },
    client: {
      clientId: credential.type === 'access_token' ? credential.clientId : null,
      kind: principal.client,
      grantId: credential.type === 'access_token' ? credential.grantId : null,
    },
  }
}

/** Who reads rows, for the data-read audit and the lane's owner (Wave 7). */
function readParties(caller: Caller): ReadParties {
  const { actor, client } = denialParties(caller)
  const tool = caller.kind === 'bearer' ? caller.tool : undefined
  return {
    actor: { kind: actor.kind, identityId: actor.identityId, label: actor.label },
    client: {
      clientId: client.clientId,
      kind: client.kind,
      grantId: 'grantId' in client ? client.grantId : null,
      ...('sessionId' in client ? { sessionId: client.sessionId } : {}),
    },
    ...(tool === undefined ? {} : { tool }),
  }
}

/** Where a denied request pointed, for the audit's subject. */
function denialSubject(subject: SubjectRef) {
  const s: Record<string, string | undefined> =
    subject.kind === 'plan'
      ? {
          targetId: subject.subject.targetId,
          targetPath: subject.subject.targetPath,
          tier: subject.subject.tier,
          clusterId: subject.subject.clusterId,
          nodeId: subject.subject.nodeId,
          serverId: subject.subject.serverId,
        }
      : subject.kind === 'target'
        ? { targetId: subject.targetId }
        : subject.kind === 'cluster'
          ? { clusterId: subject.clusterId }
          : subject.kind === 'server'
            ? { serverId: subject.serverId }
            : {}
  return Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined))
}

/**
 * Who calls a use case: a Web App session, or a bearer credential (an
 * OAuth access token or an API key) at the resource it arrived at. Both go
 * to the same engine; a bearer caller never has a session and never a fresh
 * re-authentication.
 */
export type Caller =
  | {
      readonly kind: 'session'
      readonly session: SessionContext
      /** The request the call came through: recorded in a denial's audit, never decided on. */
      readonly requestId?: RequestId
      /** Maturation D-8: a window the apply use case matched to this one request. */
      readonly window?: WindowProof
    }
  | {
      readonly kind: 'bearer'
      readonly principal: oauth.DelegatedPrincipal
      readonly resource: OAuthResource
      /** The step-up receipt the request names (`ExponetDB-Step-Up`, ADR-0026); redeemed only by its bound use case. */
      readonly stepUpId?: string
      /** The MCP tool the request came through: recorded in a denial's audit, never decided on. */
      readonly tool?: string
      /** The request the call came through: recorded in a denial's audit, never decided on. */
      readonly requestId?: RequestId
    }

export function sessionCaller(session: SessionContext, requestId?: RequestId): Caller {
  return requestId === undefined
    ? { kind: 'session', session }
    : { kind: 'session', session, requestId }
}

const INSTALLATION: SubjectRef = { kind: 'installation' }

function principalOf(caller: Caller | undefined): Principal {
  if (caller === undefined) {
    return { kind: 'anonymous', client: 'web' }
  }
  return caller.kind === 'session'
    ? {
        kind: 'human',
        identityId: caller.session.identityId,
        client: 'web',
        session: caller.session,
        ...(caller.window === undefined ? {} : { window: caller.window }),
      }
    : caller.principal
}

function identityOf(caller: Caller): IdentityId {
  return caller.kind === 'session' ? caller.session.identityId : caller.principal.identityId
}

function selfRef(caller: Caller): SubjectRef {
  return { kind: 'self', identityId: identityOf(caller) }
}

/**
 * The session behind an authorized action that only a Web App session may
 * reach (own credentials, approvals, inline changes with re-authentication).
 * The engine already refused anything else; this only narrows the type.
 */
function sessionOf(caller: Caller): SessionContext {
  if (caller.kind !== 'session') {
    throw new AuthError('PERMISSION_DENIED')
  }
  return caller.session
}

/** The planner of an access change: a session, or a person through the first-party CLI. */
function planActor(caller: Caller): PlanActor {
  if (caller.kind === 'session') {
    return caller.session
  }
  const { principal } = caller
  const credential = principal.delegation.credential
  if (
    principal.identityKind !== 'human' ||
    principal.client !== 'cli' ||
    credential.type !== 'access_token'
  ) {
    throw new AuthError('PERMISSION_DENIED')
  }
  return {
    identityId: principal.identityId,
    label: principal.label,
    // Only a step-up receipt redeemed for this request proves presence (ADR-0026).
    reauthAt: principal.stepUp?.reauthAt ?? null,
    client: 'cli',
    clientId: credential.clientId,
  }
}

/**
 * The actor of an action that is not human-only (`node.inspect`, `node.plan`
 * and the plans they make, Wave 5 correction F9): the caller exactly as the
 * central engine authorized it, with its identity kind, client and client id,
 * for policy, the stored plan, acceptance and audit. Never a substitute for
 * the engine's decision, which comes first.
 */
function operationCaller(caller: Caller): RegistryActor {
  if (caller.kind === 'session') {
    return registryActor(caller.session)
  }
  const { principal } = caller
  const credential = principal.delegation.credential
  if (principal.client === 'web') {
    // A bearer credential never speaks for a Web App session.
    throw new AuthError('PERMISSION_DENIED')
  }
  return {
    kind: principal.identityKind,
    identityId: principal.identityId,
    label: principal.label,
    reauthAt: principal.stepUp?.reauthAt ?? null,
    client: principal.client,
    clientId: credential.type === 'access_token' ? credential.clientId : null,
    grantId: credential.type === 'access_token' ? credential.grantId : null,
  }
}

/**
 * The planning actor for an action: human-only actions keep `planActor` (a
 * Web App session or a person through the first-party CLI); the others carry
 * the authorized caller as it is (F9). A `critical` plan is human-only
 * whatever its kind says (G6 finding A2): pass the class the plan stored.
 */
function actorFor(caller: Caller, action: string, planClass?: StoredActionClass): RegistryActor {
  return isActionId(action) && !actionDefinition(action).humanOnly && planClass !== 'critical'
    ? operationCaller(caller)
    : registryActor(planActor(caller))
}

/** Who decides a client-registry change, for the audit. */
function deciderOf(caller: Caller): oauth.Decider {
  return caller.kind === 'session'
    ? oauth.sessionDecider(caller.session)
    : oauth.delegatedDecider(caller.principal)
}

/** The Web App session or a person's delegated OAuth grant behind a caller (REV-BG N-2). */
function credentialOf(caller: Caller): { session: string | null; grant: string | null } {
  if (caller.kind === 'session') {
    return { session: caller.session.sessionId, grant: null }
  }
  const p = caller.principal
  const credential = p.delegation.credential
  return p.identityKind === 'human' &&
    credential.type === 'access_token' &&
    credential.grantKind === 'delegated'
    ? { session: null, grant: credential.grantId }
    : { session: null, grant: null }
}

/** The activation a Web App re-authentication confirms (`breakGlassActivation`). */
export interface ActivationBinding {
  readonly targets: readonly string[]
  readonly request: Parameters<typeof activationDigest>[1]
}

/**
 * Whether the break-glass grant a plan was made under has been revoked or has expired at the
 * database clock (UXT-4 N3); undefined for a plan under no grant or under a grant that holds. A
 * used-up grant still holds: the plan waiting for its approval counted its use at acceptance.
 */
async function grantEndedFor(
  tx: Tx,
  plan: PlanRecord,
  approverId: string,
): Promise<{ grantId: string; state: 'revoked' | 'expired' } | undefined> {
  const breakGlass = planBreakGlass(plan)
  if (breakGlass === undefined) return undefined
  // The approver's identity row before the grant row (REV-BG R9-1): the approval row written
  // below references it, and a binding-expiry sweep or a sign-out holds an identity for update
  // before it revokes that person's grants.
  await holdRows(tx, { identities: [approverId] })
  // The grant row for share first (REV-BG R7-1): a revocation in flight is waited for and then
  // seen, and one that comes later waits for this approval and then cancels its operation. The
  // read below is a new statement, so it sees what committed while this one waited.
  await lockBreakGlassGrants(tx, [breakGlass.grantId], 'share')
  const ended = await breakGlassGrantEnded(tx, breakGlass.grantId)
  return ended === undefined ? undefined : { grantId: breakGlass.grantId, state: ended.state }
}

function idempotencyPrincipal(caller: Caller): string {
  return `idn:${identityOf(caller)}`
}

function json(value: unknown): JsonValue {
  const checked = toJsonValue(value)
  if (!checked.ok) {
    throw new AuthError('INTERNAL')
  }
  return checked.value
}

/** Well below what the key's row takes (65,536 bytes of jsonb text, which writes more spaces). */
const REMEMBERED_BYTES = 32_768

/**
 * What an idempotency key keeps of a plan. Only the id is read, the answer is built from the plan; a
 * plan can be megabytes. A small one is kept whole all the same, because the build before this one
 * answers a repeat with what is stored: after a rollback only repeats of large plans fail there.
 */
export function rememberedPlan(view: PlanView): JsonValue {
  const whole = json(view)
  return Buffer.byteLength(JSON.stringify(whole)) <= REMEMBERED_BYTES ? whole : { id: view.id }
}

/** Whose step-ups a caller sees: the person's own, and through the CLI only those its grant asked for. */
function stepUpReader(caller: Caller): StepUpReader {
  const identityId = identityOf(caller)
  return caller.kind === 'bearer'
    ? { identityId, grantId: ownCliGrant(caller.principal)?.grantId ?? null }
    : { identityId }
}

export class Application {
  readonly #d: ApplicationDeps
  /** The Wave 4 use cases (registry, targets, schema, health, drift); same engine, same rules. */
  readonly registry: RegistryUseCases
  /** The Wave 5 node use cases (enrollment, revocation, decommissioning, reads). */
  readonly nodes: NodeUseCases
  /** Wave 9 Part B: backup repositories, policies, the catalog mirror, runs, restores and drills. */
  readonly backups: BackupUseCases
  /** The Wave 6 migration use cases (bundles, lint, plans, live reads). */
  readonly migrations: MigrationUseCases
  readonly breakGlass: BreakGlassUseCases
  /** The Wave 7 data reads (`sql_query`, `sql_explain`, `sql_cancel`; ADR-0028). */
  readonly queries: QueryUseCases
  /** The Wave 8 saved queries (order §9): owner-only changes, visibility decided on the scope. */
  readonly savedQueries: SavedQueryUseCases
  /** The raw statement view (Wave 8, owner decision S2): live, secrets removed, audited. */
  readonly rawStatements: RawStatementUseCases
  /** Wave 9 Part B: statement and table statistics, advisors, finding summary, cancel and terminate. */
  readonly performance: PerformanceUseCases
  /** The own profile, a display name and a picture (Wave 8, owner decision S10). */
  readonly profiles: ProfileUseCases
  /** The audit chain read with its bounded verification (Wave 8). */
  readonly #chain: AuditChainReader

  constructor(deps: ApplicationDeps) {
    this.#d = deps
    this.#chain = new AuditChainReader(deps.auth.store, deps.policy.clock)
    const host: RegistryHost = {
      store: deps.auth.store,
      keyring: deps.auth.keyring,
      clock: deps.policy.clock,
      services: deps.registry,
      authorize: (q, action, caller, subject) =>
        this.#authorize(q, action, caller as Caller, subject),
      admit: (q, action, caller) => this.#admit(q, action, caller as Caller),
      allowed: async (q, action, caller, subject) =>
        (
          await this.#d.authorizer.authorize(
            q,
            {
              action,
              principal: principalOf(caller as Caller),
              ...((caller as Caller).kind === 'bearer'
                ? { resource: (caller as Extract<Caller, { kind: 'bearer' }>).resource }
                : {}),
            },
            subject,
          )
        ).allowed,
      plan: (caller, action, idempotency, subject, create) =>
        this.#plan(
          caller as Caller,
          action,
          idempotency,
          (c) => actorFor(c, action),
          create,
          subject,
        ),
      inline: (caller, action, idempotency, subject, create) =>
        this.#inline(caller as Caller, action, idempotency, subject, create),
      identityOf: (caller) => identityOf(caller as Caller),
      auditParties: (caller) => {
        const c = caller as Caller
        return {
          ...denialParties(c),
          ...(c.requestId === undefined ? {} : { request: { requestId: c.requestId } }),
        }
      },
      planActor: (caller) => planActor(caller as Caller),
      restrictions: (caller) => restrictionsOf(caller as Caller),
      withStepUp: (tx, caller, bound) => this.#withStepUp(tx, caller as Caller, bound),
    }
    this.registry = new RegistryUseCases(host)
    this.nodes = new NodeUseCases(host)
    this.backups = new BackupUseCases(host, {
      execution: deps.backupExecution ?? (() => EXECUTION_DISABLED),
    })
    this.migrations = new MigrationUseCases(host, {
      volumeBytes: deps.controlStoreVolumeBytes,
      // D-MIG-5: decided like a data read (this.queries is built right after).
      rowsReadable: (caller, target) => this.queries.rowsReadable(caller as Caller, target),
    })
    this.queries = new QueryUseCases({
      store: deps.auth.store,
      clock: deps.policy.clock,
      policy: () => deps.registry?.plans.policy,
      authorize: host.authorize,
      admit: host.admit,
      parties: (caller) => readParties(caller as Caller),
      allowed: host.allowed,
      denied: (action, caller, subject, error) => {
        if (isActionId(action) && isHighRiskAction(action)) {
          this.#auditDenial(action, caller as Caller, subject, 'policy', error)
        }
      },
    })
    this.savedQueries = new SavedQueryUseCases({
      store: deps.auth.store,
      clock: deps.policy.clock,
      authorize: host.authorize,
      admit: host.admit,
      allowed: host.allowed,
      parties: (caller) => readParties(caller as Caller),
    })
    this.profiles = new ProfileUseCases({
      store: deps.auth.store,
      clock: deps.policy.clock,
      authorize: host.authorize,
      allowed: host.allowed,
      parties: (caller) => readParties(caller as Caller),
    })
    this.rawStatements = new RawStatementUseCases({
      store: deps.auth.store,
      clock: deps.policy.clock,
      observation: () => deps.registry?.observation,
      authorize: host.authorize,
      admit: host.admit,
      parties: (caller) => readParties(caller as Caller),
    })
    this.performance = new PerformanceUseCases({
      ...host,
      parties: (caller) => readParties(caller as Caller),
    })
    this.breakGlass = new BreakGlassUseCases(host, {
      notifier: {
        channel: deps.auth.channel,
        dispatch: (pending) => dispatchNotifications(deps.auth.store, deps.auth.channel, pending),
      },
      principal: (caller) => idempotencyPrincipal(caller as Caller),
      credential: (caller) => credentialOf(caller as Caller),
      publicOrigin: deps.auth.config.publicOrigin,
    })
  }

  get publicOrigin(): string {
    return this.#d.auth.config.publicOrigin
  }

  // ----- authentication of a request -----

  /** The live session of a request, or undefined. Touches `last_seen_at` at most once a minute. */
  async authenticate(cookie: string | undefined, userAgent: string | undefined) {
    const session = await loadSession(this.#d.auth.store, cookie, { userAgent })
    if (session?.touchDue === true) {
      await touchSession(this.#d.auth.store, session.sessionId)
    }
    return session
  }

  async #authorize(
    q: Parameters<Authorizer['authorize']>[0],
    action: string,
    caller: Caller | undefined,
    subject: SubjectRef,
    planKind?: string,
    planClass?: StoredActionClass,
  ): Promise<Authorization> {
    const result = await this.#d.authorizer.authorize(
      q,
      {
        action,
        principal: principalOf(caller),
        ...(planKind === undefined ? {} : { planKind }),
        ...(planClass === undefined ? {} : { planClass }),
        ...(caller?.kind === 'bearer' ? { resource: caller.resource } : {}),
      },
      subject,
    )
    if (!result.allowed) {
      if (
        caller !== undefined &&
        isActionId(action) &&
        isHighRiskAction(action) &&
        AUDITED_DENIALS.has(result.reason)
      ) {
        this.#auditDenial(action, caller, subject, result.reason, result.error)
      }
      throw explainedDenial(action, result.reason, result.error)
    }
    return result
  }

  /** Background writes still running: denial audits, grant uses (tests and shutdown wait). */
  readonly #background = new Set<Promise<void>>()

  #inBackground(event: string, work: Promise<unknown>): void {
    const write: Promise<void> = work
      .then(
        () => undefined,
        (failure: unknown) => this.#d.onBackgroundError?.(event, failure),
      )
      .finally(() => {
        this.#background.delete(write)
      })
    this.#background.add(write)
  }

  /**
   * A denied high-risk action, recorded as `authz.denied` (audit.md §2,
   * Wave 7 order §18) with the reason, the action, the tool, the client and
   * the grant, never an argument value. It is written in its own
   * transaction once the denying one has ended: the denial rolls the
   * request's transaction back, so the event cannot be part of it, and a
   * write that waited for it inside would deadlock on the audit chain lock.
   * The denial stands either way; a failed write is reported, never turned
   * into anything else.
   */
  #auditDenial(
    action: ActionId,
    caller: Caller,
    subject: SubjectRef,
    reason: string,
    error: { readonly code: string },
  ): void {
    const { actor, client } = denialParties(caller)
    const tool = caller.kind === 'bearer' ? caller.tool : undefined
    this.#inBackground(
      'authz.denial_audit_failed',
      this.#d.auth.store.transaction('application.authz.denied', (tx) =>
        appendAuditEvent(
          tx,
          {
            action: DENIAL_EVENT,
            phase: 'denied',
            actor,
            client,
            subject: denialSubject(subject),
            changes: { action, reason, ...(tool === undefined ? {} : { tool }) },
            result: { status: 'denied', errorCode: error.code },
            // The refusal's own request id: the audit event and the answer name the same call.
            ...(caller.requestId === undefined ? {} : { request: { requestId: caller.requestId } }),
          },
          { clock: this.#d.policy.clock },
        ),
      ),
    )
  }

  /** The minute each grant's use was last written by this process (a bounded throttle). */
  readonly #grantUses = new Map<string, number>()

  /**
   * Notes that a bearer caller's grant was used (Wave 7 order §16, decision
   * 10): the minute and the class only, at most one write a minute per
   * grant (the table's upsert holds that across processes, this throttle
   * spares the round trip). In the background: a failure is reported and
   * never fails the request. An API key has no grant: nothing is noted.
   * The last use is a data basis for the Web App, never a decision input.
   */
  noteGrantUse(caller: Caller, useClass: oauth.GrantUseClass): void {
    if (caller.kind !== 'bearer') return
    const credential = caller.principal.delegation.credential
    if (credential.type !== 'access_token') return
    const nowMs = this.#d.policy.clock.nowMs()
    const minute = Math.floor(nowMs / 60_000)
    if (this.#grantUses.get(credential.grantId) === minute) return
    if (this.#grantUses.size >= 10_000) this.#grantUses.clear()
    this.#grantUses.set(credential.grantId, minute)
    this.#inBackground(
      'oauth.grant_use_failed',
      oauth.recordGrantUse(this.#d.auth.store, credential.grantId, useClass, new Date(nowMs)),
    )
  }

  /** Resolves when every pending background write has ended. */
  async settled(): Promise<void> {
    while (this.#background.size > 0) {
      await Promise.all([...this.#background])
    }
  }

  /**
   * Phase 1 of an action's authorization (client kind, human-only, a grant anywhere), for the
   * interface to ask before it reads a large request body (VC-046). The use case authorizes again
   * against the subject.
   */
  async admitAction(caller: Caller, action: string): Promise<void> {
    await this.#admit(this.#d.auth.store, action, caller)
  }

  /** Phase 1 only, for lists whose items are filtered by the caller's scopes. */
  async #admit(
    q: Parameters<Authorizer['admit']>[0],
    action: string,
    caller: Caller,
  ): Promise<Admission> {
    const result = await this.#d.authorizer.admit(q, {
      action,
      principal: principalOf(caller),
      ...(caller.kind === 'bearer' ? { resource: caller.resource } : {}),
    })
    if (!result.allowed) {
      // Admitted before any subject is resolved: the event names none.
      if (isActionId(action) && isHighRiskAction(action) && AUDITED_DENIALS.has(result.reason)) {
        this.#auditDenial(action, caller, INSTALLATION, result.reason, result.error)
      }
      throw explainedDenial(action, result.reason, result.error)
    }
    return result
  }

  async #ceremony<T>(
    action: string,
    session: SessionContext | undefined,
    run: () => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    try {
      const caller = session === undefined ? undefined : sessionCaller(session)
      await this.#authorize(
        this.#d.auth.store,
        action,
        caller,
        caller === undefined ? INSTALLATION : selfRef(caller),
      )
    } catch (error) {
      if (error instanceof AuthError) {
        return refusal(error)
      }
      throw error
    }
    const outcome = await run()
    await dispatchNotifications(this.#d.auth.store, this.#d.auth.channel, outcome.deliveries)
    return outcome
  }

  // ----- sign-in and enrollment ceremonies (public) -----

  loginPasskeyOptions(meta: RequestMeta): Promise<Outcome<RequestOptions>> {
    return this.#ceremony('auth.login', undefined, () => startPasskeyLogin(this.#d.auth, meta))
  }

  loginPasskey(
    meta: RequestMeta,
    handle: string | undefined,
    credential: AuthenticationCredential,
  ) {
    return this.#ceremony<SignedIn>('auth.login', undefined, () =>
      finishPasskeyLogin(this.#d.auth, meta, handle, credential),
    )
  }

  loginPassword(
    meta: RequestMeta,
    email: string,
    password: string,
  ): Promise<Outcome<SecondFactorStep>> {
    return this.#ceremony('auth.login', undefined, () =>
      passwordLogin(this.#d.auth, meta, email, password),
    )
  }

  loginTotp(
    meta: RequestMeta,
    handle: string | undefined,
    code: string,
  ): Promise<Outcome<SignedIn>> {
    return this.#ceremony('auth.login', undefined, () =>
      totpLogin(this.#d.auth, meta, handle, code),
    )
  }

  loginRecoveryCode(
    meta: RequestMeta,
    handle: string | undefined,
    code: string,
  ): Promise<Outcome<SignedIn>> {
    return this.#ceremony('auth.login', undefined, () =>
      recoveryCodeLogin(this.#d.auth, meta, handle, code),
    )
  }

  enrollmentRedeem(meta: RequestMeta, token: string): Promise<Outcome<EnrollmentState>> {
    return this.#ceremony('auth.enrollment', undefined, () =>
      enrollment.redeem(this.#d.auth, meta, token),
    )
  }

  enrollmentPasskeyOptions(handle: string | undefined): Promise<Outcome<CreationOptions>> {
    return this.#ceremony('auth.enrollment', undefined, () =>
      enrollment.passkeyOptions(this.#d.auth, handle),
    )
  }

  enrollmentPasskey(
    handle: string | undefined,
    credential: RegistrationCredential,
    label: string | undefined,
  ): Promise<Outcome<EnrollmentState>> {
    return this.#ceremony('auth.enrollment', undefined, () =>
      enrollment.passkey(this.#d.auth, handle, credential, label),
    )
  }

  enrollmentPassword(
    handle: string | undefined,
    password: string,
  ): Promise<Outcome<EnrollmentState>> {
    return this.#ceremony('auth.enrollment', undefined, () =>
      enrollment.password(this.#d.auth, handle, password),
    )
  }

  enrollmentTotpOptions(handle: string | undefined): Promise<Outcome<TotpSetup>> {
    return this.#ceremony('auth.enrollment', undefined, () =>
      enrollment.totpOptions(this.#d.auth, handle),
    )
  }

  enrollmentTotp(
    meta: RequestMeta,
    handle: string | undefined,
    code: string,
  ): Promise<Outcome<EnrollmentState>> {
    return this.#ceremony('auth.enrollment', undefined, () =>
      enrollment.totp(this.#d.auth, meta, handle, code),
    )
  }

  enrollmentComplete(
    meta: RequestMeta,
    handle: string | undefined,
  ): Promise<Outcome<EnrollmentComplete>> {
    return this.#ceremony('auth.enrollment', undefined, () =>
      enrollment.complete(this.#d.auth, meta, handle),
    )
  }

  // ----- session-bound ceremonies (self) -----

  logout(
    meta: RequestMeta,
    session: SessionContext,
  ): Promise<Outcome<{ readonly signedOut: true }>> {
    return this.#ceremony('auth.logout', session, () => logout(this.#d.auth, meta, session))
  }

  reauthPasskeyOptions(session: SessionContext): Promise<Outcome<RequestOptions>> {
    return this.#ceremony('auth.reauth', session, () => startPasskeyReauth(this.#d.auth, session))
  }

  reauthPasskey(
    meta: RequestMeta,
    session: SessionContext,
    credential: AuthenticationCredential,
    breakGlassActivation?: ActivationBinding,
  ): Promise<Outcome<ReauthResult>> {
    return this.#boundReauth(session, breakGlassActivation, () =>
      this.#ceremony('auth.reauth', session, () =>
        finishPasskeyReauth(this.#d.auth, meta, session, credential),
      ),
    )
  }

  reauthTotp(
    meta: RequestMeta,
    session: SessionContext,
    code: string,
    breakGlassActivation?: ActivationBinding,
  ): Promise<Outcome<ReauthResult>> {
    return this.#boundReauth(session, breakGlassActivation, () =>
      this.#ceremony('auth.reauth', session, () => totpReauth(this.#d.auth, meta, session, code)),
    )
  }

  /**
   * The targets of an activation somebody is about to confirm: everything
   * `breakglass.activate` asks for except the proof itself, which this
   * confirmation is to bring. A target outside the person's reach answers
   * like an unknown one (error-model.md §4), and nothing about it is shown.
   */
  async #activationTargets(
    tx: Tx,
    caller: Caller,
    refs: readonly string[],
  ): Promise<TargetRecord[]> {
    const action = 'breakglass.activate'
    await this.#admit(tx, action, caller)
    const targets: TargetRecord[] = []
    for (const ref of refs) {
      const target = await findTarget(tx, ref)
      if (target === undefined || target.state === 'decommissioned') {
        throw new RegistryError('TARGET_NOT_FOUND')
      }
      if (targets.some((t) => t.targetId === target.targetId)) continue
      try {
        await this.#authorize(tx, action, caller, { kind: 'target', targetId: target.targetId })
      } catch (error) {
        // The proof is the last thing the engine asks for: everything before it holds.
        if (!(error instanceof AuthError) || error.code !== 'REAUTH_REQUIRED') throw error
      }
      targets.push(target)
    }
    return targets
  }

  /**
   * A re-authentication that confirms one break-glass activation (REV-BG F-3, Web): the content
   * is resolved first (an unknown target refuses before any proof is made), and a successful
   * proof is recorded bound to the activation digest, the same digest the CLI's step-up binds.
   * The Web App activation consumes exactly that proof (`breakglass.activation_proofs`).
   */
  async #boundReauth(
    session: SessionContext,
    binding: ActivationBinding | undefined,
    run: () => Promise<Outcome<ReauthResult>>,
  ): Promise<Outcome<ReauthResult>> {
    if (binding === undefined) {
      return run()
    }
    const digest = await this.#d.auth.store.transaction(
      'application.breakglass.proof_content',
      async (tx) => {
        const targets = await this.#activationTargets(tx, sessionCaller(session), binding.targets)
        return activationDigest(
          targets.map((t) => t.targetId),
          binding.request,
        )
      },
    )
    const outcome = await run()
    if (!outcome.ok) {
      return outcome
    }
    await this.#d.auth.store.transaction('application.breakglass.proof', (tx) =>
      tx.query(
        'application.breakglass.proof',
        `INSERT INTO breakglass.activation_proofs (reauth_event_id, session_id, identity_id, digest)
         SELECT s.reauth_event_id, s.session_id, s.identity_id, $2
           FROM auth.web_sessions s
          WHERE s.session_id = $1 AND s.reauth_event_id IS NOT NULL`,
        [session.sessionId, digest],
      ),
    )
    return { ...outcome, value: { ...outcome.value, boundTo: 'breakglass.activate' } }
  }

  passkeyOptions(session: SessionContext): Promise<Outcome<CreationOptions>> {
    return this.#ceremony('auth.passkey.add', session, () =>
      selfService.passkeyOptions(this.#d.auth, session),
    )
  }

  addPasskey(
    meta: RequestMeta,
    session: SessionContext,
    credential: RegistrationCredential,
    label: string | undefined,
  ): Promise<Outcome<FactorView>> {
    return this.#ceremony('auth.passkey.add', session, () =>
      selfService.addPasskey(this.#d.auth, meta, session, credential, label),
    )
  }

  removePasskey(meta: RequestMeta, session: SessionContext, factorId: AuthFactorId) {
    return this.#ceremony('auth.passkey.remove', session, () =>
      selfService.removePasskey(this.#d.auth, meta, session, factorId),
    )
  }

  changePassword(
    meta: RequestMeta,
    session: SessionContext,
    password: string,
  ): Promise<Outcome<FactorView>> {
    return this.#ceremony('auth.password.change', session, () =>
      selfService.changePassword(this.#d.auth, meta, session, password),
    )
  }

  totpOptions(session: SessionContext): Promise<Outcome<TotpSetup>> {
    return this.#ceremony('auth.totp.replace', session, () =>
      selfService.totpOptions(this.#d.auth, session),
    )
  }

  replaceTotp(
    meta: RequestMeta,
    session: SessionContext,
    code: string,
  ): Promise<Outcome<FactorView>> {
    return this.#ceremony('auth.totp.replace', session, () =>
      selfService.replaceTotp(this.#d.auth, meta, session, code),
    )
  }

  regenerateRecoveryCodes(
    meta: RequestMeta,
    session: SessionContext,
  ): Promise<Outcome<RecoveryCodesView>> {
    return this.#ceremony('auth.recovery_codes.regenerate', session, () =>
      selfService.regenerateRecoveryCodes(this.#d.auth, meta, session),
    )
  }

  /** A self ceremony reached through `/api/v1`: the engine decides for any caller, only a session passes. */
  async #selfCeremony<T>(
    action: string,
    caller: Caller,
    run: (session: SessionContext) => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    try {
      await this.#authorize(this.#d.auth.store, action, caller, selfRef(caller))
    } catch (error) {
      if (error instanceof AuthError) {
        return refusal(error)
      }
      throw error
    }
    const outcome = await run(sessionOf(caller))
    await dispatchNotifications(this.#d.auth.store, this.#d.auth.channel, outcome.deliveries)
    return outcome
  }

  revokeSession(meta: RequestMeta, caller: Caller, target: SessionId) {
    return this.#selfCeremony('auth.session.revoke', caller, (session) =>
      selfService.revokeOwnSession(this.#d.auth, meta, session, target),
    )
  }

  revokeOtherSessions(meta: RequestMeta, caller: Caller) {
    return this.#selfCeremony('auth.session.revoke', caller, (session) =>
      selfService.revokeOtherSessions(this.#d.auth, meta, session),
    )
  }

  // ----- reads -----

  /**
   * The fleet overview (`fleet.get`, Wave 8): targets by tier and health,
   * open findings by severity, and the operations that run, need attention
   * or await approval. `targets.read` admits the request; the findings part
   * is `unavailable` for a caller without `diagnostics.read`. The
   * operations part is exactly what `GET /operations` would list for the
   * caller (the read rule of the plan kind at the plan's subject, memoized
   * per kind and subject), counted: one query for the open operations and one
   * for those that did not end well or do not move, each at most `FLEET_OPERATION_SCAN` of them (newest first);
   * when more exist the counts say `lowerBound` with `scan_limit`.
   * A failed read is an error, never a zero.
   */
  async fleet(caller: Caller): Promise<Fleet> {
    // Admission first; the registry part applies the same permission's visibility to its counts.
    await this.#admit(this.#d.auth.store, 'fleet.get', caller)
    const parts = await this.registry.fleetParts(caller)
    const operations = await this.#fleetOperations(caller)
    return { ...parts, operations, asOf: new Date(this.#d.policy.clock.nowMs()).toISOString() }
  }

  async #fleetOperations(caller: Caller): Promise<Fleet['operations']> {
    const counts = {
      running: 0,
      needs_attention: 0,
      awaiting_approval: 0,
      needs_reconciliation: 0,
      slow: 0,
      failed_recently: 0,
      verification_failed_recently: 0,
    }
    let capped = false
    await this.#d.auth.store.transaction('application.fleet.operations', async (tx) => {
      const decided = new Map<string, boolean>()
      const count = async (rows: readonly Row[]): Promise<void> => {
        capped ||= rows.length > FLEET_OPERATION_SCAN
        for (const row of rows.slice(0, FLEET_OPERATION_SCAN)) {
          const kind = row.text('kind')
          const subject: SubjectRef =
            row.textOrNull('plan_id') === null
              ? INSTALLATION
              : {
                  kind: 'plan',
                  subject: subjectOfSubject(
                    (row.json('subject') ?? undefined) as JsonValue | undefined,
                  ),
                }
          const memo = `${isActionId(kind) ? readPermissionOfKind(kind) : kind}|${JSON.stringify(subject)}`
          let allowed = decided.get(memo)
          if (allowed === undefined) {
            allowed = await this.#mayRead(tx, caller, 'operation.list', kind, subject)
            decided.set(memo, allowed)
          }
          const counter = row.text('counter')
          if (allowed && Object.hasOwn(counts, counter)) counts[counter as keyof typeof counts]++
        }
      }
      // An escaped NUL (`\u0000`, valid JSON that jsonb refuses) is read as U+FFFD, so no stored body can fail the read.
      const open = await tx.query(
        'application.fleet.operations',
        `SELECT o.operation_id, o.kind, o.state AS counter, o.plan_id,
                replace(b.body, '\\u0000', '\\ufffd')::jsonb -> 'subject' AS subject
           FROM operations.operations o
           LEFT JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
          WHERE o.state IN ('running', 'needs_attention', 'awaiting_approval')
          ORDER BY o.operation_id DESC
          LIMIT $1`,
        [FLEET_OPERATION_SCAN + 1],
      )
      await count(open.rows)
      // What did not end well, or does not move. The regular backup list read is left out: one per
      // cluster every five minutes would drown the rest, and its result shows as protection. The
      // start of a state is its transition event: a worker renews its lease on the row while it
      // verifies, and a takeover writes an event of another kind. An operation that a recovery
      // closed ends the same way as one that failed; its event names the recovery. Ended ones are
      // found through the primary key (ids carry the time an operation was made), open ones
      // through the index of claimable operations.
      const madeSince = newId(
        'op',
        this.#d.policy.clock.nowMs() - FLEET_MADE_MS,
        (size) => new Uint8Array(size),
      )
      const loose = await tx.query(
        'application.fleet.loose_operations',
        `SELECT o.operation_id, o.kind, o.plan_id, o.counter,
                replace(b.body, '\\u0000', '\\ufffd')::jsonb -> 'subject' AS subject
           FROM (SELECT operation_id, kind, plan_id, actor_kind,
                        CASE state WHEN 'needs_reconciliation' THEN state ELSE 'slow' END AS counter
                   FROM operations.operations q
                  WHERE state = 'needs_reconciliation'
                     OR (state IN ('queued', 'verifying') AND NOT EXISTS (
                          SELECT 1 FROM operations.operation_events e
                           WHERE e.operation_id = q.operation_id AND e.to_state = q.state
                             AND e.kind IN ('created', 'transition')
                             AND e.at >= clock_timestamp() - $2 * interval '1 second'))
                 UNION ALL
                 SELECT operation_id, kind, plan_id, actor_kind, state || '_recently'
                   FROM operations.operations q
                  WHERE operation_id >= $4
                    AND state IN ('failed', 'verification_failed')
                    AND updated_at >= clock_timestamp() - $3 * interval '1 second'
                    AND NOT EXISTS (
                          SELECT 1 FROM operations.operation_events e
                           WHERE e.operation_id = q.operation_id AND e.to_state = q.state
                             AND e.detail ? 'supersededBy')) o
           LEFT JOIN operations.plan_bodies b ON b.plan_id = o.plan_id
          WHERE NOT (o.actor_kind = 'system' AND o.kind = '${ROUTINE_KIND}')
          ORDER BY o.operation_id DESC
          LIMIT $1`,
        [FLEET_OPERATION_SCAN + 1, FLEET_SLOW_SECONDS, FLEET_ENDED_SECONDS, madeSince],
      )
      await count(loose.rows)
    })
    return {
      available: true,
      ...counts,
      source: 'live',
      observedAt: new Date(this.#d.policy.clock.nowMs()).toISOString(),
      lowerBound: capped,
      lowerBoundReason: capped ? 'scan_limit' : null,
    }
  }

  /**
   * `credential.current.get` (maturation AGT, `whoami`): the calling
   * credential as the server sees it, no secret. A person's Web App session
   * answers with its own identity and no grant.
   */
  async currentCredential(caller: Caller): Promise<CallerCredential> {
    // REV-AGT P1-1: the caller's own credential needs targets.read at any scope (the engine's
    // admission phase), not installation-wide: a person bound at one project describes its grant.
    await this.#admit(this.#d.auth.store, 'credential.current.get', caller)
    const principal = principalOf(caller)
    if (principal.kind === 'anonymous') throw new AuthError('UNAUTHENTICATED')
    const delegated = principal.kind === 'delegated' ? principal : undefined
    const credential = delegated?.delegation.credential
    const clientId = credential?.type === 'access_token' ? credential.clientId : null
    const { rows } = await this.#d.auth.store.query(
      'application.credential.awaiting',
      `SELECT count(*)::int AS n FROM operations.operations
        WHERE state = 'awaiting_approval' AND actor_id = $1 AND client_kind = $2
          AND client_id IS NOT DISTINCT FROM $3`,
      [principal.identityId, principal.client, clientId],
    )
    const restrictions = delegated?.delegation.restrictions
    return {
      identity: {
        identityId: principal.identityId,
        kind: delegated === undefined ? 'human' : delegated.identityKind,
      },
      client: { kind: principal.client, clientId },
      credential: {
        type: credential === undefined ? 'session' : credential.type,
        grantId: credential?.type === 'access_token' ? credential.grantId : null,
      },
      resource: delegated === undefined ? 'web' : delegated.delegation.resource,
      scopes: delegated === undefined ? [] : [...delegated.delegation.scopes].sort(),
      restrictions:
        restrictions === undefined
          ? { tiers: ['nonprod', 'prod'], targets: { kind: 'all' } }
          : {
              tiers: [...restrictions.tiers].sort(),
              targets:
                restrictions.targets.kind === 'list'
                  ? { kind: 'list', targetIds: [...restrictions.targets.targetIds].slice(0, 200) }
                  : { kind: 'all' },
            },
      awaitingApproval: rows[0]?.int('n') ?? 0,
    } as CallerCredential
  }

  /**
   * `plan_explain` (maturation AGT): the read of `plan.get`, explained from
   * the plan's own stored policy evaluation; evaluates and stores nothing.
   */
  async planExplanation(caller: Caller, planId: string): Promise<PlanExplanation> {
    return this.#d.auth.store.transaction('application.plan.explain', async (tx) => {
      const plan = isId('pln', planId) ? await readPlan(tx, planId) : undefined
      // The same rule as plan.get: readable with the read permission of its kind, never by id alone.
      if (
        plan === undefined ||
        !(await this.#mayRead(tx, caller, 'plan.get', plan.kind, {
          kind: 'plan',
          subject: subjectOf(plan),
        }))
      ) {
        throw new OperationError('PLAN_NOT_FOUND')
      }
      const operations = await operationsOfPlans(tx, [plan.planId])
      const read = planRead(await planView(tx, plan), operations.get(plan.planId))
      // UXT-5 F10: whether the person behind this plan may approve it themselves, read as the
      // approval reads it.
      const selfApproval = await ownApprovalAllowed(tx, plan)
      return explainPlan(read, plan.body, principalOf(caller).client, { selfApproval })
    })
  }

  /** `GET /installation`: what this installation is (version, contracts, features). */
  async installation(caller: Caller): Promise<Installation> {
    await this.#authorize(this.#d.auth.store, 'installation.get', caller, INSTALLATION)
    const id = this.#d.installation.installationId
    const registration = this.#d.installation.oauthClientRegistration
    return {
      ...(id === undefined ? {} : { installationId: id as Installation['installationId'] }),
      ...installationVersions(this.#d.installation.version),
      minCliVersion: MIN_CLI_VERSION,
      contracts: {
        restApi: 'v1',
        mcpCatalog: 'exponetdb.mcp/v1',
        nodeProtocol: 'exponetdb.node/v1',
        migrationManifest: 'exponetdb.migration/v1',
        projectConfig: 'exponetdb.project/v1',
      },
      features: [...this.#d.installation.features],
      ...(registration === undefined ? {} : { oauthClientRegistration: registration }),
    }
  }

  /**
   * Control Plane health (`installation.health.get`, Wave 8): the components
   * with their state, source and time, from the heartbeats, the maintenance
   * tasks, the data-read workers, the keyring and the audit chain. What this
   * release cannot observe is listed as such.
   */
  async installationHealth(caller: Caller): Promise<InstallationHealth> {
    await this.#authorize(this.#d.auth.store, 'installation.health.get', caller, INSTALLATION)
    const sources = this.#d.health
    if (sources === undefined) {
      throw new AuthError('CONTROL_PLANE_DEGRADED')
    }
    return readInstallationHealth(this.#d.auth.store, this.#d.policy.clock, sources, {
      volumeBytes: this.#d.controlStoreVolumeBytes,
    })
  }

  /**
   * The audit chain (`audit.chain.get`, Wave 8): head, checkpoints, export
   * state per exporter and a verification computed on request from the
   * latest checkpoint. Installation-wide: a grant restricted to targets or
   * a tier is refused (`restricted_scope`) like the audit search without a
   * target.
   */
  async auditChain(caller: Caller): Promise<AuditChain> {
    await this.#authorize(this.#d.auth.store, 'audit.chain.get', caller, INSTALLATION)
    return this.#chain.read()
  }

  /**
   * The audit export (`audit.export`, owner decision 2026-10-13; audit.md
   * §5.1): the stored events verbatim as NDJSON, at most 10,000 per call,
   * for offline `ac1` verification. Owner and admin (`policy.manage`), a Web
   * App session re-authenticated within 300 seconds (the central engine
   * enforces both). The export is audited as `audit.export` in the same
   * transaction (range, count and position, never content); if that event
   * cannot be written, nothing is exported.
   */
  async exportAuditEvents(caller: Caller, query: AuditExportQuery): Promise<string> {
    await this.#authorize(this.#d.auth.store, 'audit.export', caller, INSTALLATION)
    return this.#d.auth.store.transaction('application.audit.export', async (tx) => {
      await this.#authorize(tx, 'audit.export', caller, INSTALLATION)
      const actor = actorFor(caller, 'audit.export')
      const page = await readAuditExport(
        tx,
        query,
        new Date(this.#d.policy.clock.nowMs()).toISOString(),
      )
      const h = page.header
      await appendAuditEvent(
        tx,
        {
          action: 'audit.export',
          phase: 'completed',
          actor: {
            kind: actor.kind ?? 'human',
            identityId: actor.identityId,
            label: actor.label as never,
            reauthAt: actor.reauthAt,
          },
          client: { clientId: actor.clientId ?? null, kind: actor.client ?? 'web' },
          changes: {
            from: h.from,
            to: h.to,
            firstSeq: h.firstSeq,
            lastSeq: h.lastSeq,
            count: h.count,
            more: h.more,
            paged: query.cursor !== undefined,
          },
          result: { status: 'succeeded' },
        },
        { clock: this.#d.policy.clock },
      )
      return auditExportNdjson(page)
    })
  }

  /**
   * Live statement classification (`sql.classify`, Wave 8): a pure parse of
   * submitted text with the migration analysis and the read-only admission.
   * Installation-level `migrations.read`, or `migrations.read` on at least
   * one target (maturation F-07: Draft mode for a developer bound to
   * staging); no target is touched, nothing is stored, logged or audited,
   * and the text is never echoed.
   */
  async classifySql(caller: Caller, request: SqlClassificationRequest): Promise<SqlClassification> {
    const store = this.#d.auth.store
    const may = async (action: string, subject: SubjectRef) =>
      (
        await this.#d.authorizer.authorize(
          store,
          {
            action,
            principal: principalOf(caller),
            ...(caller.kind === 'bearer' ? { resource: caller.resource } : {}),
          },
          subject,
        )
      ).allowed
    let allowed = await may('sql.classify', INSTALLATION)
    // A delegation restricted to tiers or targets keeps the installation decision (as for the
    // project reads, D-MIG-2; review REV-MIG P3-3).
    const r = restrictionsOf(caller)
    const narrowed = r !== undefined && (r.targetIds !== undefined || (r.tiers?.length ?? 0) < 2)
    if (!allowed && !narrowed) {
      for (const targetId of await targetIdsOf(store, null)) {
        if (await may('migration.status.get', { kind: 'target', targetId })) {
          allowed = true
          break
        }
      }
    }
    // Neither: the installation-level refusal, as before.
    if (!allowed) await this.#authorize(store, 'sql.classify', caller, INSTALLATION)
    return classifySubmittedSql(request, this.#d.policy.clock)
  }

  async me(caller: Caller): Promise<Me> {
    await this.#authorize(this.#d.auth.store, 'me.get', caller, selfRef(caller))
    const view = await me(this.#d.auth.store, sessionOf(caller))
    // The own profile (owner decision S10): the chosen name, the picture and the revision to change them at.
    const profile = profileView(
      view.identity.id,
      (await readProfiles(this.#d.auth.store, [view.identity.id])).get(view.identity.id),
    )
    return {
      ...view,
      displayName: profile.displayName,
      avatar: profile.avatar,
      profileRevision: profile.revision,
    }
  }

  async sessions(caller: Caller): Promise<SessionView[]> {
    await this.#authorize(this.#d.auth.store, 'auth.session.list', caller, selfRef(caller))
    return selfService.ownSessions(this.#d.auth, sessionOf(caller))
  }

  async factors(caller: Caller): Promise<FactorView[]> {
    await this.#authorize(this.#d.auth.store, 'auth.factor.list', caller, selfRef(caller))
    return selfService.ownFactors(this.#d.auth, sessionOf(caller))
  }

  async identities(
    caller: Caller,
    query: PageRequest & { readonly state?: IdentityView['state'] | undefined },
  ): Promise<Page<IdentityView>> {
    await this.#authorize(this.#d.auth.store, 'identity.list', caller, INSTALLATION)
    const page = await readPage(
      'identities',
      query,
      (limit, after) =>
        listIdentities(this.#d.auth.store, { state: query.state, limit, after: after?.rank }),
      // The number in the label (`human #12`) is what the list is sorted by.
      (identity) => Number(identity.label.split('#')[1]),
    )
    return { ...page, items: await this.#withProfiles(page.items) }
  }

  async identity(caller: Caller, identityId: IdentityId): Promise<IdentityView> {
    await this.#authorize(this.#d.auth.store, 'identity.get', caller, INSTALLATION)
    const [view] = await this.#withProfiles([await getIdentity(this.#d.auth.store, identityId)])
    if (view === undefined) throw new AuthError('NOT_FOUND')
    return view
  }

  /** The profile of each identity (owner decision S10): the chosen name and the picture, null when none. */
  async #withProfiles(items: readonly IdentityView[]): Promise<IdentityView[]> {
    const profiles = await readProfiles(
      this.#d.auth.store,
      items.map((i) => i.id),
    )
    return items.map((i) => {
      const profile = profileView(i.id, profiles.get(i.id))
      return { ...i, profileDisplayName: profile.displayName, avatar: profile.avatar }
    })
  }

  async roles(caller: Caller) {
    await this.#authorize(this.#d.auth.store, 'role.list', caller, INSTALLATION)
    return { items: listRoles() }
  }

  async role(caller: Caller, roleId: BuiltInRoleId) {
    await this.#authorize(this.#d.auth.store, 'role.get', caller, INSTALLATION)
    return roleView(roleId)
  }

  async roleBindings(
    caller: Caller,
    query: {
      readonly identity?: IdentityId | undefined
      readonly state?: 'active' | 'revoked' | undefined
      readonly limit: number
      readonly cursor?: string | undefined
    },
  ): Promise<{ items: RoleBindingView[]; nextCursor: string | null }> {
    await this.#authorize(this.#d.auth.store, 'role_binding.list', caller, INSTALLATION)
    // REV-ACC round 5: a real page (state filtered in SQL, limit + 1, a cursor), never a cut list.
    return pageRoleBindings(this.#d.auth.store, {
      identityId: query.identity,
      state: query.state ?? 'active',
      limit: query.limit,
      cursor: query.cursor,
    })
  }

  /** The access review (authorization.md §3.3): live bindings reaching production. */
  async accessReview(
    caller: Caller,
    query: {
      readonly reach?: 'production' | 'all' | undefined
      readonly limit: number
      readonly cursor?: string | undefined
    },
  ): Promise<AccessReview> {
    await this.#authorize(this.#d.auth.store, 'access_review.list', caller, INSTALLATION)
    return accessReview(this.#d.auth.store, {
      reach: query.reach ?? 'production',
      limit: query.limit,
      cursor: query.cursor,
    })
  }

  async policySettings(caller: Caller): Promise<PolicySettingsView> {
    await this.#authorize(this.#d.auth.store, 'policy_settings.get', caller, INSTALLATION)
    return policySettingsView(this.#d.auth.store, this.#d.policy.registry, this.#d.ruleIds, {
      identityId: identityOf(caller),
    })
  }

  async approvals(caller: Caller): Promise<{ items: ApprovalQueueItem[] }> {
    // Phase 1 only: a person who approves for one product, project or environment has a queue
    // too. Which operations are in it is decided below, for each plan on its recorded subject.
    await this.#admit(this.#d.auth.store, 'approval.list', caller)
    const items = await approvalQueue(this.#d.auth.store, sessionOf(caller))
    // Only what the caller may decide on: the engine on each plan's recorded subject.
    const decidable: ApprovalQueueItem[] = []
    for (const item of items) {
      const plan = await readPlan(this.#d.auth.store, item.planId)
      if (plan === undefined) continue
      // A role given in one product or project waits for somebody above the giver only.
      if (
        isPartialRolePlan(plan) &&
        !(await mayApprove(this.#d.auth.store, plan, identityOf(caller)))
      ) {
        continue
      }
      const decision = await this.#d.authorizer.authorize(
        this.#d.auth.store,
        { action: 'approval.approve', principal: principalOf(caller) },
        { kind: 'plan', subject: subjectOf(plan) },
      )
      // Re-authentication is checked last: a decision denied only for it is one the
      // person may take after re-authenticating, so the item belongs in the queue.
      if (decision.allowed || decision.reason === 'reauth') {
        const review = await this.#review(plan)
        decidable.push({
          ...item,
          review,
          ...(await breakGlassOfPlan(this.#d.auth.store, plan)),
          ...(await this.#queueCard(item.operationId, plan, review.clientName)),
        })
      }
    }
    return { items: decidable }
  }

  /**
   * What tells two waiting operations apart on the queue (maturation round 2,
   * UXT-5 N3): the change in words (a migration plan names its migrations),
   * the target, the person behind the request with the client acting for
   * them, and when the approval round ends (database clock).
   */
  async #queueCard(
    operationId: string,
    plan: PlanRecord,
    clientName: string | null,
  ): Promise<Pick<ApprovalQueueItem, 'summary' | 'targetPath' | 'requester' | 'expiresAt'>> {
    const store = this.#d.auth.store
    const { rows } = await store.query(
      'application.approval.card',
      `SELECT i.display_name AS name, i.kind || ' #' || i.label_number AS label,
              to_char((${approvalWindowStart('o')} + make_interval(secs => $2::double precision))
                        AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at
         FROM operations.operations o
         LEFT JOIN auth.identities i ON i.identity_id = $3
        WHERE o.operation_id = $1`,
      [operationId, APPROVAL_WINDOW_SECONDS, plan.actor.identityId],
    )
    const row = rows[0]
    const subject = isJsonObject(plan.body['subject']) ? plan.body['subject'] : {}
    const path = subject['targetPath']
    const via = plan.actor.client
    return {
      summary: await planSummary(store, plan),
      targetPath:
        typeof path === 'string' && TargetPathSchema.safeParse(path).success
          ? (path as ApprovalQueueItem['targetPath'] & string)
          : null,
      requester: {
        identityId: isId('idn', plan.actor.identityId) ? plan.actor.identityId : null,
        // REV-APR round 3: never an email; the label always (the queue is for approvers).
        label: /^(human|service) #[1-9][0-9]{0,9}$/.test(row?.textOrNull('label') ?? '')
          ? (row?.textOrNull('label') ?? null)
          : null,
        name: row?.textOrNull('name')?.slice(0, 128) ?? null,
        via: (['web', 'rest', 'mcp', 'cli', 'ci', 'system'] as const).includes(via as never)
          ? (via as NonNullable<ApprovalQueueItem['requester']>['via'])
          : 'system',
        clientId: isId('cli', plan.actor.clientId) ? plan.actor.clientId : null,
        clientName: clientName === null ? null : clientName.slice(0, 100),
      },
      expiresAt: row?.textOrNull('expires_at') ?? null,
    }
  }

  /**
   * What the person reviews (Wave 7 order §24): the server's own plan view
   * (subject, creator, decision, rules, requirements, expiry, the change and
   * its analysis), the creating client's own name (never verified) and, for
   * migration plans, the files they run verbatim from the bundle store. No
   * number or word in it comes from an agent.
   */
  async #review(plan: PlanRecord): Promise<NonNullable<ApprovalQueueItem['review']>> {
    const store = this.#d.auth.store
    const client =
      plan.actor.clientId === null ? undefined : await oauth.readClient(store, plan.actor.clientId)
    return {
      plan: await planView(store, plan),
      clientName: client?.displayName ?? null,
      sources: await reviewSources(store, plan),
    }
  }

  // ----- plan and operation reads (OD-26 (c), resolved 2026-10-12) -----

  /**
   * Whether the caller may read a plan or operation of `kind` about
   * `subject`: the kind's domain read permission, or `plans.approve`
   * through a Web App session, at a scope covering the subject (the
   * central engine, `read_of_kind`). Anything else reads as not found:
   * an id grants nothing and reveals nothing.
   */
  /**
   * An operation as this caller reads it (D-MIG-5): on a target that is not known to be
   * nonprod, a failing verify.sql check's detail (a value read from the target) is withheld
   * unless the caller may read the target's rows as sql_query would.
   */
  async #operationFor(q: Queryable, caller: Caller, operationId: string): Promise<OperationView> {
    const read = await operationView(q, operationId, this.publicOrigin)
    const view =
      read.approval === undefined
        ? read
        : { ...read, approval: await this.#namedApproval(q, caller, read.approval) }
    const runs = view.verifications
    if (runs === undefined || view.subject.tier === 'nonprod' || !hasCheckDetail(runs)) return view
    return (await this.#rowsReadable(caller, view.subject.targetId))
      ? view
      : { ...view, verifications: withholdCheckDetails(runs) }
  }

  /**
   * Whether the caller may see people's names (OD-8 (a), REV-APR rounds 3 and 4): a person in a
   * Web App session who holds `access.read`. Every delegated principal (an agent, a service
   * account, and also the person's own CLI) sees the pseudonymous label (`human #n`) the audit uses.
   */
  async #peopleVisible(q: Queryable, caller: Caller): Promise<boolean> {
    const principal = principalOf(caller)
    if (principal.kind !== 'human' || principal.client !== 'web') {
      return false
    }
    const decision = await this.#d.authorizer.authorize(
      q,
      {
        action: 'identity.list',
        principal,
        ...(caller.kind === 'bearer' ? { resource: caller.resource } : {}),
      },
      INSTALLATION,
    )
    return decision.allowed
  }

  /** An approval round as this caller reads it: deciders' names only for one who may see people. */
  async #namedApproval(
    q: Queryable,
    caller: Caller,
    approval: NonNullable<OperationView['approval']>,
  ): Promise<NonNullable<OperationView['approval']>> {
    const decisions = approval.decisions
    if (decisions === undefined || (await this.#peopleVisible(q, caller))) return approval
    return { ...approval, decisions: decisions.map((d) => ({ ...d, approverName: null })) }
  }

  /** Whether the caller may read row values of a target (D-MIG-5); an unknown target: no. */
  async #rowsReadable(caller: Caller, targetId: string | null): Promise<boolean> {
    if (targetId === null) return false
    const target = await findTarget(this.#d.auth.store, targetId)
    return target === undefined ? false : this.queries.rowsReadable(caller, target)
  }

  async #mayRead(
    q: Queryable,
    caller: Caller,
    action: 'plan.get' | 'plan.list' | 'operation.get' | 'operation.list',
    kind: string,
    subject: SubjectRef,
  ): Promise<boolean> {
    const decision = await this.#d.authorizer.authorize(
      q,
      {
        action,
        principal: principalOf(caller),
        planKind: kind,
        ...(caller.kind === 'bearer' ? { resource: caller.resource } : {}),
      },
      subject,
    )
    return decision.allowed
  }

  /** Whether `GET /plans/{id}` would show the plan to the caller. */
  #mayReadPlan(q: Queryable, caller: Caller, plan: PlanRecord): Promise<boolean> {
    return this.#mayRead(q, caller, 'plan.get', plan.kind, {
      kind: 'plan',
      subject: subjectOf(plan),
    })
  }

  async plan(caller: Caller, planId: string): Promise<PlanRead> {
    return this.#d.auth.store.transaction('application.plan.get', async (tx) => {
      const plan = isId('pln', planId) ? await readPlan(tx, planId) : undefined
      if (
        plan === undefined ||
        !(await this.#mayRead(tx, caller, 'plan.get', plan.kind, {
          kind: 'plan',
          subject: subjectOf(plan),
        }))
      ) {
        throw new OperationError('PLAN_NOT_FOUND')
      }
      // The operation that applied the plan, if any: readable under the same rule as the plan.
      const operations = await operationsOfPlans(tx, [plan.planId])
      const operationId = operations.get(plan.planId)
      // Round 2 (UXT-5 N2, N10): the approval round of that operation, with a rejection's reason.
      const round =
        operationId === undefined
          ? undefined
          : (await operationView(tx, operationId, this.publicOrigin)).approval
      const approval =
        round === undefined ? undefined : await this.#namedApproval(tx, caller, round)
      const read = planRead(await planView(tx, plan), operationId)
      return {
        ...read,
        ...(approval === undefined ? {} : { approval }),
        // maturation P4 (workstream APR): what applying it will require, computed by the server,
        // naming a live window of this caller that covers it (REV-APR P3-2).
        confirmation: {
          ...(await confirmationOf(tx, plan)),
          // REV-APR round 3: a plan that can no longer be applied is covered by nothing.
          coveredByWindow:
            read.state === 'active'
              ? ((await this.#coveringWindow(tx, caller, plan)) ?? null)
              : null,
        },
      }
    })
  }

  async operation(caller: Caller, operationId: string): Promise<OperationRead> {
    const visible = await this.#d.auth.store.transaction(
      'application.operation.get',
      async (tx) => {
        if (!isId('op', operationId)) return false
        const { rows } = await tx.query(
          'application.operation.kind',
          'SELECT kind, plan_id FROM operations.operations WHERE operation_id = $1',
          [operationId],
        )
        const row = rows[0]
        if (row === undefined) return false
        const planId = row.textOrNull('plan_id')
        const plan = planId === null ? undefined : await readPlan(tx, planId)
        return this.#mayRead(
          tx,
          caller,
          'operation.get',
          row.text('kind'),
          plan === undefined ? INSTALLATION : { kind: 'plan', subject: subjectOf(plan) },
        )
      },
    )
    if (!visible) {
      throw new AuthError('OPERATION_NOT_FOUND')
    }
    return operationRead(await this.#operationFor(this.#d.auth.store, caller, operationId))
  }

  /**
   * Operations the caller may read, newest first. The filter by visibility
   * runs before the page is cut, so neither the items, the cursor nor a
   * count says anything about operations of other subjects. At most
   * `SCAN_LIMIT` candidates are examined per call; the cursor then
   * continues the scan.
   */
  async operations(
    caller: Caller,
    query: {
      readonly target?: string | undefined
      readonly kind?: string | undefined
      readonly state?: string | undefined
      readonly actor?: 'self' | 'any' | undefined
      /** `exclude`: without the backup list reads the system starts by itself every few minutes. */
      readonly routine?: 'exclude' | undefined
      readonly planId?: string | undefined
      readonly client?: string | undefined
      readonly limit?: number | undefined
      readonly cursor?: string | undefined
    },
  ): Promise<{ items: OperationRead[]; nextCursor: string | null }> {
    const limit = query.limit ?? 50
    const SCAN_LIMIT = 2000
    let targetId: string | null = null
    if (query.target !== undefined) {
      targetId = (await this.registry.target(caller, query.target)).id
    }
    const after = decodeOperationCursor(query.cursor)
    const identity = identityOf(caller)
    const visible: string[] = []
    let next: string | null = null
    const decided = new Map<string, boolean>()
    await this.#d.auth.store.transaction('application.operation.list', async (tx) => {
      // Operation ids are ULIDs: descending id order is newest first, and the
      // last examined id is a stable keyset cursor.
      const { rows } = await tx.query(
        'application.operation.candidates',
        `SELECT o.operation_id, o.kind, o.plan_id
           FROM operations.operations o LEFT JOIN operations.plans p ON p.plan_id = o.plan_id
          WHERE ($1::text IS NULL OR p.target_id = $1)
            AND ($2::text IS NULL OR o.kind = $2)
            AND ($3::text IS NULL OR o.state = $3)
            AND ($4::text IS NULL OR o.actor_id = $4)
            AND ($5::text IS NULL OR o.operation_id < $5)
            AND ($7::text IS NULL OR o.plan_id = $7)
            AND ($8::text IS NULL OR o.client_id = $8)
            AND (NOT $9::boolean OR NOT (o.actor_kind = 'system' AND o.kind = '${ROUTINE_KIND}'))
          ORDER BY o.operation_id DESC
          LIMIT $6`,
        [
          targetId,
          query.kind ?? null,
          query.state ?? null,
          query.actor === 'self' ? identity : null,
          after,
          SCAN_LIMIT + 1,
          query.planId ?? null,
          query.client ?? null,
          query.routine === 'exclude',
        ],
      )
      let scanned = 0
      for (const row of rows) {
        if (scanned === SCAN_LIMIT || visible.length === limit) {
          // More candidates remain: continue after the last one examined.
          break
        }
        scanned++
        const planId = row.textOrNull('plan_id')
        const plan = planId === null ? undefined : await readPlan(tx, planId)
        const subject: SubjectRef =
          plan === undefined ? INSTALLATION : { kind: 'plan', subject: subjectOf(plan) }
        const kind = row.text('kind')
        const memo = `${isActionId(kind) ? readPermissionOfKind(kind) : kind}|${JSON.stringify(subject)}`
        let allowed = decided.get(memo)
        if (allowed === undefined) {
          allowed = await this.#mayRead(tx, caller, 'operation.list', kind, subject)
          decided.set(memo, allowed)
        }
        const id = row.text('operation_id')
        if (allowed) visible.push(id)
        next = encodeOperationCursor(id)
      }
      if (scanned === rows.length) {
        next = null
      }
    })
    const items: OperationRead[] = []
    for (const id of visible) {
      items.push(operationRead(await this.#operationFor(this.#d.auth.store, caller, id)))
    }
    return { items, nextCursor: next }
  }

  // ----- audit search -----

  /**
   * Audit events, newest first (`audit.search`): `audit.read` at the
   * installation for everything, or covering one target for its events
   * only (`target`; {@link AUDIT_TARGET} says which those are). Without a
   * target, a person or a grant that may not read everything gets the events
   * of the targets they may. Actors stay pseudonymous; a change description,
   * the request pseudonyms and the decision are not part of the read view.
   */
  async auditEvents(
    caller: Caller,
    query: {
      readonly from?: string | undefined
      readonly to?: string | undefined
      readonly target?: string | undefined
      readonly action?: string | undefined
      readonly actor?: 'self' | 'any' | undefined
      readonly result?: 'succeeded' | 'failed' | 'denied' | undefined
      /** The client and the grant the events were made through (runbook RB-11). */
      readonly client?: string | undefined
      readonly grant?: string | undefined
      /**
       * Only events whose actor is this identity (Wave 8 completion, REST only).
       * Combined with `actor: 'self'` both must hold: the caller's own events
       * when this is the caller, nothing otherwise.
       */
      readonly identity?: string | undefined
      readonly limit?: number | undefined
      readonly cursor?: string | undefined
    },
  ): Promise<{ items: AuditEventView[]; nextCursor: string | null }> {
    const limit = query.limit ?? 100
    const before = decodeAuditCursor(query.cursor)
    if (query.target === undefined && !(await this.#readsWholeAudit(caller))) {
      return this.#auditEventsOfVisibleTargets(caller, query, limit, before)
    }
    return this.#d.auth.store.transaction('application.audit.search', async (tx) => {
      await this.#authorize(
        tx,
        'audit.search',
        caller,
        query.target === undefined ? INSTALLATION : { kind: 'target', targetId: query.target },
      )
      // Compiling the query takes longer than reading a page with it.
      await tx.query('application.audit.search.jit', 'SET LOCAL jit = off')
      const { rows } = await tx.query(
        'application.audit.search',
        `SELECT seq, event FROM audit.audit_events
          WHERE ($1::timestamptz IS NULL OR occurred_at >= $1)
            AND ($2::timestamptz IS NULL OR occurred_at < $2)
            AND ($3::text IS NULL OR ${AUDIT_TARGET} = $3)
            AND ($4::text IS NULL OR action = $4)
            AND ($5::text IS NULL OR actor_id = $5)
            AND ($6::text IS NULL OR event::jsonb -> 'result' ->> 'status' = $6)
            AND ($7::bigint IS NULL OR seq < $7)
            AND ($9::text IS NULL OR event::jsonb -> 'client' ->> 'clientId' = $9)
            AND ($10::text IS NULL OR event::jsonb -> 'client' ->> 'grantId' = $10)
            AND ($11::text IS NULL OR actor_id = $11)
          ORDER BY seq DESC
          LIMIT $8`,
        [
          query.from ?? null,
          query.to ?? null,
          query.target ?? null,
          query.action ?? null,
          query.actor === 'self' ? identityOf(caller) : null,
          query.result ?? null,
          before,
          limit + 1,
          query.client ?? null,
          query.grant ?? null,
          query.identity ?? null,
        ],
      )
      const page = rows.slice(0, limit)
      const items = page.map((r) =>
        auditView(JSON.parse(r.text('event')) as Record<string, unknown>),
      )
      const last = page.at(-1)
      return {
        items,
        nextCursor:
          rows.length > limit && last !== undefined ? encodeAuditCursor(last.text('seq')) : null,
      }
    })
  }

  /** Whether the caller may read every audit event, not only those of some targets. */
  async #readsWholeAudit(caller: Caller): Promise<boolean> {
    if (restricted(caller)) return false
    const decision = await this.#d.authorizer.authorize(
      this.#d.auth.store,
      {
        action: 'audit.search',
        principal: principalOf(caller),
        ...(caller.kind === 'bearer' ? { resource: caller.resource } : {}),
      },
      INSTALLATION,
    )
    return decision.allowed
  }

  /**
   * `audit.search` without a target for a grant restricted to tiers or
   * targets, and for a person whose `audit.read` does not cover the
   * installation (authorization.md §1): the events of the
   * targets the grant covers and the identity may read the audit of, never
   * an installation-wide event, never a refusal of the whole list. At most
   * `SCAN_LIMIT` events are examined per call; the cursor continues the scan.
   */
  async #auditEventsOfVisibleTargets(
    caller: Caller,
    query: Parameters<Application['auditEvents']>[1],
    limit: number,
    before: string | null,
  ): Promise<{ items: AuditEventView[]; nextCursor: string | null }> {
    const SCAN_LIMIT = 2000
    return this.#d.auth.store.transaction('application.audit.search', async (tx) => {
      await this.#admit(tx, 'audit.search', caller)
      // Compiling the query takes longer than reading a page with it.
      await tx.query('application.audit.search.jit', 'SET LOCAL jit = off')
      const { rows } = await tx.query(
        'application.audit.search.targets',
        `SELECT seq, event, ${AUDIT_TARGET} AS target_id
           FROM audit.audit_events
          WHERE ${AUDIT_TARGET} IS NOT NULL
            AND ($1::timestamptz IS NULL OR occurred_at >= $1)
            AND ($2::timestamptz IS NULL OR occurred_at < $2)
            AND ($3::text IS NULL OR action = $3)
            AND ($4::text IS NULL OR actor_id = $4)
            AND ($5::text IS NULL OR event::jsonb -> 'result' ->> 'status' = $5)
            AND ($6::bigint IS NULL OR seq < $6)
            AND ($8::text IS NULL OR event::jsonb -> 'client' ->> 'clientId' = $8)
            AND ($9::text IS NULL OR event::jsonb -> 'client' ->> 'grantId' = $9)
            AND ($10::text IS NULL OR actor_id = $10)
          ORDER BY seq DESC
          LIMIT $7`,
        [
          query.from ?? null,
          query.to ?? null,
          query.action ?? null,
          query.actor === 'self' ? identityOf(caller) : null,
          query.result ?? null,
          before,
          SCAN_LIMIT + 1,
          query.client ?? null,
          query.grant ?? null,
          query.identity ?? null,
        ],
      )
      const decided = new Map<string, boolean>()
      const items: AuditEventView[] = []
      let next: string | null = null
      let last: string | null = null
      let scanned = 0
      for (const row of rows) {
        if (scanned === SCAN_LIMIT) break
        const targetId = row.text('target_id')
        let allowed = decided.get(targetId)
        if (allowed === undefined) {
          allowed =
            isId('tgt', targetId) &&
            (
              await this.#d.authorizer.authorize(
                tx,
                {
                  action: 'audit.search',
                  principal: principalOf(caller),
                  ...(caller.kind === 'bearer' ? { resource: caller.resource } : {}),
                },
                { kind: 'target', targetId },
              )
            ).allowed
          decided.set(targetId, allowed)
        }
        // A full page looks on for one more event the caller may read: a cursor that only stood
        // for hidden ones would say that something happened there.
        if (allowed && items.length === limit) return { items, nextCursor: last }
        scanned++
        next = encodeAuditCursor(row.text('seq'))
        if (allowed) {
          items.push(auditView(JSON.parse(row.text('event')) as Record<string, unknown>))
          last = next
        }
      }
      if (scanned === rows.length) next = null
      return { items, nextCursor: next }
    })
  }

  // ----- maturation D-8: authorization windows -----

  /**
   * Matches a live authorization window to the apply of this plan when the
   * request carries no proof of its own: only for a plan whose apply needs a
   * fresh proof, only for the person's Web App session or own first-party CLI
   * grant, and only where the window lists the plan at its current hash,
   * covers its class and tier and is neither used up, expired nor revoked
   * (database clock). Anything else keeps the caller as it is, so the proof
   * is asked for as before.
   */
  async #withWindow(
    tx: Tx,
    caller: Caller,
    plan: PlanRecord,
  ): Promise<{ readonly caller: Caller; readonly window: WindowProof | undefined }> {
    const definition = isActionId(plan.kind) ? actionDefinition(plan.kind) : undefined
    const reauth = requirementsOf(plan).flatMap((r) =>
      r.kind === 'reauth' ? [r.withinSeconds] : [],
    )
    const windows = [
      ...(definition?.reauthentication === true ? [definition.reauthWithinSeconds ?? 300] : []),
      ...reauth,
    ]
    // D-12: a production apply through a person's CLI needs a proof too.
    if (caller.kind === 'bearer' && productionWrite(plan)) windows.push(300)
    if (windows.length === 0 || plan.actionClass === 'critical') {
      return { caller, window: undefined }
    }
    if (freshProof(principalOf(caller), Math.min(...windows), 'plan.apply')) {
      return { caller, window: undefined }
    }
    if (caller.kind === 'session') {
      const window = await matchingWindow(
        tx,
        { kind: 'web', identityId: caller.session.identityId, sessionId: caller.session.sessionId },
        plan,
      )
      return window === undefined
        ? { caller, window: undefined }
        : { caller: { ...caller, window }, window }
    }
    const grant = ownCliGrant(caller.principal)
    if (grant === undefined) return { caller, window: undefined }
    const window = await matchingWindow(
      tx,
      { kind: 'cli', identityId: grant.identityId, grantId: grant.grantId },
      plan,
    )
    return window === undefined
      ? { caller, window: undefined }
      : { caller: { ...caller, principal: { ...caller.principal, window } }, window }
  }

  /** A live window of this caller that covers the plan's apply now (read-only, REV-APR P3-2). */
  async #coveringWindow(
    q: Queryable,
    caller: Caller,
    plan: PlanRecord,
  ): Promise<{ readonly windowId: string; readonly expiresAt: string } | undefined> {
    if (plan.state !== 'active' || plan.actionClass === 'critical') return undefined
    if (caller.kind === 'session') {
      return windowCovering(
        q,
        { kind: 'web', identityId: caller.session.identityId, sessionId: caller.session.sessionId },
        plan,
      )
    }
    const grant = ownCliGrant(caller.principal)
    return grant === undefined
      ? undefined
      : windowCovering(
          q,
          { kind: 'cli', identityId: grant.identityId, grantId: grant.grantId },
          plan,
        )
  }

  /** The combined impact of a set of the caller's own active plans and the digest of a window over it. */
  async authorizationWindowPreview(
    caller: Caller,
    planIds: readonly string[],
  ): Promise<PlanSetImpact> {
    const q = this.#d.auth.store
    await this.#admit(q, 'authorization_window.preview', caller)
    const entries: PlanSetEntry[] = []
    for (const planId of planIds) {
      const plan = isId('pln', planId) ? await readPlan(q, planId) : undefined
      if (plan === undefined || !this.#ownPlanOf(caller, plan)) {
        throw new OperationError('PLAN_NOT_FOUND')
      }
      entries.push({ plan, operationId: null, operationState: null })
    }
    return planSetImpact('exponetdb/authorization-window/v1', entries)
  }

  /** Whether the plan is the caller's own, made through the caller's own client kind. */
  #ownPlanOf(caller: Caller, plan: PlanRecord): boolean {
    return (
      plan.actor.kind === 'human' &&
      plan.actor.identityId === identityOf(caller) &&
      plan.actor.client === (caller.kind === 'session' ? 'web' : 'cli')
    )
  }

  /**
   * Creates an authorization window over own active plans with one fresh
   * proof: the session's re-authentication, or a CLI step-up confirmed for
   * exactly this set (binding v2). All or nothing: a plan that is not the
   * caller's own, not active, at another hash or critical refuses the window.
   */
  createAuthorizationWindow(
    requested: Caller,
    body: AuthorizationWindowRequest,
  ): Promise<AuthorizationWindowView> {
    return this.#d.auth.store.transaction('application.authorization_window.create', async (tx) => {
      const refused = (planId: string | null, reason: string) =>
        new AuthError('AUTHORIZATION_WINDOW_REFUSED', { details: { planId, reason } })
      const digest = planSetDigest('exponetdb/authorization-window/v1', body.plans)
      // A CLI proves presence with a step-up bound to exactly this set (step-up binding v2).
      let caller = requested
      let redeem: () => Promise<void> = async () => undefined
      let stepUpId: string | undefined
      if (requested.kind === 'bearer' && requested.stepUpId !== undefined) {
        const grant = ownCliGrant(requested.principal)
        const installationId = this.#d.installation.installationId
        if (grant === undefined || installationId === undefined)
          throw new AuthError('REAUTH_REQUIRED')
        const binding: StepUpBinding = {
          installationId,
          ...grant,
          action: 'authorization_window.create',
          planId: null,
          planHash: null,
          tokenId: null,
          planSetDigest: body.digest,
        }
        const receipt = await matchingReceipt(tx, requested.stepUpId, binding)
        if (receipt === undefined) throw new AuthError('REAUTH_REQUIRED')
        // The set the person saw in the browser is the stored one: it must be this request's.
        const stored = await tx.query(
          'application.step_up.stored_plans',
          'SELECT plan_id, plan_hash FROM stepup.step_up_plans WHERE step_up_id = $1',
          [receipt.stepUpId],
        )
        const storedDigest = planSetDigest(
          'exponetdb/authorization-window/v1',
          stored.rows.map((r) => ({ planId: r.text('plan_id'), planHash: r.text('plan_hash') })),
        )
        if (stored.rows.length === 0 || storedDigest !== body.digest) {
          throw new AuthError('REAUTH_REQUIRED')
        }
        stepUpId = receipt.stepUpId
        caller = {
          ...requested,
          principal: {
            ...requested.principal,
            stepUp: { reauthAt: receipt.reauthAt, reauthAgeSeconds: receipt.reauthAgeSeconds },
          },
        }
        const principal = requested.principal
        redeem = () =>
          redeemReceipt(tx, { clock: this.#d.policy.clock }, receipt, binding, principal)
      }
      await this.#admit(tx, 'authorization_window.create', caller)
      if (digest !== body.digest) throw refused(null, 'digest_mismatch')
      const plans: PlanRecord[] = []
      for (const item of body.plans) {
        const plan = await readPlan(tx, item.planId)
        if (plan === undefined) throw new OperationError('PLAN_NOT_FOUND')
        if (plan.actor.kind !== 'human' || plan.actor.identityId !== identityOf(caller)) {
          throw refused(plan.planId, 'not_own_plan')
        }
        if (plan.actor.client !== (caller.kind === 'session' ? 'web' : 'cli')) {
          throw refused(plan.planId, 'other_client')
        }
        if (plan.state !== 'active') throw refused(plan.planId, 'not_active')
        if (plan.planHash !== item.planHash) throw refused(plan.planId, 'plan_stale')
        if (plan.actionClass === 'critical') throw refused(plan.planId, 'critical_plan')
        if (NOT_WINDOWABLE.has(plan.kind)) throw refused(plan.planId, 'policy_change')
        plans.push(plan)
      }
      const settings = await readPolicySettings(tx, {})
      const limits = resolveParams(authorizationWindowLimits, settings, {})
      const maxMinutes =
        limits.ok && typeof limits.value['maxMinutes'] === 'number'
          ? limits.value['maxMinutes']
          : 15
      const minutes = Math.min(body.minutes ?? maxMinutes, 15)
      const decision = await new PolicyEngine({
        registry: this.#d.policy.registry,
        providers: [principalFacts],
        codeVersion: this.#d.policy.codeVersion,
        clock: this.#d.policy.clock,
      }).evaluate({
        request: {
          kind: 'authorization_window.create',
          principal: {
            kind: 'human',
            identityId: identityOf(caller),
            client: caller.kind === 'session' ? 'web' : 'cli',
          },
          subject: {},
          content: { plans: plans.length, minutes },
        },
        settings,
      })
      if (decision.decision !== 'allow') {
        throw new AuthError('POLICY_DENIED', {
          details: {
            rules: decision.rules
              .filter((r) => r.result === 'fail' || r.result === 'unknown')
              .map((r) => ({
                id: r.id,
                result: r.result,
                severity: r.severity,
                message: r.message,
                overridableByBreakGlass: r.overridableByBreakGlass,
              })),
          },
        })
      }
      let client: WindowClient
      if (caller.kind === 'session') {
        const eventId = caller.session.reauthEventId
        if (eventId === null) throw new AuthError('REAUTH_REQUIRED')
        client = { kind: 'web', sessionId: caller.session.sessionId, reauthEventId: eventId }
      } else {
        const grant = ownCliGrant(caller.principal)
        if (grant === undefined || stepUpId === undefined) throw new AuthError('REAUTH_REQUIRED')
        client = { kind: 'cli', grantId: grant.grantId, stepUpId }
      }
      const created = await createWindow(
        tx,
        { clock: this.#d.policy.clock },
        {
          identityId: identityOf(caller),
          client,
          plans,
          digest,
          minutes,
          policyVersion: decision.policyVersion,
        },
        {
          session: caller.kind === 'session' ? caller.session : null,
          label:
            caller.kind === 'session'
              ? `human #${caller.session.labelNumber}`
              : caller.principal.label,
          ...(caller.kind === 'bearer' && client.kind === 'cli'
            ? {
                cli: {
                  clientId: ownCliGrant(caller.principal)?.clientId ?? '',
                  grantId: client.grantId,
                  reauthAt: caller.principal.stepUp?.reauthAt ?? '',
                },
              }
            : {}),
        },
      )
      await redeem()
      return created
    })
  }

  async authorizationWindows(caller: Caller): Promise<{ items: AuthorizationWindowView[] }> {
    const q = this.#d.auth.store
    await this.#admit(q, 'authorization_window.list', caller)
    return { items: await listWindows(q, identityOf(caller)) }
  }

  revokeAuthorizationWindow(caller: Caller, windowId: string): Promise<AuthorizationWindowView> {
    return this.#d.auth.store.transaction('application.authorization_window.revoke', async (tx) => {
      await this.#admit(tx, 'authorization_window.revoke', caller)
      return revokeWindow(tx, { clock: this.#d.policy.clock }, identityOf(caller), windowId, {
        session: caller.kind === 'session' ? caller.session : null,
        label:
          caller.kind === 'session'
            ? `human #${caller.session.labelNumber}`
            : caller.principal.label,
        client: caller.kind === 'session' ? 'web' : 'cli',
      })
    })
  }

  // ----- CLI step-ups (ADR-0026) -----

  /**
   * Redeems the step-up receipt a bearer request names, for the binding the
   * use case recomputed from its own state: returns the caller with the
   * proof for this request and `redeem`, to be called once the bound action
   * succeeded (in the same transaction). A request without a receipt keeps
   * its caller; a receipt that does not match answers `REAUTH_REQUIRED`.
   */
  async #withStepUp(
    tx: Tx,
    caller: Caller,
    bound: {
      readonly action: StepUpAction
      readonly planId: string | null
      readonly planHash: string | null
      readonly tokenId: string | null
    },
  ): Promise<{ readonly caller: Caller; redeem(): Promise<void> }> {
    if (caller.kind !== 'bearer' || caller.stepUpId === undefined) {
      return { caller, redeem: async () => undefined }
    }
    const grant = ownCliGrant(caller.principal)
    const installationId = this.#d.installation.installationId
    if (grant === undefined || installationId === undefined) {
      throw new AuthError('REAUTH_REQUIRED')
    }
    const binding: StepUpBinding = { installationId, ...grant, ...bound }
    const receipt = await matchingReceipt(tx, caller.stepUpId, binding)
    if (receipt === undefined) {
      throw new AuthError('REAUTH_REQUIRED')
    }
    const principal = caller.principal
    return {
      caller: {
        ...caller,
        principal: {
          ...principal,
          stepUp: { reauthAt: receipt.reauthAt, reauthAgeSeconds: receipt.reauthAgeSeconds },
        },
      },
      redeem: () => redeemReceipt(tx, { clock: this.#d.policy.clock }, receipt, binding, principal),
    }
  }

  /**
   * A person's first-party CLI asks for a step-up for one action
   * (ADR-0026 §1). The binding is built from server state: the presenting
   * grant, the plan's stored hash (a plan of this person that is active and
   * needs a fresh proof to apply) or an enrollment token this person may
   * reveal now. Anything else answers like an unknown object.
   */
  async requestStepUp(
    caller: Caller,
    body: {
      readonly action: string
      readonly planId?: string | undefined
      readonly tokenId?: string | undefined
      readonly activation?:
        | {
            readonly targets: readonly string[]
            readonly request: Parameters<typeof activationDigest>[1]
          }
        | undefined
      readonly plans?: readonly { readonly planId: string; readonly planHash: string }[] | undefined
    },
  ): Promise<StepUpWithPlans> {
    return this.#d.auth.store.transaction('application.step_up.request', async (tx) => {
      await this.#admit(tx, 'step_up.request', caller)
      if (caller.kind !== 'bearer') throw new AuthError('PERMISSION_DENIED')
      const grant = ownCliGrant(caller.principal)
      const installationId = this.#d.installation.installationId
      if (grant === undefined) throw new AuthError('PERMISSION_DENIED')
      if (installationId === undefined) throw new AuthError('CONTROL_PLANE_DEGRADED')
      if (!isStepUpAction(body.action)) {
        throw new RegistryError('VALIDATION_FAILED', {
          errors: [
            { path: '/action', code: 'invalid', message: 'No step-up exists for this action.' },
          ],
        })
      }
      let bound: {
        planId: string | null
        planHash: string | null
        tokenId: string | null
        planSetDigest?: string
      }
      let summary: Record<string, unknown> | undefined
      if (body.action === 'authorization_window.create') {
        // Maturation D-8 (binding v2): own active CLI plans at their hashes, none critical.
        const plans = body.plans ?? []
        if (plans.length === 0) throw new AuthError('NOT_FOUND')
        for (const item of plans) {
          const plan = await readPlan(tx, item.planId)
          if (
            plan === undefined ||
            plan.state !== 'active' ||
            plan.planHash !== item.planHash ||
            plan.actionClass === 'critical' ||
            NOT_WINDOWABLE.has(plan.kind) ||
            plan.actor.kind !== 'human' ||
            plan.actor.identityId !== grant.identityId ||
            plan.actor.client !== 'cli' ||
            !(await this.#mayReadPlan(tx, caller, plan))
          ) {
            throw new AuthError('NOT_FOUND')
          }
        }
        bound = {
          planId: null,
          planHash: null,
          tokenId: null,
          planSetDigest: planSetDigest('exponetdb/authorization-window/v1', plans),
        }
      } else if (body.action === 'plan.apply') {
        const plan = body.planId === undefined ? undefined : await readPlan(tx, body.planId)
        if (
          plan === undefined ||
          plan.state !== 'active' ||
          plan.actor.identityId !== grant.identityId ||
          plan.actor.client !== 'cli' ||
          !(await this.#mayReadPlan(tx, caller, plan))
        ) {
          throw new AuthError('NOT_FOUND')
        }
        const definition = isActionId(plan.kind) ? actionDefinition(plan.kind) : undefined
        const needsProof =
          definition?.reauthentication === true ||
          requirementsOf(plan).some((r) => r.kind === 'reauth') ||
          // Maturation D-12: every production apply through a person's CLI.
          productionWrite(plan)
        if (!needsProof) throw new AuthError('CONFLICT')
        bound = { planId: plan.planId, planHash: plan.planHash, tokenId: null }
      } else if (body.action === 'breakglass.activate') {
        // Bound to the exact activation the person confirms (REV-BG F-3); the activation itself is
        // authorized again when the receipt is redeemed (break-glass.md §8.3).
        const activation = body.activation
        if (body.planId !== undefined || body.tokenId !== undefined || activation === undefined) {
          throw new RegistryError('VALIDATION_FAILED', {
            errors: [
              {
                path: '/activation',
                code: 'required',
                message: 'A break-glass step-up names the activation it confirms.',
              },
            ],
          })
        }
        const targets = await this.#activationTargets(tx, caller, activation.targets)
        bound = {
          planId: null,
          planHash: activationDigest(
            targets.map((t) => t.targetId),
            activation.request,
          ),
          tokenId: null,
        }
        summary = activationSummary(targets, activation.request)
      } else {
        const tokenId = body.tokenId
        const { rows } =
          tokenId === undefined || !isId('ent', tokenId)
            ? { rows: [] }
            : await tx.query(
                'application.step_up.token',
                `SELECT 1 FROM nodes.enrollment_tokens
                  WHERE token_id = $1 AND state = 'created' AND reveal_by = $2 AND reveal_until > clock_timestamp()`,
                [tokenId, grant.identityId],
              )
        if (rows.length !== 1 || tokenId === undefined) throw new AuthError('NOT_FOUND')
        bound = { planId: null, planHash: null, tokenId }
      }
      const created = await createStepUp(
        tx,
        { clock: this.#d.policy.clock },
        { installationId, ...grant, action: body.action, ...bound },
        caller.principal,
        this.publicOrigin,
        summary,
      )
      if (body.action === 'authorization_window.create') {
        // REV-APR P1-1: the set is kept beside the step-up, so the person confirming in the
        // browser sees exactly these plans from the server's records.
        for (const item of body.plans ?? []) {
          await tx.query(
            'application.step_up.plan',
            'INSERT INTO stepup.step_up_plans (step_up_id, plan_id, plan_hash) VALUES ($1, $2, $3)',
            [created.id, item.planId, item.planHash],
          )
        }
      }
      return this.#withPlans(tx, created)
    })
  }

  /**
   * A step-up with the server's combined impact of the plans it is bound to, each with its
   * summary (REV-APR P1-1, P2-1): the plan of a `plan.apply` step-up or the stored set of an
   * `authorization_window.create` one; null for a step-up bound to no plan.
   */
  async #withPlans(q: Queryable, view: StepUpView): Promise<StepUpWithPlans> {
    const { rows } = await q.query(
      'application.step_up.plans',
      `SELECT plan_id FROM stepup.step_up_plans WHERE step_up_id = $1
       UNION SELECT plan_id FROM stepup.step_ups WHERE step_up_id = $1 AND plan_id IS NOT NULL
       ORDER BY plan_id`,
      [view.id],
    )
    const entries: PlanSetEntry[] = []
    for (const row of rows) {
      const plan = await readPlan(q, row.text('plan_id'))
      if (plan === undefined) throw new AuthError('INTERNAL')
      entries.push({ plan, operationId: null, operationState: null })
    }
    if (entries.length === 0) return { ...view, plans: null }
    const impact = planSetImpact('exponetdb/authorization-window/v1', entries)
    // REV-APR R2-P3-3: each plan's state now, so a page never lists a plan that can no longer
    // be applied as if it could (an active plan past its expiry by the database clock is expired).
    const states = await q.query(
      'application.step_up.plan_states',
      `SELECT plan_id, CASE WHEN state = 'active' AND expires_at <= clock_timestamp()
                            THEN 'expired' ELSE state END AS state
         FROM operations.plans WHERE plan_id = ANY ($1::text[])`,
      [entries.map((e) => e.plan.planId)],
    )
    const stateOf = new Map(states.rows.map((r) => [r.text('plan_id'), r.text('state')]))
    const items: PlanSetImpact['items'][number][] = []
    for (const [i, item] of impact.items.entries()) {
      const entry = entries[i]
      const state = stateOf.get(item.planId)
      items.push({
        ...item,
        ...(entry === undefined ? {} : { summary: await planSummary(q, entry.plan) }),
        ...(state === undefined ? {} : { state: state as PlanState }),
      })
    }
    return { ...view, plans: { ...impact, items } }
  }

  async stepUp(caller: Caller, stepUpId: string): Promise<StepUpWithPlans> {
    await this.#admit(this.#d.auth.store, 'step_up.get', caller)
    const view = await readStepUp(
      this.#d.auth.store,
      stepUpReader(caller),
      stepUpId,
      this.publicOrigin,
    )
    return this.#withPlans(this.#d.auth.store, view)
  }

  /**
   * Confirms a step-up in the Web App (ADR-0026 §2): the engine requires a
   * fresh passkey or TOTP proof of this session first. A wrong code counts
   * as an attempt (kept), then answers VALIDATION_FAILED; five end it.
   */
  async confirmStepUp(
    caller: Caller,
    stepUpId: string,
    userCode: string,
  ): Promise<StepUpWithPlans> {
    const outcome = await this.#d.auth.store.transaction(
      'application.step_up.confirm',
      async (tx) => {
        await this.#authorize(tx, 'step_up.confirm', caller, selfRef(caller))
        return confirmStepUp(
          tx,
          { clock: this.#d.policy.clock },
          sessionOf(caller),
          stepUpId,
          userCode,
          this.publicOrigin,
        )
      },
    )
    if (outcome.ok) return this.#withPlans(this.#d.auth.store, outcome.view)
    if (outcome.reason === 'code_mismatch') {
      throw new RegistryError('VALIDATION_FAILED', {
        errors: [{ path: '/userCode', code: 'invalid', message: 'The code does not match.' }],
      })
    }
    throw new AuthError('CONFLICT')
  }

  async cancelStepUp(caller: Caller, stepUpId: string): Promise<StepUpWithPlans> {
    return this.#d.auth.store.transaction('application.step_up.cancel', async (tx) => {
      await this.#admit(tx, 'step_up.cancel', caller)
      return this.#withPlans(
        tx,
        await cancelStepUp(tx, stepUpReader(caller), stepUpId, this.publicOrigin),
      )
    })
  }

  /**
   * Plans the caller may read, newest first (Wave 6), by the same rule and
   * with the same guarantees as `operations`: visibility is decided per
   * candidate before the page is cut, at most `SCAN_LIMIT` candidates per
   * call, and the cursor continues the scan.
   */
  async plans(
    caller: Caller,
    query: {
      readonly target?: string | undefined
      readonly kind?: string | undefined
      readonly state?: string | undefined
      readonly actor?: 'self' | 'any' | undefined
      readonly client?: string | undefined
      readonly limit?: number | undefined
      readonly cursor?: string | undefined
    },
  ): Promise<{ items: PlanRead[]; nextCursor: string | null }> {
    const limit = query.limit ?? 50
    const SCAN_LIMIT = 2000
    let targetId: string | null = null
    if (query.target !== undefined) {
      targetId = (await this.registry.target(caller, query.target)).id
    }
    const after = decodePlanCursor(query.cursor)
    const identity = identityOf(caller)
    return this.#d.auth.store.transaction('application.plan.list', async (tx) => {
      const { rows } = await tx.query(
        'application.plan.candidates',
        `SELECT plan_id FROM operations.plans
          WHERE ($1::text IS NULL OR target_id = $1)
            AND ($2::text IS NULL OR kind = $2)
            -- UXT-5 N11: filter by the state a read shows (an active plan past its expiry is expired).
            AND ($3::text IS NULL OR (CASE WHEN state = 'active' AND expires_at <= clock_timestamp()
                                           THEN 'expired' ELSE state END) = $3)
            AND ($4::text IS NULL OR actor_id = $4)
            AND ($5::text IS NULL OR plan_id < $5)
            AND ($7::text IS NULL OR client_id = $7)
          ORDER BY plan_id DESC
          LIMIT $6`,
        [
          targetId,
          query.kind ?? null,
          query.state ?? null,
          query.actor === 'self' ? identity : null,
          after,
          SCAN_LIMIT + 1,
          query.client ?? null,
        ],
      )
      const items: PlanView[] = []
      const decided = new Map<string, boolean>()
      let next: string | null = null
      let scanned = 0
      for (const row of rows) {
        if (scanned === SCAN_LIMIT || items.length === limit) break
        scanned++
        const id = row.text('plan_id')
        next = encodePlanCursor(id)
        const plan = await readPlan(tx, id)
        if (plan === undefined) continue
        const subject: SubjectRef = { kind: 'plan', subject: subjectOf(plan) }
        const memo = `${isActionId(plan.kind) ? readPermissionOfKind(plan.kind) : plan.kind}|${JSON.stringify(subject)}`
        let allowed = decided.get(memo)
        if (allowed === undefined) {
          allowed = await this.#mayRead(tx, caller, 'plan.list', plan.kind, subject)
          decided.set(memo, allowed)
        }
        if (allowed) items.push(await planView(tx, plan))
      }
      // The operation of each listed plan, one read for the page.
      const operations = await operationsOfPlans(
        tx,
        items.map((i) => i.id),
      )
      return {
        items: items.map((i) => planRead(i, operations.get(i.id))),
        nextCursor: scanned === rows.length ? null : next,
      }
    })
  }

  /**
   * Cancels an operation that has not started (awaiting approval or
   * queued; Wave 6). Only the actor that applied the plan may cancel it,
   * with the plan kind's permission; a caller who may not read the
   * operation gets `OPERATION_NOT_FOUND`. The database guard lets the
   * serve role cancel only an operation that has not started (EXO02).
   */
  async cancelOperation(caller: Caller, operationId: string): Promise<OperationView> {
    await this.#d.auth.store.transaction('application.operation.cancel', async (tx) => {
      const { rows } = isId('op', operationId)
        ? await tx.query(
            'application.operation.for_cancel',
            `SELECT kind, plan_id, state, actor_kind, actor_id, client_kind,
                    (lease_owner IS NOT NULL AND lease_expires_at >= clock_timestamp()) AS lease_live
               FROM operations.operations WHERE operation_id = $1 FOR UPDATE`,
            [operationId],
          )
        : { rows: [] }
      const row = rows[0]
      const planId = row?.textOrNull('plan_id') ?? null
      const plan = planId === null ? undefined : await readPlan(tx, planId)
      if (
        row === undefined ||
        plan === undefined ||
        !(await this.#mayRead(tx, caller, 'operation.get', row.text('kind'), {
          kind: 'plan',
          subject: subjectOf(plan),
        }))
      ) {
        throw new AuthError('OPERATION_NOT_FOUND')
      }
      await this.#authorize(
        tx,
        'operation.cancel',
        caller,
        { kind: 'plan', subject: subjectOf(plan) },
        plan.kind,
      )
      const actor = registryOperationActor(actorFor(caller, plan.kind, plan.actionClass))
      // The applying actor only, as apply and withdraw bind it: the identity, the client kind
      // and the registered client (another client of the same person cannot cancel).
      if (
        row.text('actor_kind') !== actor.kind ||
        row.textOrNull('actor_id') !== actor.identityId ||
        row.text('client_kind') !== actor.client ||
        plan.actor.clientId !== actor.clientId
      ) {
        throw new OperationError('PLAN_BINDING_ACTOR')
      }
      const state = row.text('state')
      if (state !== 'awaiting_approval' && state !== 'queued') {
        throw new RegistryError('OPERATION_NOT_CANCELABLE', { state })
      }
      // STB-02: a worker that holds a live lease may be starting it right now; that race is a
      // conflict the person may retry, not an internal error. An expired lease no longer protects a
      // start, and the guard clears it with the cancel.
      if (row.boolOrNull('lease_live') === true) {
        throw new OperationError('operation_state_changed')
      }
      await transitionOperation(
        tx,
        {
          operationId: operationId as OperationId,
          from: state,
          to: 'canceled',
          // Nothing ran: a canceled operation admits only these outcomes (§4.1).
          applyOutcome: 'not_started',
          verificationOutcome: 'not_applicable',
          actor,
          errorCode: 'OPERATION_CANCELLED',
          detail: { canceledBy: actor.identityId },
        },
        { clock: this.#d.policy.clock },
      )
    })
    return this.#operationFor(this.#d.auth.store, caller, operationId)
  }

  /**
   * Asks the worker to verify again an operation that needs attention after
   * an applied change whose verification errored or never finished (Wave 6,
   * failure case E10; operations-engine.md §4.1, needs_attention to
   * verifying). Anyone with the plan kind's permission on the plan's subject
   * may ask; a caller who may not read the operation gets
   * `OPERATION_NOT_FOUND`. serve records the request, audited; the worker
   * claims the operation and moves it under its lease. The change never runs
   * again: the kind re-runs its read-only verification.
   */
  async retryOperationVerification(caller: Caller, operationId: string): Promise<OperationView> {
    await this.#d.auth.store.transaction('application.operation.retry_verification', async (tx) => {
      const { rows } = isId('op', operationId)
        ? await tx.query(
            'application.operation.for_retry',
            `SELECT kind, plan_id, state, apply_outcome, verification_outcome
               FROM operations.operations WHERE operation_id = $1 FOR UPDATE`,
            [operationId],
          )
        : { rows: [] }
      const row = rows[0]
      const planId = row?.textOrNull('plan_id') ?? null
      const plan = planId === null ? undefined : await readPlan(tx, planId)
      if (
        row === undefined ||
        plan === undefined ||
        !(await this.#mayRead(tx, caller, 'operation.get', row.text('kind'), {
          kind: 'plan',
          subject: subjectOf(plan),
        }))
      ) {
        throw new AuthError('OPERATION_NOT_FOUND')
      }
      await this.#authorize(
        tx,
        'operation.retry_verification',
        caller,
        { kind: 'plan', subject: subjectOf(plan) },
        plan.kind,
      )
      const state = row.text('state')
      // The same rule the operation reads show as `retryable`.
      if (
        !verificationRetryable({
          kind: row.text('kind'),
          state,
          applyOutcome: row.text('apply_outcome'),
          verificationOutcome: row.text('verification_outcome'),
        })
      ) {
        throw new RegistryError('OPERATION_NOT_RETRYABLE', { state })
      }
      const actor = actorFor(caller, 'operation.retry_verification')
      await requestVerificationRetry(tx, operationId, actor.identityId)
      await appendAuditEvent(
        tx,
        {
          action: 'operation.retry_verification',
          phase: 'requested',
          actor: {
            kind: actor.kind ?? 'human',
            identityId: actor.identityId,
            label: actor.label as never,
            reauthAt: actor.reauthAt,
          },
          client: { clientId: actor.clientId ?? null, kind: actor.client ?? 'web' },
          refs: { operationId: operationId as OperationId, planId: plan.planId },
          changes: { from: state, to: 'verifying' },
          result: { status: 'succeeded' },
        },
        { clock: this.#d.policy.clock },
      )
    })
    return this.#operationFor(this.#d.auth.store, caller, operationId)
  }

  /**
   * Plans `operation.force_release` (VC-006, VC-055, VC-007, operations-engine.md
   * §4.1): the exit of an operation in `needs_attention` of any kind. A person
   * with `operations.recover` on its plan's subject states what happened to
   * its change and why; the plan takes the domains the operation holds and
   * names it, and applying it (`plan.apply`, a fresh re-authentication) closes
   * it, running nothing of it again. `not_applied` is refused for a change the
   * engine recorded as applied. A caller who may not read the operation gets
   * `OPERATION_NOT_FOUND`.
   */
  async planForceRelease(
    caller: Caller,
    operationId: string,
    body: { readonly outcome: AssertedOutcome; readonly reason: string },
    idempotency?: { readonly key: string; readonly requestHash: string },
  ): Promise<PlanView> {
    const reason = body.reason.trim()
    if (reason.length === 0) {
      throw new RegistryError('VALIDATION_FAILED', {
        errors: [
          { path: '/reason', code: 'too_small', message: 'Say why the operation is released.' },
        ],
      })
    }
    const stuck = async (tx: Tx) => {
      const { rows } = isId('op', operationId)
        ? await tx.query(
            'application.operation.for_release',
            `SELECT kind, plan_id, state, apply_outcome FROM operations.operations
              WHERE operation_id = $1 FOR UPDATE`,
            [operationId],
          )
        : { rows: [] }
      const row = rows[0]
      const planId = row?.textOrNull('plan_id') ?? null
      const plan = planId === null ? undefined : await readPlan(tx, planId)
      if (
        row === undefined ||
        plan === undefined ||
        !(await this.#mayRead(tx, caller, 'operation.get', row.text('kind'), {
          kind: 'plan',
          subject: subjectOf(plan),
        }))
      ) {
        throw new AuthError('OPERATION_NOT_FOUND')
      }
      return { row, plan }
    }
    return this.#plan(
      caller,
      'operation.force_release.plan',
      idempotency,
      (c) => registryActor(planActor(c)),
      async (tx, actor) => {
        const { row, plan } = await stuck(tx)
        const state = row.text('state')
        if (state !== 'needs_attention') {
          throw new RegistryError('OPERATION_NOT_RELEASABLE', { state })
        }
        // The engine saw the change applied: a person cannot record it as not applied.
        if (body.outcome === 'not_applied' && row.text('apply_outcome') !== 'unknown') {
          throw new RegistryError('VALIDATION_FAILED', {
            errors: [
              {
                path: '/outcome',
                code: 'contradicts_outcome',
                message: 'The change is recorded as applied; release it as applied or unknown.',
              },
            ],
          })
        }
        const subject = subjectOf(plan)
        const content = {
          operationId,
          outcome: body.outcome,
          reason,
          domains: [...(await heldLocks(tx, operationId))],
        }
        const policy = await new PolicyEngine({
          registry: this.#d.policy.registry,
          providers: [],
          codeVersion: this.#d.policy.codeVersion,
          clock: this.#d.policy.clock,
        }).evaluate({
          request: {
            kind: FORCE_RELEASE_KIND,
            principal: {
              kind: 'human',
              identityId: actor.identityId,
              client: actor.client ?? 'web',
            },
            subject: subject.tier === undefined ? {} : { tier: subject.tier },
            content,
          },
          settings: await readPolicySettings(tx, {}),
        })
        return createPlan(
          tx,
          {
            kind: FORCE_RELEASE_KIND,
            kindVersion: 1,
            actionClass: 'high',
            actor: registryOperationActor(actor),
            subject,
            content,
            analysis: {
              operationId,
              kind: row.text('kind'),
              state,
              applyOutcome: row.text('apply_outcome'),
              statedOutcome: body.outcome,
              effect:
                'the operation is closed with the stated outcome and its exclusivity domains are released; nothing of it runs again',
            },
            policy,
          },
          { clock: this.#d.policy.clock },
        )
      },
      async (tx) => ({ kind: 'plan', subject: subjectOf((await stuck(tx)).plan) }),
    )
  }

  /**
   * OD-70 (d): plans the purge of a project's bundle revisions that no plan references and that
   * are older than {@link PURGE_AGE_DAYS} days. The plan lists them with their bytes; `plan.apply`
   * (re-authentication) lets the worker delete exactly those.
   */
  async planRevisionPurge(
    caller: Caller,
    projectId: string,
    body: { readonly reason: string },
    idempotency?: { readonly key: string; readonly requestHash: string },
  ): Promise<PlanView> {
    const reason = body.reason.trim()
    if (reason.length === 0) {
      throw new RegistryError('VALIDATION_FAILED', {
        errors: [
          { path: '/reason', code: 'too_small', message: 'Say why the revisions are purged.' },
        ],
      })
    }
    return this.#plan(
      caller,
      'migration.revisions.purge.plan',
      idempotency,
      (c) => registryActor(planActor(c)),
      async (tx, actor) => {
        const revisions = await purgeableRevisions(tx, projectId)
        if (revisions.length === 0) {
          throw new RegistryError('REGISTRY_CONFLICT', { reason: 'nothing_to_purge' })
        }
        const content: JsonObject = {
          projectId,
          reason,
          revisions: revisions.map((r) => ({ ...r })),
        }
        const policy = await new PolicyEngine({
          registry: this.#d.policy.registry,
          providers: [],
          codeVersion: this.#d.policy.codeVersion,
          clock: this.#d.policy.clock,
        }).evaluate({
          request: {
            kind: REVISION_PURGE_KIND,
            principal: {
              kind: 'human',
              identityId: actor.identityId,
              client: actor.client ?? 'web',
            },
            subject: {},
            content,
          },
          settings: await readPolicySettings(tx, {}),
        })
        return createPlan(
          tx,
          {
            kind: REVISION_PURGE_KIND,
            kindVersion: 1,
            actionClass: 'high',
            actor: registryOperationActor(actor),
            subject: { projectId },
            content,
            analysis: {
              revisions: revisions.length,
              bytes: revisions.reduce((n, r) => n + r.bytes, 0),
              olderThanDays: PURGE_AGE_DAYS,
              effect:
                'these revisions are deleted from the Control Store; a revision a plan names by the time of the apply stays',
            },
            policy,
          },
          { clock: this.#d.policy.clock },
        )
      },
      async (tx) => {
        if (!isId('prj', projectId) || (await getProject(tx, projectId)) === undefined) {
          throw new RegistryError('NOT_FOUND')
        }
        return { kind: 'project', projectId }
      },
    )
  }

  // ----- inline access changes (C-6: precondition, re-authentication, mutation, audit) -----

  async invite(
    meta: RequestMeta,
    caller: Caller,
    body: { readonly email: string; readonly displayName?: string | undefined },
  ): Promise<InvitationResponse> {
    const request = await auditRequest(this.#d.auth.keys, meta)
    const result = await this.#d.auth.store.transaction('application.invite', async (tx) => {
      await this.#authorize(tx, 'access.identity.invite', caller, INSTALLATION)
      return inviteIdentity(tx, this.#d.auth, sessionOf(caller), request, body)
    })
    const outcomes = await dispatchNotifications(this.#d.auth.store, this.#d.auth.channel, [
      result.delivery,
    ])
    const outcome =
      result.delivery === undefined ? undefined : outcomes.get(result.delivery.notificationId)
    return {
      identity: result.identity,
      invitation: {
        link: result.link,
        expiresAt: result.expiresAt,
        delivery: deliveryStatus(this.#d.auth, outcome),
      },
    }
  }

  async reissueInvitation(
    meta: RequestMeta,
    caller: Caller,
    identityId: IdentityId,
  ): Promise<InvitationResponse> {
    const request = await auditRequest(this.#d.auth.keys, meta)
    const result = await this.#d.auth.store.transaction('application.reissue', async (tx) => {
      await this.#authorize(tx, 'access.invitation.reissue', caller, INSTALLATION)
      return reissueInvitation(tx, this.#d.auth, sessionOf(caller), request, identityId)
    })
    const outcomes = await dispatchNotifications(this.#d.auth.store, this.#d.auth.channel, [
      result.delivery,
    ])
    const outcome =
      result.delivery === undefined ? undefined : outcomes.get(result.delivery.notificationId)
    return {
      identity: result.identity,
      invitation: {
        link: result.link,
        expiresAt: result.expiresAt,
        delivery: deliveryStatus(this.#d.auth, outcome),
      },
    }
  }

  async disable(
    meta: RequestMeta,
    caller: Caller,
    identityId: IdentityId,
    body: DisableIdentityRequest,
  ): Promise<IdentityView> {
    const { reason, ...choices } = body
    const request = await auditRequest(this.#d.auth.keys, meta)
    const result = await this.#d.auth.store.transaction('application.disable', async (tx) => {
      const authorization = await this.#d.authorizer.authorize(
        tx,
        {
          action: 'access.identity.disable',
          principal: principalOf(caller),
          ...(caller.kind === 'bearer' ? { resource: caller.resource } : {}),
        },
        INSTALLATION,
      )
      const session = authorization.allowed ? sessionOf(caller) : undefined
      const decision = await withPolicy(principalOf(caller), authorization, () =>
        evaluateAccessPolicy(tx, this.#d.policy, {
          kind: 'access.identity.disable',
          actor: { identityId: identityOf(caller), reauthAt: session?.reauthAt ?? null },
          change: { kind: 'identity.disable', identityId },
          content: { identityId },
        }),
      )
      if (decision.decision !== 'allow' || session === undefined) {
        throw decision.decision === 'deny' ? decision.error : new AuthError('APPROVAL_REQUIRED')
      }
      return disableIdentity(tx, this.#d.auth, session, request, identityId, reason, choices)
    })
    await dispatchNotifications(this.#d.auth.store, this.#d.auth.channel, [result.delivery])
    return result.identity
  }

  /** What a person would leave behind: every account they answer for, every live key or grant they set up. */
  async responsibilities(caller: Caller, identityId: IdentityId): Promise<Responsibilities> {
    const store = this.#d.auth.store
    await this.#authorize(store, 'access.identity.responsibilities.get', caller, INSTALLATION)
    await getIdentity(store, identityId)
    return readResponsibilities(store, identityId)
  }

  // ----- planned access changes -----

  async #plan<A>(
    caller: Caller,
    action: string,
    idempotency: { readonly key: string; readonly requestHash: string } | undefined,
    actorOf: (caller: Caller) => A,
    create: (tx: Tx, actor: A) => Promise<PlanRecord>,
    subject: (tx: Tx) => Promise<SubjectRef> = async () => INSTALLATION,
  ): Promise<PlanView> {
    return this.#d.auth.store.transaction('application.plan', async (tx) => {
      await this.#authorize(tx, action, caller, await subject(tx))
      const actor = actorOf(caller)
      if (idempotency !== undefined) {
        const started = await beginIdempotent(tx, {
          principal: idempotencyPrincipal(caller),
          key: idempotency.key,
          requestHash: idempotency.requestHash,
        })
        if (started.status === 'replay') {
          return this.#planAgain(tx, started.response)
        }
      }
      const view = await planView(tx, await create(tx, actor))
      if (idempotency !== undefined) {
        // Round-2 UXT-5 N7: a denied plan is a refusal; it is stored, but the key is released
        // like an inline refusal's, so the corrected request may use the same key.
        if (view.decision === 'deny') {
          await releaseIdempotent(tx, {
            principal: idempotencyPrincipal(caller),
            key: idempotency.key,
          })
        } else {
          await completeIdempotent(tx, {
            principal: idempotencyPrincipal(caller),
            key: idempotency.key,
            response: rememberedPlan(view),
          })
        }
      }
      return view
    })
  }

  /**
   * The answer to a repeated request for a plan: that plan as it is now, applied or withdrawn too.
   * It names the operation that applied it, so a caller who lost both answers finds it.
   */
  async #planAgain(tx: Tx, response: JsonValue): Promise<PlanView> {
    const id = isJsonObject(response) ? response['id'] : undefined
    const plan = typeof id === 'string' && isId('pln', id) ? await readPlan(tx, id) : undefined
    if (plan === undefined) throw new OperationError('PLAN_NOT_FOUND')
    const view = await planView(tx, plan)
    const operationId = (await operationsOfPlans(tx, [plan.planId])).get(plan.planId)
    return operationId === undefined ? view : planRead(view, operationId)
  }

  /**
   * A low-class inline plan (operations-engine.md §1): authorized, planned
   * and accepted in one transaction, executed by the worker. A refusal at
   * acceptance commits nothing but the plan and, when it is stale, its
   * invalidation; a plan refused because the target could not be read expires.
   * `create` may name an open operation that already does the same: nothing new
   * is planned then, and that operation is the answer.
   */
  async #inline(
    caller: Caller,
    action: string,
    idempotency: { readonly key: string; readonly requestHash: string } | undefined,
    subject: (tx: Tx) => Promise<SubjectRef>,
    create: (tx: Tx, actor: RegistryActor) => Promise<PlanRecord | OpenOperation>,
  ): Promise<OperationView> {
    const registry = this.#d.registry
    if (registry === undefined) {
      throw new AuthError('CONTROL_PLANE_DEGRADED')
    }
    const done = await this.#d.auth.store.transaction('application.inline', async (tx) => {
      await this.#authorize(tx, action, caller, await subject(tx))
      if (idempotency !== undefined) {
        const started = await beginIdempotent(tx, {
          principal: idempotencyPrincipal(caller),
          key: idempotency.key,
          requestHash: idempotency.requestHash,
        })
        if (started.status === 'replay') {
          return { view: OperationSchema.parse(started.response) }
        }
      }
      const actor = actorFor(caller, action)
      const made = await create(tx, actor)
      let operationId: string
      if ('openOperationId' in made) {
        operationId = made.openOperationId
        const plan = await readPlan(tx, made.openPlanId)
        if (
          plan === undefined ||
          !(await this.#mayRead(tx, caller, 'operation.get', plan.kind, {
            kind: 'plan',
            subject: subjectOf(plan),
          }))
        ) {
          throw new RegistryError('OPERATION_CONFLICT', { blockingOperationId: operationId })
        }
      } else {
        const result = await applyRegistryPlan(tx, registry.accept, actor, made.planId)
        if (result.status === 'refused') {
          if (idempotency !== undefined) {
            await releaseIdempotent(tx, {
              principal: idempotencyPrincipal(caller),
              key: idempotency.key,
            })
          }
          // The plan an inline refusal invalidated: `PLAN_STALE` names it in its details.
          Object.defineProperty(result.error, 'planId', { value: made.planId, enumerable: false })
          return { error: result.error }
        }
        operationId = result.operation.operationId
      }
      const view = await this.#operationFor(tx, caller, operationId)
      if (idempotency !== undefined) {
        await completeIdempotent(tx, {
          principal: idempotencyPrincipal(caller),
          key: idempotency.key,
          response: json(view),
        })
      }
      return { view }
    })
    if ('error' in done) {
      throw done.error
    }
    return done.view
  }

  /**
   * Where a caller changes a role: at the installation when they manage access for all of it, or
   * for none (refused as ever); otherwise at the scope of the role, which one of their own has to
   * cover (authorization.md §3.4).
   */
  async #roleSubject(
    q: Queryable,
    caller: Caller,
    scope: BindingScope | undefined,
  ): Promise<SubjectRef> {
    if (!managesPartly(await loadGrants(q, identityOf(caller)))) return INSTALLATION
    if (scope === undefined) throw new AuthError('NOT_FOUND')
    return scope.kind === 'global' ? INSTALLATION : scope
  }

  /** The live roles that reach one product or project, for whoever manages access there. */
  async scopeRoles(
    caller: Caller,
    scope: Extract<BindingScope, { kind: 'product' | 'project' }>,
    page: { readonly limit: number; readonly cursor?: string | undefined },
  ): Promise<{ items: ScopeRole[]; nextCursor: string | null }> {
    const store = this.#d.auth.store
    await this.#authorize(store, `${scope.kind}.role.list`, caller, scope)
    return pageScopeRoles(store, identityOf(caller), scope, page)
  }

  async planRoleBinding(
    caller: Caller,
    body: {
      readonly identityId?: IdentityId | undefined
      readonly email?: string | undefined
      readonly roleId: BuiltInRoleId
      readonly scope: BindingScope
      readonly validForMinutes?: number | undefined
      readonly purpose?: 'incident' | undefined
      readonly reason?: string | undefined
    },
    idempotency: { readonly key: string; readonly requestHash: string } | undefined,
    meta: RequestMeta,
  ): Promise<PlanView> {
    const action = 'access.role_binding.create.plan'
    const { email, ...change } = body
    let { identityId } = body
    if (email !== undefined) {
      // Nobody asks about an address before they are known to manage access at this scope.
      const store = this.#d.auth.store
      await this.#authorize(
        store,
        action,
        caller,
        await this.#roleSubject(store, caller, body.scope),
      )
      identityId = await lookUpPerson(this.#d.auth, identityOf(caller), meta, email)
    }
    if (identityId === undefined) throw new AuthError('VALIDATION_FAILED')
    const person = { identityId, byEmail: email !== undefined }
    return this.#plan(
      caller,
      action,
      idempotency,
      planActor,
      (tx, actor) => planRoleBindingCreate(tx, this.#d.policy, actor, { ...change, ...person }),
      (tx) => this.#roleSubject(tx, caller, body.scope),
    )
  }

  planRoleBindingRemoval(
    caller: Caller,
    bindingId: RoleBindingId,
    idempotency?: { readonly key: string; readonly requestHash: string },
  ): Promise<PlanView> {
    return this.#plan(
      caller,
      'access.role_binding.delete.plan',
      idempotency,
      planActor,
      (tx, actor) => planRoleBindingDelete(tx, this.#d.policy, actor, bindingId),
      async (tx) => {
        const grants = await loadGrants(tx, identityOf(caller))
        if (!managesPartly(grants)) return INSTALLATION
        // A role outside one's own scopes answers like one that does not exist.
        const scope = await scopeOfBinding(tx, bindingId)
        const chain = scope === undefined ? undefined : await scopeChain(tx, scope)
        if (scope === undefined || chain === undefined || !holds(grants, 'access.manage', chain)) {
          throw new AuthError('NOT_FOUND')
        }
        return scope.kind === 'global' ? INSTALLATION : scope
      },
    )
  }

  planPolicySettings(
    caller: Caller,
    body: {
      readonly scopeKind: string
      readonly scopeId: string
      readonly ruleId: string
      readonly params: JsonObject
    },
    idempotency?: { readonly key: string; readonly requestHash: string },
  ): Promise<PlanView> {
    return this.#plan(
      caller,
      'access.policy_settings.update.plan',
      idempotency,
      planActor,
      (tx, actor) => planPolicySettingsUpdate(tx, this.#d.policy, actor, body),
    )
  }

  planIdentityChange(
    caller: Caller,
    kind: 'access.identity.enable' | 'access.identity.erase',
    identityId: IdentityId,
    idempotency?: { readonly key: string; readonly requestHash: string },
  ): Promise<PlanView> {
    return this.#plan(caller, `${kind}.plan`, idempotency, planActor, (tx, actor) =>
      planIdentityChange(tx, this.#d.policy, actor, kind, identityId),
    )
  }

  // ----- apply, withdraw, approvals -----

  /**
   * A refused apply of a `critical` plan says what to do (Wave 7 order §24):
   * only a person applies it. Given only when the engine would let this
   * caller apply the kind without the stored class, so it tells nothing the
   * caller could not do otherwise; any other refusal stays as it was.
   */
  async #humanApply(
    q: Queryable,
    caller: Caller,
    plan: { readonly planId: string; readonly kind: string; readonly actionClass: string },
    error: unknown,
  ): Promise<unknown> {
    if (
      plan.actionClass !== 'critical' ||
      caller.kind !== 'bearer' ||
      !(error instanceof AuthError) ||
      error.code !== 'PERMISSION_DENIED'
    ) {
      return error
    }
    const stored = await readPlan(q, plan.planId)
    if (stored === undefined) return error
    const asKind = await this.#d.authorizer.authorize(
      q,
      {
        action: 'plan.apply',
        principal: principalOf(caller),
        planKind: plan.kind,
        resource: caller.resource,
      },
      { kind: 'plan', subject: subjectOf(stored) },
    )
    return asKind.allowed
      ? new AuthError('HUMAN_APPLY_REQUIRED', { details: { planId: plan.planId } })
      : error
  }

  async apply(
    requested: Caller,
    planId: string,
    body: ApplyPlanRequest = {},
  ): Promise<OperationView> {
    const operationId = await this.#d.auth.store.transaction('application.apply', async (tx) => {
      const plan = await readPlan(tx, planId)
      if (plan === undefined) {
        throw new OperationError('PLAN_NOT_FOUND')
      }
      // D-7: apply and self-approve in one request, for an own non-critical plan that needs
      // exactly one approval; refused before anything is accepted when the plan does not qualify.
      const selfApprove = body.selfApprove
      if (selfApprove !== undefined) {
        const refused = oneStepSelfApproval(
          plan,
          requested.kind === 'session' ? requested.session : undefined,
        )
        if (refused !== undefined) {
          throw new AuthError('SELF_APPROVAL_TWO_STEP', { details: { reason: refused } })
        }
        if (selfApprove.planHash !== plan.planHash) {
          throw new AuthError('PLAN_STALE', {
            details: { planId: plan.planId, changedBindings: [{ binding: 'planHash' }] },
          })
        }
      }
      // A step-up receipt counts only for this plan at its current hash (ADR-0026).
      const stepUp = await this.#withStepUp(tx, requested, {
        action: 'plan.apply',
        planId: plan.planId,
        planHash: plan.planHash,
        tokenId: null,
      })
      // Maturation D-8: without a receipt, a live window of this person and client that lists the
      // plan at its hash, class and tier stands for the proof (counted below once it is accepted).
      const windowed = await this.#withWindow(tx, stepUp.caller as Caller, plan)
      const caller = windowed.caller
      try {
        await this.#authorize(
          tx,
          'plan.apply',
          caller,
          { kind: 'plan', subject: subjectOf(plan) },
          plan.kind,
          plan.actionClass,
        )
      } catch (error) {
        throw await this.#humanApply(tx, caller, plan, error)
      }
      // Maturation D-12: a person's CLI grant used without a proof of presence is unattended; a
      // production apply through it needs a step-up receipt or a matching window, never `--yes`.
      // A repeat of an accepted plan only answers its operation (it releases nothing for a bearer).
      if (
        caller.kind === 'bearer' &&
        plan.state === 'active' &&
        ownCliGrant(caller.principal) !== undefined &&
        productionWrite(plan) &&
        !freshProof(principalOf(caller), 300, 'plan.apply')
      ) {
        throw new AuthError('REAUTH_REQUIRED')
      }
      if (selfApprove !== undefined) {
        // The person must be allowed to approve this plan as for a separate approval.
        await this.#authorize(tx, 'approval.approve', caller, {
          kind: 'plan',
          subject: subjectOf(plan),
        })
      }
      if (this.#d.kinds.get(plan.kind) === undefined) {
        // As the accept step does: PLAN_STALE names what changed, here the kind this release lacks.
        throw new OperationError('operation_kind_unknown', {
          changedBindings: [{ binding: 'kindVersion', actual: 'unknown' }],
        })
      }
      const registry = this.#d.registry
      // A critical self-approval cools for 10 minutes and is released only
      // by the plan's own person with a fresh re-authentication in the Web
      // App (OD-9): for node and registry plans as for access plans, and
      // whether the plan was made in the Web App or through the CLI, which
      // cannot give that proof (correction review of F2, rounds 1 and 2).
      if (
        caller.kind === 'session' &&
        !plan.kind.startsWith('access.') &&
        registry !== undefined &&
        plan.actor.identityId === caller.session.identityId
      ) {
        const cooling = await coolingOperationOfPlan(tx, plan.planId)
        if (cooling !== undefined) {
          try {
            return (await releaseAfterCooling(tx, this.#d.policy, sessionOf(caller), cooling))
              .operationId
          } catch (error) {
            if (error instanceof AuthError || error instanceof OperationError) {
              return error
            }
            throw error
          }
        }
      }
      const window = windowed.window
      const result =
        plan.kind.startsWith('access.') || registry === undefined
          ? // Every access kind needs a fresh re-authentication (or a window, D-8): only a session reaches here.
            await applyAccessPlan(
              tx,
              this.#d.policy,
              this.#d.kinds,
              sessionOf(caller),
              planId,
              window,
            )
          : await applyRegistryPlan(
              tx,
              registry.accept,
              {
                ...(caller.kind === 'session'
                  ? registryActor(caller.session)
                  : actorFor(caller, plan.kind, plan.actionClass)),
                ...(window === undefined ? {} : { windowId: window.windowId }),
              },
              planId,
            )
      if (result.status === 'refused') {
        // Invalidations are persisted by acceptPlan before it refuses: commit them.
        // A refused apply leaves the receipt unredeemed.
        return result.error
      }
      if (window !== undefined && !result.alreadyAccepted) {
        await useWindow(
          tx,
          { clock: this.#d.policy.clock },
          window,
          { planHash: plan.planHash, operationId: result.operation.operationId },
          {
            identityId: identityOf(caller),
            label:
              caller.kind === 'session'
                ? `human #${caller.session.labelNumber}`
                : caller.principal.label,
            client: caller.kind === 'session' ? 'web' : 'cli',
            sessionId: caller.kind === 'session' ? caller.session.sessionId : null,
            ...(caller.kind === 'bearer'
              ? {
                  clientId: ownCliGrant(caller.principal)?.clientId ?? null,
                  grantId: ownCliGrant(caller.principal)?.grantId ?? null,
                }
              : {}),
          },
        )
      }
      if (selfApprove !== undefined && result.operation.state === 'awaiting_approval') {
        // Same transaction, same proof: the approval guard checks it again (EXR01), and a
        // refused approval undoes the acceptance with it.
        await approve(tx, this.#d.policy, sessionOf(caller), result.operation.operationId, {
          planHash: plan.planHash,
          acknowledgeSelfApproval: true,
        })
      }
      await stepUp.redeem()
      return result.operation.operationId
    })
    if (typeof operationId !== 'string') {
      throw operationId
    }
    return this.#operationFor(this.#d.auth.store, requested, operationId)
  }

  async withdraw(caller: Caller, planId: string): Promise<PlanView> {
    return this.#d.auth.store.transaction('application.withdraw', async (tx) => {
      const plan = await readPlan(tx, planId)
      if (plan === undefined) {
        throw new OperationError('PLAN_NOT_FOUND')
      }
      await this.#authorize(
        tx,
        'plan.withdraw',
        caller,
        { kind: 'plan', subject: subjectOf(plan) },
        plan.kind,
      )
      const actor = registryOperationActor(actorFor(caller, plan.kind, plan.actionClass))
      // Maturation AGT (UXT-5 F11): withdrawing again what its creator already withdrew is the
      // same answer, not a refusal (a retry after a lost answer); nothing is written again.
      if (plan.state === 'withdrawn' && sameCaller(plan.actor, actor)) {
        return planView(tx, plan)
      }
      await withdrawPlan(tx, planId, actor, {
        clock: this.#d.policy.clock,
      })
      const after = await readPlan(tx, planId)
      if (after === undefined) {
        throw new OperationError('PLAN_NOT_FOUND')
      }
      return planView(tx, after)
    })
  }

  async #decide(
    caller: Caller,
    operationId: OperationId,
    action: 'approval.approve' | 'approval.reject',
    run: (tx: Tx, session: SessionContext) => Promise<{ readonly approval: ApprovalView }>,
  ): Promise<ApprovalView> {
    return this.#d.auth.store.transaction(`application.${action}`, async (tx) => {
      const { rows } = await tx.query(
        'application.approval.plan',
        'SELECT plan_id FROM operations.operations WHERE operation_id = $1',
        [operationId],
      )
      const planId = rows[0]?.textOrNull('plan_id')
      const plan = planId === undefined || planId === null ? undefined : await readPlan(tx, planId)
      if (plan === undefined) {
        throw new AuthError('OPERATION_NOT_FOUND')
      }
      await this.#authorize(tx, action, caller, { kind: 'plan', subject: subjectOf(plan) })
      if (action === 'approval.approve') {
        const ended = await grantEndedFor(tx, plan, identityOf(caller))
        if (ended !== undefined) {
          // UXT-4 N3: approving a plan whose break-glass grant was revoked or expired would only
          // queue an operation the dispatch admission then fails; it is refused here, audited.
          const error = new AuthError('BREAK_GLASS_GRANT_ENDED', { details: ended })
          this.#auditDenial(
            action,
            caller,
            { kind: 'plan', subject: subjectOf(plan) },
            'break_glass_grant_ended',
            error,
          )
          throw error
        }
      }
      return (await run(tx, sessionOf(caller))).approval
    })
  }

  approve(
    caller: Caller,
    operationId: OperationId,
    body: { readonly planHash: string; readonly acknowledgeSelfApproval?: true | undefined },
  ): Promise<ApprovalView> {
    return this.#decide(caller, operationId, 'approval.approve', (tx, session) =>
      approve(tx, this.#d.policy, session, operationId, body),
    )
  }

  reject(
    caller: Caller,
    operationId: OperationId,
    body: { readonly planHash: string; readonly reason?: string | undefined },
  ): Promise<ApprovalView> {
    return this.#decide(caller, operationId, 'approval.reject', (tx, session) =>
      reject(tx, this.#d.policy, session, operationId, body),
    )
  }

  // ----- maturation D-9 / P7: combined impact and batch approval -----

  /**
   * The combined impact of operations awaiting approval that the caller may
   * decide (P7): from the stored plans only. An operation the caller may not
   * decide answers like an unknown one.
   */
  async approvalImpact(caller: Caller, operationIds: readonly string[]): Promise<PlanSetImpact> {
    const q = this.#d.auth.store
    await this.#admit(q, 'approval.impact', caller)
    const entries: PlanSetEntry[] = []
    for (const operationId of operationIds) {
      const operation = isId('op', operationId) ? await readOperation(q, operationId) : undefined
      const plan =
        operation?.planId === undefined || operation.planId === null
          ? undefined
          : await readPlan(q, operation.planId)
      if (operation === undefined || plan === undefined) throw new AuthError('NOT_FOUND')
      const decision = await this.#d.authorizer.authorize(
        q,
        { action: 'approval.impact', principal: principalOf(caller) },
        { kind: 'plan', subject: subjectOf(plan) },
      )
      if (!decision.allowed) throw new AuthError('NOT_FOUND')
      entries.push({ plan, operationId: operation.operationId, operationState: operation.state })
    }
    return planSetImpact('exponetdb/approval-batch/v1', entries)
  }

  /** Approves an alike set of operations in one decision, all or nothing (D-9). */
  approveBatch(caller: Caller, body: ApprovalBatchRequest): Promise<ApprovalBatchResult> {
    return this.#d.auth.store.transaction('application.approval.approve_batch', async (tx) => {
      await this.#admit(tx, 'approval.approve_batch', caller)
      // Every grant of the batch's plans for share, in grant-id order, before the first approval
      // writes the audit chain (REV-BG R7-1); whether one ended is decided per plan below, after
      // its authorization, so nothing is told about a plan the caller may not decide.
      const { rows: batchPlans } = await tx.query(
        'application.approval.batch_plans',
        'SELECT plan_id FROM operations.operations WHERE operation_id = ANY ($1::text[])',
        [body.items.map((i) => i.operationId)],
      )
      const grantIds: string[] = []
      for (const r of batchPlans) {
        const planId = r.textOrNull('plan_id')
        const plan = planId === null ? undefined : await readPlan(tx, planId)
        const grant = plan === undefined ? undefined : planBreakGlass(plan)
        if (grant !== undefined) grantIds.push(grant.grantId)
      }
      // The approver's identity row first, then the grant rows (REV-BG R9-1).
      if (grantIds.length > 0) await holdRows(tx, { identities: [identityOf(caller)] })
      await lockBreakGlassGrants(tx, grantIds, 'share')
      const result = await approveBatch(
        tx,
        this.#d.policy,
        sessionOf(caller),
        {
          items: body.items.map((i) => ({
            operationId: i.operationId as OperationId,
            planHash: i.planHash,
          })),
          digest: body.digest,
          ...(body.acknowledgeSelfApproval === true ? { acknowledgeSelfApproval: true } : {}),
          ...(body.acknowledgeActors === true ? { acknowledgeActors: true } : {}),
        },
        async (plan) => {
          await this.#authorize(tx, 'approval.approve_batch', caller, {
            kind: 'plan',
            subject: subjectOf(plan),
          })
          // UXT-4 N3: a plan whose break-glass grant ended refuses the batch as a whole.
          if ((await grantEndedFor(tx, plan, identityOf(caller))) !== undefined) {
            const { rows } = await tx.query(
              'application.approval.batch_grant_operation',
              'SELECT operation_id FROM operations.operations WHERE plan_id = $1',
              [plan.planId],
            )
            const error = new AuthError('APPROVAL_BATCH_REFUSED', {
              details: {
                operationId: rows[0]?.textOrNull('operation_id') ?? null,
                reason: 'break_glass_grant_ended',
              },
            })
            this.#auditDenial(
              'approval.approve_batch',
              caller,
              { kind: 'plan', subject: subjectOf(plan) },
              'break_glass_grant_ended',
              error,
            )
            throw error
          }
        },
      )
      return {
        digest: result.digest,
        items: result.items.map((i) => ({
          operationId: i.operationId,
          state: i.state as ApprovalBatchResult['items'][number]['state'],
          approval: i.approval,
        })),
      }
    })
  }

  // ----- OAuth: discovery and protocol endpoints (oauth.md §2, §4, §5) -----

  /** Bearer authentication of a request at `resource`; undefined when the credential is not valid there. */
  async authenticateBearer(
    token: string,
    resource: OAuthResource,
  ): Promise<oauth.DelegatedPrincipal | undefined> {
    const result = await oauth.authenticateBearer(this.#d.auth.store, token, resource)
    return result.ok ? result.principal : undefined
  }

  async #protocol(action: string): Promise<void> {
    await this.#authorize(this.#d.auth.store, action, undefined, INSTALLATION)
  }

  async authorizationServerMetadata(): Promise<AuthorizationServerMetadata> {
    await this.#protocol('oauth.metadata.get')
    return oauth.authorizationServerMetadata(this.publicOrigin)
  }

  async protectedResourceMetadata(resource: OAuthResource): Promise<ProtectedResourceMetadata> {
    await this.#protocol('oauth.metadata.get')
    return oauth.protectedResourceMetadata(this.publicOrigin, resource)
  }

  async authorize(
    meta: RequestMeta,
    rawQuery: string,
    bindingCookie: string | undefined,
  ): Promise<oauth.AuthorizeOutcome> {
    await this.#protocol('oauth.authorize')
    const registry = this.#registry()
    return oauth.startAuthorization(
      this.#d.auth,
      meta,
      rawQuery,
      bindingCookie,
      registry === undefined ? undefined : oauth.cimdRefresher(registry),
    )
  }

  /** The client registry; undefined when no metadata network is configured (CIMD then refused). */
  #registry(): oauth.RegistryDeps | undefined {
    const network = this.#d.oauth?.network
    return network === undefined
      ? undefined
      : {
          auth: this.#d.auth,
          network,
          ...(this.#d.oauth?.fetch === undefined ? {} : { fetch: this.#d.oauth.fetch }),
        }
  }

  #requireRegistry(): oauth.RegistryDeps {
    const registry = this.#registry()
    if (registry === undefined) {
      throw new AuthError('CLIENT_METADATA_INVALID', { details: { reason: 'fetch_unavailable' } })
    }
    return registry
  }

  #tokenDeps(): oauth.TokenEndpointDeps {
    const issuer = this.publicOrigin
    return {
      auth: this.#d.auth,
      assertions: this.#d.oauth?.assertions ?? oauth.assertionVerifier(this.#d.auth),
      grants: {
        deviceCode: oauth.deviceCodeGrant,
        clientCredentials: (tx, client, params) =>
          oauth.clientCredentialsGrant(tx, client, params, issuer),
        ...this.#d.oauth?.grants,
      },
    }
  }

  /** POST /oauth/device_authorization (RFC 8628). */
  async deviceAuthorization(
    meta: RequestMeta,
    request: oauth.TokenRequest,
  ): Promise<DeviceAuthorizationResponse> {
    await this.#protocol('oauth.device_authorization')
    return oauth.startDeviceAuthorization(this.#tokenDeps(), meta, request)
  }

  async token(meta: RequestMeta, request: oauth.TokenRequest): Promise<TokenResponse> {
    await this.#protocol('oauth.token')
    return oauth.tokenEndpoint(this.#tokenDeps(), meta, request)
  }

  async revokeToken(meta: RequestMeta, request: oauth.TokenRequest): Promise<void> {
    await this.#protocol('oauth.revoke')
    await oauth.revocationEndpoint(this.#tokenDeps(), meta, request)
  }

  // ----- OAuth: consent (Web App ceremonies) -----

  async consentView(
    caller: Caller,
    handle: string,
    bindingCookie: string | undefined,
  ): Promise<ConsentView> {
    await this.#authorize(this.#d.auth.store, 'oauth.consent.get', caller, selfRef(caller))
    const view = await oauth.consentView(this.#d.auth, sessionOf(caller), handle, bindingCookie)
    return { ...view, targets: await this.#consentTargets(caller) }
  }

  /**
   * The targets a person can see, for the consent page's target choice
   * (Wave 7 order §16): the registry's list as this person, at most 200.
   * A person who may list none chooses among none (every target of the
   * tiers stays the default).
   */
  async #consentTargets(caller: Caller): Promise<ConsentView['targets']> {
    if (this.#d.registry === undefined) return []
    try {
      const page = await this.registry.targets(caller, {}, { limit: 200 })
      return page.items.map((t) => ({ id: t.id, path: t.path, tier: t.tier }))
    } catch (error) {
      if (error instanceof AuthError) return []
      throw error
    }
  }

  /**
   * A chosen target list: each one a target the person can read now
   * (`target.get`, the engine on the registry's subject) and of a chosen
   * tier. Checked before the grant is written; the engine still decides at
   * every use with the live role bindings.
   */
  async #checkTargetChoice(
    caller: Caller,
    body: { readonly tiers: readonly Tier[]; readonly targets?: TargetRestriction | undefined },
  ): Promise<void> {
    if (body.targets === undefined || body.targets.kind === 'all') return
    const refuse = (index: number, message: string): never => {
      throw new RegistryError('VALIDATION_FAILED', {
        errors: [{ path: `/targets/targetIds/${index}`, code: 'invalid', message }],
      })
    }
    if (this.#d.registry === undefined) refuse(0, 'No target can be chosen here.')
    for (const [index, id] of body.targets.targetIds.entries()) {
      let tier: Tier
      try {
        tier = (await this.registry.target(caller, id)).tier
      } catch (error) {
        if (error instanceof AuthError || error instanceof RegistryError) {
          return refuse(index, 'Not a target you can see.')
        }
        throw error
      }
      if (!body.tiers.includes(tier)) refuse(index, 'The target is outside the chosen tiers.')
    }
  }

  async consent(
    meta: RequestMeta,
    caller: Caller,
    body: {
      readonly request: string
      readonly decision: 'allow' | 'deny'
      readonly scopes: readonly Scope[]
      readonly tiers: readonly Tier[]
      readonly lifetimeDays: number
      readonly acknowledgeProduction?: true | undefined
      readonly targets?: TargetRestriction | undefined
    },
    bindingCookie: string | undefined,
  ): Promise<{ readonly redirectTo: string }> {
    if (body.decision === 'allow') await this.#checkTargetChoice(caller, body)
    return this.#d.auth.store.transaction('application.oauth.consent', async (tx) => {
      await this.#authorize(tx, 'oauth.consent', caller, selfRef(caller))
      return oauth.decideConsent(tx, this.#d.auth, meta, sessionOf(caller), body, bindingCookie)
    })
  }

  async deviceView(caller: Caller, userCode: string): Promise<ConsentView> {
    await this.#authorize(this.#d.auth.store, 'oauth.consent.get', caller, selfRef(caller))
    const session = sessionOf(caller)
    await oauth.countDeviceAttempt(this.#d.auth, session)
    const view = await oauth.deviceView(this.#d.auth, session, userCode)
    return { ...view, targets: await this.#consentTargets(caller) }
  }

  async device(
    meta: RequestMeta,
    caller: Caller,
    body: {
      readonly userCode: string
      readonly decision: 'allow' | 'deny'
      readonly scopes: readonly Scope[]
      readonly tiers: readonly Tier[]
      readonly lifetimeDays: number
      readonly acknowledgeProduction?: true | undefined
      readonly targets?: TargetRestriction | undefined
    },
  ): Promise<{ readonly status: 'approved' | 'denied' }> {
    await this.#authorize(this.#d.auth.store, 'oauth.consent', caller, selfRef(caller))
    await oauth.countDeviceAttempt(this.#d.auth, sessionOf(caller))
    if (body.decision === 'allow') await this.#checkTargetChoice(caller, body)
    return this.#d.auth.store.transaction('application.oauth.device', async (tx) => {
      await this.#authorize(tx, 'oauth.consent', caller, selfRef(caller))
      return oauth.decideDevice(tx, this.#d.auth, meta, sessionOf(caller), body)
    })
  }

  // ----- OAuth: connected applications and administration -----

  async myGrants(caller: Caller): Promise<GrantView[]> {
    await this.#authorize(this.#d.auth.store, 'oauth.grant.list_own', caller, selfRef(caller))
    return oauth.listGrantViews(this.#d.auth.store, this.publicOrigin, {
      identityId: identityOf(caller),
      limit: 200,
    })
  }

  async revokeMyGrant(
    meta: RequestMeta,
    caller: Caller,
    grantId: GrantId,
  ): Promise<{ readonly revoked: boolean }> {
    const request = await auditRequest(this.#d.auth.keys, meta)
    return this.#d.auth.store.transaction('application.oauth.revoke_own', async (tx) => {
      await this.#authorize(tx, 'oauth.grant.revoke_own', caller, selfRef(caller))
      const session = sessionOf(caller)
      const grant = await oauth.readGrant(tx, grantId, { forUpdate: true })
      // Another identity's grant is "not found" for the caller.
      if (grant === undefined || grant.identityId !== session.identityId) {
        throw new AuthError('NOT_FOUND')
      }
      const revoked = await oauth.revokeGrant(tx, grantId, 'owner', session.identityId)
      if (revoked) {
        await oauth.auditGrantRevoked(tx, this.#d.auth, session, request, grant, 'owner')
      }
      return { revoked }
    })
  }

  async grants(
    caller: Caller,
    query: PageRequest & {
      readonly identity?: IdentityId | undefined
      readonly state?: 'active' | 'revoked' | 'expired' | undefined
    },
  ): Promise<Page<GrantView>> {
    await this.#authorize(this.#d.auth.store, 'oauth.grant.list', caller, INSTALLATION)
    return readPage('grants', query, (limit, after) =>
      oauth.listGrantViews(this.#d.auth.store, this.publicOrigin, {
        ...(query.identity === undefined ? {} : { identityId: query.identity }),
        ...(query.state === undefined ? {} : { state: query.state }),
        limit,
        after,
      }),
    )
  }

  async revokeGrant(
    meta: RequestMeta,
    caller: Caller,
    grantId: GrantId,
  ): Promise<{ readonly revoked: boolean }> {
    const request = await auditRequest(this.#d.auth.keys, meta)
    return this.#d.auth.store.transaction('application.oauth.revoke', async (tx) => {
      await this.#authorize(tx, 'oauth.grant.revoke', caller, INSTALLATION)
      const session = sessionOf(caller)
      await oauth.holdEndingPerson(tx, session.identityId)
      const grant = await oauth.readGrant(tx, grantId, { forUpdate: true })
      if (grant === undefined) {
        throw new AuthError('NOT_FOUND')
      }
      const revoked = await oauth.revokeGrant(tx, grantId, 'administrator', session.identityId)
      if (revoked) {
        await oauth.auditGrantRevoked(tx, this.#d.auth, session, request, grant, 'administrator')
      }
      return { revoked }
    })
  }

  async oauthClients(
    caller: Caller,
    query: PageRequest & { readonly state?: OAuthClientView['state'] | undefined },
  ): Promise<Page<OAuthClientView>> {
    await this.#authorize(this.#d.auth.store, 'oauth.client.list', caller, INSTALLATION)
    return readPage(
      'oauth_clients',
      query,
      (limit, after) =>
        oauth.listClientViews(this.#d.auth.store, { state: query.state, limit, after }),
      (client) => (client.state === 'pending' ? 1 : 0),
    )
  }

  async oauthClient(caller: Caller, clientId: OAuthClientId): Promise<OAuthClientView> {
    await this.#authorize(this.#d.auth.store, 'oauth.client.get', caller, INSTALLATION)
    const found = await oauth.readClientWithUse(this.#d.auth.store, clientId)
    if (found === undefined) {
      throw new AuthError('NOT_FOUND')
    }
    return oauth.clientView(found.client, found.use)
  }

  // ----- OAuth: client registry (OD-5) -----

  /** An administrator adds a CIMD client by its exact `client_id` URL; it starts pending. */
  async registerCimdClient(
    meta: RequestMeta,
    caller: Caller,
    clientId: string,
  ): Promise<OAuthClientView> {
    await this.#authorize(this.#d.auth.store, 'oauth.client.register_cimd', caller, INSTALLATION)
    const client = await oauth.registerCimdClient(
      this.#requireRegistry(),
      meta,
      deciderOf(caller),
      clientId,
    )
    return oauth.clientView(client)
  }

  async refreshOAuthClientMetadata(
    meta: RequestMeta,
    caller: Caller,
    clientId: OAuthClientId,
  ): Promise<OAuthClientView> {
    await this.#authorize(this.#d.auth.store, 'oauth.client.refresh_metadata', caller, INSTALLATION)
    const client = await oauth.refreshCimdClient(
      this.#requireRegistry(),
      clientId,
      deciderOf(caller),
      meta,
    )
    return oauth.clientView(client)
  }

  async #clientDecision(
    caller: Caller,
    action: 'oauth.client.approve' | 'oauth.client.reject' | 'oauth.client.disable',
    run: (tx: Tx, by: oauth.Decider) => Promise<oauth.OAuthClientRecord>,
  ): Promise<OAuthClientView> {
    return this.#d.auth.store.transaction(`application.${action}`, async (tx) => {
      await this.#authorize(tx, action, caller, INSTALLATION)
      // Inline security changes need a fresh re-authentication: only a session reaches here.
      return oauth.clientView(await run(tx, oauth.sessionDecider(sessionOf(caller))))
    })
  }

  approveOAuthClient(
    meta: RequestMeta,
    caller: Caller,
    clientId: OAuthClientId,
    fingerprint: string,
  ): Promise<OAuthClientView> {
    return this.#clientDecision(caller, 'oauth.client.approve', (tx, by) =>
      oauth.approveClient(tx, this.#d.auth, meta, by, clientId, fingerprint),
    )
  }

  rejectOAuthClient(
    meta: RequestMeta,
    caller: Caller,
    clientId: OAuthClientId,
    reason: string | undefined,
  ): Promise<OAuthClientView> {
    return this.#clientDecision(caller, 'oauth.client.reject', (tx, by) =>
      oauth.rejectClient(tx, this.#d.auth, meta, by, clientId, reason),
    )
  }

  disableOAuthClient(
    meta: RequestMeta,
    caller: Caller,
    clientId: OAuthClientId,
    reason: string | undefined,
  ): Promise<OAuthClientView> {
    return this.#clientDecision(caller, 'oauth.client.disable', (tx, by) =>
      oauth.disableClient(tx, this.#d.auth, meta, by, clientId, reason),
    )
  }

  // ----- service accounts and API keys (identity.md §5) -----

  async serviceAccounts(
    caller: Caller,
    query: PageRequest & { readonly leftBehind?: boolean | undefined },
  ): Promise<Page<ServiceAccountView>> {
    await this.#authorize(this.#d.auth.store, 'service_account.list', caller, INSTALLATION)
    return readPage('service_accounts', query, (limit, after) =>
      oauth.serviceAccountViews(this.#d.auth.store, this.publicOrigin, {
        limit,
        after,
        leftBehind: query.leftBehind,
      }),
    )
  }

  async serviceAccount(caller: Caller, identityId: IdentityId): Promise<ServiceAccountView> {
    await this.#authorize(this.#d.auth.store, 'service_account.get', caller, INSTALLATION)
    const [view] = await oauth.serviceAccountViews(this.#d.auth.store, this.publicOrigin, {
      identityId,
      limit: 1,
    })
    if (view === undefined) {
      throw new AuthError('NOT_FOUND')
    }
    return view
  }

  /** An inline security change of the service-account surface: engine (with re-authentication), then `run`. */
  async #serviceChange<T>(
    meta: RequestMeta,
    caller: Caller,
    action: string,
    run: (tx: Tx, session: SessionContext, request: AuditRequest) => Promise<T>,
  ): Promise<T> {
    const request = await auditRequest(this.#d.auth.keys, meta)
    return this.#d.auth.store.transaction(`application.${action}`, async (tx) => {
      await this.#authorize(tx, action, caller, INSTALLATION)
      return run(tx, sessionOf(caller), request)
    })
  }

  async createServiceAccount(
    meta: RequestMeta,
    caller: Caller,
    body: { readonly displayName: string; readonly responsibleIdentityId?: IdentityId | undefined },
  ): Promise<ServiceAccountView> {
    const identityId = await this.#serviceChange(
      meta,
      caller,
      'service_account.create',
      (tx, session, request) =>
        oauth.createServiceAccount(tx, this.#d.auth, session, request, body),
    )
    const [view] = await oauth.serviceAccountViews(this.#d.auth.store, this.publicOrigin, {
      identityId,
      limit: 1,
    })
    if (view === undefined) {
      throw new AuthError('NOT_FOUND')
    }
    return view
  }

  async changeServiceAccountResponsible(
    meta: RequestMeta,
    caller: Caller,
    identityId: IdentityId,
    body: { readonly responsibleIdentityId: IdentityId; readonly reason?: string | undefined },
  ): Promise<ServiceAccountView> {
    await this.#serviceChange(
      meta,
      caller,
      'service_account.responsible.change',
      (tx, session, request) =>
        changeResponsible(
          tx,
          this.#d.auth,
          session,
          request,
          identityId,
          body.responsibleIdentityId,
          body.reason,
        ),
    )
    const [view] = await oauth.serviceAccountViews(this.#d.auth.store, this.publicOrigin, {
      identityId,
      limit: 1,
    })
    if (view === undefined) {
      throw new AuthError('NOT_FOUND')
    }
    return view
  }

  async registerServiceAccountClient(
    meta: RequestMeta,
    caller: Caller,
    identityId: IdentityId,
    keys: readonly PublicJwk[],
  ): Promise<OAuthClientView> {
    const client = await this.#serviceChange(
      meta,
      caller,
      'service_account.client.register',
      (tx, session, request) =>
        oauth.registerServiceClient(tx, this.#d.auth, session, request, identityId, keys),
    )
    return oauth.clientView(client)
  }

  async replaceServiceAccountClientKeys(
    meta: RequestMeta,
    caller: Caller,
    identityId: IdentityId,
    keys: readonly PublicJwk[],
  ): Promise<OAuthClientView> {
    const client = await this.#serviceChange(
      meta,
      caller,
      'service_account.client.keys.replace',
      (tx, session, request) =>
        oauth.replaceServiceClientKeys(tx, this.#d.auth, session, request, identityId, keys),
    )
    return oauth.clientView(client)
  }

  async createMachineGrant(
    meta: RequestMeta,
    caller: Caller,
    identityId: IdentityId,
    body: oauth.MachineAuthority & { readonly lifetimeDays: number },
  ): Promise<GrantView> {
    const grantId = await this.#serviceChange(
      meta,
      caller,
      'service_account.grant.create',
      (tx, session, request) =>
        oauth.createMachineGrant(tx, this.#d.auth, session, request, identityId, body),
    )
    const [view] = await oauth.listGrantViews(this.#d.auth.store, this.publicOrigin, {
      grantId,
      limit: 1,
    })
    if (view === undefined) {
      throw new AuthError('NOT_FOUND')
    }
    return view
  }

  async apiKeys(
    caller: Caller,
    query: PageRequest & { readonly serviceAccount?: IdentityId | undefined },
  ): Promise<Page<ApiKeyView>> {
    await this.#authorize(this.#d.auth.store, 'api_key.list', caller, INSTALLATION)
    return readPage('api_keys', query, (limit, after) =>
      oauth.listApiKeys(this.#d.auth.store, {
        ...(query.serviceAccount === undefined ? {} : { identityId: query.serviceAccount }),
        limit,
        after,
      }),
    )
  }

  /** The only response that carries an API key: once, at creation. */
  async createApiKey(
    meta: RequestMeta,
    caller: Caller,
    identityId: IdentityId,
    body: oauth.MachineAuthority & {
      readonly lifetimeDays: number
      readonly label?: string | undefined
    },
  ): Promise<{ readonly apiKey: ApiKeyView; readonly secret: string }> {
    const created = await this.#serviceChange(
      meta,
      caller,
      'api_key.create',
      (tx, session, request) =>
        oauth.createApiKey(tx, this.#d.auth, session, request, identityId, body),
    )
    const views = await oauth.listApiKeys(this.#d.auth.store, { identityId, limit: 200 })
    const apiKey = views.find((k) => k.id === created.keyId)
    if (apiKey === undefined) {
      throw new AuthError('NOT_FOUND')
    }
    return { apiKey, secret: created.secret }
  }

  revokeApiKey(
    meta: RequestMeta,
    caller: Caller,
    keyId: ApiKeyId,
    reason: string | undefined,
  ): Promise<{ readonly revoked: boolean }> {
    return this.#serviceChange(meta, caller, 'api_key.revoke', async (tx, session, request) => ({
      revoked: await oauth.revokeApiKey(tx, this.#d.auth, session, request, keyId, reason),
    }))
  }

  /** POST /oauth/register (RFC 7591, approval-gated compatibility). */
  async registerClient(
    meta: RequestMeta,
    request: { readonly body: string | undefined; readonly contentType: string | undefined },
  ): Promise<ClientRegistrationResponse> {
    await this.#protocol('oauth.register')
    return oauth.registerDcrClient(this.#d.auth, meta, request)
  }
}

/** How many non-terminal operations the fleet overview examines; more reads as a lower bound. */
const FLEET_OPERATION_SCAN = 500
/** A queued operation, or a check, that lasts longer than this is counted as slow. */
const FLEET_SLOW_SECONDS = 30 * 60
/** How long an operation that did not end well stays in the fleet's counts. */
const FLEET_ENDED_SECONDS = 48 * 3600
/** An operation made longer ago than this that only now ends badly is not counted. */
const FLEET_MADE_MS = 30 * 24 * 3600 * 1000
/** What the system starts by itself all the time (OD-73), and lists of changes may leave out. */
const ROUTINE_KIND = 'backup.catalog.refresh' satisfies ActionId

export function isGrantId(value: unknown): value is GrantId {
  return isId('grt', value)
}

/** The subject a plan recorded at planning time (every member the resolver uses). */
export function subjectOf(plan: PlanRecord): PlanSubject {
  return subjectOfSubject(plan.body['subject'])
}

/** The same, from the `subject` member of a plan body already read. */
function subjectOfSubject(subject: JsonValue | undefined): PlanSubject {
  if (!isJsonObject(subject)) {
    return {}
  }
  const out: { -readonly [K in keyof PlanSubject]: PlanSubject[K] } = {}
  for (const member of [
    'targetId',
    'targetPath',
    'clusterId',
    'nodeId',
    'productId',
    'projectId',
    'environmentId',
    'serverId',
  ] as const) {
    const value = subject[member]
    if (typeof value === 'string') {
      out[member] = value
    }
  }
  const tier = subject['tier']
  if (tier === 'prod' || tier === 'nonprod') {
    out.tier = tier
  }
  const generation = subject['generation']
  if (typeof generation === 'number' && Number.isSafeInteger(generation)) {
    out.generation = generation
  }
  return out
}

/** A bearer caller's grant restrictions (target list, tiers); a session has none. */
/** Whether a caller's grant is limited to some tiers or targets (a session never is). */
function restricted(caller: Caller): boolean {
  return caller.kind === 'bearer' && !unrestricted(caller.principal.delegation.restrictions)
}

function restrictionsOf(caller: Caller): TargetVisibilityRestriction | undefined {
  if (caller.kind !== 'bearer') {
    return undefined
  }
  const r = caller.principal.delegation.restrictions
  return {
    ...(r.targets.kind === 'list' ? { targetIds: [...r.targets.targetIds] } : {}),
    tiers: [...r.tiers],
  }
}

/** Opaque audit cursor: a version prefix and the base64url of the last sequence number shown. */
const AUDIT_CURSOR_PREFIX = 'a1_'

function encodeAuditCursor(seq: string): string {
  return AUDIT_CURSOR_PREFIX + Buffer.from(seq, 'utf8').toString('base64url')
}

function decodeAuditCursor(cursor: string | undefined): string | null {
  if (cursor === undefined) return null
  const seq = cursor.startsWith(AUDIT_CURSOR_PREFIX)
    ? Buffer.from(cursor.slice(AUDIT_CURSOR_PREFIX.length), 'base64url').toString('utf8')
    : ''
  if (!/^[1-9][0-9]{0,18}$/.test(seq)) {
    throw new RegistryError('VALIDATION_FAILED', {
      errors: [{ path: '/cursor', code: 'invalid', message: 'Unknown cursor.' }],
    })
  }
  return seq
}

type AuditEventView = ReturnType<typeof AuditEventSchema.parse>

/** Events whose `changes` say who got what (maturation F-3): their projection carries `access`. */
const ACCESS_DETAIL_ACTION = /^(?:access\.|api_key\.|service_account\.|oauth\.grant_created$)/

/**
 * The `access` member of an audit view: the known access fields of `changes`,
 * each only when it has the expected shape (a stored event is data; anything
 * else is left out, never guessed).
 */
function accessDetail(action: string | null, changes: Record<string, unknown>) {
  if (action === null || !ACCESS_DETAIL_ACTION.test(action)) return null
  const text = (key: string, max = 128) => {
    const v = changes[key]
    return typeof v === 'string' && v.length <= max ? { [key]: v } : {}
  }
  const int = (key: string) => {
    const v = changes[key]
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? { [key]: v } : {}
  }
  const list = (key: string) => {
    const v = changes[key]
    return Array.isArray(v) && v.length <= 64 && v.every((x) => typeof x === 'string')
      ? { [key]: v as string[] }
      : {}
  }
  const detail = {
    ...text('executor'),
    ...text('bindingId'),
    ...text('identityId'),
    ...text('identityLabel'),
    ...text('roleId', 32),
    ...text('scopeKind'),
    ...text('scopeId', 64),
    ...text('expiresAt', 40),
    ...text('purpose'),
    ...text('serviceAccountId'),
    ...text('serviceAccountLabel'),
    ...text('apiKeyId'),
    // The key's label, or the name of a created service account.
    ...(typeof changes['label'] === 'string'
      ? text('label')
      : typeof changes['name'] === 'string' && changes['name'].length <= 128
        ? { label: changes['name'] }
        : {}),
    ...list('scopes'),
    ...list('tiers'),
    ...text('targets', 32),
    ...int('lifetimeDays'),
    ...text('ruleId'),
    ...int('revision'),
  }
  // Keep only members whose shape the contract vouches for; a stored oddity is dropped.
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(detail)) {
    const one = AuditAccessDetailSchema.safeParse({ [key]: value })
    if (one.success) out[key] = value
  }
  return out
}

/**
 * The REST read projection of a stored audit event (pseudonymous actor; no
 * changes, request or decision, except a denial's action, reason and tool).
 */
function auditView(e: Record<string, unknown>): AuditEventView {
  const o = (v: unknown) =>
    typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
  const str = (v: unknown) => (typeof v === 'string' ? v : null)
  const actor = o(e['actor'])
  const client = e['client'] === undefined ? null : o(e['client'])
  const subject = o(e['subject'])
  const refs = o(e['refs'])
  const resultOf = o(e['result'])
  const changes = o(e['changes'])
  const status = str(resultOf['status'])
  const errorCode = str(resultOf['errorCode'])
  const view = {
    id: str(e['id']),
    occurredAt: str(e['occurredAt']),
    action: str(e['action']),
    phase: str(e['phase']),
    actor: {
      identityId: str(actor['identityId']),
      kind: str(actor['kind']),
      label: str(actor['label']) ?? 'unknown',
    },
    client:
      client === null
        ? null
        : {
            clientId: str(client['clientId']),
            kind: str(client['kind']),
            grantId: str(client['grantId']),
            sessionId: str(client['sessionId']),
          },
    subject: {
      targetId: str(subject['targetId']),
      targetPath: str(subject['targetPath']),
      clusterId: str(subject['clusterId']),
      nodeId: str(subject['nodeId']),
      tier: str(subject['tier']),
    },
    refs: {
      planId: str(refs['planId']),
      planHash: str(refs['planHash']),
      operationId: str(refs['operationId']),
      jobId: str(refs['jobId']),
    },
    reason: str(e['reason']),
    denial:
      e['action'] === DENIAL_EVENT
        ? {
            action: str(changes['action']),
            reason: str(changes['reason']),
            tool: str(changes['tool']),
          }
        : null,
    access: accessDetail(str(e['action']), changes),
    result: {
      // An event without a result records a request; it read as succeeded so far.
      status: status ?? 'succeeded',
      errorCode: errorCode !== null && /^[A-Z][A-Z0-9_]{1,63}$/.test(errorCode) ? errorCode : null,
    },
  }
  const checked = AuditEventSchema.safeParse(view)
  if (!checked.success) {
    // A stored event the read view cannot vouch for: a degraded read, never an invented one.
    throw new AuthError('CONTROL_PLANE_DEGRADED')
  }
  return checked.data
}

/** Opaque plan cursor: a version prefix and the base64url of the last examined id. */
const PLAN_CURSOR_PREFIX = 'p1_'

function encodePlanCursor(id: string): string {
  return PLAN_CURSOR_PREFIX + Buffer.from(id, 'utf8').toString('base64url')
}

function decodePlanCursor(cursor: string | undefined): string | null {
  if (cursor === undefined) return null
  const id = cursor.startsWith(PLAN_CURSOR_PREFIX)
    ? Buffer.from(cursor.slice(PLAN_CURSOR_PREFIX.length), 'base64url').toString('utf8')
    : ''
  if (!isId('pln', id)) {
    throw new RegistryError('VALIDATION_FAILED', {
      errors: [{ path: '/cursor', code: 'invalid', message: 'Unknown cursor.' }],
    })
  }
  return id
}

/** Opaque operation cursor: a version prefix and the base64url of the last examined id. */
const OPERATION_CURSOR_PREFIX = 'o1_'

function encodeOperationCursor(id: string): string {
  return OPERATION_CURSOR_PREFIX + Buffer.from(id, 'utf8').toString('base64url')
}

function decodeOperationCursor(cursor: string | undefined): string | null {
  if (cursor === undefined) return null
  const id = cursor.startsWith(OPERATION_CURSOR_PREFIX)
    ? Buffer.from(cursor.slice(OPERATION_CURSOR_PREFIX.length), 'base64url').toString('utf8')
    : ''
  if (!isId('op', id)) {
    throw new RegistryError('VALIDATION_FAILED', {
      errors: [{ path: '/cursor', code: 'invalid', message: 'Unknown cursor.' }],
    })
  }
  return id
}

const FOUR_PART_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/**
 * The installation's version fields (versioning.md §3a). The product counts
 * four parts MAJOR.MAJORFEATURE.FEATURE.PATCH; `version` stays the SemVer
 * every released client accepts, projected as MAJOR.MAJORFEATURE.FEATURE (the
 * projection never decreases from one release to the next; releases that
 * differ only in PATCH share it), and `releaseVersion` carries the exact
 * four-part value. Any other build version (a development build's
 * `0.0.0-dev`, an older SemVer build) is `version` as it is.
 */
export function installationVersions(build: string): { version: string; releaseVersion?: string } {
  const four = FOUR_PART_VERSION.exec(build)
  if (four === null) return { version: build }
  return { version: `${four[1]}.${four[2]}.${four[3]}`, releaseVersion: build }
}
