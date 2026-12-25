import { connect as connectTcp, isIP } from 'node:net'
import { checkServerIdentity, connect as connectTls, type PeerCertificate } from 'node:tls'
import pg from 'pg'
import Cursor from 'pg-cursor'
import { type AdmittedRead, isAdmittedRead, type RawRead, type ReadField } from './admitted-read.ts'
import type { CircuitBreaker, ConnectionBudget } from './budget.ts'
import {
  type AdmittedCheck,
  type CheckOutcome,
  isAdmittedCheck,
  judgeCheck,
  MAX_CHECK_ROWS,
} from './checks.ts'
import { mapDriverError, TargetError } from './errors.ts'
import { isReviewedStatement, type ReviewedStatement } from './reviewed.ts'
import { TargetRow } from './rows.ts'
import { isTrustedSql, quoteLiteral, sql, type TrustedSql } from './sql.ts'
import { majorOf, type SupportedMajor } from './versions.ts'

/**
 * Verified sessions to managed targets ([postgres-adapter.md §3](../../../exponetdb-docs/03-database-model/postgres-adapter.md#3-driver-and-connections),
 * [credentials-and-roles.md §6](../../../exponetdb-docs/03-database-model/credentials-and-roles.md#6-tls-to-managed-clusters)).
 *
 * - TLS is always `verify-full`: the endpoint's CA bundle only (never the
 *   system store), certificate verification on, and the certificate's names
 *   checked against the endpoint's `tlsServerName`. There is no option to
 *   relax it and no plaintext fallback.
 * - The password goes only into a SCRAM exchange (bound to the TLS
 *   connection when the server offers SCRAM-SHA-256-PLUS); a request for a
 *   cleartext or MD5 password is refused before anything is sent.
 * - The session pins its settings in the startup packet (`search_path`
 *   empty, UTC, ISO dates, timeouts), so nothing the server or a role
 *   default says changes how engine SQL is read.
 * - Guards run before the session is handed out: TLS really in use
 *   (`pg_stat_ssl`), `system_identifier` of the cluster, the database name,
 *   the server version; the identity marker for write-capable paths.
 * - Only `TrustedSql` is executed; values are bind parameters.
 * - Every query has a server-side `statement_timeout` and a client-side
 *   deadline behind it; a deadline that fires destroys the connection.
 */
export const ACCESS_ROLES = ['observer', 'reader', 'verifier', 'operator', 'migrator'] as const
export type AccessRole = (typeof ACCESS_ROLES)[number]

/** ExponetDB's own login roles on a managed cluster (role names are API). */
export const ROLE_NAMES: Readonly<Record<AccessRole, string>> = {
  observer: 'exponetdb_observer',
  reader: 'exponetdb_reader',
  verifier: 'exponetdb_verifier',
  operator: 'exponetdb_operator',
  migrator: 'exponetdb_migrator',
}
export const LEDGER_OWNER_ROLE = 'exponetdb_ledger_owner'
/**
 * What a restricted agent read runs as (`data.read` mode `agents_restricted`): `NOLOGIN`, member
 * of nothing, so it sees exactly the columns the database grants it. The reader may only `SET ROLE`
 * into it.
 */
export const AGENT_ROLE = 'exponetdb_agent'

const READ_ONLY_ROLES: ReadonlySet<AccessRole> = new Set(['observer', 'reader', 'verifier'])

export interface Endpoint {
  /** DNS name or IP literal; never a URL, never with credentials. */
  readonly host: string
  readonly port: number
  /**
   * The name the server certificate must carry. For a DNS host it must equal
   * the host (the driver sends the host as SNI); for an IP host it is
   * required and names the certificate's DNS name.
   */
  readonly tlsServerName: string
  /** PEM CA bundle of the cluster; the system trust store is never used. */
  readonly caPem: string
}

export interface ConnectionSpec {
  readonly endpoint: Endpoint
  readonly database: string
  readonly role: AccessRole
  /** The login role; ExponetDB's own role for the path. */
  readonly user: string
  /** In memory only: never logged, never part of an error. */
  readonly password: string
  /** `exponetdb/<path>/<request or operation id>`, sanitized and capped. */
  readonly applicationName: string
}

export interface SessionGuards {
  /** The pinned `system_identifier`; omitted only when a cluster is being confirmed. */
  readonly systemIdentifier?: string
  /** The database the placement names (always checked). */
  readonly database?: string
}

export interface SessionLimits {
  readonly connectTimeoutMs: number
  readonly statementTimeoutMs: number
  readonly lockTimeoutMs: number
  readonly idleInTransactionMs: number
}

export const DEFAULT_LIMITS: SessionLimits = {
  connectTimeoutMs: 5000,
  statementTimeoutMs: 30_000,
  lockTimeoutMs: 2000,
  idleInTransactionMs: 30_000,
}

export interface SessionFacts {
  readonly systemIdentifier: string
  readonly database: string
  /** The connected database's oid: a dropped and re-created database of the same name has another. */
  readonly databaseOid: string
  readonly serverVersionNum: number
  readonly major: SupportedMajor
  readonly backendPid: number
  /** `backend_start` as text (UTC): with the pid, the identity of this backend. */
  readonly backendStart: string
  readonly user: string
}

export interface OpenOptions {
  readonly guards?: SessionGuards
  readonly limits?: Partial<SessionLimits>
  /** Per-cluster connection budget of this process; the key is the cluster id. */
  readonly budget?: {
    readonly pool: ConnectionBudget
    readonly key: string
    readonly waitMs?: number
  }
  /** Circuit breaker keyed by cluster or target. */
  readonly breaker?: { readonly breaker: CircuitBreaker; readonly key: string }
  /**
   * The protocol of the guard query that opens every session (default
   * `extended`, like every engine statement). Health probes open with
   * `simple` so a path whose extended protocol hangs still opens and the
   * two probes can tell "simple works, extended hangs" from "down".
   */
  readonly guardProtocol?: 'simple' | 'extended'
  /**
   * A path through a pooler (ADR-0039): a pinned setting the pooler did not pass on is set again
   * with `set_config` after connecting. Elsewhere a setting that is not in effect fails closed.
   */
  readonly reapplySettings?: boolean
}

