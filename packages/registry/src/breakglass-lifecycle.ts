import { appendAuditEvent } from '@exponetdb/audit'
import type { ControlStore, Queryable, Tx } from '@exponetdb/control-store'
import type { Clock, JsonObject } from '@exponetdb/kernel'
import { readPolicySettings, WORKER_ACTOR } from '@exponetdb/operations'
import {
  type BreakGlassGrantRecord,
  REVIEW_OVERDUE_DAYS,
  readBreakGlassRecord,
  recordBreakGlassEvent,
  stopWorkUnderGrant,
  WORK_OPEN,
} from './breakglass.ts'
import { holdRows, type RowHold } from './holds.ts'
import {
  ESCALATION_MINUTES,
  type InProductKind,
  type NotificationSubject,
  ownersAndAdmins,
  queueExternal,
  recordInProduct,
} from './notify.ts'

/**
 * The worker's break-glass lifecycle (maturation BG, 2026-12; break-glass.md
 * §8.5, §8.8), every minute, bounded per run and idempotent (once-only events
 * are unique per grant, so a repeated run after a lost lease changes nothing):
 *
 * 1. an expired grant gets its `expired` event and audit event once, and the
 *    work under it that has not started is stopped;
 * 2. a revocation the database recorded on its own (identity disabled or
 *    erased, last owner binding removed, other sessions ended) is audited,
 *    announced and the work under the grant stopped;
 * 3. an ended v2 grant is `review_due` (the owners and admins are told), and
 *    `review_overdue` after the parameter of `breakglass.review-backlog`
 *    (default 7 days; audited and announced);
 * 4. an activation that no recipient other than its activator acknowledged
 *    within 15 minutes is escalated to every owner and admin.
 */
export interface LifecycleRun {
  readonly expired: number
  readonly systemRevocations: number
  readonly reviewsDue: number
  readonly reviewsOverdue: number
  readonly escalated: number
}

const BATCH = 100

/** The effective `overdueAfterDays` of `breakglass.review-backlog` at the installation. */
export async function reviewOverdueDays(q: Queryable): Promise<number> {
  const settings = await readPolicySettings(q, {})
  const row = settings.find((s) => s.ruleId === 'breakglass.review-backlog')
  const days = row?.params['overdueAfterDays']
  return typeof days === 'number' && Number.isSafeInteger(days) && days >= 1 && days <= 90
    ? days
    : REVIEW_OVERDUE_DAYS
}

function subjectOf(record: BreakGlassGrantRecord): NotificationSubject {
  return {
    grantId: record.grantId,
    activationId: record.activation?.activationId ?? null,
    targetId: record.target.targetId,
    targetPath: record.target.path,
    tier: record.target.tier,
    rules: [...record.rules],
    expiresAt: record.expiresAt,
    opensAt: opensAtOf(record),
    activatedBy: { identityId: record.activatedBy.identityId },
    riskTier: record.activation?.riskTier ?? null,
    notificationMode: record.activation?.notificationMode ?? null,
  }
}

/** When a grant will open or opened by its window; null without one, once released or revoked. */
export function opensAtOf(record: {
  readonly state: BreakGlassGrantRecord['state']
  readonly objectionWindow?:
    | { readonly opensAt: string; readonly release?: object | null | undefined }
    | null
    | undefined
}): string | null {
  const window = record.objectionWindow
  if (window === null || window === undefined || record.state === 'revoked') return null
  return (window.release ?? null) === null ? window.opensAt : null
}

function payloadOf(record: BreakGlassGrantRecord, extra: JsonObject = {}): JsonObject {
  return {
    schema: 'exponetdb.notification/v1',
    installationUrl: null,
    activationId: record.activation?.activationId ?? null,
    grants: [
      {
        grantId: record.grantId,
        targetId: record.target.targetId,
        targetPath: record.target.path,
        tier: record.target.tier,
        expiresAt: record.expiresAt,
        opensAt: opensAtOf(record),
      },
    ],
    rules: [...record.rules],
    riskTier: record.activation?.riskTier ?? null,
    notificationMode: record.activation?.notificationMode ?? null,
    activatedBy: null,
    incidentRef: record.activation?.incidentRef ?? null,
    ...extra,
  }
}

async function audit(
  tx: Tx,
  clock: Clock,
  action: string,
  record: BreakGlassGrantRecord,
  changes: JsonObject,
): Promise<void> {
  await appendAuditEvent(
    tx,
    {
      action,
      phase: 'completed',
      actor: { kind: 'system', identityId: null, label: WORKER_ACTOR.label },
      subject: {
        targetId: record.target.targetId,
        targetPath: record.target.path,
        tier: record.target.tier,
      } as never,
      changes: { grantId: record.grantId, activatedBy: record.activatedBy.identityId, ...changes },
      result: { status: 'succeeded' },
    },
    { clock },
  )
}

