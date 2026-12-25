import { ControlStoreError, type Queryable, type Tx } from '@exponetdb/control-store'
import {
  type Clock,
  isJsonArray,
  isJsonObject,
  type JsonObject,
  type OperationId,
} from '@exponetdb/kernel'
import {
  endPlan,
  type OperationActor,
  type PlanRecord,
  transitionOperation,
} from '@exponetdb/operations'
import type { BreakGlass } from '@exponetdb/policy'
import type { RowHold } from './holds.ts'

/**
 * Break-glass grants ([operations-engine.md §8](../../../exponetdb-docs/02-control-plane/operations-engine.md#8-break-glass)):
 * a person's time-boxed override of named rules on one target, recorded
 * with a reason. A plan made under a grant carries it in its content; the
 * policy engine overrides exactly the named rules that allow it (and only
 * for a person outside MCP), and lists them as a `break_glass`
 * requirement. Accepting such a plan uses the grant once: it must still be
 * the acceptor's own, on the plan's target, unexpired, unrevoked and not
 * used up. An expired grant leaves its unused plans unacceptable.
 */
export interface BreakGlassGrant {
  readonly grantId: string
  readonly identityId: string
  readonly targetId: string
  readonly rules: readonly string[]
  readonly reason: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly maxUses: number | null
  readonly uses: number
  readonly revokedAt: string | null
  readonly reviewedAt: string | null
  readonly objectionWindow: BreakGlassObjectionWindow | null
}

/**
 * The objection window of a critical activation while another owner exists (OD-75 (b)): the
 * database fixes `opensAt` when the activation is recorded. `waiting` is judged at the database's
 * clock: not yet open, not released and not revoked, so the grant cannot be used. Null for a
 * grant without a window.
 */
export interface BreakGlassObjectionWindow {
  readonly opensAt: string
  readonly waiting: boolean
  readonly release: {
    readonly releasedBy: { readonly identityId: string; readonly label: string | null }
    readonly releasedAt: string
  } | null
}

/**
 * The grant is past its objection window, or has none: part of every test whether a grant can be
 * used. The database refuses an earlier use on its own as well (`grants_use_needs_open_window`).
 */
export const WINDOW_OPEN = (alias: string) =>
  `coalesce(breakglass.usable_from(${alias}.grant_id) <= clock_timestamp(), true)`

/**
 * The grant's holder is still an active owner (REV-BG F-1): checked at every use, so a grant that
 * outlived its holder's disablement or owner removal in a race can still never be used.
 */
const HOLDER_ACTIVE = (alias: string) => `EXISTS (SELECT FROM auth.identities hi
      WHERE hi.identity_id = ${alias}.identity_id AND hi.state = 'active')
  AND EXISTS (SELECT FROM auth.role_bindings hb
      WHERE hb.identity_id = ${alias}.identity_id AND hb.role_id = 'owner' AND hb.state = 'active')`

const TS = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

/**
 * The display label of an identity (UXT-4 N6): `human #n` or `service #n`, the same rule as the
 * audit attribution, never the person's address; NULL for an unknown identity.
 */
const LABEL = (column: string) =>
  `(SELECT CASE WHEN li.kind IN ('human', 'service') THEN li.kind || ' #' || li.label_number END
      FROM auth.identities li WHERE li.identity_id = ${column})`

/** The objection window of grant `g`, with its release, for `windowOf`; `now` is the clock read. */
const WINDOW_COLUMNS = (now: string) => `${TS('w.opens_at')} AS window_opens_at,
  (w.opens_at > ${now} AND rl.grant_id IS NULL AND g.revoked_at IS NULL) AS window_waiting,
  rl.released_by, ${LABEL('rl.released_by')} AS released_label, ${TS('rl.released_at')} AS released_at`

const COLUMNS = `g.grant_id, g.identity_id, g.target_id, to_jsonb(g.rules) AS rules, g.reason,
  ${TS('g.created_at')} AS created_at, ${TS('g.expires_at')} AS expires_at, g.max_uses, g.uses,
  ${TS('g.revoked_at')} AS revoked_at, ${TS('g.reviewed_at')} AS reviewed_at,
  ${WINDOW_COLUMNS('clock_timestamp()')}`

/** The tables `COLUMNS` reads: the grant, its activation's window and its release. */
const GRANT_FROM = `breakglass.grants g
       LEFT JOIN breakglass.grant_activation ga ON ga.grant_id = g.grant_id
       LEFT JOIN breakglass.objection_windows w ON w.activation_id = ga.activation_id
       LEFT JOIN breakglass.releases rl ON rl.grant_id = g.grant_id`

type Row = Awaited<ReturnType<Queryable['query']>>['rows'][number]

function windowOf(row: Row): BreakGlassObjectionWindow | null {
  const opensAt = row.textOrNull('window_opens_at')
  if (opensAt === null) return null
  const releasedBy = row.textOrNull('released_by')
  return {
    opensAt,
    waiting: row.bool('window_waiting'),
    release:
      releasedBy === null
        ? null
        : {
            releasedBy: { identityId: releasedBy, label: row.textOrNull('released_label') },
            releasedAt: row.text('released_at'),
          },
  }
}

function grantOf(row: Row): BreakGlassGrant {
  const rules = row.json('rules')
  return {
    grantId: row.text('grant_id'),
    identityId: row.text('identity_id'),
    targetId: row.text('target_id'),
    rules: Array.isArray(rules) ? rules.filter((r): r is string => typeof r === 'string') : [],
    reason: row.text('reason'),
    createdAt: row.text('created_at'),
    expiresAt: row.text('expires_at'),
    maxUses: row.intOrNull('max_uses'),
    uses: row.int('uses'),
    revokedAt: row.textOrNull('revoked_at'),
    reviewedAt: row.textOrNull('reviewed_at'),
    objectionWindow: windowOf(row),
  }
}

