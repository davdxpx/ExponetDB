import type {
  MailSettings,
  NotificationChannelChangeRequest,
  NotificationChannelCreateRequest,
  QuietHours,
} from '@exponetdb/contracts'
import type { Tx } from '@exponetdb/control-store'
import { type JsonObject, newId } from '@exponetdb/kernel'
import type { ChangedBinding, ExecutionContext, PlanRecord } from '@exponetdb/operations'
import { createSecret, type Keyring } from '@exponetdb/secrets'
import { holdAlerts, noteOpenAlerts } from './alert-messages.ts'
import type { ChannelKind } from './channel-health.ts'
import { Body } from './content.ts'
import { RegistryError } from './errors.ts'
import { RegistryKind } from './kind-base.ts'
import { EMAIL_SECRET_PURPOSE, HEARTBEAT_SECRET_PURPOSE, WEBHOOK_SECRET_PURPOSE } from './notify.ts'
import { type RegistryPlanContext, storeRegistryPlan } from './plans.ts'
import type { RegistryActor } from './policy.ts'
import { quietHoursOf, timeZoneKnown } from './quiet-hours.ts'

/**
 * The external channels of the notification outbox are changed only by their own operations
 * (break-glass.md §8.2): planned by an owner or admin re-authenticated within 300 s, audited, and
 * written by the worker under the channel guard of the `notification-outbox` bundle. What a channel
 * needs to send (an endpoint and its signing secret, a mail server with its login and addresses, the
 * address of an outside watcher) is sealed into the secrets store (consumer `worker`) when the
 * plan is made, as one new secret; the plan holds only its id and the host, so neither a URL path
 * (which may embed a token), an address nor a password is ever in a plan, an audit event or a
 * response. A changed channel is announced on every channel enabled before the change; one
 * that got new settings hears of it at the new place only, because a delivery reads what is sealed now.
 */
export const CHANNEL_CREATE_KIND = 'notify.channel.create'
export const CHANNEL_CHANGE_KIND = 'notify.channel.change'

/** What is sealed for a channel, and the host shown for it. */
interface ChannelSettings {
  readonly kind: ChannelKind
  readonly purpose: string
  readonly host: string
  readonly plaintext: JsonObject
}

const hostOf = (endpoint: string) => new URL(endpoint).hostname.toLowerCase()

const webhookSettings = (endpoint: string, secret: string): ChannelSettings => ({
  kind: 'webhook',
  purpose: WEBHOOK_SECRET_PURPOSE,
  host: hostOf(endpoint),
  plaintext: { endpoint, secret },
})
const mailSettings = (mail: MailSettings): ChannelSettings => ({
  kind: 'email',
  purpose: EMAIL_SECRET_PURPOSE,
  host: mail.smtpHost,
  plaintext: { ...mail },
})
const heartbeatSettings = (endpoint: string): ChannelSettings => ({
  kind: 'heartbeat',
  purpose: HEARTBEAT_SECRET_PURPOSE,
  host: hostOf(endpoint),
  plaintext: { endpoint },
})

function settingsOf(input: NotificationChannelCreateRequest): ChannelSettings {
  switch (input.kind) {
    case 'webhook':
      return webhookSettings(input.webhookEndpoint, input.secret)
    case 'email':
      return mailSettings(input.mail)
    case 'heartbeat':
      return heartbeatSettings(input.heartbeatEndpoint)
  }
}

/** The new settings a change names, or none; they must be those of the channel's own kind. */
function changedSettings(
  kind: ChannelKind,
  input: NotificationChannelChangeRequest,
): ChannelSettings | undefined {
  const named: ChannelSettings[] = []
  if (input.webhookEndpoint !== undefined && input.secret !== undefined) {
    named.push(webhookSettings(input.webhookEndpoint, input.secret))
  }
  if (input.mail !== undefined) named.push(mailSettings(input.mail))
  if (input.heartbeatEndpoint !== undefined) named.push(heartbeatSettings(input.heartbeatEndpoint))
  const other = named.find((settings) => settings.kind !== kind)
  if (other !== undefined) {
    throw new RegistryError('VALIDATION_FAILED', {
      errors: [
        {
          path: { webhook: '/webhookEndpoint', email: '/mail', heartbeat: '/heartbeatEndpoint' }[
            other.kind
          ],
          code: 'other_channel_kind',
          message: 'These settings belong to another kind of channel.',
        },
      ],
    })
  }
  return named[0]
}

