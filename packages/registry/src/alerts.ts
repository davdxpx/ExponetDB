import type { AlertCode, InstallationAlert } from '@exponetdb/contracts'
import type { ControlStore, Queryable } from '@exponetdb/control-store'
import { type Clock, newId } from '@exponetdb/kernel'
import {
  ACKNOWLEDGED,
  ALERT_COLUMNS,
  type AlertEvent,
  alertOf,
  holdAlerts,
  noteAlert,
  tellAlerts,
} from './alert-messages.ts'
import { holdRows } from './holds.ts'
import { ownersAndAdmins, recordInProduct } from './notify.ts'

/**
 * The alerts of the self-watch (self-monitoring, 2026-12; self-observability.md
 * §8). The worker evaluates what fails now; this module keeps one open alert
 * per condition and announces its opening, a rise of its severity and its end:
 * an in-product notification to every owner and admin, and one message on every
 * enabled external channel (alert-messages.ts), in the transaction that changes the alert.
 *
 * Nothing here is audited on purpose: an alert must still go out while the
 * audit chain cannot be written.
 */

/** Something that fails now, as the self-watch evaluated it. */
export interface AlertCondition {
  readonly code: AlertCode
  /** One open alert per key: the code and what it is about. */
  readonly key: string
  readonly severity: 'warning' | 'critical'
  readonly subject:
    | { readonly kind: 'installation' }
    | { readonly kind: 'node' | 'cluster' | 'repository'; readonly id: string }
  readonly title: string
  readonly cause: string
  readonly consequence: string
  readonly nextStep: string
}

/** One evaluation: what fails, and which keys it could not judge (their alerts stay as they are). */
export interface AlertEvaluation {
  readonly conditions: readonly AlertCondition[]
  readonly undecided: ReadonlySet<string>
}

/** How long a condition must be gone before its alert ends, so one good answer is no all-clear. */
export const ALERT_CLEAR_SECONDS = 120
/**
 * The same for an alert that comes and goes: by how often it opened within 24 hours, this time
 * included. It stays open then instead of raising a new alarm each time.
 */
const CLEAR_SECONDS_BY_OPENINGS = [ALERT_CLEAR_SECONDS, 600, 1800, 3600] as const

export interface AlertRound {
  readonly opened: number
  readonly escalated: number
  readonly resolved: number
  /** The codes of conditions that were faulty and are told as such. */
  readonly faulty: readonly string[]
}

/** The open alerts, critical first, then newest first. */
export async function listOpenAlerts(q: Queryable, limit = 100): Promise<InstallationAlert[]> {
  const { rows } = await q.query(
    'registry.alerts.open',
    `SELECT ${ALERT_COLUMNS} FROM notify.alerts WHERE state = 'open'
      ORDER BY (severity = 'critical') DESC, opened_at DESC, alert_id DESC LIMIT $1`,
    [limit],
  )
  return rows.map(alertOf)
}

/**
 * Names of servers, clusters and paths come from outside: characters that break a line, hide or
 * turn text are written as their code points, so a name cannot pretend to be a sentence of ours.
 */
function plain(text: string, max: number, maxBytes: number): string {
  const shown = text.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (c) => `<U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}>`,
  )
  // Cut also by its size as stored: a text that is too large would undo the whole round.
  let kept = ''
  let bytes = 0
  for (const c of shown) {
    bytes += Buffer.byteLength(JSON.stringify(c)) - 2
    if (bytes > maxBytes || kept.length + c.length > max) break
    kept += c
  }
  return kept
}

const worded = (c: AlertCondition): AlertCondition => ({
  ...c,
  title: plain(c.title, 200, 500),
  cause: plain(c.cause, 600, 850),
  consequence: plain(c.consequence, 600, 850),
  nextStep: plain(c.nextStep, 600, 850),
})

const CODE = /^[a-z][a-z0-9_]{0,63}$/
const isCode = (code: unknown) => typeof code === 'string' && CODE.test(code)
const SUBJECT_ID = /^[a-z]{3}_[0-7][0-9A-HJKMNP-TV-Z]{25}$/
const SUBJECTS: readonly string[] = ['installation', 'node', 'cluster', 'repository']
const SEVERITIES: readonly string[] = ['warning', 'critical']
const FAULTY: AlertCode = 'maintenance_failing'

/**
 * What the table refuses would undo the round and silence every other alert of it. So a condition
 * that is faulty in any part is told as one that says so, by its code, in the place of its own.
 */