export async function readBreakGlassGrant(
  q: Queryable,
  grantId: string,
): Promise<BreakGlassGrant | undefined> {
  const { rows } = await q.query(
    'registry.breakglass.read',
    `SELECT ${COLUMNS} FROM ${GRANT_FROM} WHERE g.grant_id = $1`,
    [grantId],
  )
  const row = rows[0]
  return row === undefined ? undefined : grantOf(row)
}

/** Whether a person may use the grant on the target now. */
export function grantUsable(
  grant: BreakGlassGrant,
  identityId: string,
  targetId: string,
  nowMs: number,
): boolean {
  return (
    grant.identityId === identityId &&
    grant.targetId === targetId &&
    grant.revokedAt === null &&
    grant.objectionWindow?.waiting !== true &&
    Date.parse(grant.expiresAt) > nowMs &&
    (grant.maxUses === null || grant.uses < grant.maxUses)
  )
}

export async function recordBreakGlassGrant(
  tx: Tx,
  hold: RowHold,
  input: {
    readonly grantId: string
    readonly identityId: string
    readonly targetId: string
    readonly rules: readonly string[]
    readonly reason: string
    readonly durationMinutes: number
    readonly maxUses: number | null
    /** The activation the grant belongs to (break-glass v2). */
    readonly activationId?: string
  },
): Promise<BreakGlassGrant> {
  hold.requireIdentity(input.identityId, 'grant')
  const { rows } = await tx.query(
    'registry.breakglass.insert',
    `INSERT INTO breakglass.grants
       (grant_id, identity_id, target_id, rules, reason, created_at, expires_at, max_uses)
     SELECT $1, $2, $3, ARRAY(SELECT pg_catalog.jsonb_array_elements_text($4::jsonb)), $5, t.now,
            -- The time box starts when the objection window opens; the frozen table keeps every
            -- grant within 2 hours of its creation, the wait included.
            LEAST(greatest(t.now, w.opens_at) + make_interval(mins => $6::int),
                  t.now + interval '2 hours'), $7
       FROM (SELECT clock_timestamp() AS now) t
       LEFT JOIN breakglass.objection_windows w ON w.activation_id = $8
     RETURNING grant_id`,
    [
      input.grantId,
      input.identityId,
      input.targetId,
      JSON.stringify(input.rules),
      input.reason,
      input.durationMinutes,
      input.maxUses,
      input.activationId ?? null,
    ],
  )
  if (rows.length !== 1) throw new Error('the grant was not recorded')
  // The new grant row is this transaction's own: nobody else can lock it before it commits.
  hold.adoptGrant(input.grantId)
  if (input.activationId !== undefined) {
    await tx.query(
      'registry.breakglass.link_activation',
      'INSERT INTO breakglass.grant_activation (grant_id, activation_id) VALUES ($1, $2)',
      [input.grantId, input.activationId],
    )
  }
  const grant = await readBreakGlassGrant(tx, input.grantId)
  if (grant === undefined) throw new Error('the grant was not recorded')
  return grant
}

/** Counts one use if the grant is still usable at the database's time; false when it is not. */
export async function useBreakGlassGrant(
  tx: Tx,
  grantId: string,
  identityId: string,
  targetId: string,
): Promise<boolean> {
  const { rows } = await tx.query(
    'registry.breakglass.use',
    `UPDATE breakglass.grants g SET uses = uses + 1
      WHERE grant_id = $1 AND identity_id = $2 AND target_id = $3
        AND revoked_at IS NULL AND expires_at > clock_timestamp()
        AND (max_uses IS NULL OR uses < max_uses)
        AND ${WINDOW_OPEN('g')}
     RETURNING uses`,
    [grantId, identityId, targetId],
  )
  return rows.length === 1
}

// ----- list and review (Wave 8, order §9) -----

export type BreakGlassGrantState = 'active' | 'expired' | 'revoked' | 'used_up'

export type BreakGlassReviewState = 'pending' | 'due' | 'overdue' | 'done'
export type BreakGlassRiskTier = 'elevated' | 'high' | 'critical'
export type BreakGlassNotificationMode = 'external' | 'degraded_acknowledged'
export type BreakGlassRevocationKind = 'self' | 'owner' | 'admin' | 'system'
export type BreakGlassRevocationCause =
  | 'manual'
  | 'emergency_stop'
  | 'identity_disabled'
  | 'identity_erased'
  | 'role_removed'
  | 'sessions_revoked'

/** Days after its end at which an open review becomes overdue (D-5; rule breakglass.review-backlog). */
export const REVIEW_OVERDUE_DAYS = 7

/** A grant as the owners and admins who review it see it: its target, derived state and review. */
export interface BreakGlassGrantRecord {
  readonly grantId: string
  readonly target: { readonly targetId: string; readonly path: string; readonly tier: string }
  readonly state: BreakGlassGrantState
  readonly activatedBy: { readonly identityId: string; readonly label: string | null }
  readonly rules: readonly string[]
  readonly reason: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly maxUses: number | null
  readonly uses: number
  readonly revokedAt: string | null
  readonly review: {
    readonly reviewedBy: { readonly identityId: string; readonly label: string | null }
    readonly reviewedAt: string
    readonly note: string
  } | null
  readonly activation: {
    readonly activationId: string
    readonly incidentRef: string | null
    readonly riskTier: BreakGlassRiskTier
    readonly notificationMode: BreakGlassNotificationMode
    readonly clientKind: 'web' | 'cli'
    readonly targetCount: number
  } | null
  readonly revocation: {
    readonly kind: BreakGlassRevocationKind
    readonly cause: BreakGlassRevocationCause
    readonly revokedBy: { readonly identityId: string; readonly label: string | null } | null
    readonly recordedAt: string
    readonly reason: string | null
  } | null
  readonly reviewState: BreakGlassReviewState
  readonly reviewOverdueAt: string | null
  readonly independentReviewRequired: boolean
  readonly objectionWindow: BreakGlassObjectionWindow | null
}