/** Refuses a time zone nobody could tell the time of. */
function requireTimeZone(quiet: QuietHours | null | undefined): void {
  if (quiet && !timeZoneKnown(quiet.timeZone)) {
    throw new RegistryError('VALIDATION_FAILED', {
      errors: [
        {
          path: '/quietHours/timeZone',
          code: 'unknown_time_zone',
          message: 'This time zone is not known. Name one like Europe/Berlin.',
        },
      ],
    })
  }
}

/** Quiet hours as the announcement of a change says them. */
const quietWords = (from: string | null, to: string | null, zone: string | null) =>
  from === null ? 'none' : `${from} to ${to} (${zone})`

/** The quiet hours a plan names: from, to and time zone, or three nulls. */
function quietOf(c: Body): readonly [string | null, string | null, string | null] {
  if (c.raw('quietHours') === null || !c.has('quietHours')) return [null, null, null]
  const quiet = new Body(c.raw('quietHours'), 'content.quietHours')
  return [quiet.text('from'), quiet.text('to'), quiet.text('timeZone')]
}

async function seal(
  tx: Tx,
  keyring: Keyring,
  context: RegistryPlanContext,
  channelId: string,
  settings: ChannelSettings,
): Promise<{ secretId: string; host: string }> {
  const ref = await createSecret(
    tx,
    keyring,
    {
      purpose: settings.purpose,
      subjectId: channelId,
      consumer: 'worker',
      plaintext: Buffer.from(JSON.stringify(settings.plaintext), 'utf8'),
    },
    { clock: context.policy.clock },
  )
  return { secretId: ref.secretId, host: settings.host }
}

export async function planChannelCreate(
  tx: Tx,
  context: RegistryPlanContext,
  keyring: Keyring,
  actor: RegistryActor,
  input: NotificationChannelCreateRequest,
): Promise<PlanRecord> {
  const quietHours = input.kind === 'heartbeat' ? null : (input.quietHours ?? null)
  requireTimeZone(quietHours)
  const channelId = newId('nch', context.policy.clock.nowMs())
  const sealed = await seal(tx, keyring, context, channelId, settingsOf(input))
  return storeRegistryPlan(tx, context, actor, {
    kind: CHANNEL_CREATE_KIND,
    actionClass: 'high',
    subject: {},
    content: {
      channelId,
      kind: input.kind,
      name: input.name,
      endpointHost: sealed.host,
      secretId: sealed.secretId,
      quietHours: quietHours === null ? null : { ...quietHours },
    },
    expectedState: { exists: false },
    analysis: {
      kind: input.kind,
      endpointHost: sealed.host,
      enabledAfter: true,
      quietHours: quietHours === null ? null : { ...quietHours },
    },
  })
}

export async function planChannelChange(
  tx: Tx,
  context: RegistryPlanContext,
  keyring: Keyring,
  actor: RegistryActor,
  channelId: string,
  input: NotificationChannelChangeRequest,
): Promise<PlanRecord> {
  const { rows } = await tx.query(
    'registry.notify.channel_for_change',
    `SELECT kind, state, revision, endpoint_host, secret_id, quiet_from, quiet_to, quiet_zone
       FROM notify.channels WHERE channel_id = $1`,
    [channelId],
  )
  const current = rows[0]
  if (current === undefined) throw new RegistryError('NOT_FOUND')
  // The endpoint and the secret are sealed together: one is changed only with the other.
  if ((input.webhookEndpoint === undefined) !== (input.secret === undefined)) {
    throw new RegistryError('VALIDATION_FAILED', {
      errors: [
        {
          path: input.secret === undefined ? '/secret' : '/webhookEndpoint',
          code: 'required_together',
          message: 'The endpoint and the secret are changed together.',
        },
      ],
    })
  }
  requireTimeZone(input.quietHours)
  if (input.quietHours && current.text('kind') === 'heartbeat') {
    throw new RegistryError('VALIDATION_FAILED', {
      errors: [
        {
          path: '/quietHours',
          code: 'other_channel_kind',
          message: 'A heartbeat has no quiet hours: it would look as if ExponetDB were gone.',
        },
      ],
    })
  }
  const quietBefore = quietHoursOf(current)
  const quietHours = input.quietHours === undefined ? quietBefore : input.quietHours
  const quietChanged =
    quietBefore?.from !== quietHours?.from ||
    quietBefore?.to !== quietHours?.to ||
    quietBefore?.timeZone !== quietHours?.timeZone
  const state = input.state ?? (current.text('state') as 'enabled' | 'disabled')
  const settings = changedSettings(current.text('kind') as ChannelKind, input)
  const sealed =
    settings === undefined ? undefined : await seal(tx, keyring, context, channelId, settings)
  if (sealed === undefined && !quietChanged && state === current.text('state')) {
    throw new RegistryError('REGISTRY_CONFLICT', { reason: 'no_change' })
  }
  return storeRegistryPlan(tx, context, actor, {
    kind: CHANNEL_CHANGE_KIND,
    actionClass: 'high',
    subject: {},
    content: {
      channelId,
      state,
      endpointHost: sealed?.host ?? current.textOrNull('endpoint_host'),
      secretId: sealed?.secretId ?? current.textOrNull('secret_id'),
      quietHours: quietHours === null ? null : { ...quietHours },
    },
    expectedState: { revision: current.int('revision') },
    analysis: {
      stateBefore: current.text('state'),
      stateAfter: state,
      endpointChanged: sealed !== undefined,
      quietHoursBefore: quietBefore === null ? null : { ...quietBefore },
      quietHoursAfter: quietHours === null ? null : { ...quietHours },
      endpointHost: sealed?.host ?? current.textOrNull('endpoint_host'),
    },
  })
}

