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
} from './breakglass.ts'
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
    activatedBy: { identityId: record.activatedBy.identityId },
    riskTier: record.activation?.riskTier ?? null,
    notificationMode: record.activation?.notificationMode ?? null,
  }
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
  clock: Clock,
  kind: InProductKind,
  record: BreakGlassGrantRecord,
  recipients: readonly string[],
  external: JsonObject | undefined,
): Promise<number> {
  const told = await recordInProduct(tx, clock, { kind, recipients, subject: subjectOf(record) })
  if (external !== undefined) {
    await queueExternal(tx, clock, {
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

export async function runBreakGlassLifecycle(
  store: ControlStore,
  clock: Clock,
): Promise<LifecycleRun> {
  // 1. Expiry.
  const expired = await store.transaction('registry.breakglass.lifecycle.expire', async (tx) => {
    const due = await ids(
      tx,
      'registry.breakglass.lifecycle.expired_due',
      `SELECT g.grant_id AS id FROM breakglass.grants g
        WHERE g.expires_at <= clock_timestamp() AND g.revoked_at IS NULL
          AND NOT EXISTS (SELECT FROM breakglass.events e WHERE e.grant_id = g.grant_id AND e.kind = 'expired')
        ORDER BY g.grant_id LIMIT $1`,
      [BATCH],
    )
    for (const grantId of due) {
      if (!(await recordBreakGlassEvent(tx, grantId, 'expired'))) continue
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
        await recordBreakGlassEvent(tx, grantId, 'plans_invalidated', {
          count: stopped.plansInvalidated,
        })
      }
      if (stopped.operationsStopped > 0) {
        await recordBreakGlassEvent(tx, grantId, 'operations_stopped', {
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
  })

  // 2. Revocations the database recorded with an access change.
  const systemRevocations = await store.transaction(
    'registry.breakglass.lifecycle.system_revocations',
    async (tx) => {
      const due = await ids(
        tx,
        'registry.breakglass.lifecycle.revocations_due',
        `SELECT r.grant_id AS id FROM breakglass.revocations r
          WHERE NOT EXISTS (SELECT FROM breakglass.events e
                             WHERE e.grant_id = r.grant_id AND e.kind = 'revocation_audited')
          ORDER BY r.grant_id LIMIT $1`,
        [BATCH],
      )
      const owners = await ownersAndAdmins(tx, { admins: false })
      for (const grantId of due) {
        if (!(await recordBreakGlassEvent(tx, grantId, 'revocation_audited', { kind: 'system' }))) {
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
          await recordBreakGlassEvent(tx, grantId, 'plans_invalidated', {
            count: stopped.plansInvalidated,
          })
        }
        if (stopped.operationsStopped > 0) {
          await recordBreakGlassEvent(tx, grantId, 'operations_stopped', {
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
    },
  )

  // 3. Reviews due and overdue (grants of break-glass v2 only: they have an activation).
  const days = await reviewOverdueDays(store)
  const reviews = await store.transaction('registry.breakglass.lifecycle.reviews', async (tx) => {
    const reviewers = await ownersAndAdmins(tx, { admins: true })
    const ended = `(g.revoked_at IS NOT NULL OR g.expires_at <= clock_timestamp()
                    OR (g.max_uses IS NOT NULL AND g.uses >= g.max_uses))`
    const dueIds = await ids(
      tx,
      'registry.breakglass.lifecycle.review_due',
      `SELECT g.grant_id AS id FROM breakglass.grants g
         JOIN breakglass.grant_activation ga ON ga.grant_id = g.grant_id
        WHERE g.reviewed_at IS NULL AND ${ended}
          AND NOT EXISTS (SELECT FROM breakglass.events e WHERE e.grant_id = g.grant_id AND e.kind = 'review_due')
        ORDER BY g.grant_id LIMIT $1`,
      [BATCH],
    )
    let due = 0
    for (const grantId of dueIds) {
      if (!(await recordBreakGlassEvent(tx, grantId, 'review_due'))) continue
      const record = await readBreakGlassRecord(tx, grantId, days)
      if (record === undefined) continue
      await tell(tx, clock, 'breakglass.review_due', record, reviewers, undefined)
      due++
    }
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
    let overdue = 0
    for (const grantId of overdueIds) {
      const record = await readBreakGlassRecord(tx, grantId, days)
      if (record === undefined || record.reviewState !== 'overdue') continue
      if (!(await recordBreakGlassEvent(tx, grantId, 'review_overdue', { days }))) continue
      await audit(tx, clock, 'breakglass.review_overdue', record, { overdueAfterDays: days })
      await tell(tx, clock, 'breakglass.review_overdue', record, reviewers, {
        overdueAfterDays: days,
      })
      overdue++
    }
    return { due, overdue }
  })

  // 4. Escalation of activations nobody else acknowledged within 15 minutes.
  const escalated = await store.transaction(
    'registry.breakglass.lifecycle.escalate',
    async (tx) => {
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
      let count = 0
      for (const activationId of due) {
        const grants = await ids(
          tx,
          'registry.breakglass.lifecycle.activation_grants',
          'SELECT grant_id AS id FROM breakglass.grant_activation WHERE activation_id = $1 ORDER BY grant_id',
          [activationId],
        )
        let first = true
        for (const grantId of grants) {
          if (
            !(await recordBreakGlassEvent(tx, grantId, 'escalated', {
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
            await tell(tx, clock, 'breakglass.escalated', record, others, first ? {} : undefined)
          }
          first = false
        }
        count++
      }
      return count
    },
  )

  return {
    expired,
    systemRevocations,
    reviewsDue: reviews.due,
    reviewsOverdue: reviews.overdue,
    escalated,
  }
}

/** Announces abandoned deliveries to the owners and admins, audited (break-glass.md §8.8). */
export async function announceAbandoned(
  store: ControlStore,
  clock: Clock,
  deliveryIds: readonly string[],
): Promise<void> {
  if (deliveryIds.length === 0) return
  await store.transaction('registry.notify.abandoned', async (tx) => {
    const everyone = await ownersAndAdmins(tx, { admins: true })
    const { rows } = await tx.query(
      'registry.notify.abandoned_rows',
      `SELECT d.delivery_id, d.channel_id, d.event, d.grant_id, d.activation_id, d.attempts
         FROM notify.deliveries d WHERE d.delivery_id = ANY($1::text[]) ORDER BY d.delivery_id`,
      [[...deliveryIds]],
    )
    for (const row of rows) {
      await recordInProduct(tx, clock, {
        kind: 'notification.delivery_abandoned',
        recipients: everyone,
        subject: {
          grantId: row.textOrNull('grant_id'),
          activationId: row.textOrNull('activation_id'),
          targetId: null,
          targetPath: null,
          tier: null,
          rules: [],
          expiresAt: null,
          activatedBy: null,
          riskTier: null,
          notificationMode: null,
        },
      })
      await appendAuditEvent(
        tx,
        {
          action: 'notification.delivery_abandoned',
          phase: 'completed',
          actor: { kind: 'system', identityId: null, label: WORKER_ACTOR.label },
          changes: {
            deliveryId: row.text('delivery_id'),
            channelId: row.text('channel_id'),
            event: row.text('event'),
            grantId: row.textOrNull('grant_id'),
            attempts: row.int('attempts'),
          },
          result: { status: 'failed', errorCode: 'DELIVERY_ABANDONED' },
        },
        { clock },
      )
    }
  })
}