/**
 * The state of a grant at the instant `c.now` (one database clock reading per
 * statement): a recorded revocation first, then the end of the time box, then
 * a counted maximum of uses. The order matters only for display: a grant in
 * any state but `active` can no longer be used (`grantUsable`). An `active`
 * grant may still wait for its objection window (`objectionWindow.waiting`).
 */
const STATE = `CASE WHEN g.revoked_at IS NOT NULL THEN 'revoked'
                    WHEN g.expires_at <= c.now THEN 'expired'
                    WHEN g.max_uses IS NOT NULL AND g.uses >= g.max_uses THEN 'used_up'
                    ELSE 'active' END`

/** When the grant stopped being usable, or NULL while it is active. */
const ENDED = `CASE WHEN g.revoked_at IS NOT NULL THEN LEAST(g.revoked_at, g.expires_at)
                    WHEN g.expires_at <= c.now THEN g.expires_at
                    WHEN g.max_uses IS NOT NULL AND g.uses >= g.max_uses
                      THEN coalesce((SELECT max(u.used_at) FROM breakglass.uses u WHERE u.grant_id = g.grant_id),
                                    g.created_at)
                    END`

/** The review track (break-glass.md §8.4): `$OVERDUE` is the number of days after the end. */
/**
 * Whether an operation accepted under grant `alias` has not finished (UXT-4 N12): waiting for an
 * approval, queued, running or verifying. Its review is not due yet, even when the grant is used
 * up or past its end: the review is of what was done.
 */
export const WORK_OPEN = (alias: string) => `EXISTS (
    SELECT FROM breakglass.uses wu JOIN operations.operations wo ON wo.operation_id = wu.operation_id
     WHERE wu.grant_id = ${alias}.grant_id
       AND wo.state IN ('awaiting_approval', 'queued', 'running', 'verifying', 'needs_reconciliation'))`

const REVIEW_STATE = (overdue: string) => `CASE WHEN g.reviewed_at IS NOT NULL THEN 'done'
                    WHEN (${ENDED}) IS NULL OR ${WORK_OPEN('g')} THEN 'pending'
                    WHEN (${ENDED}) + make_interval(days => ${overdue}) <= c.now THEN 'overdue'
                    ELSE 'due' END`

/**
 * A v2 grant (one with an activation) is reviewed by someone else when another active owner or
 * admin exists; a grant recorded before break-glass v2 keeps the self-review it had.
 */
const INDEPENDENT = `(a.activation_id IS NOT NULL AND EXISTS (
    SELECT FROM auth.role_bindings b JOIN auth.identities i ON i.identity_id = b.identity_id
     WHERE b.role_id IN ('owner', 'admin') AND b.scope_kind = 'global' AND b.state = 'active'
       AND i.state = 'active' AND b.identity_id <> g.identity_id))`

const RECORD_FROM = `breakglass.grants g
       JOIN registry.targets t ON t.target_id = g.target_id
       LEFT JOIN breakglass.grant_activation ga ON ga.grant_id = g.grant_id
       LEFT JOIN breakglass.activations a ON a.activation_id = ga.activation_id
       LEFT JOIN breakglass.revocations r ON r.grant_id = g.grant_id
       LEFT JOIN breakglass.objection_windows w ON w.activation_id = a.activation_id
       LEFT JOIN breakglass.releases rl ON rl.grant_id = g.grant_id`

const RECORD_COLUMNS = (overdue: string) => `g.grant_id, g.identity_id, g.target_id,
  ${LABEL('g.identity_id')} AS activated_label, ${LABEL('g.reviewed_by')} AS reviewed_label,
  ${LABEL('r.revoked_by')} AS revoked_label,
  t.path AS target_path, t.tier AS target_tier,
  ${STATE} AS state, to_jsonb(g.rules) AS rules, g.reason,
  ${TS('g.created_at')} AS created_at, ${TS('g.expires_at')} AS expires_at,
  g.max_uses, g.uses, ${TS('g.revoked_at')} AS revoked_at,
  ${TS('g.reviewed_at')} AS reviewed_at, g.reviewed_by, g.review_note,
  a.activation_id, a.incident_ref, a.risk_tier, a.notification_mode, a.client_kind, a.target_count,
  r.kind AS revocation_kind, r.cause AS revocation_cause, r.revoked_by, r.reason AS revocation_reason,
  ${TS('r.recorded_at')} AS revocation_at,
  ${REVIEW_STATE(overdue)} AS review_state,
  ${TS(`CASE WHEN g.reviewed_at IS NULL THEN (${ENDED}) + make_interval(days => ${overdue}) END`)} AS review_overdue_at,
  ${INDEPENDENT} AS independent,
  ${WINDOW_COLUMNS('c.now')},
  ${TS('c.now')} AS observed_at`

