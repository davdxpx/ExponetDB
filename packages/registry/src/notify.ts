import { createHmac } from 'node:crypto'
import { appendAuditEvent } from '@exponetdb/audit'
import {
  type InstallationAlert,
  InstallationAlertSchema,
  MailSettingsSchema,
  type QuietHours,
} from '@exponetdb/contracts'
import type { ControlStore, Queryable, Tx } from '@exponetdb/control-store'
import {
  type Clock,
  type IdentityId,
  isJsonObject,
  type JsonObject,
  newId,
} from '@exponetdb/kernel'
import { WORKER_ACTOR } from '@exponetdb/operations'
import { type Keyring, readSecret } from '@exponetdb/secrets'
import {
  type ChannelKind,
  channelWork,
  healthBefore,
  LOGIN_REFUSED,
  loginPauseSeconds,
  mayBeTheMessage,
  pausedChannels,
  recordAttempt,
  recordTested,
  untoldChannels,
} from './channel-health.ts'
import { holdRows, type RowHold } from './holds.ts'
import { MailRefused, type MailSender, type MailServer } from './mail.ts'
import { mailWords } from './mail-words.ts'
import { quietHoursOf } from './quiet-hours.ts'
import { webhookStatusClass } from './webhook-fetch.ts'

/**
 * The notification outbox (maturation BG, 2026-12; break-glass.md §8.2,
 * decision D-1). "Never silent" means: the event, its audit event and an
 * in-product notification for every recipient are written in one
 * transaction; external deliveries (webhook, e-mail) are
 * queued in the same transaction and attempted by the worker only, retried
 * with backoff until sent, and abandoned after 72 hours with an in-product
 * notification to the owners and admins. Nothing waits for a delivery. A
 * payload never carries a reason, a note or a secret; what a channel needs
 * to send is one sealed secret (consumer `worker`). A heartbeat channel gets
 * no deliveries: it is called while the alarm path works (heartbeat.ts).
 */

export type InProductKind =
  | 'breakglass.activated'
  | 'breakglass.escalated'
  | 'breakglass.revoked'
  | 'breakglass.review_due'
  | 'breakglass.review_overdue'
  | 'notification.delivery_abandoned'
  | 'installation.alert'
  | 'installation.alert_resolved'

/** Seconds before the n-th retry (after attempt n); hourly after the list (break-glass.md §8.8). */
export const DELIVERY_BACKOFF_SECONDS = [60, 120, 300, 600, 1800, 3600] as const
export const DELIVERY_ABANDON_HOURS = 72
/** How long a worker holds a claimed delivery before another may attempt it. */
const CLAIM_SECONDS = 60
/** After this long a run leaves the rest to the next one, which starts seconds later. */
const DELIVERY_BUDGET_MS = 45_000
const SET_ASIDE: ReadonlySet<string> = new Set([
  'timeout',
  ...LOGIN_REFUSED,
  'mail_later',
  'mail_tls',
])
/** An activation no other recipient acknowledged within this many minutes is escalated. */
export const ESCALATION_MINUTES = 15
/** The secrets store purpose of a channel's sealed endpoint and signing secret. */
export const WEBHOOK_SECRET_PURPOSE = 'notify.webhook'
export const EMAIL_SECRET_PURPOSE = 'notify.email'
export const HEARTBEAT_SECRET_PURPOSE = 'notify.heartbeat'

/** The subject of an in-product notification: ids, paths, tiers, rules and times only. */
export interface NotificationSubject {
  readonly grantId: string | null
  readonly activationId: string | null
  readonly targetId: string | null
  readonly targetPath: string | null
  readonly tier: string | null
  readonly rules: readonly string[]
  readonly expiresAt: string | null
  readonly activatedBy: { readonly identityId: string; readonly label?: string | null } | null
  readonly riskTier: string | null
  readonly notificationMode: string | null
  /** Only on the kinds of the self-watch (alerts.ts): the alert as it was when this was written. */
  readonly alert?: InstallationAlert
}

/** The active owners, and with `admins` the active admins, bound globally. */
export async function ownersAndAdmins(
  q: Queryable,
  options: { readonly admins: boolean },
): Promise<IdentityId[]> {
  const { rows } = await q.query(
    'registry.notify.recipients',
    `SELECT DISTINCT b.identity_id FROM auth.role_bindings b
       JOIN auth.identities i ON i.identity_id = b.identity_id
      WHERE b.scope_kind = 'global' AND b.state = 'active' AND i.state = 'active'
        AND (b.role_id = 'owner' OR ($1 AND b.role_id = 'admin'))
      ORDER BY b.identity_id`,
    [options.admins],
  )
  return rows.map((r) => r.text('identity_id') as IdentityId)
}

/**
 * Writes one in-product notification per recipient (deduplicated) in the caller's transaction.
 * Every recipient and the subject's grant must be held (`holdRows`, REV-BG R9-1).
 */
