import type { ControlStore } from '@exponetdb/control-store'
import { type Keyring, readSecret } from '@exponetdb/secrets'
import { deliveryErrorCode, type Fetcher } from './notify.ts'
import { webhookStatusClass } from './webhook-fetch.ts'

/**
 * The sign of life to a watcher outside (self-observability.md §8.4). ExponetDB cannot report its
 * own absence, so it calls an address again and again, and whoever runs it raises the alarm when the
 * calls stop. It is called only while the alarm path works: a watch that hangs is an absence too.
 */

export interface HeartbeatRun {
  readonly called: number
  readonly failed: number
}

export async function callHeartbeats(
  store: ControlStore,
  keyring: Keyring,
  options: { readonly fetch: Fetcher; readonly timeoutMs?: number },
): Promise<HeartbeatRun> {
  const { rows } = await store.query(
    'registry.heartbeat.channels',
    `SELECT channel_id, secret_id FROM notify.channels
      WHERE state = 'enabled' AND kind = 'heartbeat' ORDER BY channel_id LIMIT 32`,
  )
  const outcomes = await Promise.all(
    rows.map(async (row) => {
      const errorCode = await call(store, keyring, row.text('secret_id'), options)
      // After a gap in the calls the failures are counted anew.
      await store.query(
        'registry.heartbeat.record',
        `INSERT INTO notify.heartbeats AS h (channel_id, last_success_at, failing_since, last_error_code)
         VALUES ($1, CASE WHEN $2::text IS NULL THEN clock_timestamp() END,
                 CASE WHEN $2::text IS NOT NULL THEN clock_timestamp() END, $2)
         ON CONFLICT (channel_id) DO UPDATE
           SET last_attempt_at = clock_timestamp(), last_error_code = excluded.last_error_code,
               last_success_at = coalesce(excluded.last_success_at, h.last_success_at),
               failing_since = CASE WHEN excluded.last_error_code IS NOT NULL
                                    THEN coalesce(CASE WHEN h.last_attempt_at > clock_timestamp() - interval '3 minutes'
                                                       THEN h.failing_since END, clock_timestamp()) END`,
        [row.text('channel_id'), errorCode],
      )
      return errorCode
    }),
  )
  return { called: outcomes.length, failed: outcomes.filter((code) => code !== null).length }
}

async function call(
  store: ControlStore,
  keyring: Keyring,
  secretId: string,
  options: { readonly fetch: Fetcher; readonly timeoutMs?: number },
): Promise<string | null> {
  try {
    const sealed: unknown = JSON.parse(
      (
        await readSecret(store, keyring, { secretId: secretId as never, consumer: 'worker' })
      ).toString('utf8'),
    )
    const endpoint = (sealed as { endpoint?: unknown } | null)?.endpoint
    if (typeof endpoint !== 'string') return 'channel_secret_invalid'
    const response = await options.fetch(endpoint, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'user-agent': 'ExponetDB-Heartbeat/1' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    })
    return webhookStatusClass(response.status)
  } catch (error) {
    return deliveryErrorCode(error)
  }
}
