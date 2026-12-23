import type { ControlStore } from '@exponetdb/control-store'
import { quoteIdent, sql, TargetError } from '@exponetdb/postgres'
import { brand, type TargetRecord } from '@exponetdb/registry'
import type { RoleLimits } from './contract-types.ts'
import { DiagnosticsError } from './errors.ts'
import { clip } from './findings.ts'
import { type HistoryDeps, historyRead, samplingOf } from './history/sampling.ts'
import { isoOf, onObserver, statsVisible, usText } from './live.ts'

/**
 * The limits of every role that can log in, next to what it used
 * ([performance.md §8](../../../exponetdb-docs/10-observability/performance.md#8-limits-per-role)).
 *
 * The limits and the connections of this moment are read live as the observer, in one statement;
 * what a role used comes from the activity samples of the last 28 days. Nothing is changed here:
 * on a cluster with a node agent a proposal becomes a `postgres.roles.apply` plan, elsewhere the
 * administrator gets its SQL. Only the five time limits are read of a role's settings, because any
 * other setting of a role can hold a secret.
 */
export const ROLE_LIMITS_CAP = 500
export const HISTORY_DAYS = 28
/** A verdict needs a week since the role was first seen, and half of the samples of the last week. */
export const MIN_HISTORY_DAYS = 7
export const MIN_SAMPLES = 1008
/** An open transaction counts as forgotten from this age on; the proposed limit is the same. */
export const FORGOTTEN_TRANSACTION_MS = 300_000
export const IDLE_TRANSACTION_LIMIT = '5min'

type Role = RoleLimits['roles'][number]
type Timeout = Role['timeouts'][number]
type Change = NonNullable<Role['connectionLimitProposal']>

const ROLES = sql`WITH here AS (
  SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()
), used AS (
  SELECT a.usesysid, count(*) AS everywhere,
         count(*) FILTER (WHERE a.datid = (SELECT oid FROM here)) AS here
    FROM pg_catalog.pg_stat_activity a
   WHERE a.backend_type = 'client backend' AND a.pid <> pg_catalog.pg_backend_pid()
   GROUP BY a.usesysid
)
SELECT r.rolname, r.rolsuper, r.rolreplication, r.rolconnlimit,
       coalesce(u.everywhere, 0)::text AS connections, coalesce(u.here, 0)::text AS connections_here,
       (SELECT coalesce(json_agg(json_build_object(
                 'name', split_part(c.setting, '=', 1),
                 'value', substr(c.setting, strpos(c.setting, '=') + 1),
                 'role', s.setrole <> 0, 'database', s.setdatabase <> 0)), '[]'::json)
          FROM pg_catalog.pg_db_role_setting s, unnest(s.setconfig) AS c(setting)
         WHERE s.setrole IN (0, r.oid) AND s.setdatabase IN (0, (SELECT oid FROM here))
           AND split_part(c.setting, '=', 1) IN ('statement_timeout', 'lock_timeout',
                 'idle_in_transaction_session_timeout', 'idle_session_timeout', 'transaction_timeout')
       ) AS timeouts
  FROM pg_catalog.pg_roles r LEFT JOIN used u ON u.usesysid = r.oid
 WHERE r.rolcanlogin
 ORDER BY coalesce(u.everywhere, 0) DESC, r.rolname
 LIMIT $1`

const SERVER = sql`SELECT pg_catalog.current_setting('max_connections') AS max_connections,
       greatest(0, pg_catalog.current_setting('max_connections')::int
         - pg_catalog.current_setting('superuser_reserved_connections')::int
         - pg_catalog.current_setting('reserved_connections')::int) AS usable,
       (SELECT count(*) FROM pg_catalog.pg_stat_activity a
         WHERE a.backend_type = 'client backend' AND a.pid <> pg_catalog.pg_backend_pid())::text AS connections`

export interface RoleFacts {
  readonly name: string
  readonly superuser: boolean
  readonly replication: boolean
  readonly connectionLimit: number
  readonly connectionsNow: number
  readonly connectionsHereNow: number
  readonly timeouts: readonly Timeout[]
}
export interface RoleUse {
  readonly peak: Role['peak']
  /** How long ago the role was first seen in a sample. */
  readonly days: number
  readonly idleTransactions: number
}
export interface UseFacts {
  readonly days: number
  /** Samples of the last seven days: sampling that stopped is no history. */
  readonly recentSamples: number
  readonly incompleteSamples: number
  readonly usableConnections: number
}

/** Twice what was seen and at least five more, in steps of five. */
export function roomFor(peak: number): number {
  return Math.ceil(Math.max(peak * 2, peak + 5) / 5) * 5
}

