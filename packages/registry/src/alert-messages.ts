import type { InstallationAlert, QuietHours } from '@exponetdb/contracts'
import type { ControlStore, Row, Tx } from '@exponetdb/control-store'
import type { AlertId, Clock, JsonObject } from '@exponetdb/kernel'
import { queueDelivery } from './notify.ts'
import { isQuiet, quietHoursOf, weekDue } from './quiet-hours.ts'

/**
 * What a message channel is told about alerts, and when (self-observability.md §8.3). Every change of
 * an alert is noted for each channel and told in the same transaction, all that waits as one
 * message. In the quiet hours of a channel it waits for their end, unless something critical is among it.
 */

export type AlertEvent = 'alert.opened' | 'alert.escalated' | 'alert.resolved' | 'alert.reminder'

const TS = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

export const ALERT_COLUMNS = `alert_id, code, severity, title, cause, consequence, next_step,
  ${TS('opened_at')} AS opened_at, ${TS('resolved_at')} AS resolved_at`

export function alertOf(row: Row): InstallationAlert {
  return {
    alertId: row.text('alert_id') as AlertId,
    code: row.text('code'),
    severity: row.text('severity') as InstallationAlert['severity'],
    title: row.text('title'),
    cause: row.text('cause'),
    consequence: row.text('consequence'),
    nextStep: row.text('next_step'),
    openedAt: row.text('opened_at'),
    resolvedAt: row.textOrNull('resolved_at'),
  }
}

// ----- the words -----

const UNACKNOWLEDGED = 'Nobody has acknowledged this yet.'
const ACKNOWLEDGE =
  'To end these reminders, acknowledge it in the Web App under Settings, Notifications.'

/** One message in words, ready for a chat or a mail (the webhook's `text`). */
export function alertText(event: string, alert: InstallationAlert): string {
  if (event === 'alert.resolved') return `Over: ${alert.title}`
  const words = `${alert.title} ${alert.cause} ${alert.consequence} Next step: ${alert.nextStep}`
  return event === 'alert.reminder' ? `${UNACKNOWLEDGED} ${words} ${ACKNOWLEDGE}` : words
}

interface Change {
  readonly event: AlertEvent
  readonly alert: InstallationAlert
}

/** A delivery holds 8 KiB with all its fields. */
const TEXT_BYTES = 5000
/** So many alerts are named with their ids; the Web App shows the rest. */
const NAMED = 10

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** The first `max` bytes at most, in whole lines, with how many lines are missing. */
function linesWithin(lines: readonly string[], max: number): string {
  const kept: string[] = []
  let bytes = 0
  for (const line of lines) {
    // As stored: quotes and backslashes are escaped there.
    bytes += Buffer.byteLength(JSON.stringify(line)) + 2
    if (bytes > max) break
    kept.push(line)
  }
  const missing = lines.length - kept.length
  return [...kept, ...(missing === 0 ? [] : [`And ${missing} more, in the Web App.`])].join('\n\n')
}

/** Several changes as one text: with every word when they fit, else shorter. */
function changesText(changes: readonly Change[]): string {
  const label = ({ event, alert }: Change) =>
    `${event === 'alert.reminder' ? 'Still not acknowledged. ' : ''}${alert.severity === 'critical' ? 'Critical' : 'Warning'}`
  const lines = (words: (alert: InstallationAlert) => string) =>
    changes.map((c) =>
      c.alert.resolvedAt === null
        ? `${label(c)}: ${words(c.alert)}`
        : alertText('alert.resolved', c.alert),
    )
  const full = lines((a) => alertText('alert.opened', a))
  return Buffer.byteLength(JSON.stringify(full)) <= TEXT_BYTES
    ? full.join('\n\n')
    : linesWithin(
        lines((a) => `${a.title} Next step: ${a.nextStep}`),
        TEXT_BYTES,
      )
}

/** Critical first, what is over last, else in the order they began. */
const rank = ({ alert }: Change) =>
  alert.resolvedAt !== null ? 2 : alert.severity === 'critical' ? 0 : 1