function recordOf(row: Row): BreakGlassGrantRecord {
  const rules = row.json('rules')
  const reviewedAt = row.textOrNull('reviewed_at')
  const reviewedBy = row.textOrNull('reviewed_by')
  const note = row.textOrNull('review_note')
  const activationId = row.textOrNull('activation_id')
  const revocationKind = row.textOrNull('revocation_kind')
  const revokedBy = row.textOrNull('revoked_by')
  return {
    grantId: row.text('grant_id'),
    target: {
      targetId: row.text('target_id'),
      path: row.text('target_path'),
      tier: row.text('target_tier'),
    },
    state: row.text('state') as BreakGlassGrantState,
    activatedBy: { identityId: row.text('identity_id'), label: row.textOrNull('activated_label') },
    rules: Array.isArray(rules) ? rules.filter((r): r is string => typeof r === 'string') : [],
    reason: row.text('reason'),
    createdAt: row.text('created_at'),
    expiresAt: row.text('expires_at'),
    maxUses: row.intOrNull('max_uses'),
    uses: row.int('uses'),
    revokedAt: row.textOrNull('revoked_at'),
    // The bundle's CHECK keeps the three review columns set together or not at all.
    review:
      reviewedAt === null || reviewedBy === null || note === null
        ? null
        : {
            reviewedBy: { identityId: reviewedBy, label: row.textOrNull('reviewed_label') },
            reviewedAt,
            note,
          },
    activation:
      activationId === null
        ? null
        : {
            activationId,
            incidentRef: row.textOrNull('incident_ref'),
            riskTier: row.text('risk_tier') as BreakGlassRiskTier,
            notificationMode: row.text('notification_mode') as BreakGlassNotificationMode,
            clientKind: row.text('client_kind') as 'web' | 'cli',
            targetCount: row.int('target_count'),
          },
    revocation:
      revocationKind === null
        ? null
        : {
            kind: revocationKind as BreakGlassRevocationKind,
            cause: row.text('revocation_cause') as BreakGlassRevocationCause,
            revokedBy:
              revokedBy === null
                ? null
                : { identityId: revokedBy, label: row.textOrNull('revoked_label') },
            recordedAt: row.text('revocation_at'),
            reason: row.textOrNull('revocation_reason'),
          },
    reviewState: row.text('review_state') as BreakGlassReviewState,
    reviewOverdueAt: row.textOrNull('review_overdue_at'),
    independentReviewRequired: row.bool('independent'),
    objectionWindow: windowOf(row),
  }
}

/**
 * One page of grants, newest first (keyset on the grant id, whose ULID
 * carries the activation time), with every state derived at one database
 * clock reading, returned as `observedAt`. Filters: a state, whether the
 * review is open or done, the review state, a target and an activator.
 * Reads only; nothing here can activate, extend or use a grant.
 */
export async function listBreakGlassGrants(
  q: Queryable,
  filter: {
    readonly state?: BreakGlassGrantState | undefined
    readonly review?: 'open' | 'done' | undefined
    readonly reviewState?: BreakGlassReviewState | undefined
    readonly targetId?: string | undefined
    readonly identityId?: string | undefined
    readonly after: string | null
    readonly limit: number
    readonly overdueDays?: number | undefined
  },
): Promise<{
  readonly items: BreakGlassGrantRecord[]
  readonly observedAt: string
  readonly more: boolean
  readonly last: string | null
}> {
  const { rows } = await q.query(
    'registry.breakglass.list',
    // One row with only the clock when nothing matches, so the time is always the database's.
    `WITH c AS (SELECT clock_timestamp() AS now)
     SELECT ${RECORD_COLUMNS('$8::int')}
       FROM c
       LEFT JOIN (${RECORD_FROM})
         ON ($1::text IS NULL OR g.grant_id < $1)
        AND ($2::text IS NULL OR g.target_id = $2)
        AND ($3::text IS NULL OR ($3 = 'open') = (g.reviewed_at IS NULL))
        AND ($4::text IS NULL OR ${STATE} = $4)
        AND ($6::text IS NULL OR ${REVIEW_STATE('$8::int')} = $6)
        AND ($7::text IS NULL OR g.identity_id = $7)
      ORDER BY g.grant_id DESC NULLS LAST
      LIMIT $5`,
    [
      filter.after,
      filter.targetId ?? null,
      filter.review ?? null,
      filter.state ?? null,
      filter.limit + 1,
      filter.reviewState ?? null,
      filter.identityId ?? null,
      filter.overdueDays ?? REVIEW_OVERDUE_DAYS,
    ],
  )
  const first = rows[0]
  if (first === undefined) throw new Error('the clock row is missing')
  const observedAt = first.text('observed_at')
  const found = rows.filter((r) => r.textOrNull('grant_id') !== null)
  const items = found.slice(0, filter.limit).map(recordOf)
  return {
    items,
    observedAt,
    more: found.length > filter.limit,
    last: items.at(-1)?.grantId ?? null,
  }
}

/** One grant as {@link listBreakGlassGrants} shows it, or undefined. */
export async function readBreakGlassRecord(
  q: Queryable,
  grantId: string,
  overdueDays: number = REVIEW_OVERDUE_DAYS,
): Promise<(BreakGlassGrantRecord & { readonly observedAt: string }) | undefined> {
  const { rows } = await q.query(
    'registry.breakglass.read_record',
    `WITH c AS (SELECT clock_timestamp() AS now)
     SELECT ${RECORD_COLUMNS('$2::int')}
       FROM ${RECORD_FROM}
       CROSS JOIN c
      WHERE g.grant_id = $1`,
    [grantId, overdueDays],
  )
  const row = rows[0]
  return row === undefined ? undefined : { ...recordOf(row), observedAt: row.text('observed_at') }
}

export type BreakGlassReviewOutcome = 'reviewed' | 'not_found' | 'already_reviewed' | 'active'

