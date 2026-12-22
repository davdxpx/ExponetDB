import type { AlertCode, InstallationAlert } from '@exponetdb/contracts'
import type { ControlStore, Queryable } from '@exponetdb/control-store'
import { type AlertId, type Clock, newId } from '@exponetdb/kernel'
import { holdRows } from './holds.ts'
import { ownersAndAdmins, queueExternal, recordInProduct } from './notify.ts'

/**
 * The alerts of the self-watch (self-monitoring, 2026-12; self-observability.md
 * §8). The worker evaluates what fails now; this module keeps one open alert
 * per condition and announces its opening, a rise of its severity and its end:
 * an in-product notification to every owner and admin and a delivery on every
 * enabled external channel, in the transaction that changes the alert.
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

export interface AlertRound {
  readonly opened: number
  readonly escalated: number
  readonly resolved: number
}

const TS = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

const COLUMNS = `alert_id, code, severity, title, cause, consequence, next_step,
  ${TS('opened_at')} AS opened_at, ${TS('resolved_at')} AS resolved_at`

function alertOf(row: Awaited<ReturnType<Queryable['query']>>['rows'][number]): InstallationAlert {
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

/** The open alerts, critical first, then newest first. */
export async function listOpenAlerts(q: Queryable, limit = 100): Promise<InstallationAlert[]> {
  const { rows } = await q.query(
    'registry.alerts.open',
    `SELECT ${COLUMNS} FROM notify.alerts WHERE state = 'open'
      ORDER BY (severity = 'critical') DESC, opened_at DESC, alert_id DESC LIMIT $1`,
    [limit],
  )
  return rows.map(alertOf)
}

/** One message in words, ready for a chat or a mail (the webhook's `text`). */
export function alertText(event: string, alert: InstallationAlert): string {
  return event === 'alert.resolved'
    ? `Over: ${alert.title}`
    : `${alert.title} ${alert.cause} ${alert.consequence} Next step: ${alert.nextStep}`
}

/**
 * Names of servers, clusters and paths come from outside: characters that break a line, hide or
 * turn text are written as their code points, so a name cannot pretend to be a sentence of ours.
 */
function plain(text: string, max: number): string {
  return text
    .replace(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      (c) => `<U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}>`,
    )
    .slice(0, max)
}

const worded = (c: AlertCondition): AlertCondition => ({
  ...c,
  title: plain(c.title, 200),
  cause: plain(c.cause, 600),
  consequence: plain(c.consequence, 600),
  nextStep: plain(c.nextStep, 600),
})

/** Brings the stored alerts in line with one evaluation and announces every change. */
export async function applyAlertEvaluation(
  store: ControlStore,
  clock: Clock,
  evaluation: AlertEvaluation,
  options: { readonly clearSeconds?: number } = {},
): Promise<AlertRound> {
  const wanted = new Map(evaluation.conditions.map((c) => [c.key, worded(c)]))
  return store.transaction('registry.alerts.apply', async (tx) => {
    // The people told, held before anything else is locked (REV-BG R9-1).
    const people = await ownersAndAdmins(tx, { admins: true })
    const hold = await holdRows(tx, { identities: people })
    const { rows } = await tx.query(
      'registry.alerts.lock_open',
      `SELECT alert_id, dedup_key, severity, clear_since IS NOT NULL AS clearing,
              coalesce(clear_since <= clock_timestamp() - make_interval(secs => $1), false) AS over
         FROM notify.alerts WHERE state = 'open' ORDER BY alert_id FOR UPDATE`,
      [options.clearSeconds ?? ALERT_CLEAR_SECONDS],
    )
    const announce = async (
      event: 'alert.opened' | 'alert.escalated' | 'alert.resolved',
      alert: InstallationAlert,
    ) => {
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
      await queueExternal(tx, hold, clock, {
        event,
        grantId: null,
        activationId: null,
        payload: { text: alertText(event, alert), alert: { ...alert } },
      })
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
        if (undecided && !row.bool('clearing')) continue
        if (!undecided && row.bool('clearing') && !row.bool('over')) continue
        const { rows: changed } = await tx.query(
          'registry.alerts.clear',
          undecided
            ? `UPDATE notify.alerts SET clear_since = NULL WHERE alert_id = $1 RETURNING ${COLUMNS}`
            : row.bool('over')
              ? `UPDATE notify.alerts SET state = 'resolved' WHERE alert_id = $1 RETURNING ${COLUMNS}`
              : `UPDATE notify.alerts SET clear_since = clock_timestamp() WHERE alert_id = $1 RETURNING ${COLUMNS}`,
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
                  next_step = $5, clear_since = NULL
            WHERE alert_id = $1 RETURNING ${COLUMNS}`,
          [alertId, condition.title, condition.cause, condition.consequence, condition.nextStep],
        )
        if (changed[0] !== undefined) {
          escalated++
          await announce('alert.escalated', alertOf(changed[0]))
        }
      } else if (row.bool('clearing')) {
        await tx.query(
          'registry.alerts.unclear',
          'UPDATE notify.alerts SET clear_since = NULL WHERE alert_id = $1',
          [alertId],
        )
      }
    }
    for (const c of wanted.values()) {
      // A second worker whose lease overlapped may have opened it: the open one stands.
      const { rows: inserted } = await tx.query(
        'registry.alerts.open_new',
        `INSERT INTO notify.alerts (alert_id, code, dedup_key, severity, subject_kind, subject_id,
           title, cause, consequence, next_step)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (dedup_key) WHERE state = 'open' DO NOTHING RETURNING ${COLUMNS}`,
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
    return { opened, escalated, resolved }
  })
}
