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
/** What is never the fault of one message. A receiver that cuts the connection may dislike the message. */
const OF_THE_CHANNEL: readonly string[] = [
  ...LOGIN_REFUSED,
  'mail_tls',
  'address_refused',
  'channel_secret_invalid',
  'channel_unconfigured',
  'channel_disabled',
]
export const mayBeTheMessage = (errorCode: string): boolean => !OF_THE_CHANNEL.includes(errorCode)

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
  /** The call of a heartbeat: after a gap in the calls the failures are counted anew. */
  readonly call?: boolean
}

/**
 * Records one attempt, unless the channel got other settings since or a newer attempt succeeded.
 */
export async function recordAttempt(q: Queryable | Tx, attempt: ChannelAttempt): Promise<void> {
  await q.query(
    'registry.channel_health.record',
    `INSERT INTO notify.channel_health AS h (channel_id, revision, last_attempt_at, last_success_at,
                                             failures, counted_at, failing_since, last_error_code, logins_refused, tests)
     SELECT c.channel_id, c.revision, a.at, CASE WHEN a.code IS NULL THEN a.at END,
            CASE WHEN a.code IS NULL THEN 0 ELSE 1 END, a.at,
            CASE WHEN a.code IS NOT NULL THEN a.at END, a.code,
            CASE WHEN a.code = ANY ($6::text[]) THEN 1 ELSE 0 END, 0
       FROM notify.channels c, (SELECT $3::timestamptz AS at, $4::text AS code) a
      WHERE c.channel_id = $1 AND c.revision = $2
     ON CONFLICT (channel_id) DO UPDATE
       SET (revision, last_attempt_at, last_success_at, failures, counted_at, failing_since, last_error_code,
            logins_refused, tests) = (
             SELECT excluded.revision, greatest(h.last_attempt_at, excluded.last_attempt_at),
                    coalesce(excluded.last_success_at, CASE WHEN s.same THEN h.last_success_at END),
                    CASE WHEN s.goes_on THEN h.failures + CASE WHEN s.new_round THEN 1 ELSE 0 END
                         ELSE excluded.failures END,
                    CASE WHEN s.goes_on AND NOT s.new_round THEN h.counted_at ELSE excluded.counted_at END,
                    CASE WHEN s.goes_on THEN h.failing_since ELSE excluded.failing_since END,
                    excluded.last_error_code,
                    CASE WHEN s.goes_on THEN h.logins_refused ELSE 0 END + excluded.logins_refused,
                    -- It works again after it failed for long: what waits now is tested anew.
                    CASE WHEN s.same AND NOT (excluded.failures = 0 AND h.failures >= $9) THEN h.tests ELSE 0 END
               FROM (SELECT h.revision = excluded.revision AS same,
                            h.revision = excluded.revision AND h.failures > 0 AND excluded.failures > 0
                              AND (NOT $5::boolean
                                   OR excluded.last_attempt_at < h.last_attempt_at + make_interval(secs => $8)) AS goes_on,
                            excluded.last_attempt_at >= h.counted_at + make_interval(secs => $7) AS new_round) s)
       WHERE excluded.failures = 0 OR h.revision <> excluded.revision OR h.last_success_at IS NULL
             OR excluded.last_attempt_at >= h.last_success_at`,
    [
      attempt.channelId,
      attempt.revision,
      attempt.startedAt,
      attempt.errorCode,
      attempt.call ?? false,
      [...LOGIN_REFUSED],
      SAME_ROUND_SECONDS,
      HEARTBEAT_GAP_SECONDS,
      FAILED_ROUNDS,
    ],
  )
}

/** What is known of the channel when an attempt with a message ended; the row stays locked. */
export interface HealthBefore {
  /** Its last attempts failed, or nothing was tried with its present settings. */
  readonly doubtful: boolean
  /** The message is older than the last success, so its failure says little about the channel. */
  readonly older: boolean
}

export async function healthBefore(
  tx: Tx,
  channelId: string,
  deliveryId: string,
): Promise<HealthBefore> {
  const { rows } = await tx.query(
    'registry.channel_health.before',
    `SELECT h.failures > 0 AS failing, coalesce(d.created_at < h.last_success_at, false) AS older
       FROM notify.channel_health h JOIN notify.channels c USING (channel_id, revision), notify.deliveries d
      WHERE h.channel_id = $1 AND d.delivery_id = $2 FOR UPDATE OF h`,
    [channelId, deliveryId],
  )
  const [row] = rows
  return { doubtful: row?.bool('failing') ?? true, older: row?.bool('older') ?? false }
}

/** The pause before the next test message, by how many went out since the channel last failed. */
const TEST_PAUSE_SECONDS = [60, 300, 3600, 12 * 3600]
/** At most so long while a message has only just begun to fail. */
const TEST_PAUSE_NEW_SECONDS = 300

/**
 * The channels that count as working although messages older than the last success failed since the
 * last test message. Only a new message can tell whether they are at fault or the channel.
 */
export async function untoldChannels(q: Queryable, testEvent: string): Promise<string[]> {
  const { rows } = await q.query(
    'registry.channel_health.untold',
    `SELECT h.channel_id
       FROM notify.channel_health h JOIN notify.channels c USING (channel_id, revision)
       JOIN notify.deliveries d USING (channel_id)
      WHERE c.state = 'enabled' AND h.failures = 0 AND d.status = 'failed' AND NOT d.payload ? 'again'
        AND d.event <> $1 AND d.last_error_code <> ALL ($2::text[]) AND d.created_at < h.last_success_at
        AND d.last_attempt_at > coalesce(h.tested_at, '-infinity')
        AND NOT EXISTS (SELECT FROM notify.deliveries t
                         WHERE t.channel_id = h.channel_id AND t.event = $1 AND t.status IN ('pending', 'failed')
                           AND t.created_at >= h.last_success_at)
      GROUP BY h.channel_id, h.tested_at, h.tests
     HAVING h.tested_at IS NULL OR h.tested_at < clock_timestamp() - make_interval(secs =>
              least(($3::float8[])[least(h.tests + 1, cardinality($3::float8[]))],
                    CASE WHEN min(d.attempts) <= 3 THEN $4::float8 END))
      ORDER BY h.channel_id`,
    [testEvent, OF_THE_CHANNEL, TEST_PAUSE_SECONDS, TEST_PAUSE_NEW_SECONDS],
  )
  return rows.map((r) => r.text('channel_id'))
}

export async function recordTested(tx: Tx, channelId: string): Promise<void> {
  await tx.query(
    'registry.channel_health.tested',
    `UPDATE notify.channel_health
        SET tests = CASE WHEN tested_at > clock_timestamp() - interval '1 day' THEN tests + 1 ELSE 1 END,
            tested_at = clock_timestamp()
      WHERE channel_id = $1`,
    [channelId],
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
    `SELECT h.channel_id, h.logins_refused, h.last_error_code,
            extract(epoch FROM clock_timestamp() - h.last_attempt_at)::float8 AS age
       FROM notify.channel_health h JOIN notify.channels c USING (channel_id, revision)
      WHERE h.last_error_code = ANY ($1::text[])`,
    [[...LOGIN_REFUSED]],
  )
  return rows
    .filter(
      (r) =>
        (r.json('age') as number) <
        loginPauseSeconds(r.int('logins_refused'), r.text('last_error_code')),
    )
    .map((r) => r.text('channel_id'))
}