/**
 * Records the post-incident review into the review columns of the frozen
 * bundle, at most once: the UPDATE matches only an unreviewed grant that is
 * no longer active at the database's time, so of two concurrent reviews the
 * second finds the row reviewed after the first commits and changes
 * nothing; the bundle's guard trigger refuses any later change of a
 * recorded review. Writes nothing but `reviewed_at`, `reviewed_by` and
 * `review_note` (the only columns besides `uses` and `revoked_at` that
 * `exdb_serve` may update).
 */
export async function reviewBreakGlassGrant(
  tx: Tx,
  hold: RowHold,
  input: { readonly grantId: string; readonly reviewerId: string; readonly note: string },
): Promise<BreakGlassReviewOutcome> {
  hold.requireIdentity(input.reviewerId, 'review')
  const { rows } = await tx.query(
    'registry.breakglass.review',
    `UPDATE breakglass.grants g
        SET reviewed_at = clock_timestamp(), reviewed_by = $2, review_note = $3
      WHERE g.grant_id = $1 AND g.reviewed_at IS NULL
        AND (g.revoked_at IS NOT NULL OR g.expires_at <= clock_timestamp()
             OR (g.max_uses IS NOT NULL AND g.uses >= g.max_uses))
     RETURNING g.grant_id`,
    [input.grantId, input.reviewerId, input.note],
  )
  if (rows.length === 1) return 'reviewed'
  const current = await readBreakGlassGrant(tx, input.grantId)
  if (current === undefined) return 'not_found'
  return current.reviewedAt !== null ? 'already_reviewed' : 'active'
}

/** The grant a stored plan was made under (its content's `breakGlass`), if any. */
export function planBreakGlass(plan: Pick<PlanRecord, 'body'>): BreakGlass | undefined {
  const content = plan.body['content']
  const bg = isJsonObject(content) ? content['breakGlass'] : undefined
  if (!isJsonObject(bg)) return undefined
  const grantId = bg['grantId']
  const rules = bg['rules']
  if (typeof grantId !== 'string' || !isJsonArray(rules)) return undefined
  return { grantId, rules: rules.filter((r): r is string => typeof r === 'string') }
}

// ----- break-glass v2: activation context, revocation, uses, lifecycle (maturation BG) -----

/** Records an activation (break-glass.md §8.3): insert-only, the time is the database's. */
export async function recordBreakGlassActivation(
  tx: Tx,
  hold: RowHold,
  input: {
    readonly activationId: string
    readonly identityId: string
    readonly incidentRef: string | null
    readonly riskTier: BreakGlassRiskTier
    readonly notificationMode: BreakGlassNotificationMode
    readonly clientKind: 'web' | 'cli'
    readonly reauthAt: string | null
    readonly basedOnPlanId: string | null
    readonly reasonSha256: string
    readonly targetCount: number
  },
): Promise<void> {
  hold.requireIdentity(input.identityId, 'activation')
  await tx.query(
    'registry.breakglass.activation',
    `INSERT INTO breakglass.activations (activation_id, identity_id, incident_ref, risk_tier,
       notification_mode, client_kind, reauth_at, based_on_plan_id, reason_sha256, target_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9, $10)`,
    [
      input.activationId,
      input.identityId,
      input.incidentRef,
      input.riskTier,
      input.notificationMode,
      input.clientKind,
      input.reauthAt,
      input.basedOnPlanId,
      input.reasonSha256,
      input.targetCount,
    ],
  )
}

export type BreakGlassRevokeOutcome = 'revoked' | 'not_found' | 'ended'

/**
 * Revokes a grant that has not ended by time (break-glass.md §8.5): the revocation row's own
 * trigger sets the frozen `revoked_at` once. Locks the grant row first, so a revocation and a
 * use (which updates the same row) serialize: whichever commits first wins. A grant already
 * revoked or expired is `ended`; a used-up grant can still be revoked (its accepted operations
 * that have not started are stopped).
 */
export async function revokeBreakGlassGrant(
  tx: Tx,
  hold: RowHold,
  input: {
    readonly grantId: string
    readonly revokedBy: string | null
    readonly kind: BreakGlassRevocationKind
    readonly cause: BreakGlassRevocationCause
    readonly reason: string | null
  },
): Promise<BreakGlassRevokeOutcome> {
  hold.requireGrant(input.grantId, 'revocation')
  hold.requireIdentity(input.revokedBy, 'revocation')
  const { rows } = await tx.query(
    'registry.breakglass.revoke_lock',
    `SELECT revoked_at IS NULL AND expires_at > clock_timestamp() AS open
       FROM breakglass.grants WHERE grant_id = $1 FOR UPDATE`,
    [input.grantId],
  )
  const row = rows[0]
  if (row === undefined) return 'not_found'
  if (!row.bool('open')) return 'ended'
  await tx.query(
    'registry.breakglass.revoke',
    `INSERT INTO breakglass.revocations (grant_id, revoked_by, kind, cause, reason)
     VALUES ($1, $2, $3, $4, $5)`,
    [input.grantId, input.revokedBy, input.kind, input.cause, input.reason],
  )
  return 'revoked'
}

export type BreakGlassReleaseOutcome =
  | 'released'
  | 'not_found'
  /** The grant has no window, its window ended, or it was released, revoked or ended. */
  | 'not_waiting'
  /** The holder, or one of the two was not an active owner since 24 hours before the activation. */
  | 'not_independent'

/**
 * Releases a grant before its objection window ends (OD-75 (b)): by an active owner other than its
 * holder, both of them owners, unchanged, since 24 hours before the activation, so nobody makes or
 * enables an owner to ask or to release for them. The release row's own trigger asks the same function again. The grant row must be
 * held for update: a release and a revocation serialize, whichever commits first wins.
 */