function sound(given: AlertCondition): {
  readonly condition: AlertCondition
  readonly ok: boolean
} {
  try {
    const c = worded(given)
    const texts = [c.title, c.cause, c.consequence, c.nextStep]
    const known =
      SEVERITIES.includes(c.severity) &&
      SUBJECTS.includes(c.subject.kind) &&
      (c.subject.kind === 'installation' || SUBJECT_ID.test(c.subject.id))
    if (keyed(c) && known && texts.every((t) => t.trim() !== '')) return { condition: c, ok: true }
  } catch {
    // A part of it is missing: below.
  }
  const code = isCode(given?.code) ? given.code : FAULTY
  return {
    ok: false,
    condition: {
      code,
      key: keyed(given) ? given.key : `${code}:faulty`,
      // Only what is known to be critical: an open alert never goes back to a warning.
      severity: given?.severity === 'critical' ? 'critical' : 'warning',
      subject: { kind: 'installation' },
      title: `ExponetDB found a problem (${code}) but cannot describe it.`,
      cause:
        'The text of this alert is faulty. That is an error in ExponetDB; the problem is real.',
      consequence: 'What is affected is not known from this alert.',
      nextStep:
        'Look at Overview, Infrastructure and Backups in the Web App for what the code names, and update ExponetDB to the newest release.',
    },
  }
}

const keyed = (c: AlertCondition | undefined) =>
  isCode(c?.code) && typeof c?.key === 'string' && /^\P{Cc}{1,256}$/u.test(c.key)