/** What the numbers say about a role's connection limit, or the reason why they say nothing. */
export function judgeLimit(
  role: RoleFacts,
  use: RoleUse,
  facts: UseFacts,
): { readonly verdict: Role['verdict']; readonly limit: number | null } {
  const nothing = (verdict: Role['verdict']) => ({ verdict, limit: null })
  if (role.name.startsWith('exponetdb_')) return nothing('own_role')
  // PostgreSQL never applies the limit to a superuser.
  if (role.superuser) return nothing('superuser')
  if (role.replication) return nothing('replication')
  if (role.connectionLimit === 0) return nothing('login_blocked')
  const peak = Math.max(use.peak?.connections ?? 0, role.connectionsNow)
  const limit = roomFor(peak)
  if (role.connectionLimit > 0) {
    // Close to a limit is seen at once: it needs no week of history.
    if (peak >= role.connectionLimit * 0.8) {
      return limit > role.connectionLimit && limit < facts.usableConnections
        ? { verdict: 'raise_limit', limit }
        : nothing('limit_nearly_used')
    }
  }
  const days = use.peak === null ? facts.days : use.days
  if (days < MIN_HISTORY_DAYS || facts.recentSamples < MIN_SAMPLES) {
    return nothing('not_enough_samples')
  }
  if (facts.incompleteSamples > 0) return nothing('applications_truncated')
  // The limit counts every database of the server, the samples only this one.
  if (role.connectionsNow > role.connectionsHereNow) return nothing('used_elsewhere')
  if (use.peak === null) return nothing('never_seen')
  if (role.connectionLimit > 0) return nothing('limit_fits')
  return limit < facts.usableConnections
    ? { verdict: 'set_limit', limit }
    : nothing('close_to_server_limit')
}

const TIMEOUT = 'idle_in_transaction_session_timeout'

/** A limit for forgotten transactions: seen at least twice, and nothing stored that decides it. */
export function proposeIdleLimit(role: RoleFacts, use: RoleUse): Change | null {
  if (role.superuser || role.name.startsWith('exponetdb_')) return null
  if (use.idleTransactions < 2 || role.timeouts.some((t) => t.name === TIMEOUT)) return null
  const who = quoteIdent(role.name)
  return {
    value: IDLE_TRANSACTION_LIMIT,
    sql: `ALTER ROLE ${who} SET ${TIMEOUT} = '${IDLE_TRANSACTION_LIMIT}';`,
    rollbackSql: `ALTER ROLE ${who} RESET ${TIMEOUT};`,
  }
}

function limitChange(role: RoleFacts, limit: number | null): Change | null {
  if (limit === null) return null
  const who = quoteIdent(role.name)
  return {
    value: String(limit),
    sql: `ALTER ROLE ${who} CONNECTION LIMIT ${limit};`,
    rollbackSql: `ALTER ROLE ${who} CONNECTION LIMIT ${role.connectionLimit};`,
  }
}

const TIMEOUT_NAMES = [
  'statement_timeout',
  'lock_timeout',
  TIMEOUT,
  'idle_session_timeout',
  'transaction_timeout',
] as const
/** The order in which PostgreSQL lets one stored value win over another. */
const PLACES = ['role_in_database', 'role', 'database', 'all_roles'] as const

/** The value in force of each time limit, from the up to four places it can be stored in. */
export function timeoutsInForce(stored: readonly unknown[]): Timeout[] {
  const found = stored.flatMap((s) => {
    const o = s as { name?: unknown; value?: unknown; role?: unknown; database?: unknown }
    const name = TIMEOUT_NAMES.find((n) => n === o.name)
    if (name === undefined || typeof o.value !== 'string') return []
    const setFor: Timeout['setFor'] = o.role
      ? o.database
        ? 'role_in_database'
        : 'role'
      : o.database
        ? 'database'
        : 'all_roles'
    // Without a unit PostgreSQL reads these five as milliseconds.
    const value = /^[1-9][0-9]*$/.test(o.value) ? `${o.value}ms` : o.value
    return [{ name, value: clip(value, 64), setFor }]
  })
  return TIMEOUT_NAMES.flatMap((name) => {
    const strongest = PLACES.flatMap((p) =>
      found.filter((f) => f.name === name && f.setFor === p),
    )[0]
    return strongest === undefined ? [] : [strongest]
  })
}

/**
 * What each role used in the samples of the last 28 days. An open transaction counts for a role only
 * where a sample leaves no other owner: nothing was running, and every session idle in a
 * transaction was the role's.
 */
