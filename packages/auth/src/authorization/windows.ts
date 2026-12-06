import { appendAuditEvent } from '@exponetdb/audit'
import type { AuthorizationWindowView } from '@exponetdb/contracts'
import { ControlStoreError, type Queryable, type Row, type Tx } from '@exponetdb/control-store'
import { type Clock, isId, newId } from '@exponetdb/kernel'
import type { PlanRecord } from '@exponetdb/operations'
import { humanActor, webClient } from '../audit.ts'
import { AuthError } from '../errors.ts'
import type { SessionContext } from '../sessions.ts'
import type { WindowProof } from './engine.ts'

/**
 * Authorization windows (maturation D-8): with one fresh proof a person
 * authorizes the apply of an explicit set of their own plans, each named by
 * id and hash, for at most 15 minutes and 25 plans, up to a maximum class
 * (never critical) and for the plans' tiers. The Control Store guards decide
 * on the database clock (bundle `authorization-windows`); this module
 * creates, matches, counts, lists and revokes them. A request that does not
 * match a window in every respect asks for a proof as before.
 */

const CLASS_RANK: Readonly<Record<string, number>> = { low: 1, standard: 2, high: 3 }

const TS = (column: string, alias = column) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${alias}`

export type WindowClient =
  | { readonly kind: 'web'; readonly sessionId: string; readonly reauthEventId: string }
  | { readonly kind: 'cli'; readonly grantId: string; readonly stepUpId: string }

/** Who uses a window: the Web App session, or the person's own CLI grant. */
export type WindowUser =
  | { readonly kind: 'web'; readonly identityId: string; readonly sessionId: string }
  | { readonly kind: 'cli'; readonly identityId: string; readonly grantId: string }

function planTier(plan: PlanRecord): 'prod' | 'nonprod' | 'unknown' {
  const subject = plan.body['subject']
  const tier =
    typeof subject === 'object' && subject !== null && !Array.isArray(subject)
      ? (subject as Record<string, unknown>)['tier']
      : undefined
  return tier === 'prod' || tier === 'nonprod' ? tier : 'unknown'
}

function guardError(error: unknown): unknown {
  return error instanceof ControlStoreError && error.sqlstate === 'EXR01'
    ? new AuthError('REAUTH_REQUIRED')
    : error
}

const WINDOW_COLUMNS = `w.window_id, w.client_kind, w.max_class, w.tiers, w.digest, w.max_uses, w.uses,
  ${TS('w.created_at', 'created_at')}, ${TS('w.expires_at', 'expires_at')}, ${TS('w.revoked_at', 'revoked_at')},
  (w.revoked_at IS NULL AND w.expires_at > clock_timestamp() AND w.uses < w.max_uses) AS live`

async function viewOf(q: Queryable, row: Row): Promise<AuthorizationWindowView> {
  const id = row.text('window_id')
  const { rows } = await q.query(
    'auth.windows.plans',
    `SELECT plan_id, plan_hash, ${TS('used_at')} FROM approvals.authorization_window_plans
      WHERE window_id = $1 ORDER BY plan_id`,
    [id],
  )
  const client = row.text('client_kind')
  const cls = row.text('max_class')
  if (
    !isId('awn', id) ||
    (client !== 'web' && client !== 'cli') ||
    (cls !== 'low' && cls !== 'standard' && cls !== 'high')
  ) {
    throw new AuthError('INTERNAL')
  }
  return {
    id,
    client,
    maxClass: cls,
    tiers: row
      .textArray('tiers')
      .filter(
        (t): t is 'prod' | 'nonprod' | 'unknown' =>
          t === 'prod' || t === 'nonprod' || t === 'unknown',
      ),
    actions: ['plan.apply'],
    digest: row.text('digest'),
    createdAt: row.text('created_at'),
    expiresAt: row.text('expires_at'),
    revokedAt: row.textOrNull('revoked_at'),
    maxUses: row.int('max_uses'),
    uses: row.int('uses'),
    state:
      row.textOrNull('revoked_at') !== null ? 'revoked' : row.bool('live') ? 'active' : 'ended',
    plans: rows.map((r) => ({
      planId: r.text('plan_id') as AuthorizationWindowView['plans'][number]['planId'],
      planHash: r.text('plan_hash'),
      usedAt: r.textOrNull('used_at'),
    })),
  }
}

export interface CreateWindowInput {
  readonly identityId: string
  readonly client: WindowClient
  readonly plans: readonly PlanRecord[]
  readonly digest: string
  readonly minutes: number
  readonly policyVersion: string
}

/**
 * Creates a window over the given plans (the caller checked that each is the
 * person's own active plan through this client, not critical, and that the
 * digest names exactly this set). The maximum class and the tiers are the
 * set's own: a window never covers more than what it lists.
 */
export async function createWindow(
  tx: Tx,
  deps: { readonly clock: Clock },
  input: CreateWindowInput,
  audit: {
    readonly session: SessionContext | null
    readonly label: string
    /** A CLI window: the person's client and grant, and when the step-up's proof was given (REV-APR P3-4). */
    readonly cli?: {
      readonly clientId: string
      readonly grantId: string
      readonly reauthAt: string
    }
  },
): Promise<AuthorizationWindowView> {
  if (
    input.plans.length === 0 ||
    input.plans.length > 25 ||
    input.minutes < 1 ||
    input.minutes > 15
  ) {
    throw new AuthError('INTERNAL')
  }
  let rank = 0
  for (const plan of input.plans) {
    const r = CLASS_RANK[plan.actionClass]
    if (r === undefined) throw new AuthError('INTERNAL')
    rank = Math.max(rank, r)
  }
  const maxClass = Object.keys(CLASS_RANK).find((k) => CLASS_RANK[k] === rank) ?? 'high'
  const tiers = [...new Set(input.plans.map(planTier))].sort()
  const windowId = newId('awn', deps.clock.nowMs())
  const web = input.client.kind === 'web' ? input.client : undefined
  const cli = input.client.kind === 'cli' ? input.client : undefined
  try {
    await tx.query(
      'auth.windows.insert',
      `INSERT INTO approvals.authorization_windows
         (window_id, identity_id, client_kind, session_id, reauth_event_id, grant_id, step_up_id, max_class,
          tiers, actions, digest, policy_version, created_at, expires_at, max_uses)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], ARRAY['plan.apply'], $10, $11,
               clock_timestamp(), clock_timestamp() + make_interval(mins => $12::int), $13)`,
      [
        windowId,
        input.identityId,
        input.client.kind,
        web?.sessionId ?? null,
        web?.reauthEventId ?? null,
        cli?.grantId ?? null,
        cli?.stepUpId ?? null,
        maxClass,
        tiers,
        input.digest,
        input.policyVersion,
        input.minutes,
        input.plans.length,
      ],
    )
    for (const plan of input.plans) {
      await tx.query(
        'auth.windows.insert_plan',
        `INSERT INTO approvals.authorization_window_plans (window_id, plan_id, plan_hash) VALUES ($1, $2, $3)`,
        [windowId, plan.planId, plan.planHash],
      )
    }
  } catch (error) {
    throw guardError(error)
  }
  await appendAuditEvent(
    tx,
    {
      action: 'authorization_window.create',
      phase: 'completed',
      actor:
        audit.session === null
          ? {
              kind: 'human',
              identityId: input.identityId as never,
              label: audit.label as never,
              reauthAt: audit.cli?.reauthAt ?? null,
            }
          : humanActor(audit.session, audit.session.reauthAt),
      client:
        audit.session === null
          ? {
              clientId: (audit.cli?.clientId ?? null) as never,
              kind: 'cli',
              ...(audit.cli === undefined ? {} : { grantId: audit.cli.grantId as never }),
            }
          : webClient(audit.session.sessionId),
      refs: {},
      changes: {
        windowId,
        digest: input.digest,
        plans: input.plans.map((p) => p.planId),
        minutes: input.minutes,
        maxClass,
        tiers,
        client: input.client.kind,
        ...(cli === undefined ? {} : { stepUpId: cli.stepUpId }),
      },
      result: { status: 'succeeded' },
    },
    { clock: deps.clock },
  )
  const created = await readWindow(tx, input.identityId, windowId)
  if (created === undefined) throw new AuthError('INTERNAL')
  return created
}

export async function readWindow(
  q: Queryable,
  identityId: string,
  windowId: string,
): Promise<AuthorizationWindowView | undefined> {
  if (!isId('awn', windowId)) return undefined
  const { rows } = await q.query(
    'auth.windows.get',
    `SELECT ${WINDOW_COLUMNS} FROM approvals.authorization_windows w
      WHERE w.window_id = $1 AND w.identity_id = $2`,
    [windowId, identityId],
  )
  const row = rows[0]
  return row === undefined ? undefined : viewOf(q, row)
}

/** The person's windows, newest first: the live ones and those that ended in the last day. */
export async function listWindows(
  q: Queryable,
  identityId: string,
): Promise<AuthorizationWindowView[]> {
  const { rows } = await q.query(
    'auth.windows.list',
    `SELECT ${WINDOW_COLUMNS} FROM approvals.authorization_windows w
      WHERE w.identity_id = $1 AND w.expires_at > clock_timestamp() - interval '1 day'
      ORDER BY w.created_at DESC LIMIT 50`,
    [identityId],
  )
  const out: AuthorizationWindowView[] = []
  for (const row of rows) out.push(await viewOf(q, row))
  return out
}

/**
 * The live window of this user that lists this plan at its current hash,
 * unused, whose class and tiers cover the plan, locked for the use (database
 * clock); undefined when none matches. Another identity, another session or
 * grant, a changed hash, a higher class or another tier never matches.
 */
export async function matchingWindow(
  tx: Tx,
  user: WindowUser,
  plan: PlanRecord,
): Promise<WindowProof | undefined> {
  const rank = CLASS_RANK[plan.actionClass]
  if (rank === undefined) return undefined
  const { rows } = await tx.query(
    'auth.windows.match',
    `SELECT w.window_id, w.max_class FROM approvals.authorization_windows w
       JOIN approvals.authorization_window_plans wp ON wp.window_id = w.window_id
      WHERE wp.plan_id = $1 AND wp.plan_hash = $2 AND wp.used_at IS NULL
        AND w.identity_id = $3 AND w.client_kind = $4
        AND (($4 = 'web' AND w.session_id = $5) OR ($4 = 'cli' AND w.grant_id = $5))
        AND w.revoked_at IS NULL AND w.expires_at > clock_timestamp() AND w.uses < w.max_uses
        AND $6 = ANY (w.tiers)
      ORDER BY w.created_at DESC
      FOR UPDATE OF w`,
    [
      plan.planId,
      plan.planHash,
      user.identityId,
      user.kind,
      user.kind === 'web' ? user.sessionId : user.grantId,
      planTier(plan),
    ],
  )
  const row = rows.find((r) => (CLASS_RANK[r.text('max_class')] ?? 0) >= rank)
  return row === undefined ? undefined : { windowId: row.text('window_id'), planId: plan.planId }
}

/** Counts the use of a matched window for its plan, in the apply's transaction, and audits it. */
export async function useWindow(
  tx: Tx,
  deps: { readonly clock: Clock },
  proof: WindowProof,
  refs: { readonly planHash: string; readonly operationId: string },
  actor: {
    readonly identityId: string
    readonly label: string
    readonly client: 'web' | 'cli'
    readonly sessionId: string | null
    /** The CLI's client and grant (REV-APR P3-4). */
    readonly clientId?: string | null
    readonly grantId?: string | null
  },
): Promise<void> {
  try {
    const marked = await tx.query(
      'auth.windows.use_plan',
      `UPDATE approvals.authorization_window_plans SET used_at = clock_timestamp()
        WHERE window_id = $1 AND plan_id = $2 AND used_at IS NULL`,
      [proof.windowId, proof.planId],
    )
    const counted = await tx.query(
      'auth.windows.use',
      `UPDATE approvals.authorization_windows SET uses = uses + 1 WHERE window_id = $1`,
      [proof.windowId],
    )
    if (marked.rowCount !== 1 || counted.rowCount !== 1) throw new AuthError('REAUTH_REQUIRED')
  } catch (error) {
    throw guardError(error)
  }
  await appendAuditEvent(
    tx,
    {
      action: 'authorization_window.used',
      phase: 'completed',
      actor: {
        kind: 'human',
        identityId: actor.identityId as never,
        label: actor.label as never,
        reauthAt: null,
      },
      client:
        actor.sessionId === null
          ? {
              clientId: (actor.clientId ?? null) as never,
              kind: actor.client,
              ...(actor.grantId === undefined || actor.grantId === null
                ? {}
                : { grantId: actor.grantId as never }),
            }
          : webClient(actor.sessionId as never),
      refs: {
        planId: proof.planId as never,
        planHash: refs.planHash,
        operationId: refs.operationId as never,
      },
      changes: { windowId: proof.windowId },
      result: { status: 'succeeded' },
    },
    { clock: deps.clock },
  )
}

/** Revokes an own window at once; a revoked or ended window answers as it is. */
export async function revokeWindow(
  tx: Tx,
  deps: { readonly clock: Clock },
  identityId: string,
  windowId: string,
  audit: {
    readonly session: SessionContext | null
    readonly label: string
    readonly client: 'web' | 'cli'
  },
): Promise<AuthorizationWindowView> {
  const existing = await readWindow(tx, identityId, windowId)
  if (existing === undefined) throw new AuthError('NOT_FOUND')
  if (existing.revokedAt === null) {
    try {
      await tx.query(
        'auth.windows.revoke',
        `UPDATE approvals.authorization_windows SET revoked_at = clock_timestamp(), revoked_by = $2
          WHERE window_id = $1 AND revoked_at IS NULL`,
        [windowId, identityId],
      )
    } catch (error) {
      throw guardError(error)
    }
    await appendAuditEvent(
      tx,
      {
        action: 'authorization_window.revoke',
        phase: 'completed',
        actor:
          audit.session === null
            ? {
                kind: 'human',
                identityId: identityId as never,
                label: audit.label as never,
                reauthAt: null,
              }
            : humanActor(audit.session, audit.session.reauthAt),
        client:
          audit.session === null
            ? { clientId: null, kind: audit.client }
            : webClient(audit.session.sessionId),
        refs: {},
        changes: { windowId },
        result: { status: 'succeeded' },
      },
      { clock: deps.clock },
    )
  }
  const after = await readWindow(tx, identityId, windowId)
  if (after === undefined) throw new AuthError('INTERNAL')
  return after
}

/**
 * Read-only: the live window of this user that would cover the apply of this plan now (REV-APR
 * P3-2), for the plan read's requirements; the apply itself matches and locks again.
 */
export async function windowCovering(
  q: Queryable,
  user: WindowUser,
  plan: PlanRecord,
): Promise<{ readonly windowId: string; readonly expiresAt: string } | undefined> {
  const rank = CLASS_RANK[plan.actionClass]
  if (rank === undefined) return undefined
  const { rows } = await q.query(
    'auth.windows.covering',
    `SELECT w.window_id, w.max_class, ${TS('w.expires_at', 'expires_at')}
       FROM approvals.authorization_windows w
       JOIN approvals.authorization_window_plans wp ON wp.window_id = w.window_id
      WHERE wp.plan_id = $1 AND wp.plan_hash = $2 AND wp.used_at IS NULL
        AND w.identity_id = $3 AND w.client_kind = $4
        AND (($4 = 'web' AND w.session_id = $5) OR ($4 = 'cli' AND w.grant_id = $5))
        AND w.revoked_at IS NULL AND w.expires_at > clock_timestamp() AND w.uses < w.max_uses
        AND $6 = ANY (w.tiers)
      ORDER BY w.created_at DESC`,
    [
      plan.planId,
      plan.planHash,
      user.identityId,
      user.kind,
      user.kind === 'web' ? user.sessionId : user.grantId,
      planTier(plan),
    ],
  )
  const row = rows.find((r) => (CLASS_RANK[r.text('max_class')] ?? 0) >= rank)
  return row === undefined
    ? undefined
    : { windowId: row.text('window_id'), expiresAt: row.text('expires_at') }
}