/**
 * How the server notices that a migrator's client vanished (concurrency.md
 * §4), as the server reports it after connecting: the keepalives come from
 * the startup options; `tcp_user_timeout` and
 * `client_connection_check_interval` are set where the server's platform
 * supports them (it refuses a non-zero value where it does not), and the
 * value the server then reports is what holds, never a requested one.
 */
export interface DisconnectDetection {
  readonly keepalivesIdleS: number
  readonly keepalivesIntervalS: number
  readonly keepalivesCount: number
  /** 0: not supported on the server's platform (or over a socket). */
  readonly tcpUserTimeoutMs: number
  /** 0: not supported; it only acts while a statement runs. */
  readonly connectionCheckIntervalMs: number
}

const DISCONNECT_SETTINGS = sql`SELECT pg_catalog.current_setting('tcp_keepalives_idle') AS idle,
       pg_catalog.current_setting('tcp_keepalives_interval') AS interval,
       pg_catalog.current_setting('tcp_keepalives_count') AS count,
       pg_catalog.current_setting('tcp_user_timeout') AS user_timeout,
       pg_catalog.current_setting('client_connection_check_interval') AS check_interval`

/** `30`, `30s`, `1min`, `60000ms` → the unit given (s or ms). */
function settingValue(text: string, unit: 's' | 'ms'): number {
  const m = /^(\d+)\s*(ms|s|min|h)?$/.exec(text.trim())
  if (m === null) return 0
  const n = Number(m[1])
  const ms =
    m[2] === 'ms'
      ? n
      : m[2] === 'min'
        ? n * 60_000
        : m[2] === 'h'
          ? n * 3_600_000
          : m[2] === 's'
            ? n * 1000
            : unit === 's'
              ? n * 1000
              : n
  return unit === 's' ? Math.floor(ms / 1000) : ms
}

/** Registry rule for endpoints: refuses a TLS configuration that could not be verified as registered. */
export function endpointProblem(endpoint: Endpoint): 'host' | 'port' | 'server_name' | 'ca' | null {
  if (
    endpoint.host.length === 0 ||
    endpoint.host.length > 253 ||
    /[\s/@?#\\]/.test(endpoint.host) ||
    endpoint.host.includes('://')
  ) {
    return 'host'
  }
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
    return 'port'
  }
  const name = endpoint.tlsServerName
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(name) || isIP(name) !== 0) {
    return 'server_name'
  }
  if (isIP(endpoint.host) === 0 && endpoint.host.toLowerCase() !== name.toLowerCase()) {
    return 'server_name'
  }
  if (!endpoint.caPem.includes('-----BEGIN CERTIFICATE-----')) {
    return 'ca'
  }
  return null
}

const APP_NAME = /[^\x20-\x7e]/g

function applicationName(value: string): string {
  return value.replace(APP_NAME, '?').slice(0, 63)
}

function ms(value: number): string {
  if (!Number.isInteger(value) || value < 0 || value > 86_400_000) {
    throw new RangeError('timeouts are whole milliseconds up to one day')
  }
  return String(value)
}

/**
 * The pinned settings of every ExponetDB session (schema-fingerprints.md §4), sent as startup
 * options and read back after connecting ({@link settingMismatches}).
 */
export function pinnedSettings(
  role: AccessRole,
  limits: SessionLimits,
): readonly (readonly [string, string])[] {
  return [
    ['search_path', ''],
    ['TimeZone', 'UTC'],
    ['DateStyle', 'ISO,YMD'],
    ['IntervalStyle', 'postgres'],
    ['extra_float_digits', '1'],
    ['bytea_output', 'hex'],
    ['standard_conforming_strings', 'on'],
    ['quote_all_identifiers', 'off'],
    // `money` constants deparse through lc_monetary (`'$12.34'::money` or `'12,34 €'::money`).
    ['lc_monetary', 'C'],
    ['statement_timeout', ms(limits.statementTimeoutMs)],
    ['lock_timeout', ms(limits.lockTimeoutMs)],
    ['idle_in_transaction_session_timeout', ms(limits.idleInTransactionMs)],
    ['default_transaction_read_only', READ_ONLY_ROLES.has(role) ? 'on' : 'off'],
    // Constraint exclusion folds the CHECK constraints of inheritance children and
    // partitions while planning: a tenant's CHECK (x > f(1)) would run f in a read.
    ...(READ_ONLY_ROLES.has(role) ? [['constraint_exclusion', 'off'] as const] : []),
  ]
}