export async function releaseBreakGlassGrant(
  tx: Tx,
  hold: RowHold,
  input: { readonly grantId: string; readonly releasedBy: string },
): Promise<BreakGlassReleaseOutcome> {
  hold.requireGrant(input.grantId, 'release')
  hold.requireIdentity(input.releasedBy, 'release')
  const { rows } = await tx.query(
    'registry.breakglass.release_check',
    `SELECT (g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
             AND coalesce(breakglass.usable_from(g.grant_id) > clock_timestamp(), false)) AS waiting,
            breakglass.may_release(g.grant_id, $2) AS independent
       FROM breakglass.grants g
      WHERE g.grant_id = $1`,
    [input.grantId, input.releasedBy],
  )
  const row = rows[0]
  if (row === undefined) return 'not_found'
  if (!row.bool('waiting')) return 'not_waiting'
  if (!row.bool('independent')) return 'not_independent'
  try {
    await tx.query(
      'registry.breakglass.release',
      'INSERT INTO breakglass.releases (grant_id, released_by) VALUES ($1, $2)',
      [input.grantId, input.releasedBy],
    )
  } catch (error) {
    // The window ended, or the releaser stopped being an owner, since the check. The transaction is aborted: the caller
    // must end it, as it does for every outcome but `released`.
    if (error instanceof ControlStoreError && error.sqlstate === 'EXO11') return 'not_waiting'
    throw error
  }
  return 'released'
}

/** Whether a critical activation of this person would get an objection window now. */
export async function objectionWindowApplies(q: Queryable, identityId: string): Promise<boolean> {
  const { rows } = await q.query(
    'registry.breakglass.other_owners',
    'SELECT breakglass.other_owners($1) > 0 AS applies',
    [identityId],
  )
  return rows[0]?.bool('applies') === true
}

/** The grants that have not ended by time or revocation, optionally of one target or one identity. */
export async function openBreakGlassGrants(
  q: Queryable,
  filter: {
    readonly targetId?: string | undefined
    readonly identityId?: string | undefined
    /**
     * Only grants whose holder is still an active owner (the ones that can still be used, some of
     * them only once their objection window opens: `objectionWindow.waiting`).
     */
    readonly usableByHolder?: boolean | undefined
  },
): Promise<BreakGlassGrant[]> {
  const { rows } = await q.query(
    'registry.breakglass.open',
    `SELECT ${COLUMNS} FROM ${GRANT_FROM}
      WHERE g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
        AND ($1::text IS NULL OR g.target_id = $1) AND ($2::text IS NULL OR g.identity_id = $2)
        AND (NOT $3::boolean OR (${HOLDER_ACTIVE('g')}))
      ORDER BY g.grant_id`,
    [filter.targetId ?? null, filter.identityId ?? null, filter.usableByHolder === true],
  )
  return rows.map(grantOf)
}

/**
 * Counts one use if the grant is still usable at the database's time and records it with its
 * plan and operation (`breakglass.uses`); undefined when it is not usable.
 */
export async function countBreakGlassUse(
  tx: Tx,
  input: {
    readonly grantId: string
    readonly identityId: string
    readonly targetId: string
    readonly planId: string
    readonly operationId: string
  },
): Promise<number | undefined> {
  const { rows } = await tx.query(
    'registry.breakglass.use',
    `UPDATE breakglass.grants g SET uses = uses + 1
      WHERE grant_id = $1 AND identity_id = $2 AND target_id = $3
        AND revoked_at IS NULL AND expires_at > clock_timestamp()
        AND (max_uses IS NULL OR uses < max_uses)
        AND ${WINDOW_OPEN('g')}
        AND ${HOLDER_ACTIVE('g')}
     RETURNING uses`,
    [input.grantId, input.identityId, input.targetId],
  )
  const uses = rows[0]?.int('uses')
  if (uses === undefined) return undefined
  await tx.query(
    'registry.breakglass.use_record',
    `INSERT INTO breakglass.uses (grant_id, use_no, plan_id, operation_id) VALUES ($1, $2, $3, $4)`,
    [input.grantId, uses, input.planId, input.operationId],
  )
  return uses
}

/**
 * Locks break-glass grant rows in grant-id order (REV-BG R7-1): FOR SHARE by an approval, which
 * then reads the grant's end truthfully (a revocation waits for it, or commits first and is seen),
 * FOR UPDATE by a revoke-all or an acceptance before they write operations or the audit chain. One
 * order for every path that touches a grant row: the identity (where one is locked), then grant
 * rows, then plan and operation rows, then the audit chain.
 */
export async function lockBreakGlassGrants(
  tx: Tx,
  grantIds: readonly string[],
  mode: 'share' | 'update',
): Promise<void> {
  const ids = [...new Set(grantIds)].sort()
  if (ids.length === 0) return
  await tx.query(
    'registry.breakglass.lock_grants',
    `SELECT 1 FROM breakglass.grants WHERE grant_id = ANY ($1::text[])
      ORDER BY grant_id FOR ${mode === 'share' ? 'SHARE' : 'UPDATE'}`,
    [ids],
  )
}

/**
 * The grant a plan was made under, as a plan or an approval shows it (UXT-4 N3): its state, its
 * end and whether an approval can still be given, on the database clock. Not approvable once the
 * grant was revoked or expired or its holder is no longer an active owner (as the dispatch
 * admission judges it); a used-up grant still holds. Undefined for an unknown grant.
 */
export async function planGrantStatus(
  q: Queryable,
  grantId: string,
): Promise<
  | {
      readonly grantId: string
      readonly state: 'active' | 'expired' | 'revoked' | 'used_up'
      readonly expiresAt: string
      readonly approvable: boolean
    }
  | undefined