/** Queues the announcement of a channel change on every channel enabled before it. */
async function announce(
  tx: Tx,
  ctx: ExecutionContext,
  clock: { nowMs(): number },
  channelIds: readonly string[],
  payload: Record<string, string | number | null>,
): Promise<void> {
  for (const channelId of channelIds) {
    const deliveryId = newId('ndl', clock.nowMs())
    await tx.query(
      'registry.notify.announce',
      `INSERT INTO notify.deliveries (delivery_id, channel_id, event, payload)
       VALUES ($1, $2, 'notify.channel_changed', $3::jsonb)`,
      [
        deliveryId,
        channelId,
        JSON.stringify({
          ...payload,
          event: 'notify.channel_changed',
          deliveryId,
          operationId: ctx.operationId,
        }),
      ],
    )
  }
}

/** The enabled channels that carry messages. */
async function enabledChannelIds(tx: Tx): Promise<string[]> {
  const { rows } = await tx.query(
    'registry.notify.enabled_ids',
    `SELECT channel_id FROM notify.channels WHERE state = 'enabled' AND kind <> 'heartbeat' ORDER BY channel_id`,
  )
  return rows.map((r) => r.text('channel_id'))
}

export class NotificationChannelCreateKind extends RegistryKind {
  readonly kind = CHANNEL_CREATE_KIND
  readonly actionClass = 'high'

  async bindings(_plan: PlanRecord, c: Body): Promise<ChangedBinding[]> {
    const { rows } = await this.deps.store.query(
      'registry.notify.channel_exists',
      'SELECT 1 FROM notify.channels WHERE channel_id = $1',
      [c.text('channelId')],
    )
    return rows.length === 0 ? [] : [{ binding: 'channel', expected: 'absent', actual: 'exists' }]
  }

  async run(ctx: ExecutionContext, c: Body) {
    const kind = c.oneOf(['webhook', 'email', 'heartbeat'] as const, 'kind')
    return this.effect(async (tx) => {
      await holdAlerts(tx)
      const { rowCount } = await tx.query(
        'registry.kind.notify.channel_create',
        `INSERT INTO notify.channels (channel_id, kind, name, endpoint_host, secret_id, state, revision,
           created_by_operation_id, changed_by_operation_id, quiet_from, quiet_to, quiet_zone)
         VALUES ($1, $6, $2, $3, $4, 'enabled', 1, $5, $5, $7, $8, $9)`,
        [
          c.text('channelId'),
          c.text('name'),
          c.text('endpointHost'),
          c.text('secretId'),
          ctx.operationId,
          kind,
          ...quietOf(c),
        ],
      )
      if (rowCount !== 1) return false
      const after = await enabledChannelIds(tx)
      await announce(tx, ctx, this.deps.clock, after, {
        channelId: c.text('channelId'),
        kind,
        name: c.text('name'),
        change: 'created',
        endpointHost: c.text('endpointHost'),
        ...(kind === 'heartbeat' ? {} : { quietHours: quietWords(...quietOf(c)) }),
      })
      await this.audit(tx, ctx, {
        channelId: c.text('channelId'),
        kind,
        endpointHost: c.text('endpointHost'),
        state: 'enabled',
        quietHours: quietWords(...quietOf(c)),
      })
      await noteOpenAlerts(tx, c.text('channelId'))
      return true
    })
  }