/** `""`, `ISO, YMD`, `UTC`: the server's form of a setting compared with the pinned one. */
const normalizedSetting = (value: string) => value.replaceAll(/[\s"]/g, '').toLowerCase()

/**
 * The pinned settings that are not in effect, by name, given the server's `pg_settings.setting`
 * values (keyed by lower-case name; base units, so timeouts are milliseconds). A pooler may drop
 * the startup options; a missing setting is a mismatch.
 */
export function settingMismatches(
  pinned: readonly (readonly [string, string])[],
  actual: ReadonlyMap<string, string>,
): string[] {
  return pinned
    .filter(([name, value]) => {
      const now = actual.get(name.toLowerCase())
      return now === undefined || normalizedSetting(now) !== normalizedSetting(value)
    })
    .map(([name]) => name)
}

// The names of {@link pinnedSettings}, lower case (a constant list: a pinned setting is added to both).
const SETTINGS_SQL = sql`SELECT lower(name) AS name, setting FROM pg_catalog.pg_settings
  WHERE lower(name) IN ('search_path', 'timezone', 'datestyle', 'intervalstyle', 'extra_float_digits',
    'bytea_output', 'standard_conforming_strings', 'quote_all_identifiers', 'lc_monetary',
    'statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout',
    'default_transaction_read_only', 'constraint_exclusion')`

/** Startup options: the pinned settings of every ExponetDB session (schema-fingerprints.md §4). */
function startupOptions(role: AccessRole, limits: SessionLimits): string {
  return [
    ...pinnedSettings(role, limits).map(([name, value]) => `${name}=${value}`),
    // The migrator holds the target's session-level schema lock: the server
    // must notice a vanished worker and end the session (and the lock)
    // within about a minute (concurrency.md §4). Server-side keepalives work
    // on every platform; tcp_user_timeout and client_connection_check_interval
    // are set after connecting where the server supports them.
    ...(role === 'migrator'
      ? ['tcp_keepalives_idle=30', 'tcp_keepalives_interval=10', 'tcp_keepalives_count=3']
      : []),
  ]
    .map((s) => `-c ${s}`)
    .join(' ')
}

const RAW_TEXT = { getTypeParser: () => (value: string) => value }

/** Rows per fetch of an admitted read: small, so the byte count is checked often. */
const READ_BATCH_ROWS = 25
/** What the receive guard allows beyond twice the byte budget (row and message overhead). */
const RECEIVE_SLACK_BYTES = 1024 * 1024
/** The receive bound of one verify.sql check: its `detail` is truncated anyway. */
const CHECK_RECEIVE_BYTES = 4 * 1024 * 1024
/**
 * How long a cursor's close may wait for the server (VC-012): pg-cursor's
 * close() waits for a ReadyForQuery that a dead connection never sends.
 */
const CURSOR_CLOSE_MS = 1000

/** Characters of text in one raw row (array or object of server text values). */
function textLength(row: unknown): number {
  const values = Array.isArray(row) ? row : Object.values(row as Record<string, unknown>)
  let n = 0
  for (const v of values) if (typeof v === 'string') n += v.length
  return n
}

/**
 * An admitted read with NULL in place of its hidden result columns. Its statement is one whole
 * statement (admission parsed it), so in parentheses it stays one; the line break ends a trailing
 * comment. PostgreSQL keeps the order of the rows and the origin of each visible column.
 */
function withoutHidden(read: AdmittedRead, hidden: readonly boolean[]): string {
  if (!hidden.includes(true)) return read.text
  const inner = hidden.map((_, i) => `c${i + 1}`)
  const outer = inner.map((name, i) => (hidden[i] === true ? `NULL AS ${name}` : `q.${name}`))
  return `SELECT ${outer.join(', ')} FROM (${read.statement}\n) AS q(${inner.join(', ')})`
}

function describedFields(cursor: Cursor): ReadField[] {
  const result = (
    cursor as unknown as {
      _result?: {
        fields?: { name: string; dataTypeID: number; tableID: number; columnID: number }[]
      }
    }
  )._result
  return (result?.fields ?? []).map((f) => ({
    name: f.name,
    typeOid: f.dataTypeID,
    tableOid: f.tableID,
    columnNumber: f.columnID,
  }))
}

/**
 * The password is given only to a SCRAM exchange. A server that asks for it
 * in cleartext or as MD5 (`password` or `md5` in `pg_hba.conf`, or a server
 * that is not the registered cluster but holds a certificate for its name)
 * receives nothing: the identity guards run only after authentication, so
 * the secret must not depend on them.
 *
 * The driver reads the password from `client.password` for every
 * authentication request and, after the first, caches the string there. The
 * property is therefore an accessor: the cached string is handed out only
 * while SCRAM is the only exchange the server asked for; after a cleartext
 * or MD5 request (even one that follows a SASL start) it is a function that
 * refuses. The listeners added here run before the driver's own handlers,
 * which it attaches in `connect()`.
 */
function guardPassword(client: pg.Client, password: string): void {
  let method: 'scram' | 'refused' | undefined
  let cached: string | undefined
  client.connection.on('authenticationSASL', () => {
    method ??= 'scram'
  })
  for (const event of ['authenticationCleartextPassword', 'authenticationMD5Password']) {
    client.connection.on(event, () => {
      method = 'refused'
      cached = undefined
    })
  }
  const gate = async (): Promise<string> => {
    if (method !== 'scram') {
      throw new TargetError('TARGET_CREDENTIAL_INVALID', 'auth_method')
    }
    return password
  }
  Object.defineProperty(client, 'password', {
    configurable: false,
    enumerable: false,
    get: () => (method === 'scram' && cached !== undefined ? cached : gate),
    set: (value: unknown) => {
      cached = method === 'scram' && typeof value === 'string' ? value : undefined
    },
  })
}

function clientConfig(spec: ConnectionSpec, limits: SessionLimits): pg.ClientConfig {
  const expected = spec.endpoint.tlsServerName
  return {
    host: spec.endpoint.host,
    port: spec.endpoint.port,
    database: spec.database,
    user: spec.user,
    // The password itself is installed by `guardPassword`, never through the config.
    application_name: applicationName(spec.applicationName),
    options: startupOptions(spec.role, limits),
    connectionTimeoutMillis: limits.connectTimeoutMs,
    keepAlive: true,
    keepAliveInitialDelayMillis: 30_000,
    types: RAW_TEXT,
    // SCRAM-SHA-256-PLUS when the server offers it (PostgreSQL over TLS does;
    // a pooler may not): the exchange is then bound to this TLS connection.
    enableChannelBinding: true,
    ssl: {
      ca: spec.endpoint.caPem,
      servername: expected,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      // Verification is pinned to the registered name, whatever SNI the driver sends.
      checkServerIdentity: (_host: string, cert: PeerCertificate) =>
        checkServerIdentity(expected, cert),
    },
  }
}

export interface QueryOptions {
  /** Client-side deadline; defaults to the statement timeout plus a grace second. */
  readonly timeoutMs?: number
  /** `simple` only for parameter-free probes; everything else uses the extended protocol. */
  readonly protocol?: 'simple' | 'extended'
  /** A lock timeout is one of a migration (`MIGRATION_LOCK_TIMEOUT`). */
  readonly lockPath?: 'migration'
}

const GUARD_SQL = sql`SELECT (SELECT s.system_identifier::text FROM pg_catalog.pg_control_system() s) AS system_identifier,
       pg_catalog.current_database() AS database,
       (SELECT d.oid::text FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()) AS database_oid,
       pg_catalog.current_setting('server_version_num') AS version_num,
       pg_catalog.pg_backend_pid() AS pid,
       (SELECT a.backend_start::text FROM pg_catalog.pg_stat_activity a WHERE a.pid = pg_catalog.pg_backend_pid()) AS backend_start,
       (SELECT l.ssl FROM pg_catalog.pg_stat_ssl l WHERE l.pid = pg_catalog.pg_backend_pid()) AS ssl,
       EXISTS (SELECT 1 FROM pg_catalog.pg_roles s
                WHERE s.rolsuper AND pg_catalog.pg_has_role(session_user, s.oid, 'MEMBER')) AS superuser,
       session_user AS login`

async function settingsOf(
  client: pg.Client,
  deadlineMs: number,
  protocol: 'simple' | 'extended',
): Promise<Map<string, string>> {
  const result = (await client.query({
    text: SETTINGS_SQL.text,
    query_timeout: deadlineMs,
    ...(protocol === 'simple' ? {} : { queryMode: 'extended' }),
  } as never)) as pg.QueryResult
  const out = new Map<string, string>()
  for (const raw of result.rows) {
    const row = new TargetRow(raw)
    out.set(row.text('name'), row.text('setting'))
  }
  return out
}

/**
 * Proves that the pinned settings are in effect before a session is handed out: a pooler may
 * drop the startup options (ADR-0039). Through a pooler a missing one is set again with
 * `set_config` (session level, like `SET`) and read again; whatever still differs, on any path,
 * fails closed.
 */
async function pinSettings(
  client: pg.Client,
  role: AccessRole,
  limits: SessionLimits,
  reapply: boolean,
  // The guard's protocol: a health probe of a path whose extended protocol hangs still opens.
  protocol: 'simple' | 'extended',
): Promise<void> {
  const pinned = pinnedSettings(role, limits)
  const read = () => settingsOf(client, limits.connectTimeoutMs, protocol)
  let missing = settingMismatches(pinned, await read())
  if (missing.length > 0 && reapply) {
    for (const [name, value] of pinned.filter(([n]) => missing.includes(n))) {
      // Constant names and values of this module, quoted: no bind parameter, so either protocol.
      await client.query({
        text: `SELECT pg_catalog.set_config(${quoteLiteral(name)}, ${quoteLiteral(value)}, false)`,
        query_timeout: limits.connectTimeoutMs,
        ...(protocol === 'simple' ? {} : { queryMode: 'extended' }),
      } as never)
    }
    missing = settingMismatches(pinned, await read())
  }
  if (missing.length > 0) {
    throw new TargetError('CAPABILITY_UNAVAILABLE', 'session_settings')
  }
}

export class TargetSession {
  readonly facts: SessionFacts
  readonly role: AccessRole
  readonly #client: pg.Client
  readonly #spec: ConnectionSpec
  readonly #limits: SessionLimits
  readonly #release: (() => void) | undefined
  #broken = false
  #closed = false
  #readOnlyOpen = false
  #disconnect: DisconnectDetection | null = null

  private constructor(
    client: pg.Client,
    spec: ConnectionSpec,
    limits: SessionLimits,
    facts: SessionFacts,
    release: (() => void) | undefined,
  ) {
    this.#client = client
    this.#spec = spec
    this.#limits = limits
    this.facts = facts
    this.role = spec.role
    this.#release = release
  }

  /** Opens and guards a session; nothing is returned before every guard passed. */
  static async open(spec: ConnectionSpec, options: OpenOptions = {}): Promise<TargetSession> {
    const limits = { ...DEFAULT_LIMITS, ...options.limits }
    const problem = endpointProblem(spec.endpoint)
    if (problem !== null) {
      throw new TargetError(
        problem === 'server_name' || problem === 'ca' ? 'TARGET_TLS_FAILED' : 'TARGET_UNAVAILABLE',
        problem === 'server_name'
          ? 'tls_hostname'
          : problem === 'ca'
            ? 'tls_unverified'
            : 'protocol',
      )
    }
    options.breaker?.breaker.check(options.breaker.key)
    const release =
      options.budget === undefined
        ? undefined
        : await options.budget.pool.acquire(
            options.budget.key,
            options.budget.waitMs ?? limits.connectTimeoutMs,
          )
    const client = new pg.Client(clientConfig(spec, limits))
    guardPassword(client, spec.password)
    // Errors on an idle client must never crash the process; the session is then broken.
    let broken = false
    client.on('error', () => {
      broken = true
    })
    // Notices can carry data; they are not kept.
    client.on('notice', () => undefined)
    try {
      await client.connect()
    } catch (error) {
      release?.()
      await closed(client)
      const mapped = mapDriverError(error, 'connect')
      if (mapped.code === 'TARGET_UNAVAILABLE' || mapped.code === 'TARGET_TLS_FAILED') {
        options.breaker?.breaker.failure(options.breaker.key, mapped.code)
      }
      throw mapped
    }
    options.breaker?.breaker.success(options.breaker.key)
    let facts: SessionFacts
    try {
      // The guard has the connect deadline: a path that accepts the connection but never
      // answers (a hung pooler) fails here instead of hanging the caller.
      const result = await client.query({
        text: GUARD_SQL.text,
        query_timeout: limits.connectTimeoutMs,
        ...(options.guardProtocol === 'simple' ? {} : { queryMode: 'extended' }),
      } as never)
      const row = new TargetRow((result as pg.QueryResult).rows[0] ?? {})
      const versionNum = row.int('version_num')
      const major = majorOf(versionNum)
      if (row.textOrNull('ssl') !== 't') {
        throw new TargetError('TARGET_TLS_FAILED', 'tls_unavailable')
      }
      // Never a superuser over the network (C-21): checked on every session, not only
      // when the credential was verified, so a later ALTER ROLE … SUPERUSER is noticed.
      if (row.bool('superuser')) {
        throw new TargetError('TARGET_CREDENTIAL_INVALID', 'superuser_login')
      }
      facts = {
        systemIdentifier: row.text('system_identifier'),
        database: row.text('database'),
        databaseOid: row.text('database_oid'),
        serverVersionNum: versionNum,
        major,
        backendPid: row.int('pid'),
        backendStart: row.text('backend_start'),
        user: row.text('login'),
      }
      const guards = options.guards ?? {}
      if (
        guards.systemIdentifier !== undefined &&
        guards.systemIdentifier !== facts.systemIdentifier
      ) {
        throw new TargetError('CLUSTER_IDENTITY_MISMATCH', 'system_identifier')
      }
      if ((guards.database ?? spec.database) !== facts.database) {
        throw new TargetError('TARGET_IDENTITY_MISMATCH', 'database_name')
      }
    } catch (error) {
      release?.()
      await closed(client)
      const mapped = mapDriverError(error, 'query')
      // A guard that did not answer within the connect deadline: the path did not open.
      throw mapped.reason === 'query_timeout'
        ? new TargetError('TARGET_UNAVAILABLE', 'connect_timeout')
        : mapped
    }
    try {
      await pinSettings(
        client,
        spec.role,
        limits,
        options.reapplySettings === true,
        options.guardProtocol ?? 'extended',
      )
    } catch (error) {
      release?.()
      await closed(client)
      throw error instanceof TargetError ? error : mapDriverError(error, 'query')
    }
    const session = new TargetSession(client, spec, limits, facts, release)
    if (broken) {
      session.#broken = true
    }
    client.removeAllListeners('error')
    client.on('error', () => {
      session.#broken = true
    })
    if (spec.role === 'migrator') {
      try {
        session.#disconnect = await session.#detectDisconnects()
      } catch (error) {
        await session.close()
        throw error
      }
    }
    return session
  }

  /** The disconnect detection the server reported for this (migrator) session; null for other roles. */
  get disconnectDetection(): DisconnectDetection | null {
    return this.#disconnect
  }

  async #detectDisconnects(): Promise<DisconnectDetection> {
    for (const [name, value] of [
      ['tcp_user_timeout', '60000'],
      ['client_connection_check_interval', '10000'],
    ] as const) {
      // A platform without the option refuses a non-zero value (22023); the setting stays 0.
      await this.query(sql`SELECT pg_catalog.set_config($1, $2, false)`, [name, value]).catch(
        (error: unknown) => {
          if (!(error instanceof TargetError) || error.code === 'TARGET_UNAVAILABLE') throw error
        },
      )
    }
    const r = (await this.query(DISCONNECT_SETTINGS))[0]
    if (r === undefined) {
      throw new TargetError('TARGET_UNAVAILABLE', 'protocol')
    }
    return {
      keepalivesIdleS: settingValue(r.text('idle'), 's'),
      keepalivesIntervalS: settingValue(r.text('interval'), 's'),
      keepalivesCount: Number.parseInt(r.text('count'), 10) || 0,
      tcpUserTimeoutMs: settingValue(r.text('user_timeout'), 'ms'),
      connectionCheckIntervalMs: settingValue(r.text('check_interval'), 'ms'),
    }
  }

  get usable(): boolean {
    return !this.#broken && !this.#closed
  }

  /** Runs engine SQL with bind parameters; rows as text values. */
  async query(
    statement: TrustedSql,
    params: readonly (string | number | boolean | null)[] = [],
    options: QueryOptions = {},
  ): Promise<TargetRow[]> {
    if (!isTrustedSql(statement)) {
      throw new TypeError('only engine SQL (TrustedSql) runs on an engine path')
    }
    if (!this.usable) {
      throw new TargetError('TARGET_UNAVAILABLE', 'session_closed')
    }
    if (options.protocol === 'simple' && params.length > 0) {
      throw new TypeError('the simple protocol carries no parameters')
    }
    const deadline = options.timeoutMs ?? this.#limits.statementTimeoutMs + 1000
    try {
      const config = {
        text: statement.text,
        values: params.map((p) =>
          typeof p === 'number' || typeof p === 'boolean' ? String(p) : p,
        ),
        query_timeout: deadline,
        ...(options.protocol === 'simple' ? {} : { queryMode: 'extended' }),
      }
      const result = (await this.#client.query(config as never)) as pg.QueryResult
      return result.rows.map((r) => new TargetRow(r as Record<string, unknown>))
    } catch (error) {
      const mapped = mapDriverError(
        error,
        'query',
        options.lockPath === undefined ? {} : { lockPath: options.lockPath },
      )
      if (mapped.reason === 'query_timeout' || mapped.code === 'TARGET_UNAVAILABLE') {
        // A client-side deadline leaves the protocol state unknown: the connection is gone.
        this.#broken = true
        await this.close()
      }
      throw mapped
    }
  }

  /**
   * A read-only transaction (`REPEATABLE READ READ ONLY`, an engine `SELECT 1`
   * first so `SET TRANSACTION READ WRITE` is no longer possible), always
   * rolled back. Local timeouts are set inside the transaction.
   */
  async readOnly<T>(
    fn: (tx: ReadOnlyTransaction) => Promise<T>,
    options: { readonly statementTimeoutMs?: number; readonly lockTimeoutMs?: number } = {},
  ): Promise<T> {
    await this.query(sql`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`)
    this.#readOnlyOpen = true
    try {
      await this.query(sql`SELECT 1`)
      await this.#setLocal(options)
      return await fn(new ReadOnlyTransaction(this))
    } finally {
      this.#readOnlyOpen = false
      if (this.usable) {
        await this.query(sql`ROLLBACK`).catch(() => undefined)
      }
    }
  }

  /** A read-write transaction (write-capable paths only): committed when `fn` returns, rolled back otherwise. */
  async transaction<T>(
    fn: () => Promise<T>,
    options: { readonly statementTimeoutMs?: number; readonly lockTimeoutMs?: number } = {},
  ): Promise<T> {
    if (READ_ONLY_ROLES.has(this.role)) {
      throw new TypeError(`a ${this.role} session never opens a read-write transaction`)
    }
    await this.query(sql`BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE`)
    let committed = false
    try {
      await this.#setLocal(options)
      const value = await fn()
      await this.query(sql`COMMIT`)
      committed = true
      return value
    } finally {
      if (!committed && this.usable) {
        await this.query(sql`ROLLBACK`).catch(() => undefined)
      }
    }
  }

  async #setLocal(options: {
    readonly statementTimeoutMs?: number
    readonly lockTimeoutMs?: number
  }): Promise<void> {
    if (options.statementTimeoutMs !== undefined) {
      await this.query(sql`SELECT pg_catalog.set_config('statement_timeout', $1, true)`, [
        `${ms(options.statementTimeoutMs)}ms`,
      ])
    }
    if (options.lockTimeoutMs !== undefined) {
      await this.query(sql`SELECT pg_catalog.set_config('lock_timeout', $1, true)`, [
        `${ms(options.lockTimeoutMs)}ms`,
      ])
    }
  }

  /** Reads a capped number of rows through a server-side cursor (inside a transaction). */
  async readCursor(
    statement: TrustedSql,
    params: readonly (string | number | boolean | null)[],
    maxRows: number,
  ): Promise<{ readonly rows: TargetRow[]; readonly truncated: boolean }> {
    if (!isTrustedSql(statement)) {
      throw new TypeError('only engine SQL (TrustedSql) runs on an engine path')
    }
    const cursor = this.#client.query(
      new Cursor(
        statement.text,
        params.map((p) => (typeof p === 'number' || typeof p === 'boolean' ? String(p) : p)),
        { types: RAW_TEXT } as never,
      ),
    )
    try {
      const rows = (await cursor.read(maxRows + 1)) as Record<string, unknown>[]
      return {
        rows: rows.slice(0, maxRows).map((r) => new TargetRow(r)),
        truncated: rows.length > maxRows,
      }
    } catch (error) {
      const mapped = mapDriverError(error, 'query')
      if (mapped.code === 'TARGET_UNAVAILABLE') {
        this.#broken = true
      }
      throw mapped
    } finally {
      await this.#closeCursor(cursor)
    }
  }

  /**
   * Closes a cursor without ever waiting on a dead connection: a broken
   * session's socket is destroyed instead, and a close the server does not
   * answer within {@link CURSOR_CLOSE_MS} breaks the session.
   */
  async #closeCursor(cursor: Cursor): Promise<void> {
    if (!this.usable) {
      destroy(this.#client)
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const closed = await Promise.race([
      cursor.close().then(
        () => true,
        () => false,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), CURSOR_CLOSE_MS)
      }),
    ])
    clearTimeout(timer)
    if (!closed) {
      this.#broken = true
      destroy(this.#client)
    }
  }

  /**
   * Engine reads inside a transaction the caller opened on this session (the
   * migration's write transaction): the same rules as {@link query}.
   */
  reader(): CatalogReader {
    return {
      facts: this.facts,
      query: (statement, params = [], options = {}) => this.query(statement, params, options),
      readCursor: (statement, params, maxRows) => this.readCursor(statement, params, maxRows),
    }
  }

  /**
   * Runs one statement of reviewed bundle content on a migrator session
   * (planning-and-apply.md §7): the extended protocol, no parameters, the
   * session's timeouts. A server error keeps its SQLSTATE and position
   * (relative to the statement); a lock timeout is `MIGRATION_LOCK_TIMEOUT`.
   */
  async executeReviewed(
    statement: ReviewedStatement,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<{ readonly command: string; readonly rowCount: number | null }> {
    if (!isReviewedStatement(statement)) {
      throw new TypeError('only reviewed bundle statements run here')
    }
    if (this.role !== 'migrator') {
      throw new TypeError('reviewed statements run on a migrator session only')
    }
    if (!this.usable) {
      throw new TargetError('TARGET_UNAVAILABLE', 'session_closed')
    }
    try {
      const result = (await this.#client.query({
        text: statement.text,
        values: [],
        queryMode: 'extended',
        ...(options.timeoutMs === undefined ? {} : { query_timeout: options.timeoutMs }),
      } as never)) as pg.QueryResult
      return { command: String(result.command ?? ''), rowCount: result.rowCount ?? null }
    } catch (error) {
      const mapped = mapDriverError(error, 'query', { lockPath: 'migration' })
      if (mapped.reason === 'query_timeout' || mapped.code === 'TARGET_UNAVAILABLE') {
        this.#broken = true
        await this.close()
      }
      throw mapped
    }
  }

  /**
   * Runs one admitted `verify.sql` check (verification.md §4.3, §4.4) on a
   * verifier session inside its read-only transaction: under a savepoint
   * (a failing check does not end the run), through a cursor that fetches
   * at most `maxRows + 1` rows, with the output types the server reported
   * (`ok` must be boolean, `detail` text). Only the result contract leaves
   * this method: the first failing row's `detail`, redacted and truncated.
   */
  async runAdmittedCheck(check: AdmittedCheck, maxRows = MAX_CHECK_ROWS): Promise<CheckOutcome> {
    if (!isAdmittedCheck(check)) {
      throw new TypeError('only admitted verify.sql checks run here')
    }
    if (this.role !== 'verifier' || !this.#readOnlyOpen) {
      throw new TypeError(
        'a verify.sql check runs on a verifier session in a read-only transaction',
      )
    }
    await this.query(sql`SAVEPOINT exdb_check`)
    const guard = this.#receiveGuard(CHECK_RECEIVE_BYTES)
    const cursor = this.#client.query(new Cursor(check.text, [], { types: RAW_TEXT } as never))
    let outcome: CheckOutcome
    try {
      const rows = (await cursor.read(maxRows + 1)) as Record<string, unknown>[]
      const fields =
        (cursor as unknown as { _result?: { fields?: { name: string; dataTypeID: number }[] } })
          ._result?.fields ?? []
      outcome = judgeCheck(rows, fields, maxRows)
    } catch (error) {
      if (guard.tripped()) {
        // The connection is closed: the verification ends as an error, never as passed.
        throw new TargetError('TARGET_SQL_ERROR', 'receive_limit', { sqlstate: '54000' })
      }
      const mapped = mapDriverError(error, 'query')
      if (mapped.code === 'TARGET_UNAVAILABLE') {
        this.#broken = true
        throw mapped
      }
      outcome = {
        status: 'error',
        reason: mapped.sqlstate === '57014' ? 'timeout' : 'sql_error',
        sqlstate: mapped.sqlstate ?? null,
      }
    } finally {
      guard.stop()
      if (!guard.tripped()) await this.#closeCursor(cursor)
    }
    await this.query(
      outcome.status === 'error'
        ? sql`ROLLBACK TO SAVEPOINT exdb_check`
        : sql`RELEASE SAVEPOINT exdb_check`,
    )
    return outcome
  }

  /**
   * The result columns of an admitted read, without running it: the server plans the statement,
   * describes it and closes it. For a caller that has to know which columns it will hide before
   * the first row arrives.
   */
  async describeAdmittedRead(
    read: AdmittedRead,
    params: readonly (string | number | boolean | null)[],
  ): Promise<ReadField[]> {
    const cursor = this.#readCursor(read, params)
    const connection = (cursor as unknown as { connection?: NodeJS.EventEmitter | null }).connection
    if (connection === undefined || connection === null) {
      // The driver submits nothing on a connection that has ended.
      this.#broken = true
      throw new TargetError('TARGET_UNAVAILABLE', 'connection_lost')
    }
    const names = ['rowDescription', 'noData', 'errorMessage', 'end'] as const
    const listeners = new Map<string, (value: unknown) => void>()
    try {
      const error = await new Promise<unknown>((resolve) => {
        for (const name of names) {
          const listener = (value: unknown) =>
            resolve(
              name === 'errorMessage'
                ? value
                : name === 'end'
                  ? new Error('Connection terminated')
                  : undefined,
            )
          listeners.set(name, listener)
          connection.once(name, listener)
        }
      })
      if (error !== undefined) {
        const mapped = mapDriverError(error, 'query')
        if (mapped.code === 'TARGET_UNAVAILABLE') this.#broken = true
        throw mapped
      }
    } finally {
      for (const [name, listener] of listeners) connection.off(name, listener)
      await this.#closeCursor(cursor)
    }
    return describedFields(cursor)
  }

  /** The cursor of one admitted read; refuses anything else, and any other kind of session. */
  #readCursor(
    read: AdmittedRead,
    params: readonly (string | number | boolean | null)[],
    hidden: readonly boolean[] = [],
  ): Cursor {
    if (!isAdmittedRead(read)) {
      throw new TypeError('only admitted reads run here')
    }
    if (this.role !== 'reader' || !this.#readOnlyOpen) {
      throw new TypeError('an admitted read runs on a reader session in a read-only transaction')
    }
    return this.#client.query(
      new Cursor(
        withoutHidden(read, hidden),
        params.map((p) => (typeof p === 'number' || typeof p === 'boolean' ? String(p) : p)),
        // Arrays keep every column, also duplicate names (`SELECT 1 AS a, 2 AS a`).
        { types: RAW_TEXT, rowMode: 'array' } as never,
      ),
    )
  }

  /**
   * Runs one admitted untrusted read (sql-execution-security.md §2.2) on a
   * reader session inside its read-only transaction: the statement with
   * bind parameters through a cursor that fetches at most `maxRows + 1`
   * rows, values as the server's text (typing and caps are the caller's),
   * the result columns with their type and origin. A statement timeout or a
   * cancel ends it with SQLSTATE 57014; nothing else is retried.
   *
   * `hidden` marks the result columns ({@link describeAdmittedRead}) whose values stay on the
   * server: the statement runs as a subquery that gives NULL in their place, so no bound, size or
   * error of the answer depends on them. The result's fields are then those of that query.
   */
  async runAdmittedRead(
    read: AdmittedRead,
    params: readonly (string | number | boolean | null)[],
    maxRows: number,
    maxBytes = Number.POSITIVE_INFINITY,
    hidden: readonly boolean[] = [],
  ): Promise<RawRead> {
    const cursor = this.#readCursor(read, params, hidden)
    const guard = this.#receiveGuard(
      Number.isFinite(maxBytes) ? maxBytes * 2 + RECEIVE_SLACK_BYTES : Number.POSITIVE_INFINITY,
    )
    try {
      // In batches with a running count of the text received, so the rows held stay near the
      // byte budget; the receive guard bounds a single value that is larger than all of it.
      const rows: unknown[] = []
      let received = 0
      let byBytes = false
      while (rows.length <= maxRows) {
        const batch = (await cursor.read(
          Math.min(READ_BATCH_ROWS, maxRows + 1 - rows.length),
        )) as unknown[]
        if (batch.length === 0) break
        for (const row of batch) {
          rows.push(row)
          received += textLength(row)
        }
        if (received > maxBytes) {
          byBytes = true
          break
        }
      }
      const fields = describedFields(cursor)
      const asArrays = rows.map((r) =>
        Array.isArray(r)
          ? (r as (string | null)[])
          : fields.map((f) => (r as Record<string, string | null>)[f.name] ?? null),
      )
      return {
        fields,
        rows: asArrays.slice(0, maxRows),
        truncated: asArrays.length > maxRows || byBytes,
        ...(byBytes ? { byBytes: true } : {}),
      }
    } catch (error) {
      if (guard.tripped()) {
        return { fields: [], rows: [], truncated: true, overflow: true }
      }
      const mapped = mapDriverError(error, 'query')
      if (mapped.code === 'TARGET_UNAVAILABLE') {
        this.#broken = true
      }
      throw mapped
    } finally {
      guard.stop()
      if (!guard.tripped()) await this.#closeCursor(cursor)
    }
  }

  /**
   * Counts what arrives on this session's socket until `stop()`; past `limit`
   * bytes it closes the connection (the session is broken), so the driver
   * never buffers a value or row larger than the bound.
   */
  #receiveGuard(limit: number): { stop(): void; tripped(): boolean } {
    const internal = this.#client as pg.Client & {
      connection?: { stream?: NodeJS.EventEmitter }
    }
    const stream = internal.connection?.stream
    let received = 0
    let tripped = false
    const onData = (chunk: Buffer) => {
      received += chunk.length
      if (!tripped && received > limit) {
        tripped = true
        this.#broken = true
        destroy(this.#client)
      }
    }
    if (Number.isFinite(limit)) stream?.on('data', onData)
    return {
      stop: () => {
        stream?.off('data', onData)
      },
      tripped: () => tripped,
    }
  }

  /**
   * Sends a protocol CancelRequest for this session's running statement on a
   * new connection with the same TLS verification (process id and secret
   * key of this backend only; it can never hit another backend).
   */
  async cancel(): Promise<void> {
    const keys = this.#client as pg.Client & { processID?: number; secretKey?: number }
    if (typeof keys.processID !== 'number' || typeof keys.secretKey !== 'number') {
      return
    }
    await sendCancel(
      this.#spec.endpoint,
      keys.processID,
      keys.secretKey,
      this.#limits.connectTimeoutMs,
    )
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return
    }
    this.#closed = true
    try {
      if (this.#broken) {
        destroy(this.#client)
      } else {
        await closed(this.#client)
      }
    } finally {
      this.#release?.()
    }
  }
}