/** Brings the stored alerts in line with one evaluation and announces every change. */
export async function applyAlertEvaluation(
  store: ControlStore,
  clock: Clock,
  evaluation: AlertEvaluation,
  options: {
    readonly clearSeconds?: number
    /** Since when the watch runs without a gap: what it did not watch counts for no all-clear. */
    readonly watchingSinceMs?: number
  } = {},
): Promise<AlertRound> {
  const checked = evaluation.conditions.map(sound)
  const faulty = checked.flatMap(({ condition, ok }) => (ok ? [] : [condition.code]))
  const wanted = new Map(checked.map(({ condition }) => [condition.key, condition]))
  return store.transaction('registry.alerts.apply', async (tx) => {
    await holdAlerts(tx)
    // The people told, held before any other row (REV-BG R9-1).
    const people = await ownersAndAdmins(tx, { admins: true })
    const hold = await holdRows(tx, { identities: people })
    const { rows } = await tx.query(
      'registry.alerts.lock_open',
      `SELECT alert_id, dedup_key, severity, clear_since IS NOT NULL AS clearing,
              was_gone OR coalesce(clear_since <= since.settled, false) AND to_timestamp($3) <= since.settled
                AS was_gone,
              coalesce(reminded_at, escalated_at, opened_at) <= clock_timestamp() - interval '1 hour'
                AS told_long_ago,
              to_timestamp($3) <= since.settled AS settled,
              coalesce(clear_since <= since.over, false) AND to_timestamp($3) <= since.over AS over
         FROM notify.alerts a
         CROSS JOIN LATERAL (
           SELECT clock_timestamp() - make_interval(secs => $2) AS settled,
                  clock_timestamp() - make_interval(secs => ($1::int[])[least(
                    (SELECT count(*) FROM notify.alerts b
                      WHERE b.dedup_key = a.dedup_key AND b.opened_at > a.opened_at - interval '24 hours'),
                    cardinality($1::int[]))]) AS over) since
        WHERE state = 'open' ORDER BY alert_id FOR UPDATE OF a`,
      [
        options.clearSeconds === undefined
          ? [...CLEAR_SECONDS_BY_OPENINGS]
          : [options.clearSeconds],
        ALERT_CLEAR_SECONDS,
        (options.watchingSinceMs ?? 0) / 1000,
      ],
    )
    const tellPeople = async (event: AlertEvent, alert: InstallationAlert) => {
      await recordInProduct(tx, hold, clock, {
        kind: event === 'alert.resolved' ? 'installation.alert_resolved' : 'installation.alert',
        recipients: people,
        subject: {
          grantId: null,
          activationId: null,
          targetId: null,
          targetPath: null,
          tier: null,
          rules: [],
          expiresAt: null,
          activatedBy: null,
          riskTier: null,
          notificationMode: null,
          alert,
        },
      })
    }
    const announce = async (event: AlertEvent, alert: InstallationAlert) => {
      await tellPeople(event, alert)
      await noteAlert(tx, alert.alertId, event)
    }
    let opened = 0
    let escalated = 0
    let resolved = 0
    for (const row of rows) {
      const key = row.text('dedup_key')
      const alertId = row.text('alert_id')
      const condition = wanted.get(key)
      wanted.delete(key)
      if (condition === undefined) {
        // Not judged now: it is neither confirmed nor over, and a started all-clear begins anew.
        const undecided = evaluation.undecided.has(key)
        if (undecided && !row.bool('clearing')) {
          // A watch that runs and cannot judge it has not found it over: the reminders go on.
          if (row.bool('settled') && !row.bool('was_gone')) {
            await tx.query(
              'registry.alerts.not_over',
              'UPDATE notify.alerts SET seen_at = clock_timestamp() WHERE alert_id = $1',
              [alertId],
            )
          }
          continue
        }
        if (!undecided && row.bool('clearing') && !row.bool('over')) {
          // Kept, so that a gap in the watch right after it does not make it forgotten.
          if (row.bool('was_gone')) {
            await tx.query(
              'registry.alerts.gone',
              'UPDATE notify.alerts SET was_gone = true WHERE alert_id = $1 AND NOT was_gone',
              [alertId],
            )
          }
          continue
        }
        const { rows: changed } = await tx.query(
          'registry.alerts.clear',
          undecided
            ? `UPDATE notify.alerts SET clear_since = NULL, was_gone = ${row.bool('was_gone')}
                WHERE alert_id = $1 RETURNING ${ALERT_COLUMNS}`
            : row.bool('over')
              ? `UPDATE notify.alerts SET state = 'resolved' WHERE alert_id = $1 RETURNING ${ALERT_COLUMNS}`
              : `UPDATE notify.alerts SET clear_since = clock_timestamp() WHERE alert_id = $1 RETURNING ${ALERT_COLUMNS}`,
          [alertId],
        )
        if (!undecided && row.bool('over') && changed[0] !== undefined) {
          resolved++
          await announce('alert.resolved', alertOf(changed[0]))
        }
        continue
      }
      if (condition.severity === 'critical' && row.text('severity') === 'warning') {
        const { rows: changed } = await tx.query(
          'registry.alerts.escalate',
          `UPDATE notify.alerts SET severity = 'critical', title = $2, cause = $3, consequence = $4,
                  next_step = $5, clear_since = NULL, was_gone = false, seen_at = clock_timestamp()
            WHERE alert_id = $1 RETURNING ${ALERT_COLUMNS}`,
          [alertId, condition.title, condition.cause, condition.consequence, condition.nextStep],
        )
        if (changed[0] !== undefined) {
          escalated++
          await announce('alert.escalated', alertOf(changed[0]))
        }
      } else {
        await tx.query(
          'registry.alerts.seen',
          `UPDATE notify.alerts SET clear_since = NULL, was_gone = false, seen_at = clock_timestamp()
            WHERE alert_id = $1`,
          [alertId],
        )
        // Somebody had acknowledged it, it was gone, and it is back: there is something new to
        // acknowledge, and the reminders begin anew. It is told outside like a new alert, but when
        // it was told there within the hour, the first reminder at the end of that hour does it.
        if (row.bool('was_gone')) {
          const { rows: returned } = await tx.query(
            'registry.alerts.returned',
            `UPDATE notify.alerts a
                SET returned_at = clock_timestamp(), reminders = 0,
                    reminded_at = CASE WHEN $2 THEN clock_timestamp() ELSE reminded_at END
              WHERE alert_id = $1 AND severity = 'critical' AND ${ACKNOWLEDGED}
              RETURNING ${ALERT_COLUMNS}`,
            [alertId, row.bool('told_long_ago')],
          )
          if (returned[0] !== undefined) {
            const alert = alertOf(returned[0])
            await (row.bool('told_long_ago') ? announce : tellPeople)('alert.opened', alert)
          }
        }
      }
    }
    for (const c of wanted.values()) {
      // A second worker whose lease overlapped may have opened it: the open one stands.
      const { rows: inserted } = await tx.query(
        'registry.alerts.open_new',
        `INSERT INTO notify.alerts (alert_id, code, dedup_key, severity, subject_kind, subject_id,
           title, cause, consequence, next_step, seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, clock_timestamp())
         ON CONFLICT (dedup_key) WHERE state = 'open' DO NOTHING RETURNING ${ALERT_COLUMNS}`,
        [
          newId('alr', clock.nowMs()),
          c.code,
          c.key,
          c.severity,
          c.subject.kind,
          c.subject.kind === 'installation' ? null : c.subject.id,
          c.title,
          c.cause,
          c.consequence,
          c.nextStep,
        ],
      )
      if (inserted[0] !== undefined) {
        opened++
        await announce('alert.opened', alertOf(inserted[0]))
      }
    }
    // Also what waited for the end of quiet hours.
    await tellAlerts(tx, clock)
    return { opened, escalated, resolved, faulty }
  })
}