export async function recordInProduct(
  tx: Tx,
  hold: RowHold,
  clock: Clock,
  input: {
    readonly kind: InProductKind
    readonly recipients: readonly string[]
    readonly subject: NotificationSubject
  },
): Promise<number> {
  const recipients = [...new Set(input.recipients)].sort()
  for (const recipient of recipients) hold.requireIdentity(recipient, 'notification')
  hold.requireGrant(input.subject.grantId, 'notification')
  for (const recipient of recipients) {
    await tx.query(
      'registry.notify.in_product',
      `INSERT INTO notify.notifications (notification_id, kind, recipient_identity_id, grant_id,
         activation_id, subject) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        newId('ntf', clock.nowMs()),
        input.kind,
        recipient,
        input.subject.grantId,
        input.subject.activationId,
        JSON.stringify(input.subject),
      ],
    )
  }
  return recipients.length
}

/** The number of enabled channels that carry a message (the notification minimum of an activation). */
export async function enabledExternalChannels(q: Queryable): Promise<number> {
  const { rows } = await q.query(
    'registry.notify.enabled_channels',
    `SELECT count(*)::int AS n FROM notify.channels WHERE state = 'enabled' AND kind <> 'heartbeat'`,
  )
  return rows[0]?.int('n') ?? 0
}

/** Queues one delivery on one channel, of an event that belongs to no break-glass grant. */
export async function queueDelivery(
  tx: Tx,
  clock: Clock,
  channelId: string,
  event: string,
  payload: JsonObject,
): Promise<void> {
  const deliveryId = newId('ndl', clock.nowMs())
  await tx.query(
    'registry.notify.queue_one',
    `INSERT INTO notify.deliveries (delivery_id, channel_id, event, payload)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [deliveryId, channelId, event, JSON.stringify({ ...payload, event, deliveryId })],
  )
}

/**
 * Queues one delivery of an event on every enabled channel that carries messages, in the caller's
 * transaction; the worker attempts them. Answers how many were queued.
 */
export async function queueExternal(
  tx: Tx,
  hold: RowHold,
  clock: Clock,
  input: {
    readonly event: string
    readonly grantId: string | null
    readonly activationId: string | null
    readonly payload: JsonObject
  },
): Promise<number> {
  hold.requireGrant(input.grantId, 'delivery')
  const { rows } = await tx.query(
    'registry.notify.channels_enabled',
    `SELECT channel_id FROM notify.channels WHERE state = 'enabled' AND kind <> 'heartbeat'
      ORDER BY channel_id`,
  )
  for (const row of rows) {
    const deliveryId = newId('ndl', clock.nowMs())
    await tx.query(
      'registry.notify.queue',
      `INSERT INTO notify.deliveries (delivery_id, channel_id, event, grant_id, activation_id, payload)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        deliveryId,
        row.text('channel_id'),
        input.event,
        input.grantId,
        input.activationId,
        JSON.stringify({ ...input.payload, event: input.event, deliveryId }),
      ],
    )
  }
  return rows.length
}

// ----- the inbox -----

export interface InboxItem {
  readonly notificationId: string
  readonly kind: InProductKind
  readonly createdAt: string
  readonly acknowledgedAt: string | null
  readonly subject: NotificationSubject
}

const TS = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

function subjectOf(value: unknown): NotificationSubject {
  const o = isJsonObject(value as never) ? (value as JsonObject) : {}
  const text = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : null)
  const by = o['activatedBy']
  const alert = InstallationAlertSchema.safeParse(o['alert'])
  return {
    grantId: text('grantId'),
    activationId: text('activationId'),
    targetId: text('targetId'),
    targetPath: text('targetPath'),
    tier: text('tier'),
    rules: Array.isArray(o['rules']) ? o['rules'].filter((r) => typeof r === 'string') : [],
    expiresAt: text('expiresAt'),
    activatedBy:
      isJsonObject(by as never) && typeof (by as JsonObject)['identityId'] === 'string'
        ? {
            identityId: (by as JsonObject)['identityId'] as string,
            // UXT-4 N6: the display label stored with the notification (null before it existed).
            label:
              typeof (by as JsonObject)['label'] === 'string'
                ? ((by as JsonObject)['label'] as string)
                : null,
          }
        : null,
    riskTier: text('riskTier'),
    notificationMode: text('notificationMode'),
    ...(alert.success ? { alert: alert.data } : {}),
  }
}

const INBOX_COLUMNS = `n.notification_id, n.kind, ${TS('n.created_at')} AS created_at,
  ${TS('a.acknowledged_at')} AS acknowledged_at, n.subject`

function inboxItem(row: Awaited<ReturnType<Queryable['query']>>['rows'][number]): InboxItem {
  return {
    notificationId: row.text('notification_id'),
    kind: row.text('kind') as InProductKind,
    createdAt: row.text('created_at'),
    acknowledgedAt: row.textOrNull('acknowledged_at'),
    subject: subjectOf(row.json('subject')),
  }
}

/** A recipient's notifications, newest first, keyset on the id; and the unacknowledged count. */
export async function listInbox(
  q: Queryable,
  identityId: string,
  filter: {
    readonly state: 'unacknowledged' | 'all'
    readonly after: string | null
    readonly limit: number
  },
): Promise<{
  readonly items: InboxItem[]
  readonly unacknowledged: number
  readonly observedAt: string
  readonly more: boolean
}> {
  const { rows } = await q.query(
    'registry.notify.inbox',
    `SELECT ${INBOX_COLUMNS}
       FROM notify.notifications n
       LEFT JOIN notify.acknowledgements a ON a.notification_id = n.notification_id
      WHERE n.recipient_identity_id = $1 AND ($2::text IS NULL OR n.notification_id < $2)
        AND ($3 = 'all' OR a.notification_id IS NULL)
      ORDER BY n.notification_id DESC LIMIT $4`,
    [identityId, filter.after, filter.state, filter.limit + 1],
  )
  const meta = await q.query(
    'registry.notify.inbox_count',
    `SELECT count(*)::int AS n, ${TS('clock_timestamp()')} AS now
       FROM notify.notifications n
      WHERE n.recipient_identity_id = $1
        AND NOT EXISTS (SELECT FROM notify.acknowledgements a WHERE a.notification_id = n.notification_id)`,
    [identityId],
  )
  return {
    items: rows.slice(0, filter.limit).map(inboxItem),
    unacknowledged: meta.rows[0]?.int('n') ?? 0,
    observedAt: meta.rows[0]?.text('now') ?? new Date(0).toISOString(),
    more: rows.length > filter.limit,
  }
}

/** Acknowledges a notification of the recipient once; a repeat answers the first. */
export async function acknowledgeNotification(
  tx: Tx,
  identityId: string,
  notificationId: string,
): Promise<{ readonly outcome: 'acknowledged' | 'already'; readonly item: InboxItem } | undefined> {
  const mine = await tx.query(
    'registry.notify.ack_target',
    'SELECT 1 FROM notify.notifications WHERE notification_id = $1 AND recipient_identity_id = $2',
    [notificationId, identityId],
  )
  if (mine.rows.length === 0) return undefined
  const inserted = await tx.query(
    'registry.notify.ack',
    `INSERT INTO notify.acknowledgements (notification_id, identity_id) VALUES ($1, $2)
     ON CONFLICT (notification_id) DO NOTHING RETURNING notification_id`,
    [notificationId, identityId],
  )
  const { rows } = await tx.query(
    'registry.notify.ack_read',
    `SELECT ${INBOX_COLUMNS} FROM notify.notifications n
       LEFT JOIN notify.acknowledgements a ON a.notification_id = n.notification_id
      WHERE n.notification_id = $1`,
    [notificationId],
  )
  const row = rows[0]
  if (row === undefined) return undefined
  return { outcome: inserted.rows.length === 1 ? 'acknowledged' : 'already', item: inboxItem(row) }
}

// ----- channels -----

export interface ChannelView {
  readonly channelId: string
  readonly kind: ChannelKind
  readonly name: string
  readonly endpointHost: string | null
  readonly state: 'enabled' | 'disabled'
  readonly quietHours: QuietHours | null
  readonly revision: number
  readonly changedByOperationId: string
  readonly changedAt: string
  readonly lastDelivery: {
    readonly status: 'pending' | 'sent' | 'failed' | 'abandoned'
    readonly at: string
    readonly errorCode: string | null
  } | null
}

export async function listChannels(
  q: Queryable,
): Promise<{ readonly items: ChannelView[]; readonly observedAt: string }> {
  const { rows } = await q.query(
    'registry.notify.channels',
    `WITH c AS (SELECT clock_timestamp() AS now)
     SELECT ch.channel_id, ch.kind, ch.name, ch.endpoint_host, ch.state, ch.revision,
            ch.quiet_from, ch.quiet_to, ch.quiet_zone,
            ch.changed_by_operation_id, ${TS('ch.changed_at')} AS changed_at,
            coalesce(d.status, CASE WHEN h.last_error_code IS NULL THEN 'sent' ELSE 'failed' END) AS last_status,
            ${TS('coalesce(d.last_attempt_at, d.created_at, h.last_attempt_at)')} AS last_at,
            coalesce(d.last_error_code, h.last_error_code) AS last_error_code, ${TS('c.now')} AS observed_at
       FROM c LEFT JOIN notify.channels ch ON true
       LEFT JOIN LATERAL (SELECT * FROM notify.deliveries x WHERE x.channel_id = ch.channel_id
                           ORDER BY x.delivery_id DESC LIMIT 1) d ON true
       LEFT JOIN notify.channel_health h ON h.channel_id = ch.channel_id AND ch.kind = 'heartbeat'
      ORDER BY ch.channel_id NULLS FIRST LIMIT 33`,
  )
  const observedAt = rows[0]?.text('observed_at') ?? new Date(0).toISOString()
  const items = rows
    .filter((r) => r.textOrNull('channel_id') !== null)
    .map((r) => {
      const status = r.textOrNull('last_status')
      return {
        channelId: r.text('channel_id'),
        kind: r.text('kind') as ChannelKind,
        name: r.text('name'),
        endpointHost: r.textOrNull('endpoint_host'),
        state: r.text('state') as 'enabled' | 'disabled',
        quietHours: quietHoursOf(r),
        revision: r.int('revision'),
        changedByOperationId: r.text('changed_by_operation_id'),
        changedAt: r.text('changed_at'),
        lastDelivery:
          status === null || r.textOrNull('last_at') === null
            ? null
            : {
                status: status as 'pending' | 'sent' | 'failed' | 'abandoned',
                at: r.text('last_at'),
                errorCode: r.textOrNull('last_error_code'),
              },
      }
    })
  return { items, observedAt }
}

/** A grant's deliveries and the acknowledgements of its notifications (its detail). */
export async function deliveriesOf(
  q: Queryable,
  grantId: string,
  activationId: string | null,
): Promise<{
  deliveries: {
    deliveryId: string
    channelId: string
    event: string
    status: 'pending' | 'sent' | 'failed' | 'abandoned'
    attempts: number
    lastErrorCode: string | null
    sentAt: string | null
    createdAt: string
  }[]
  acknowledgements: { identityId: string; acknowledgedAt: string; kind: string }[]
  notified: { kind: string; at: string; recipients: number }[]
}> {
  const d = await q.query(
    'registry.notify.deliveries_of',
    `SELECT delivery_id, channel_id, event, status, attempts, last_error_code,
            ${TS('sent_at')} AS sent_at, ${TS('created_at')} AS created_at
       FROM notify.deliveries
      WHERE grant_id = $1 OR ($2::text IS NOT NULL AND activation_id = $2 AND grant_id IS NULL)
      ORDER BY delivery_id LIMIT 200`,
    [grantId, activationId],
  )
  const a = await q.query(
    'registry.notify.acks_of',
    `SELECT a.identity_id, ${TS('a.acknowledged_at')} AS acknowledged_at, n.kind
       FROM notify.notifications n JOIN notify.acknowledgements a USING (notification_id)
      WHERE n.grant_id = $1 OR ($2::text IS NOT NULL AND n.activation_id = $2 AND n.grant_id IS NULL)
      ORDER BY a.acknowledged_at LIMIT 200`,
    [grantId, activationId],
  )
  const n = await q.query(
    'registry.notify.notified_of',
    `SELECT n.kind, ${TS('min(n.created_at)')} AS at, count(*)::int AS recipients
       FROM notify.notifications n
      WHERE n.grant_id = $1 OR ($2::text IS NOT NULL AND n.activation_id = $2 AND n.grant_id IS NULL)
      GROUP BY n.kind ORDER BY min(n.created_at)`,
    [grantId, activationId],
  )
  return {
    deliveries: d.rows.map((r) => ({
      deliveryId: r.text('delivery_id'),
      channelId: r.text('channel_id'),
      event: r.text('event'),
      status: r.text('status') as 'pending' | 'sent' | 'failed' | 'abandoned',
      attempts: r.int('attempts'),
      lastErrorCode: r.textOrNull('last_error_code'),
      sentAt: r.textOrNull('sent_at'),
      createdAt: r.text('created_at'),
    })),
    acknowledgements: a.rows.map((r) => ({
      identityId: r.text('identity_id'),
      acknowledgedAt: r.text('acknowledged_at'),
      kind: r.text('kind'),
    })),
    notified: n.rows.map((r) => ({
      kind: r.text('kind'),
      at: r.text('at'),
      recipients: r.int('recipients'),
    })),
  }
}

// ----- delivery (worker) -----

/** What a webhook channel needs to send: the sealed endpoint and signing secret. */
export interface WebhookSecret {
  readonly endpoint: string
  readonly secret: string
}

/** The sealed settings of an e-mail channel; undefined when it is not one. */
export function parseMailSecret(plaintext: Buffer): MailServer | undefined {
  try {
    const parsed = MailSettingsSchema.safeParse(JSON.parse(plaintext.toString('utf8')))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** Parses the sealed plaintext of a channel; undefined when it is not one. */
export function parseWebhookSecret(plaintext: Buffer): WebhookSecret | undefined {
  try {
    const value: unknown = JSON.parse(plaintext.toString('utf8'))
    if (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as Record<string, unknown>)['endpoint'] === 'string' &&
      typeof (value as Record<string, unknown>)['secret'] === 'string'
    ) {
      const v = value as Record<string, string>
      return { endpoint: v['endpoint'] as string, secret: v['secret'] as string }
    }
  } catch {
    // not a channel secret
  }
  return undefined
}

/** The signature header of a webhook body: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">`. */
export function webhookSignature(secret: string, timestampSeconds: number, body: string): string {
  const mac = createHmac('sha256', secret)
    .update(`${timestampSeconds}.${body}`, 'utf8')
    .digest('hex')
  return `t=${timestampSeconds},v1=${mac}`
}

/** Posts one delivery; only the status number of the answer is used (REV-BG N-1). */
export type Fetcher = (url: string, init: RequestInit) => Promise<{ readonly status: number }>

export interface DeliveryRun {
  readonly attempted: number
  readonly sent: number
  readonly failed: number
  readonly abandoned: string[]
}

/** The next retry delay in seconds after `attempts` attempts. */
export function retryDelaySeconds(attempts: number, errorCode?: string): number {
  if (errorCode !== undefined && LOGIN_REFUSED.some((code) => code === errorCode)) {
    return loginPauseSeconds(attempts, errorCode)
  }
  return DELIVERY_BACKOFF_SECONDS[attempts - 1] ?? 3600
}

/** How the abandonment of deliveries is announced and audited, in one transaction. */
async function abandonDeliveries(store: ControlStore, clock: Clock): Promise<string[]> {
  // Abandoned and announced in one transaction (REV-BG F-4): an abandonment is never silent. A
  // delivery is abandoned only after at least one attempt, so a worker stopped for longer than
  // the window still tries each once before giving up.
  return store.transaction('registry.notify.abandon', async (tx) => {
    const { rows } = await tx.query(
      'registry.notify.abandon',
      `UPDATE notify.deliveries SET status = 'abandoned'
        WHERE delivery_id IN (
          SELECT delivery_id FROM notify.deliveries
           WHERE status IN ('pending', 'failed') AND attempts >= 1
             AND created_at <= clock_timestamp() - make_interval(hours => $1)
             -- Not while it is being sent.
             AND (next_attempt_at IS DISTINCT FROM last_attempt_at + make_interval(secs => $2)
                  OR next_attempt_at <= clock_timestamp())
           ORDER BY delivery_id LIMIT 100 FOR UPDATE SKIP LOCKED)
       RETURNING delivery_id, channel_id, event, grant_id, activation_id, attempts`,
      [DELIVERY_ABANDON_HOURS, CLAIM_SECONDS],
    )
    if (rows.length === 0) return []
    const everyone = await ownersAndAdmins(tx, { admins: true })
    // The people told and the grants named, before the first audit event (REV-BG R9-1).
    const hold = await holdRows(tx, {
      identities: everyone,
      grants: rows.flatMap((r) => {
        const grantId = r.textOrNull('grant_id')
        return grantId === null ? [] : [grantId]
      }),
    })
    for (const row of rows) {
      await recordInProduct(tx, hold, clock, {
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
        { clock: clock },
      )
    }
    return rows.map((r) => r.text('delivery_id'))
  })
}

/** The closed code of a failed attempt: never the words of the other side. */
export function deliveryErrorCode(error: unknown): string {
  if (error instanceof MailRefused) return error.code
  if (!(error instanceof Error)) return 'unreachable'
  if (error.name === 'WebhookAddressRefused') return 'address_refused'
  return error.name === 'TimeoutError' || error.name === 'AbortError' ? 'timeout' : 'unreachable'
}

interface OutgoingMessage {
  readonly deliveryId: string
  readonly event: string
  /** The payload as stored, which is what a webhook's signature covers. */
  readonly body: string
}

/** The message is sent, but not every recipient of the channel gets it: shown with the delivery. */
const RECIPIENT_REFUSED = 'mail_recipient_refused'

/** What a failed attempt leaves, or a sent message whose rest is to be sent again. */
interface Attempt {
  readonly errorCode: string | null
  readonly sent: boolean
  /** The recipients still to be told, as their places in the settings sealed as `secretId`. */
  readonly again?: { readonly secretId: string; readonly places: readonly number[] }
}

const attempt = (errorCode: string | null): Attempt => ({ errorCode, sent: errorCode === null })

async function mailDelivery(
  sealed: Buffer,
  secretId: string,
  message: OutgoingMessage,
  options: { readonly mail: MailSender; readonly clock: Clock },
): Promise<Attempt> {
  const server = parseMailSecret(sealed)
  if (server === undefined) return attempt('channel_secret_invalid')
  const payload = JSON.parse(message.body) as JsonObject
  // Only the rest of the recipients, unless the channel got other settings since.
  const rest = isJsonObject(payload['again']) ? payload['again'] : undefined
  const wanted =
    rest?.['secretId'] === secretId && Array.isArray(rest['places']) ? rest['places'] : undefined
  const places = [...server.to.keys()].filter((p) => wanted === undefined || wanted.includes(p))
  const { refused, later } = await options.mail(
    { ...server, to: places.map((p) => server.to[p] as string) },
    {
      id: message.deliveryId,
      atMs: options.clock.nowMs(),
      ...mailWords(message.event, payload),
    },
  )
  return {
    errorCode: refused === 0 ? null : RECIPIENT_REFUSED,
    sent: true,
    ...(later.length === 0
      ? {}
      : { again: { secretId, places: later.map((l) => places[l] as number) } }),
  }
}

async function postDelivery(
  secret: Buffer,
  message: OutgoingMessage,
  options: { readonly fetch: Fetcher; readonly clock: Clock; readonly timeoutMs?: number },
): Promise<string | null> {
  const sealed = parseWebhookSecret(secret)
  if (sealed === undefined) return 'channel_secret_invalid'
  const t = Math.floor(options.clock.nowMs() / 1000)
  const response = await options.fetch(sealed.endpoint, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'ExponetDB-Notify/1',
      'exponetdb-delivery': message.deliveryId,
      'exponetdb-signature': webhookSignature(sealed.secret, t, message.body),
    },
    body: message.body,
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  })
  const answerBody = (response as { body?: { cancel(): Promise<void> } | null }).body
  await answerBody?.cancel().catch(() => undefined)
  // Only the class of an answer is stored: an exact status would be an oracle for the services
  // behind an endpoint (REV-BG F-5); a status outside 100 to 599 is a class of its own (N-1).
  return webhookStatusClass(response.status)
}

/** How often a failing channel is tried, so that its recovery shows soon. */
const FAILING_RETRY_SECONDS = 300
/** After a failure: soon, whatever the message waits for, to know in time whether the channel fails. */
const DOUBTFUL_RETRY_SECONDS = 60

const TEST_MESSAGE = 'notify.channel_test'

/**
 * The newest message that waits and can tell how the channel is: a test message, or one after the
 * last success.
 */
async function newestTelling(
  tx: Tx,
  channelId: string,
): Promise<{ readonly deliveryId: string } | null> {
  const { rows } = await tx.query(
    'registry.notify.newest_unsent',
    `SELECT d.delivery_id FROM notify.deliveries d
      WHERE d.channel_id = $1 AND d.status IN ('pending', 'failed') AND NOT d.payload ? 'again'
        AND NOT EXISTS (SELECT FROM notify.channel_health h JOIN notify.channels c USING (channel_id, revision)
                         WHERE h.channel_id = d.channel_id AND d.created_at < h.last_success_at)
      ORDER BY d.event = $2 DESC, d.created_at DESC LIMIT 1`,
    [channelId, TEST_MESSAGE],
  )
  const [row] = rows
  return row === undefined ? null : { deliveryId: row.text('delivery_id') }
}

async function queueTestMessage(tx: Tx, clock: Clock, channelId: string): Promise<void> {
  await queueDelivery(tx, clock, channelId, TEST_MESSAGE, {
    text: 'A message could not be sent through this channel. This one shows that the channel works. What was missed is in the Web App under Settings, Notifications.',
  })
  await recordTested(tx, channelId)
}

/**
 * A channel whose last attempt failed is tried every minute until it is known to fail, then every
 * five minutes: with its newest message, or with a test message when none can tell. Without this an
 * alert about it would come late and outlive its cause.
 */
async function retryFailingChannels(store: ControlStore, clock: Clock): Promise<void> {
  const failing = new Set(
    (await channelWork(store)).filter((c) => c.failing !== null).map((c) => c.channelId),
  )
  const { rows: doubtful } = await store.query(
    'registry.notify.doubtful',
    `SELECT h.channel_id FROM notify.channel_health h JOIN notify.channels c USING (channel_id, revision)
      WHERE h.failures > 0 AND c.state = 'enabled' AND c.kind <> 'heartbeat' ORDER BY h.channel_id`,
  )
  for (const { channelId, afterSeconds } of doubtful.map((r) => ({
    channelId: r.text('channel_id'),
    afterSeconds: failing.has(r.text('channel_id'))
      ? FAILING_RETRY_SECONDS
      : DOUBTFUL_RETRY_SECONDS,
  }))) {
    await store.transaction('registry.notify.retry_failing', async (tx) => {
      const { rows } = await tx.query(
        'registry.notify.tried',
        `SELECT 1 FROM notify.channel_health
          WHERE channel_id = $1 AND last_attempt_at > clock_timestamp() - make_interval(secs => $2)`,
        [channelId, afterSeconds],
      )
      if (rows.length > 0) return
      const unsent = await newestTelling(tx, channelId)
      if (unsent !== null) {
        await tx.query(
          'registry.notify.retry_now',
          `UPDATE notify.deliveries SET next_attempt_at = clock_timestamp()
            WHERE delivery_id = $1 AND status IN ('pending', 'failed') AND next_attempt_at > clock_timestamp()
              -- Another worker may be sending it.
              AND next_attempt_at IS DISTINCT FROM last_attempt_at + make_interval(secs => $2)`,
          [unsent.deliveryId, CLAIM_SECONDS],
        )
        return
      }
      await queueTestMessage(tx, clock, channelId)
    })
  }
}

async function testUntoldChannels(store: ControlStore, clock: Clock): Promise<void> {
  for (const channelId of await untoldChannels(store, TEST_MESSAGE)) {
    await store.transaction('registry.notify.test_channel', (tx) =>
      queueTestMessage(tx, clock, channelId),
    )
  }
}

/**
 * Attempts due deliveries (worker only): each is claimed (attempts + 1, held for a minute) in its
 * own transaction, sent once with a timeout (a post without redirects, or a mail), and recorded
 * `sent` when the receiver took it or `failed` with the next attempt after the backoff. A delivery still unsent 72
 * hours after it was queued is `abandoned`; those are announced here. A channel that
 * does not answer costs one attempt per run, the channels take turns, and a run ends after 45
 * seconds, so a slow receiver cannot hold up the others or the sign of life (heartbeat.ts).
 */
export async function attemptDueDeliveries(
  store: ControlStore,
  keyring: Keyring,
  options: {
    readonly fetch: Fetcher
    readonly mail: MailSender
    readonly clock: Clock
    readonly limit?: number
    readonly timeoutMs?: number
    readonly budgetMs?: number
  },
): Promise<DeliveryRun> {
  // An abandonment is audited, and the audit chain may be what an alert is about: when it cannot
  // be written, what is due is still sent, and the run fails after that.
  const abandonment = await abandonDeliveries(store, options.clock).then(
    (abandoned) => ({ abandoned }),
    (error: unknown) => ({ error }),
  )
  /** Channels that wait: one that hangs for the next run, one that refused the login for longer (more
   * of the same would lock the account). */
  const setAside = new Set(await pausedChannels(store))
  /** The channel of each attempt of this run: the one with the fewest goes next. */
  const served: string[] = []
  /** The messages of this run: each is tried once. */
  const tried: string[] = []
  const startedMs = performance.now()
  // This may fail without keeping back what is due; the run fails after that.
  const retry = await retryFailingChannels(store, options.clock).then(
    () => ({}),
    (error: unknown) => ({ error }),
  )
  /** Channels that hung or refused the login before: they come after those that work. */
  const slow = (
    await store.query(
      'registry.notify.slow',
      'SELECT channel_id FROM notify.channel_health WHERE last_error_code = ANY ($1::text[])',
      [[...SET_ASIDE]],
    )
  ).rows.map((row) => row.text('channel_id'))
  let attempted = 0
  let sent = 0
  let failed = 0
  for (let i = 0; i < (options.limit ?? 50); i++) {
    if (performance.now() - startedMs > (options.budgetMs ?? DELIVERY_BUDGET_MS)) break
    const claim = await store.transaction('registry.notify.claim', async (tx) => {
      const { rows } = await tx.query(
        'registry.notify.claim',
        `UPDATE notify.deliveries d
            SET attempts = d.attempts + 1, last_attempt_at = statement_timestamp(),
                next_attempt_at = statement_timestamp() + make_interval(secs => $1)
          WHERE d.delivery_id = (SELECT x.delivery_id FROM notify.deliveries x
                                  WHERE x.status IN ('pending', 'failed') AND x.next_attempt_at <= clock_timestamp()
                                    AND x.channel_id <> ALL ($2::text[])
                                  ORDER BY x.channel_id = ANY ($4::text[]),
                                           coalesce(cardinality(array_positions($3::text[], x.channel_id)), 0),
                                           x.payload ? 'again', x.event <> $5, x.next_attempt_at, x.delivery_id LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING d.delivery_id, d.channel_id, d.event, d.grant_id, d.payload::text AS payload, d.payload ? 'again' AS is_rest, d.attempts,
                    (SELECT c.secret_id FROM notify.channels c WHERE c.channel_id = d.channel_id) AS secret_id,
                    (SELECT c.revision FROM notify.channels c WHERE c.channel_id = d.channel_id) AS revision,
                    d.last_attempt_at::text AS started_at,
                    (SELECT c.kind FROM notify.channels c WHERE c.channel_id = d.channel_id) AS channel_kind,
                    (SELECT c.state FROM notify.channels c WHERE c.channel_id = d.channel_id) AS channel_state`,
        [CLAIM_SECONDS, [...setAside], served, slow, TEST_MESSAGE],
      )
      return rows[0]
    })
    if (claim === undefined) break
    attempted++
    served.push(claim.text('channel_id'))
    const deliveryId = claim.text('delivery_id')
    tried.push(deliveryId)
    const attempts = claim.int('attempts')
    let result = attempt(null)
    try {
      const secretId = claim.textOrNull('secret_id')
      // A disabled channel still carries the announcement of its own change (break-glass.md §8.2).
      if (
        claim.text('channel_state') !== 'enabled' &&
        claim.text('event') !== 'notify.channel_changed'
      ) {
        result = attempt('channel_disabled')
      } else if (secretId === null) {
        result = attempt('channel_unconfigured')
      } else {
        const sealed = await readSecret(store, keyring, {
          secretId: secretId as never,
          consumer: 'worker',
        })
        const message = { deliveryId, event: claim.text('event'), body: claim.text('payload') }
        result =
          claim.text('channel_kind') === 'email'
            ? await mailDelivery(sealed, secretId, message, options)
            : attempt(await postDelivery(sealed, message, options))
      }
    } catch (error) {
      result = attempt(deliveryErrorCode(error))
    }
    const { errorCode, sent: taken, again } = result
    const grantId = claim.textOrNull('grant_id')
    await store.transaction('registry.notify.outcome', async (tx) => {
      const hold = await holdRows(tx, {
        grants: again === undefined || grantId === null ? [] : [grantId],
      })
      const { rows: recorded } = await tx.query(
        'registry.notify.outcome',
        taken
          ? `UPDATE notify.deliveries SET status = 'sent', sent_at = clock_timestamp(), last_error_code = $2
              WHERE delivery_id = $1 AND status IN ('pending', 'failed') RETURNING delivery_id`
          : `UPDATE notify.deliveries SET status = 'failed', last_error_code = $2,
                    next_attempt_at = clock_timestamp() + make_interval(secs => $3)
              WHERE delivery_id = $1 AND status IN ('pending', 'failed') RETURNING delivery_id`,
        taken
          ? [deliveryId, errorCode]
          : [deliveryId, errorCode, retryDelaySeconds(attempts, errorCode ?? undefined)],
      )
      // Another worker recorded it: the rest is that one's to queue.
      if (recorded.length === 0) return
      const channelId = claim.text('channel_id')
      const before = await healthBefore(tx, channelId, deliveryId)
      const isRest = claim.bool('is_rest')
      const failure = taken ? null : errorCode
      const messageToo = failure !== null && mayBeTheMessage(failure)
      // One mailbox that is full, a message older than the last success, or a channel that is
      // switched off: such a failure does not tell that the channel fails.
      if (failure !== 'channel_disabled' && !(messageToo && (isRest || before.older))) {
        await recordAttempt(tx, {
          channelId,
          revision: claim.int('revision'),
          startedAt: claim.text('started_at'),
          errorCode: failure,
        })
      }
      // It failed before and no newer message waits: a test message tells whether it is this message
      // or the channel. Older messages are looked at when the run ends.
      if (
        messageToo &&
        !isRest &&
        !before.older &&
        attempts >= 2 &&
        claim.text('event') !== TEST_MESSAGE
      ) {
        const waiting = await newestTelling(tx, channelId)
        if (waiting === null || waiting.deliveryId === deliveryId) {
          await queueTestMessage(tx, options.clock, channelId)
        }
      }
      // The channel works again: what waits for its next retry goes out now, what failed in this
      // run a minute later. A test message releases as well: what failed since the last success was
      // not counted, and would wait for its own next retry.
      if (taken && (before.doubtful || claim.text('event') === TEST_MESSAGE)) {
        await tx.query(
          'registry.notify.rest_now',
          `UPDATE notify.deliveries
              SET next_attempt_at = clock_timestamp()
                    + make_interval(secs => CASE WHEN delivery_id = ANY ($3::text[]) THEN 60 ELSE 0 END)
            WHERE channel_id = $1 AND status IN ('pending', 'failed') AND NOT payload ? 'again'
              AND next_attempt_at > clock_timestamp()
                    + make_interval(secs => CASE WHEN delivery_id = ANY ($3::text[]) THEN 60 ELSE 0 END)
              AND next_attempt_at IS DISTINCT FROM last_attempt_at + make_interval(secs => $2)`,
          [channelId, CLAIM_SECONDS, tried],
        )
      }
      if (again === undefined) return
      hold.requireGrant(grantId, 'delivery')
      const rest = newId('ndl', options.clock.nowMs())
      await tx.query(
        'registry.notify.again',
        `INSERT INTO notify.deliveries (delivery_id, channel_id, event, grant_id, activation_id, payload)
         SELECT $2, channel_id, event, grant_id, activation_id, payload || $3::jsonb
           FROM notify.deliveries WHERE delivery_id = $1`,
        [deliveryId, rest, JSON.stringify({ deliveryId: rest, again })],
      )
      await tx.query(
        'registry.notify.again_later',
        `UPDATE notify.deliveries SET next_attempt_at = clock_timestamp() + make_interval(secs => $2)
          WHERE delivery_id = $1`,
        [rest, retryDelaySeconds(1)],
      )
    })
    // One full mailbox does not hold up the others.
    const oneMailbox = claim.bool('is_rest') && errorCode === 'mail_later'
    if (errorCode !== null && SET_ASIDE.has(errorCode) && !oneMailbox)
      setAside.add(claim.text('channel_id'))
    if (taken) sent++
    else failed++
  }
  const testing = await testUntoldChannels(store, options.clock).then(
    () => ({}),
    (error: unknown) => ({ error }),
  )
  if ('error' in abandonment) throw abandonment.error
  if ('error' in retry) throw retry.error
  if ('error' in testing) throw testing.error
  return { attempted, sent, failed, abandoned: abandonment.abandoned }
}