const SSL_REQUEST = 80877103
const CANCEL_REQUEST = 80877102

/** SSLRequest, then a verified TLS handshake, then the 16-byte CancelRequest. */
function sendCancel(
  endpoint: Endpoint,
  pid: number,
  key: number,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const raw = connectTcp(endpoint.port, endpoint.host)
    const timer = setTimeout(() => {
      raw.destroy()
      reject(new TargetError('TARGET_UNAVAILABLE', 'connect_timeout'))
    }, timeoutMs)
    const fail = (error: unknown) => {
      clearTimeout(timer)
      raw.destroy()
      reject(mapDriverError(error, 'connect'))
    }
    raw.once('error', fail)
    raw.once('connect', () => {
      const request = Buffer.alloc(8)
      request.writeInt32BE(8, 0)
      request.writeInt32BE(SSL_REQUEST, 4)
      raw.write(request)
      raw.once('data', (answer: Buffer) => {
        if (answer.toString('latin1', 0, 1) !== 'S') {
          fail(new TargetError('TARGET_TLS_FAILED', 'tls_unavailable'))
          return
        }
        const secure = connectTls({
          socket: raw,
          ca: endpoint.caPem,
          servername: endpoint.tlsServerName,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
          checkServerIdentity: (_host: string, cert: PeerCertificate) =>
            checkServerIdentity(endpoint.tlsServerName, cert),
        })
        secure.once('error', fail)
        secure.once('secureConnect', () => {
          const cancel = Buffer.alloc(16)
          cancel.writeInt32BE(16, 0)
          cancel.writeInt32BE(CANCEL_REQUEST, 4)
          cancel.writeInt32BE(pid, 8)
          cancel.writeInt32BE(key, 12)
          secure.end(cancel, () => {
            clearTimeout(timer)
            resolve()
          })
        })
      })
    })
  })
}