function messageOf(changes: readonly Change[]): { event: string; payload: JsonObject } {
  const sorted = [...changes].sort(
    (a, b) => rank(a) - rank(b) || (a.alert.alertId < b.alert.alertId ? -1 : 1),
  )
  const [first, ...more] = sorted
  if (first !== undefined && more.length === 0) {
    const event = first.alert.resolvedAt === null ? first.event : 'alert.resolved'
    return {
      event,
      payload: { text: alertText(event, first.alert), alert: { ...first.alert } },
    }
  }
  const n = (r: number) => sorted.filter((c) => rank(c) === r).length
  return {
    event: 'alert.summary',
    payload: {
      critical: n(0),
      warnings: n(1),
      over: n(2),
      text: changesText(sorted),
      alerts: sorted.slice(0, NAMED).map(({ event, alert }) => ({
        event: alert.resolvedAt === null ? event : 'alert.resolved',
        alertId: alert.alertId,
        code: alert.code,
        severity: alert.severity,
        openedAt: alert.openedAt,
        resolvedAt: alert.resolvedAt,
      })),
    },
  }
}

// ----- who is told, and when -----

interface MessageChannel {
  readonly channelId: string
  readonly quiet: QuietHours | null
  readonly addedMs: number
}

async function messageChannels(tx: Tx): Promise<MessageChannel[]> {
  const { rows } = await tx.query(
    'registry.alerts.channels',
    `SELECT channel_id, quiet_from, quiet_to, quiet_zone, created_at FROM notify.channels
      WHERE state = 'enabled' AND kind <> 'heartbeat' ORDER BY channel_id`,
  )
  return rows.map((row) => ({
    channelId: row.text('channel_id'),
    quiet: quietHoursOf(row),
    addedMs: row.date('created_at').getTime(),
  }))
}

/** Notes a change for every channel; one that has not heard of the alert yet hears of it as new. */
export async function noteAlert(tx: Tx, alertId: string, event: AlertEvent): Promise<void> {
  await tx.query(
    'registry.alerts.note',
    `INSERT INTO notify.alert_queue (channel_id, alert_id, event)
     SELECT channel_id, $1, $2 FROM notify.channels WHERE state = 'enabled' AND kind <> 'heartbeat'
      ORDER BY channel_id
     ON CONFLICT (channel_id, alert_id) DO NOTHING`,
    [alertId, event],
  )
}

/** Queues one message per channel with all it has not been told, where it may be told now. */
export async function tellAlerts(tx: Tx, clock: Clock): Promise<void> {
  const { rows: waiting } = await tx.query(
    'registry.alerts.waiting',
    `SELECT q.channel_id, bool_or(a.severity = 'critical') AS critical
       FROM notify.alert_queue q JOIN notify.alerts a USING (alert_id) GROUP BY q.channel_id`,
  )
  if (waiting.length === 0) return
  const channels = new Map((await messageChannels(tx)).map((c) => [c.channelId, c]))
  for (const row of waiting) {
    const channelId = row.text('channel_id')
    const channel = channels.get(channelId)
    if (channel !== undefined && !row.bool('critical') && isQuiet(channel.quiet, clock.nowMs())) {
      continue
    }
    // Another worker may tell the same at this moment: only who takes a row out tells it.
    const { rows: taken } = await tx.query(
      'registry.alerts.take',
      'DELETE FROM notify.alert_queue WHERE channel_id = $1 RETURNING alert_id, event',
      [channelId],
    )
    // A channel that is disabled by now is told nothing.
    if (channel === undefined || taken.length === 0) continue
    const events = new Map(taken.map((t) => [t.text('alert_id'), t.text('event') as AlertEvent]))
    const { rows: alerts } = await tx.query(
      'registry.alerts.taken',
      `SELECT ${ALERT_COLUMNS} FROM notify.alerts WHERE alert_id = ANY ($1::text[])`,
      [[...events.keys()]],
    )
    const { event, payload } = messageOf(
      alerts.map((a) => ({
        event: events.get(a.text('alert_id')) ?? 'alert.opened',
        alert: alertOf(a),
      })),
    )
    await queueDelivery(tx, clock, channelId, event, payload)
  }
}

// ----- reminders and the weekly message -----

const HOUR = 3600
/** Hours after the alert became critical, after the first reminder, and after every later one. */
const REMINDER_SECONDS = [HOUR, 3 * HOUR, 24 * HOUR] as const