async function readUse(store: ControlStore, target: TargetRecord, nowMs: number) {
  return historyRead(store, 'observation.role_limits', async (tx) => {
    const args = [target.targetId, target.generation, new Date(nowMs).toISOString(), HISTORY_DAYS]
    const inRange = `s.target_id = $1 AND s.generation = $2 AND s.outcome = 'ok'
      AND s.sampled_at > $3::timestamptz - make_interval(days => $4) AND s.sampled_at <= $3::timestamptz`
    const all = (
      await tx.query(
        'observation.role_limits.samples',
        `SELECT count(*)::text AS samples,
                count(*) FILTER (WHERE s.sampled_at > $3::timestamptz - make_interval(days => $5))::text AS recent,
                count(*) FILTER (WHERE s.applications_truncated)::text AS incomplete,
                ${usText('min(s.sampled_at)')} AS first,
                coalesce(extract(epoch FROM $3::timestamptz - min(s.sampled_at)) / 86400, 0)::float8::text AS days
           FROM observation.activity_samples s WHERE ${inRange}`,
        [...args, MIN_HISTORY_DAYS],
      )
    ).rows[0]
    const { rows } = await tx.query(
      'observation.role_limits.roles',
      `WITH per_sample AS (
         SELECT a.value->>'role' AS role, s.sampled_at,
                sum((a.value->>'connections')::int) AS connections,
                s.longest_transaction_ms >= $5 AND s.active = 0 AND s.idle_in_transaction > 0
                  AND sum((a.value->>'idleInTransaction')::int) = s.idle_in_transaction AS forgotten
           FROM observation.activity_samples s, jsonb_array_elements(s.applications) AS a(value)
          WHERE ${inRange}
          GROUP BY 1, s.sampled_at, s.longest_transaction_ms, s.active, s.idle_in_transaction)
       SELECT DISTINCT ON (p.role) p.role, p.connections::text AS connections,
              ${usText('p.sampled_at')} AS at,
              (extract(epoch FROM $3::timestamptz - min(p.sampled_at) OVER (PARTITION BY p.role)) / 86400)::float8::text AS days,
              count(*) FILTER (WHERE p.forgotten) OVER (PARTITION BY p.role)::text AS forgotten
         FROM per_sample p ORDER BY p.role, p.connections DESC, p.sampled_at DESC`,
      [...args, FORGOTTEN_TRANSACTION_MS],
    )
    const first = all?.textOrNull('first') ?? null
    return {
      from: first === null ? null : isoOf(first),
      days: Number(all?.text('days') ?? 0),
      samples: Number(all?.text('samples') ?? 0),
      recentSamples: Number(all?.text('recent') ?? 0),
      incompleteSamples: Number(all?.text('incomplete') ?? 0),
      sampling: await samplingOf(tx, 'activity_samples', target, nowMs),
      roles: new Map<string, RoleUse>(
        rows.map((r) => [
          r.text('role'),
          {
            peak: { connections: Number(r.text('connections')), at: isoOf(r.text('at')) },
            days: Number(r.text('days')),
            idleTransactions: Number(r.text('forgotten')),
          },
        ]),
      ),
    }
  })
}

/** `GET /targets/{id}/role-limits`. */
export async function roleLimits(
  deps: HistoryDeps,
  target: TargetRecord,
  nowMs: number = Date.now(),
): Promise<RoleLimits> {
  const { placement } = target
  if (placement === null) throw new DiagnosticsError('TARGET_UNAVAILABLE')
  const live = await onObserver(deps, target, 'role-limits', async (session) => {
    if (!(await statsVisible(session))) throw new DiagnosticsError('CAPABILITY_UNAVAILABLE')
    const server = (await session.query(SERVER))[0]
    if (server === undefined) throw new TargetError('TARGET_SQL_ERROR', 'protocol')
    const rows = await session.query(ROLES, [ROLE_LIMITS_CAP + 1])
    return {
      server: {
        maxConnections: server.int('max_connections'),
        usableConnections: server.int('usable'),
        connectionsNow: server.int('connections'),
      },
      roles: rows.map(
        (r): RoleFacts => ({
          name: r.text('rolname'),
          superuser: r.bool('rolsuper'),
          replication: r.bool('rolreplication'),
          connectionLimit: Math.max(-1, r.int('rolconnlimit')),
          connectionsNow: r.int('connections'),
          connectionsHereNow: r.int('connections_here'),
          timeouts: timeoutsInForce(r.jsonArray('timeouts')),
        }),
      ),
    }
  })
  const used = await readUse(deps.store, target, nowMs)
  const roles = live.roles.slice(0, ROLE_LIMITS_CAP).map((role): Role => {
    const use = used.roles.get(role.name) ?? { peak: null, days: 0, idleTransactions: 0 }
    const { verdict, limit } = judgeLimit(role, use, {
      days: used.days,
      recentSamples: used.recentSamples,
      incompleteSamples: used.incompleteSamples,
      usableConnections: live.server.usableConnections,
    })
    return {
      name: clip(role.name, 63),
      connectionLimit: role.connectionLimit,
      connectionsNow: role.connectionsNow,
      connectionsHereNow: role.connectionsHereNow,
      peak: use.peak,
      timeouts: [...role.timeouts],
      verdict,
      connectionLimitProposal: limitChange(role, limit),
      idleTransactions: use.idleTransactions,
      idleTransactionProposal: proposeIdleLimit(role, use),
    }
  })
  return {
    targetId: brand('tgt', target.targetId),
    clusterId: brand('cls', placement.clusterId),
    managementMode: placement.managementMode,
    server: live.server,
    history: {
      from: used.from,
      samples: used.samples,
      incompleteSamples: used.incompleteSamples,
      sampling: used.sampling,
    },
    roles,
    truncated: live.roles.length > ROLE_LIMITS_CAP,
    source: 'live',
    observedAt: new Date(nowMs).toISOString(),
  }
}