async function tell(
  tx: Tx,
  hold: RowHold,
  clock: Clock,
  kind: InProductKind,
  record: BreakGlassGrantRecord,
  recipients: readonly string[],
  external: JsonObject | undefined,
): Promise<number> {
  const told = await recordInProduct(tx, hold, clock, {
    kind,
    recipients,
    subject: subjectOf(record),
  })
  if (external !== undefined) {
    await queueExternal(tx, hold, clock, {
      event: kind,
      grantId: record.grantId,
      activationId: record.activation?.activationId ?? null,
      payload: payloadOf(record, external),
    })
  }
  return told
}

async function ids(tx: Tx, name: string, sql: string, params: unknown[]): Promise<string[]> {
  const { rows } = await tx.query(name, sql, params)
  return rows.map((r) => r.text('id'))
}

/** The holders of grants, for a step that tells them (their identity rows are held first). */
async function holdersOf(tx: Tx, grantIds: readonly string[]): Promise<string[]> {
  if (grantIds.length === 0) return []
  return ids(
    tx,
    'registry.breakglass.lifecycle.holders',
    'SELECT DISTINCT identity_id AS id FROM breakglass.grants WHERE grant_id = ANY ($1::text[]) ORDER BY 1',
    [[...grantIds]],
  )
}

export async function runBreakGlassLifecycle(
  store: ControlStore,
  clock: Clock,
): Promise<LifecycleRun> {
  // Each step is its own failure domain (REV-BG F-10): one that throws does not stop the others;
  // the first failure is raised after all ran, so the task reports it.
  const failures: unknown[] = []
  const guarded = async <T>(fallback: T, step: () => Promise<T>): Promise<T> => {
    try {
      return await step()
    } catch (error) {
      failures.push(error)
      return fallback
    }
  }
  // 1. Expiry.
  const expired = await guarded(0, () =>
    store.transaction('registry.breakglass.lifecycle.expire', async (tx) => {
      const due = await ids(
        tx,
        'registry.breakglass.lifecycle.expired_due',
        `SELECT g.grant_id AS id FROM breakglass.grants g
        WHERE g.expires_at <= clock_timestamp() AND g.revoked_at IS NULL
          AND NOT EXISTS (SELECT FROM breakglass.events e WHERE e.grant_id = g.grant_id AND e.kind = 'expired')
        ORDER BY g.grant_id LIMIT $1`,
        [BATCH],
      )
      // Every grant row first, before any plan, operation or audit lock (REV-BG R8-1).
      const hold = await holdRows(tx, { grants: due })
      for (const grantId of due) {
        if (!(await recordBreakGlassEvent(tx, hold, grantId, 'expired'))) continue
        const record = await readBreakGlassRecord(tx, grantId)
        if (record === undefined) continue
        const stopped = await stopWorkUnderGrant(tx, {
          grantId,
          targetId: record.target.targetId,
          state: 'expired',
          actor: WORKER_ACTOR,
          clock,
        })
        if (stopped.plansInvalidated > 0) {
          await recordBreakGlassEvent(tx, hold, grantId, 'plans_invalidated', {
            count: stopped.plansInvalidated,
          })
        }
        if (stopped.operationsStopped > 0) {
          await recordBreakGlassEvent(tx, hold, grantId, 'operations_stopped', {
            count: stopped.operationsStopped,
          })
        }
        await audit(tx, clock, 'breakglass.expired', record, {
          uses: record.uses,
          plansInvalidated: stopped.plansInvalidated,
          operationsStopped: stopped.operationsStopped,
        })
      }
      return due.length
    }),
  )

  // 2. Revocations the database recorded with an access change.
  const systemRevocations = await guarded(0, () =>
    store.transaction('registry.breakglass.lifecycle.system_revocations', async (tx) => {
      const due = await ids(
        tx,
        'registry.breakglass.lifecycle.revocations_due',
        `SELECT r.grant_id AS id FROM breakglass.revocations r
          WHERE NOT EXISTS (SELECT FROM breakglass.events e
                             WHERE e.grant_id = r.grant_id AND e.kind = 'revocation_audited')
          ORDER BY r.grant_id LIMIT $1`,
        [BATCH],
      )
      const owners = await ownersAndAdmins(tx, { admins: true })
      // The people it tells, then the grant rows, before any other lock (REV-BG R8-1, R9-1).
      const hold = await holdRows(tx, {
        identities: [...owners, ...(await holdersOf(tx, due))],
        grants: due,
      })
      for (const grantId of due) {
        if (
          !(await recordBreakGlassEvent(tx, hold, grantId, 'revocation_audited', {
            kind: 'system',
          }))
        ) {
          continue
        }
        const record = await readBreakGlassRecord(tx, grantId)
        if (record === undefined || record.revocation === null) continue
        const stopped = await stopWorkUnderGrant(tx, {
          grantId,
          targetId: record.target.targetId,
          state: 'revoked',
          actor: WORKER_ACTOR,
          clock,
        })
        if (stopped.plansInvalidated > 0) {
          await recordBreakGlassEvent(tx, hold, grantId, 'plans_invalidated', {
            count: stopped.plansInvalidated,
          })
        }
        if (stopped.operationsStopped > 0) {
          await recordBreakGlassEvent(tx, hold, grantId, 'operations_stopped', {
            count: stopped.operationsStopped,
          })
        }
        await audit(tx, clock, 'breakglass.revoked', record, {
          kind: record.revocation.kind,
          cause: record.revocation.cause,
          plansInvalidated: stopped.plansInvalidated,
          operationsStopped: stopped.operationsStopped,
        })
        await tell(
          tx,
          hold,
          clock,
          'breakglass.revoked',
          record,
          [record.activatedBy.identityId, ...owners],
          {
            revocation: { kind: record.revocation.kind, cause: record.revocation.cause },
          },
        )
      }
      return due.length
    }),
  )

  // 3. Reviews due and overdue (grants of break-glass v2 only: they have an activation).
  const days = await guarded(REVIEW_OVERDUE_DAYS, () => reviewOverdueDays(store))
  const reviews = await guarded({ due: 0, overdue: 0 }, () =>
    store.transaction('registry.breakglass.lifecycle.reviews', async (tx) => {
      const reviewers = await ownersAndAdmins(tx, { admins: true })
      const ended = `(g.revoked_at IS NOT NULL OR g.expires_at <= clock_timestamp()
                    OR (g.max_uses IS NOT NULL AND g.uses >= g.max_uses))`
      const dueIds = await ids(
        tx,
        'registry.breakglass.lifecycle.review_due',
        `SELECT g.grant_id AS id FROM breakglass.grants g
         JOIN breakglass.grant_activation ga ON ga.grant_id = g.grant_id
        WHERE g.reviewed_at IS NULL AND ${ended} AND NOT ${WORK_OPEN('g')}
          AND NOT EXISTS (SELECT FROM breakglass.events e WHERE e.grant_id = g.grant_id AND e.kind = 'review_due')
        ORDER BY g.grant_id LIMIT $1`,
        [BATCH],
      )
      const overdueIds = await ids(
        tx,
        'registry.breakglass.lifecycle.review_overdue',
        `SELECT g.grant_id AS id FROM breakglass.grants g
         JOIN breakglass.grant_activation ga ON ga.grant_id = g.grant_id
        WHERE g.reviewed_at IS NULL AND ${ended}
          AND NOT EXISTS (SELECT FROM breakglass.events e WHERE e.grant_id = g.grant_id AND e.kind = 'review_overdue')
        ORDER BY g.grant_id LIMIT $1`,
        [BATCH],
      )
      const hold = await holdRows(tx, { identities: reviewers, grants: [...dueIds, ...overdueIds] })
      let due = 0
      for (const grantId of dueIds) {
        if (!(await recordBreakGlassEvent(tx, hold, grantId, 'review_due'))) continue
        const record = await readBreakGlassRecord(tx, grantId, days)
        if (record === undefined) continue
        await tell(tx, hold, clock, 'breakglass.review_due', record, reviewers, undefined)
        due++
      }
      let overdue = 0
      for (const grantId of overdueIds) {
        const record = await readBreakGlassRecord(tx, grantId, days)
        if (record === undefined || record.reviewState !== 'overdue') continue
        if (!(await recordBreakGlassEvent(tx, hold, grantId, 'review_overdue', { days }))) continue
        await audit(tx, clock, 'breakglass.review_overdue', record, { overdueAfterDays: days })
        await tell(tx, hold, clock, 'breakglass.review_overdue', record, reviewers, {
          overdueAfterDays: days,
        })
        overdue++
      }
      return { due, overdue }
    }),
  )

  // 4. Escalation of activations nobody else acknowledged within 15 minutes.
  const escalated = await guarded(0, () =>
    store.transaction('registry.breakglass.lifecycle.escalate', async (tx) => {
      const due = await ids(
        tx,
        'registry.breakglass.lifecycle.escalation_due',
        `SELECT a.activation_id AS id FROM breakglass.activations a
        WHERE a.created_at <= clock_timestamp() - make_interval(mins => $1)
          AND NOT EXISTS (SELECT FROM breakglass.grant_activation ga
                            JOIN breakglass.events e ON e.grant_id = ga.grant_id AND e.kind = 'escalated'
                           WHERE ga.activation_id = a.activation_id)
          AND NOT EXISTS (SELECT FROM notify.notifications n
                            JOIN notify.acknowledgements k ON k.notification_id = n.notification_id
                           WHERE n.activation_id = a.activation_id AND n.kind = 'breakglass.activated'
                             AND k.identity_id <> a.identity_id)
        ORDER BY a.activation_id LIMIT $2`,
        [ESCALATION_MINUTES, BATCH],
      )
      const everyone = await ownersAndAdmins(tx, { admins: true })
      const grantsOf = new Map<string, string[]>()
      for (const activationId of due) {
        grantsOf.set(
          activationId,
          await ids(
            tx,
            'registry.breakglass.lifecycle.activation_grants',
            'SELECT grant_id AS id FROM breakglass.grant_activation WHERE activation_id = $1 ORDER BY grant_id',
            [activationId],
          ),
        )
      }
      const hold = await holdRows(tx, {
        identities: everyone,
        grants: [...grantsOf.values()].flat(),
      })
      let count = 0
      for (const activationId of due) {
        const grants = grantsOf.get(activationId) ?? []
        let first = true
        for (const grantId of grants) {
          if (
            !(await recordBreakGlassEvent(tx, hold, grantId, 'escalated', {
              recipients: everyone.length,
            }))
          ) {
            continue
          }
          const record = await readBreakGlassRecord(tx, grantId)
          if (record === undefined) continue
          const others = everyone.filter((i) => i !== record.activatedBy.identityId)
          await audit(tx, clock, 'breakglass.escalated', record, {
            activationId,
            recipients: others.length,
          })
          if (others.length > 0) {
            await tell(
              tx,
              hold,
              clock,
              'breakglass.escalated',
              record,
              others,
              first ? {} : undefined,
            )
          }
          first = false
        }
        count++
      }
      return count
    }),
  )

  // 5. A plan under an ended grant that an earlier pass skipped (a row locked by a racing
  // acceptance) is invalidated now (REV-BG F-9); grants ended in the last day, bounded.
  await guarded(0, () =>
    store.transaction('registry.breakglass.lifecycle.sweep_plans', async (tx) => {
      const { rows } = await tx.query(
        'registry.breakglass.lifecycle.ended_recently',
        `SELECT g.grant_id, g.target_id,
                CASE WHEN g.revoked_at IS NOT NULL THEN 'revoked' ELSE 'expired' END AS state
           FROM breakglass.grants g
          WHERE (g.revoked_at IS NOT NULL OR g.expires_at <= clock_timestamp())
            AND g.expires_at > clock_timestamp() - interval '1 day'
          ORDER BY g.grant_id LIMIT 100`,
      )
      const hold = await holdRows(tx, { grants: rows.map((row) => row.text('grant_id')) })
      let swept = 0
      for (const row of rows) {
        const state = row.text('state') as 'revoked' | 'expired'
        const stopped = await stopWorkUnderGrant(tx, {
          grantId: row.text('grant_id'),
          targetId: row.text('target_id'),
          state,
          actor: WORKER_ACTOR,
          clock,
        })
        if (stopped.plansInvalidated > 0) {
          await recordBreakGlassEvent(tx, hold, row.text('grant_id'), 'plans_invalidated', {
            count: stopped.plansInvalidated,
          })
        }
        if (stopped.operationsStopped > 0) {
          await recordBreakGlassEvent(tx, hold, row.text('grant_id'), 'operations_stopped', {
            count: stopped.operationsStopped,
          })
        }
        swept += stopped.plansInvalidated + stopped.operationsStopped
      }
      return swept
    }),
  )
  if (failures.length > 0) throw failures[0]
  return {
    expired,
    systemRevocations,
    reviewsDue: reviews.due,
    reviewsOverdue: reviews.overdue,
    escalated,
  }
}

/**
 * Kept for callers of the earlier two-step path: abandonment and its announcement are now one
 * transaction in `attemptDueDeliveries` (REV-BG F-4), so there is nothing left to announce.
 */
export async function announceAbandoned(
  _store: ControlStore,
  _clock: Clock,
  _deliveryIds: readonly string[],
): Promise<void> {}
