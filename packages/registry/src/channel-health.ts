import type { Queryable, Tx } from '@exponetdb/control-store'

/**
 * How the attempts on each channel went (self-observability.md §8.3, §8.4): one row per channel,
 * written with the outcome of every message and of every call of a heartbeat, read to tell whether
 * the channel works and when the next login may be tried. What was tried with other settings (another
 * revision of the channel) says nothing about the present ones.
 */

export type ChannelKind = 'webhook' | 'email' | 'heartbeat'

/** The mail server refused the login: for good, or until later. */
export const LOGIN_REFUSED = ['mail_login', 'mail_login_later'] as const
/** What may pass by itself: a channel fails for such a reason only when it lasts longer. */
const PASSING = ['timeout', 'unreachable', 'mail_later', 'http_5xx']
/** What may be the fault of one message, not of the channel. */
const OF_ONE_MESSAGE = ['mail_refused', 'http_4xx']

/** Failures this close together are one: several messages of one run met the same minute. */
const SAME_ROUND_SECONDS = 20
const FAILED_ROUNDS = 3
const LASTING_SECONDS = 150
const LASTING_PASSING_SECONDS = 200
/** The calls of a heartbeat fail for so long; after a gap in the calls they are counted anew. */
const HEARTBEAT_LASTING_SECONDS = 240
const HEARTBEAT_GAP_SECONDS = 180

/**
 * The seconds until the next login after `refusals` refused ones in a row, for all messages of the
 * channel together, so that the mail server does not lock the account.
 */
export function loginPauseSeconds(refusals: number, errorCode: string): number {
  if (refusals >= 3) return errorCode === 'mail_login' ? 1800 : 600
  return refusals === 2 ? 120 : 60
}

/** One attempt on a channel, as the settings of `revision` had it. */
export interface ChannelAttempt {
  readonly channelId: string
  readonly revision: number
  /** When it began, as the database wrote it. */
  readonly startedAt: string
  /** The closed code of its failure; null when the other side took it. */
  readonly errorCode: string | null
  /** The message; none for the call of a heartbeat. */
  readonly deliveryId?: string
}

/**
 * Records one attempt. Nothing is recorded when the channel got other settings since, nor when a
 * message is refused that is older than the last success: then it may be the message.
 */
export async function recordAttempt(q: Queryable | Tx, attempt: ChannelAttempt): Promise<void> {
  await q.query(
    'registry.channel_health.record',
    `INSERT INTO notify.channel_health AS h (channel_id, revision, last_attempt_at, last_success_at,
                                             failures, failing_since, last_error_code)
     SELECT c.channel_id, c.revision, $3::timestamptz,
            CASE WHEN $4::text IS NULL THEN $3::timestamptz END,
            CASE WHEN $4::text IS NULL THEN 0 ELSE 1 END,
            CASE WHEN $4::text IS NOT NULL THEN $3::timestamptz END, $4::text
       FROM notify.channels c
      WHERE c.channel_id = $1 AND c.revision = $2
        AND NOT ($4::text IS NOT NULL AND $4::text = ANY ($6::text[])
                 AND EXISTS (SELECT FROM notify.deliveries d JOIN notify.channel_health x USING (channel_id)
                              WHERE d.delivery_id = $5 AND x.revision = c.revision
                                AND d.created_at < x.last_success_at))
     ON CONFLICT (channel_id) DO UPDATE
       SET revision = excluded.revision,
           last_attempt_at = greatest(h.last_attempt_at, excluded.last_attempt_at),
           last_success_at = coalesce(excluded.last_success_at, h.last_success_at),
           last_error_code = excluded.last_error_code,
           (failures, failing_since) = (
             SELECT CASE WHEN excluded.failures = 0 THEN 0
                         WHEN NOT s.goes_on THEN 1
                         WHEN excluded.last_attempt_at < h.last_attempt_at + make_interval(secs => $7) THEN h.failures
                         ELSE h.failures + 1 END,
                    CASE WHEN excluded.failures = 0 THEN NULL
                         WHEN NOT s.goes_on THEN excluded.failing_since
                         ELSE h.failing_since END
               FROM (SELECT h.failures > 0 AND h.revision = excluded.revision
                            AND ($5::text IS NOT NULL
                                 OR excluded.last_attempt_at < h.last_attempt_at + make_interval(secs => $8)) AS goes_on) s)`,
    [
      attempt.channelId,
      attempt.revision,
      attempt.startedAt,
      attempt.errorCode,
      attempt.deliveryId ?? null,
      OF_ONE_MESSAGE,
      SAME_ROUND_SECONDS,
      HEARTBEAT_GAP_SECONDS,
    ],
  )
}

/** An enabled channel and since when nothing goes out through it. */
export interface ChannelWork {
  readonly channelId: string
  readonly kind: ChannelKind
  readonly name: string
  readonly failing: { readonly sinceMs: number; readonly errorCode: string } | null
}

/**
 * Whether the enabled channels work. A message channel fails when three attempts in a row failed
 * over about 3 minutes, whatever messages they carried (a minute more when the reason may pass by
 * itself); a heartbeat when its calls fail for four minutes.
 */
export async function channelWork(q: Queryable): Promise<ChannelWork[]> {
  const { rows } = await q.query(
    'registry.notify.channel_work',
    `SELECT c.channel_id, c.kind, c.name, h.last_error_code,
            (extract(epoch FROM h.failing_since) * 1000)::float8 AS since
       FROM notify.channels c
       LEFT JOIN notify.channel_health h
         ON h.channel_id = c.channel_id AND h.revision = c.revision AND h.failures > 0
        AND (c.kind = 'heartbeat' OR h.failures >= $1)
        AND h.last_attempt_at >= h.failing_since + make_interval(secs =>
              CASE WHEN c.kind = 'heartbeat' THEN $2::float8
                   WHEN h.last_error_code = ANY ($3::text[]) THEN $4::float8 ELSE $5::float8 END)
      WHERE c.state = 'enabled' ORDER BY c.channel_id LIMIT 32`,
    [FAILED_ROUNDS, HEARTBEAT_LASTING_SECONDS, PASSING, LASTING_PASSING_SECONDS, LASTING_SECONDS],
  )
  return rows.map((r) => {
    const since = r.json('since')
    return {
      channelId: r.text('channel_id'),
      kind: r.text('kind') as ChannelKind,
      name: r.text('name'),
      failing:
        typeof since === 'number'
          ? { sinceMs: since, errorCode: r.textOrNull('last_error_code') ?? 'unreachable' }
          : null,
    }
  })
}

/** The channels whose mail server refused the login a short time ago: no message goes there yet. */
export async function pausedChannels(q: Queryable): Promise<string[]> {
  const { rows } = await q.query(
    'registry.channel_health.paused',
    `SELECT h.channel_id, h.failures, h.last_error_code,
            extract(epoch FROM clock_timestamp() - h.last_attempt_at)::float8 AS age
       FROM notify.channel_health h JOIN notify.channels c USING (channel_id, revision)
      WHERE h.last_error_code = ANY ($1::text[])`,
    [[...LOGIN_REFUSED]],
  )
  return rows
    .filter(
      (r) =>
        (r.json('age') as number) < loginPauseSeconds(r.int('failures'), r.text('last_error_code')),
    )
    .map((r) => r.text('channel_id'))
}