> {
  const { rows } = await q.query(
    'registry.breakglass.plan_grant',
    `SELECT ${STATE} AS state, ${TS('g.expires_at')} AS expires_at,
            (g.revoked_at IS NULL AND g.expires_at > c.now AND ${HOLDER_ACTIVE('g')}) AS approvable
       FROM breakglass.grants g, (SELECT clock_timestamp() AS now) c
      WHERE g.grant_id = $1`,
    [grantId],
  )
  const row = rows[0]
  if (row === undefined) return undefined
  return {
    grantId,
    state: row.text('state') as 'active' | 'expired' | 'revoked' | 'used_up',
    expiresAt: row.text('expires_at'),
    approvable: row.bool('approvable'),
  }
}

/**
 * Whether the grant a plan was made under has ended by revocation or time at the database's
 * clock (the dispatch admission, break-glass.md §8.5); undefined while it holds. A used-up
 * grant still holds: its accepted operations counted their use.
 */
export async function breakGlassGrantEnded(
  q: Queryable,
  grantId: string,
): Promise<{ readonly state: 'revoked' | 'expired' } | undefined> {
  const { rows } = await q.query(
    'registry.breakglass.ended',
    // A holder who is no longer an active owner ends the grant as if revoked (REV-BG F-1).
    `SELECT CASE WHEN g.revoked_at IS NOT NULL THEN 'revoked'
                 WHEN g.expires_at <= clock_timestamp() THEN 'expired'
                 WHEN NOT (${HOLDER_ACTIVE('g')}) THEN 'revoked' END AS ended
       FROM breakglass.grants g WHERE g.grant_id = $1`,
    [grantId],
  )
  const row = rows[0]
  // A plan naming a grant that does not exist never runs (fail closed).
  if (row === undefined) return { state: 'revoked' }
  const ended = row.textOrNull('ended')
  return ended === 'revoked' || ended === 'expired' ? { state: ended } : undefined
}

export type BreakGlassEventKind =
  | 'expired'
  | 'review_due'
  | 'review_overdue'
  | 'escalated'
  | 'plans_invalidated'
  | 'operations_stopped'
  | 'revocation_audited'

/** Records a lifecycle event; once-only kinds answer false when already recorded. */
export async function recordBreakGlassEvent(
  tx: Tx,
  hold: RowHold,
  grantId: string,
  kind: BreakGlassEventKind,
  detail: JsonObject = {},
): Promise<boolean> {
  hold.requireGrant(grantId, 'grant event')
  const { rows } = await tx.query(
    'registry.breakglass.event',
    `INSERT INTO breakglass.events (grant_id, kind, detail) VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (grant_id, kind)
       WHERE kind IN ('expired', 'review_due', 'review_overdue', 'escalated', 'revocation_audited')
     DO NOTHING RETURNING event_id`,
    [grantId, kind, JSON.stringify(detail)],
  )
  return rows.length === 1
}

/**
 * The SQL test of a plan body made under grant `$1`. The body is text and may hold an escaped NUL
 * (`\u0000`), which is not valid jsonb: the cast goes through the repository's guarded replace
 * (VC-056), so one such body never makes the grant's end fail to stop the work under it.
 */
const UNDER_GRANT = `strpos(b.body, $1) > 0
  AND (replace(b.body, '\\u0000', '\\ufffd')::jsonb -> 'content' -> 'breakGlass' ->> 'grantId') = $1`

/**
 * Stops everything under an ended grant that has not started (break-glass.md §8.5): its active
 * plans are invalidated (`plan.invalidated`, reason `break_glass_revoked` or
 * `break_glass_expired`); its operations awaiting approval, and those queued that no worker has
 * claimed, are canceled with `BREAK_GLASS_GRANT_ENDED`, nothing ran. A claimed or running
 * operation is stopped by the dispatch admission (at its start and before each further
 * migration). Rows locked elsewhere are skipped and caught by the next pass of the worker.
 */
export async function stopWorkUnderGrant(
  tx: Tx,
  input: {
    readonly grantId: string
    readonly targetId: string
    readonly state: 'revoked' | 'expired'
    readonly actor: OperationActor
    readonly clock: Clock
  },
): Promise<{ readonly plansInvalidated: number; readonly operationsStopped: number }> {
  const plans = await tx.query(
    'registry.breakglass.plans_under_grant',
    `SELECT p.plan_id, p.plan_hash
       FROM operations.plans p JOIN operations.plan_bodies b USING (plan_id)
      WHERE p.state = 'active' AND p.target_id = $2 AND ${UNDER_GRANT}
      ORDER BY p.plan_id FOR UPDATE OF p SKIP LOCKED`,
    [input.grantId, input.targetId],
  )
  for (const row of plans.rows) {
    await endPlan(
      tx,
      { planId: row.text('plan_id') as PlanRecord['planId'], planHash: row.text('plan_hash') },
      'invalidated',
      input.actor,
      { clock: input.clock, reason: `break_glass_${input.state}` },
    )
  }
  const operations = await tx.query(
    'registry.breakglass.operations_under_grant',
    `SELECT o.operation_id, o.state
       FROM operations.operations o
       JOIN operations.plans p ON p.plan_id = o.plan_id
       JOIN operations.plan_bodies b ON b.plan_id = p.plan_id
      WHERE p.target_id = $2 AND ${UNDER_GRANT}
        AND (o.state = 'awaiting_approval'
             OR (o.state = 'queued' AND (o.lease_owner IS NULL OR o.lease_expires_at <= clock_timestamp())))
      ORDER BY o.operation_id FOR UPDATE OF o SKIP LOCKED`,
    [input.grantId, input.targetId],
  )
  for (const row of operations.rows) {
    const from = row.text('state') as 'awaiting_approval' | 'queued'
    await transitionOperation(
      tx,
      {
        operationId: row.text('operation_id') as OperationId,
        from,
        to: 'canceled',
        applyOutcome: 'not_started',
        verificationOutcome: 'not_applicable',
        actor: input.actor,
        errorCode: 'BREAK_GLASS_GRANT_ENDED',
        detail: { grantId: input.grantId, state: input.state },
      },
      { clock: input.clock },
    )
  }
  return { plansInvalidated: plans.rows.length, operationsStopped: operations.rows.length }
}