/** Reminds of every open critical alert that nobody acknowledged since it became critical. */
export async function remindOfAlerts(
  store: ControlStore,
  clock: Clock,
  options: { readonly afterSeconds?: readonly [number, number, number] } = {},
): Promise<number> {
  return store.transaction('registry.alerts.remind', async (tx) => {
    const { rows } = await tx.query(
      'registry.alerts.unacknowledged',
      `SELECT a.alert_id FROM notify.alerts a
        WHERE a.state = 'open' AND a.severity = 'critical' AND a.clear_since IS NULL
          AND coalesce(a.reminded_at, a.escalated_at, a.opened_at) <= clock_timestamp() - make_interval(secs =>
                CASE a.reminders WHEN 0 THEN $1::int WHEN 1 THEN $2::int ELSE $3::int END)
          AND NOT EXISTS (
            SELECT FROM notify.notifications n JOIN notify.acknowledgements k USING (notification_id)
             WHERE n.kind = 'installation.alert' AND n.subject -> 'alert' ->> 'alertId' = a.alert_id
               AND n.subject -> 'alert' ->> 'severity' = 'critical')
        ORDER BY a.alert_id FOR UPDATE OF a SKIP LOCKED`,
      [...(options.afterSeconds ?? REMINDER_SECONDS)],
    )
    for (const row of rows) {
      const alertId = row.text('alert_id')
      await tx.query(
        'registry.alerts.reminded',
        `UPDATE notify.alerts SET reminders = reminders + 1, reminded_at = clock_timestamp()
          WHERE alert_id = $1`,
        [alertId],
      )
      await noteAlert(tx, alertId, 'alert.reminder')
    }
    await tellAlerts(tx, clock)
    return rows.length
  })
}

const inWords = (date: string) =>
  new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeZone: 'UTC' }).format(
    Date.parse(`${date}T00:00:00Z`),
  )

/**
 * The weekly message of every channel, so that silence is noticed. Call it only while the watch and
 * the delivery work: it says that they do.
 */
export async function sendWeekly(store: ControlStore, clock: Clock): Promise<number> {
  return store.transaction('registry.alerts.weekly', async (tx) => {
    const nowMs = clock.nowMs()
    let sent = 0
    for (const channel of await messageChannels(tx)) {
      const week = weekDue(nowMs, channel.addedMs, channel.quiet?.timeZone ?? 'UTC')
      if (week === undefined || isQuiet(channel.quiet, nowMs)) continue
      const { rowCount } = await tx.query(
        'registry.alerts.weekly_once',
        `INSERT INTO notify.weekly_messages (channel_id, week) VALUES ($1, $2::text::date)
         ON CONFLICT DO NOTHING`,
        [channel.channelId, week.monday],
      )
      if (rowCount !== 1) continue
      sent++
      const { rows: open } = await tx.query(
        'registry.alerts.weekly_open',
        `SELECT ${ALERT_COLUMNS} FROM notify.alerts WHERE state = 'open'
          ORDER BY (severity = 'critical') DESC, alerts.opened_at, alert_id`,
      )
      const { rows: past } = await tx.query(
        'registry.alerts.weekly_past',
        `SELECT count(*)::int AS n FROM notify.alerts WHERE opened_at > clock_timestamp() - interval '7 days'`,
      )
      const lastDays = past[0]?.int('n') ?? 0
      const alerts = open.map(alertOf)
      await queueDelivery(tx, clock, channel.channelId, 'notify.weekly', {
        open: alerts.length,
        text: [
          alerts.length === 0
            ? 'All is well: ExponetDB is watching, and no alert is open.'
            : `ExponetDB is watching. ${count(alerts.length, 'alert is', 'alerts are')} open:`,
          ...(alerts.length === 0
            ? []
            : [
                linesWithin(
                  alerts.map(
                    (a) => `${a.severity === 'critical' ? 'Critical' : 'Warning'}: ${a.title}`,
                  ),
                  4000,
                ),
              ]),
          `In the last 7 days ${count(lastDays, 'alert', 'alerts')} began.`,
          `The next message like this comes on ${inWords(week.nextMonday)}. If it does not come, look at ExponetDB: then it is gone, or this channel no longer works.`,
        ].join('\n\n'),
      })
    }
    return sent
  })
}