/** How long a server may take to close a connection it was told to end. */
const CLOSE_MS = 2000

/**
 * Ends a connection and never waits for the other side longer than {@link CLOSE_MS}: the driver
 * waits for the server to close the socket, which a pooler, a proxy or a broken path may never do,
 * also after it refused the connection. Our side is closed in any case, so none stays open.
 */
async function closed(client: pg.Client): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      client.end().catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(resolve, CLOSE_MS).unref()
      }),
    ])
  } finally {
    clearTimeout(timer)
    destroy(client)
  }
}

/** The connection's socket is closed without waiting for the server (after a deadline or on error). */
function destroy(client: pg.Client): void {
  const internal = client as pg.Client & { connection?: { stream?: { destroy?: () => void } } }
  internal.connection?.stream?.destroy?.()
}

/**
 * Catalog reads on an open transaction: a read-only one, or the migration's
 * own write transaction (its in-transaction fingerprint and pre-commit
 * checks read what the transaction sees).
 */
export interface CatalogReader {
  readonly facts: SessionFacts
  query(
    statement: TrustedSql,
    params?: readonly (string | number | boolean | null)[],
    options?: QueryOptions,
  ): Promise<TargetRow[]>
  readCursor(
    statement: TrustedSql,
    params: readonly (string | number | boolean | null)[],
    maxRows: number,
  ): Promise<{ readonly rows: TargetRow[]; readonly truncated: boolean }>
}

/** Queries inside a read-only transaction; the same rules as the session. */
export class ReadOnlyTransaction implements CatalogReader {
  readonly #session: TargetSession

  constructor(session: TargetSession) {
    this.#session = session
  }

  get facts(): SessionFacts {
    return this.#session.facts
  }

  query(
    statement: TrustedSql,
    params: readonly (string | number | boolean | null)[] = [],
    options: QueryOptions = {},
  ): Promise<TargetRow[]> {
    return this.#session.query(statement, params, options)
  }

  readCursor(
    statement: TrustedSql,
    params: readonly (string | number | boolean | null)[],
    maxRows: number,
  ) {
    return this.#session.readCursor(statement, params, maxRows)
  }

  /** An admitted verify.sql check (verifier sessions only). */
  runCheck(check: AdmittedCheck, maxRows?: number): Promise<CheckOutcome> {
    return this.#session.runAdmittedCheck(check, maxRows)
  }
}