/** The plans made under a grant (any state), newest first, for its detail. */
export async function plansUnderGrant(
  q: Queryable,
  grantId: string,
  targetId: string,
): Promise<{ planId: string; kind: string; state: string; createdAt: string }[]> {
  const { rows } = await q.query(
    'registry.breakglass.plans_of_grant',
    `SELECT p.plan_id, p.kind, p.state, ${TS('p.created_at')} AS created_at
       FROM operations.plans p JOIN operations.plan_bodies b USING (plan_id)
      WHERE p.target_id = $2 AND ${UNDER_GRANT}
      ORDER BY p.plan_id DESC LIMIT 200`,
    [grantId, targetId],
  )
  return rows.map((r) => ({
    planId: r.text('plan_id'),
    kind: r.text('kind'),
    state: r.text('state'),
    createdAt: r.text('created_at'),
  }))
}

/** The uses of a grant with their operations' current outcome. */
export async function usesOfGrant(
  q: Queryable,
  grantId: string,
): Promise<
  {
    useNo: number
    planId: string
    operationId: string
    usedAt: string
    operation: {
      state: string
      applyOutcome: string
      verificationOutcome: string
      errorCode: string | null
    }
  }[]
> {
  const { rows } = await q.query(
    'registry.breakglass.uses_of_grant',
    `SELECT u.use_no, u.plan_id, u.operation_id, ${TS('u.used_at')} AS used_at,
            o.state, o.apply_outcome, o.verification_outcome,
            (SELECT e.detail ->> 'errorCode' FROM operations.operation_events e
              WHERE e.operation_id = o.operation_id AND e.detail ? 'errorCode'
              ORDER BY e.event_id DESC LIMIT 1) AS error_code
       FROM breakglass.uses u JOIN operations.operations o ON o.operation_id = u.operation_id
      WHERE u.grant_id = $1 ORDER BY u.use_no`,
    [grantId],
  )
  return rows.map((r) => ({
    useNo: r.int('use_no'),
    planId: r.text('plan_id'),
    operationId: r.text('operation_id'),
    usedAt: r.text('used_at'),
    operation: {
      state: r.text('state'),
      applyOutcome: r.text('apply_outcome'),
      verificationOutcome: r.text('verification_outcome'),
      errorCode: r.textOrNull('error_code'),
    },
  }))
}

/** The lifecycle events of a grant, oldest first. */
export async function eventsOfGrant(
  q: Queryable,
  grantId: string,
): Promise<{ kind: BreakGlassEventKind; at: string; detail: JsonObject }[]> {
  const { rows } = await q.query(
    'registry.breakglass.events_of_grant',
    `SELECT kind, ${TS('at')} AS at, detail FROM breakglass.events WHERE grant_id = $1
      ORDER BY event_id LIMIT 500`,
    [grantId],
  )
  return rows.map((r) => {
    const detail = r.json('detail')
    return {
      kind: r.text('kind') as BreakGlassEventKind,
      at: r.text('at'),
      detail: isJsonObject(detail as never) ? (detail as JsonObject) : {},
    }
  })
}

/** The other grants of the same activation. */
export async function siblingGrants(q: Queryable, grantId: string): Promise<string[]> {
  const { rows } = await q.query(
    'registry.breakglass.siblings',
    `SELECT o.grant_id FROM breakglass.grant_activation me
       JOIN breakglass.grant_activation o ON o.activation_id = me.activation_id
      WHERE me.grant_id = $1 AND o.grant_id <> $1 ORDER BY o.grant_id`,
    [grantId],
  )
  return rows.map((r) => r.text('grant_id'))
}

/**
 * Whether a person may use the grant on the target now, at the database's clock (REV-SEC R-05):
 * the person's own, on the target, not revoked, not expired, not used up. Planning and acceptance
 * use this; the application clock never decides a grant's end.
 */
export async function grantUsableNow(
  q: Queryable,
  grantId: string,
  identityId: string,
  targetId: string,
): Promise<boolean> {
  const { rows } = await q.query(
    'registry.breakglass.usable_now',
    `SELECT 1 FROM breakglass.grants g
      WHERE grant_id = $1 AND identity_id = $2 AND target_id = $3
        AND revoked_at IS NULL AND expires_at > clock_timestamp()
        AND (max_uses IS NULL OR uses < max_uses)
        AND ${WINDOW_OPEN('g')}
        AND ${HOLDER_ACTIVE('g')}`,
    [grantId, identityId, targetId],
  )
  return rows.length === 1
}

/** Whether a re-authentication time is at most `seconds` old at the database's clock. */
export async function proofFreshNow(
  q: Queryable,
  reauthAt: string | null,
  seconds: number,
): Promise<boolean> {
  if (reauthAt === null || !Number.isFinite(Date.parse(reauthAt))) return false
  const { rows } = await q.query(
    'registry.breakglass.proof_fresh',
    `SELECT $1::timestamptz <= clock_timestamp()
            AND clock_timestamp() - $1::timestamptz <= make_interval(secs => $2) AS fresh`,
    [reauthAt, seconds],
  )
  return rows[0]?.bool('fresh') === true
}