  check(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'registry.kind.notify.channel_create.verify',
      `SELECT 1 FROM notify.channels WHERE channel_id = $1 AND created_by_operation_id = $2 AND state = 'enabled'`,
      [c.text('channelId'), ctx.operationId],
    )
  }

  applied(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'registry.kind.notify.channel_create.reconcile',
      'SELECT 1 FROM notify.channels WHERE channel_id = $1 AND created_by_operation_id = $2',
      [c.text('channelId'), ctx.operationId],
    )
  }
}

export class NotificationChannelChangeKind extends RegistryKind {
  readonly kind = CHANNEL_CHANGE_KIND
  readonly actionClass = 'high'

  async bindings(_plan: PlanRecord, c: Body, expected: Body): Promise<ChangedBinding[]> {
    const { rows } = await this.deps.store.query(
      'registry.notify.channel_revision',
      'SELECT revision FROM notify.channels WHERE channel_id = $1',
      [c.text('channelId')],
    )
    const revision = rows[0]?.int('revision') ?? null
    const want = expected.int('revision')
    return revision === want ? [] : [{ binding: 'revision', expected: want, actual: revision }]
  }

  async run(ctx: ExecutionContext, c: Body) {
    const state = c.oneOf(['enabled', 'disabled'] as const, 'state')
    return this.effect(async (tx) => {
      await holdAlerts(tx)
      const before = await enabledChannelIds(tx)
      const { rows: was } = await tx.query(
        'registry.notify.quiet_before',
        'SELECT quiet_from, quiet_to, quiet_zone FROM notify.channels WHERE channel_id = $1',
        [c.text('channelId')],
      )
      const quietBefore = was[0] === undefined ? null : quietHoursOf(was[0])
      const quietHoursBefore = quietWords(
        quietBefore?.from ?? null,
        quietBefore?.to ?? null,
        quietBefore?.timeZone ?? null,
      )
      const quietHours = quietWords(...quietOf(c))
      const { rows } = await tx.query(
        'registry.kind.notify.channel_change',
        `UPDATE notify.channels
            SET state = $2, endpoint_host = $3, secret_id = $4, revision = revision + 1,
                changed_by_operation_id = $5, quiet_from = $6, quiet_to = $7, quiet_zone = $8
          WHERE channel_id = $1 RETURNING kind, name`,
        [
          c.text('channelId'),
          state,
          c.textOrNull('endpointHost'),
          c.textOrNull('secretId'),
          ctx.operationId,
          ...quietOf(c),
        ],
      )
      const changed = rows[0]
      if (changed === undefined) return false
      const after = await enabledChannelIds(tx)
      await announce(tx, ctx, this.deps.clock, [...new Set([...before, ...after])], {
        channelId: c.text('channelId'),
        kind: changed.text('kind'),
        name: changed.text('name'),
        change: state === 'disabled' ? 'disabled' : 'changed',
        endpointHost: c.textOrNull('endpointHost'),
        ...(changed.text('kind') === 'heartbeat' ? {} : { quietHours, quietHoursBefore }),
      })
      await this.audit(tx, ctx, {
        channelId: c.text('channelId'),
        state,
        endpointHost: c.textOrNull('endpointHost'),
        quietHours,
        quietHoursBefore,
      })
      // What it missed while it was disabled.
      if (state === 'enabled' && !before.includes(c.text('channelId'))) {
        await noteOpenAlerts(tx, c.text('channelId'))
      }
      return true
    })
  }

  check(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'registry.kind.notify.channel_change.verify',
      'SELECT 1 FROM notify.channels WHERE channel_id = $1 AND changed_by_operation_id = $2 AND state = $3',
      [c.text('channelId'), ctx.operationId, c.text('state')],
    )
  }

  applied(ctx: ExecutionContext, c: Body) {
    return this.exists(
      'registry.kind.notify.channel_change.reconcile',
      'SELECT 1 FROM notify.channels WHERE channel_id = $1 AND changed_by_operation_id = $2',
      [c.text('channelId'), ctx.operationId],
    )
  }
}
