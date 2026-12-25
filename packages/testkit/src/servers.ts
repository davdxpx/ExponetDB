import { createHmac, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { checkServerIdentity, type PeerCertificate } from 'node:tls'
import pg from 'pg'
import { acquireAdvisory, releaseAdvisory } from './advisory.ts'

/**
 * The disposable managed-target servers of the tests (`tooling/dev/targets.sh`
 * locally and in CI): PostgreSQL 16, 17 and 18 that accept TLS only, with a
 * server certificate from a CA generated for the run, one PostgreSQL 17
 * without TLS, and one PostgreSQL 17 for password rotations
 * ({@link rotationServer}). `EXDB_TEST_TARGETS` names the description file. Without it
 * the suites fail with an explanation; they are never skipped.
 */
export const TEST_TARGETS_ENV = 'EXDB_TEST_TARGETS'

export interface TestServer {
  readonly major: 16 | 17 | 18
  readonly host: string
  readonly port: number
  /** The container's name, for tools that run next to the server (pg_dump, pg_restore). */
  readonly container?: string
}

export interface TestTargets {
  readonly serverName: string
  readonly caPem: string
  readonly otherCaPem: string
  readonly serverCertPem: string
  readonly serverKeyPem: string
  readonly superuser: string
  readonly superuserPassword: string
  readonly servers: readonly TestServer[]
  readonly plaintext: TestServer
  /** Null when the servers were started before this one existed. */
  readonly rotation: TestServer | null
}

let cached: TestTargets | undefined

function field(source: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(source, key) ? source[key] : undefined
}

function server(value: unknown): TestServer {
  const v = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const major = field(v, 'major')
  const host = field(v, 'host')
  const port = field(v, 'port')
  const container = field(v, 'container')
  if (
    (major !== 16 && major !== 17 && major !== 18) ||
    typeof host !== 'string' ||
    typeof port !== 'number'
  ) {
    throw new Error(`${TEST_TARGETS_ENV}: a server entry is malformed`)
  }
  return typeof container === 'string' ? { major, host, port, container } : { major, host, port }
}

export function testTargets(): TestTargets {
  if (cached !== undefined) {
    return cached
  }
  const file = process.env[TEST_TARGETS_ENV]
  if (file === undefined || file.length === 0) {
    throw new Error(
      `${TEST_TARGETS_ENV} is not set. The Wave 4 target tests need the disposable TLS servers: eval "$(bash tooling/dev/targets.sh)" (see exponetdb-docs/12-operations/local-development.md).`,
    )
  }
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  const text = (key: string): string => {
    const v = field(raw, key)
    if (typeof v !== 'string') throw new Error(`${TEST_TARGETS_ENV}: ${key} is missing`)
    return v
  }
  const servers = field(raw, 'servers')
  if (!Array.isArray(servers) || servers.length === 0) {
    throw new Error(`${TEST_TARGETS_ENV}: no servers`)
  }
  const rotation = field(raw, 'rotation')
  cached = {
    serverName: text('serverName'),
    caPem: readFileSync(text('caFile'), 'utf8'),
    otherCaPem: readFileSync(text('otherCaFile'), 'utf8'),
    serverCertPem: readFileSync(text('serverCertFile'), 'utf8'),
    serverKeyPem: readFileSync(text('serverKeyFile'), 'utf8'),
    superuser: text('superuser'),
    superuserPassword: readFileSync(text('passwordFile'), 'utf8').trim(),
    servers: servers.map(server),
    plaintext: server(field(raw, 'plaintext')),
    rotation: rotation === undefined ? null : server(rotation),
  }
  return cached
}

/** The servers of the version matrix, one per supported major. */
export function matrix(): readonly TestServer[] {
  return testTargets().servers
}

export function serverFor(major: 16 | 17 | 18): TestServer {
  const s = testTargets().servers.find((x) => x.major === major)
  if (s === undefined) {
    throw new Error(`${TEST_TARGETS_ENV}: no PostgreSQL ${major} server`)
  }
  return s
}

/**
 * The server (PostgreSQL 17, TLS) on which a test gives ExponetDB's login roles other passwords.
 * A role and its password belong to the whole server: on a server of the {@link matrix} every
 * suite running at the same time logs in as the same roles, and its logins are refused until the
 * password is back (`data-read.int` while `registry.int` rotated the reader, CI 2026-12-22).
 * The role lock does not help there: it orders the suites that set passwords, not the ones
 * that log in. Only `registry.int` uses this server; a second file needs a lock between the two.
 */
export function rotationServer(): TestServer {
  const s = testTargets().rotation
  if (s === null) {
    throw new Error(
      `${TEST_TARGETS_ENV}: no rotation server; run tooling/dev/targets.sh again with the directory of that file, it adds the missing server`,
    )
  }
  return s
}

/** Sets a login role's password on the {@link rotationServer}, as a person does on a cluster. */
export async function setRolePassword(login: string, password: string): Promise<void> {
  await withSuperuser(rotationServer(), 'postgres', (c) =>
    c.query(`ALTER ROLE ${c.escapeIdentifier(login)} PASSWORD ${c.escapeLiteral(password)}`),
  )
}

/** TLS settings for test superuser connections: verify-full against the run's CA. */
export function testTls(): pg.ClientConfig['ssl'] {
  const t = testTargets()
  return {
    ca: t.caPem,
    servername: t.serverName,
    rejectUnauthorized: true,
    checkServerIdentity: (_host: string, cert: PeerCertificate) =>
      checkServerIdentity(t.serverName, cert),
  }
}

/** A superuser client of a test server (test setup only: product code never connects as a superuser). */
export async function superuserClient(s: TestServer, database = 'postgres'): Promise<pg.Client> {
  const t = testTargets()
  const client = new pg.Client({
    host: s.host,
    port: s.port,
    user: t.superuser,
    password: t.superuserPassword,
    database,
    ssl: testTls(),
    connectionTimeoutMillis: 10_000,
  })
  client.on('error', () => undefined)
  await client.connect()
  return client
}

/**
 * A login role's own session over verified TLS (test assertions on which
 * password a server accepts). Rejects with the server's error (its `code`).
 */
export async function loginClient(
  s: TestServer,
  user: string,
  password: string,
  database = 'postgres',
): Promise<pg.Client> {
  const client = new pg.Client({
    host: s.host,
    port: s.port,
    user,
    password,
    database,
    ssl: testTls(),
    connectionTimeoutMillis: 10_000,
  })
  client.on('error', () => undefined)
  await client.connect()
  return client
}

/** Whether a fresh login with the password succeeds (`28P01` and other refusals: false). */
export async function logsIn(s: TestServer, user: string, password: string): Promise<boolean> {
  try {
    const c = await loginClient(s, user, password)
    await c.end()
    return true
  } catch {
    return false
  }
}

export async function withSuperuser<T>(
  s: TestServer,
  database: string,
  fn: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = await superuserClient(s, database)
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

/**
 * The test servers are shared by every suite of a run, and CI runs two packages at once
 * (`turbo --concurrency=2`). `pg_stat_statements_reset()` without arguments clears the statistics
 * of the whole cluster, so a suite that resets them (the diagnostics sampler's reset case) erased
 * the counters another suite was sampling between its two samples, which then saw a
 * `stats_reset` discontinuity, recorded no delta and missed its statement (the flaky
 * `http-performance` "sampled statement statistics" case). Every suite that samples takes this
 * lock shared for its sampling window; a full reset takes it exclusively, so it waits for every
 * window to end and no window starts while it runs. Advisory locks are per database: the lock
 * lives in each server's `postgres` database.
 */
const STATEMENT_STATS_LOCK = 7_270_002

export async function withStatementStatistics<T>(
  s: TestServer,
  mode: 'sampling' | 'reset',
  fn: () => Promise<T>,
): Promise<T> {
  return withSuperuser(s, 'postgres', async (c) => {
    const lock = mode === 'reset' ? 'exclusive' : 'shared'
    await acquireAdvisory(c, STATEMENT_STATS_LOCK, lock)
    try {
      return await fn()
    } finally {
      await releaseAdvisory(c, STATEMENT_STATS_LOCK, lock).catch(() => undefined)
    }
  })
}

/**
 * Runs `fn` while no session of the shared test server can change a role, a membership or a role
 * setting: a superuser transaction holds `SHARE` locks on the shared catalogs the cluster
 * fingerprint reads (`pg_authid`, `pg_auth_members`, `pg_db_role_setting`), so `CREATE`/`ALTER`/
 * `DROP ROLE`, `GRANT`/`REVOKE` of a role and `ALTER ROLE … SET` of every other suite wait until it
 * ends. Reads are not blocked. A test that compares cluster-global state read at two moments
 * (two cluster fingerprints) takes it, because parallel suites create and drop roles on the same
 * server all the time; the mutators need no lock of their own.
 */
export async function withClusterGlobalsFrozen<T>(s: TestServer, fn: () => Promise<T>): Promise<T> {
  return withSuperuser(s, 'postgres', async (c) => {
    await c.query('BEGIN')
    try {
      await c.query(
        'LOCK TABLE pg_catalog.pg_authid, pg_catalog.pg_auth_members, pg_catalog.pg_db_role_setting IN SHARE MODE',
      )
      return await fn()
    } finally {
      await c.query('ROLLBACK').catch(() => undefined)
    }
  })
}

/**
 * The longest one statement of a suite's turn on a shared server may take (building a template,
 * setting the roles). The others wait for the turn to end, in hooks with minutes of patience, so
 * a statement that hangs must fail in the suite that runs it, by name, and give the turn back.
 * Building the largest template takes seconds in all, under a minute on a very slow runner.
 */
const TURN_STATEMENT_MS = 120_000

/** Bounds each statement of the session: PostgreSQL cancels one that runs longer (57014). */
export async function boundStatements(c: pg.Client, ms = TURN_STATEMENT_MS): Promise<void> {
  await c.query(`SET statement_timeout = ${Math.trunc(ms)}`)
}

/** A password for a test login role, derived from the run's superuser secret (stable across suites). */
export function testRolePassword(role: string): string {
  return createHmac('sha256', testTargets().superuserPassword)
    .update(`exponetdb-target-test/${role}`)
    .digest('base64url')
}

/** A unique database name for one suite (lowercase, under 63 bytes). */
export function uniqueDatabaseName(label: string): string {
  const clean = label
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, 30)
  return `exdb_t_${clean}_${randomBytes(5).toString('hex')}`
}

/** Creates an empty database (owned by the superuser) and returns its name. */
export async function createDatabase(s: TestServer, label: string): Promise<string> {
  const name = uniqueDatabaseName(label)
  await withSuperuser(s, 'postgres', async (c) => {
    await c.query(`CREATE DATABASE "${name}"`)
  })
  return name
}

/**
 * Sessions of the server a few seconds short of a health condition of the activity probe
 * (`packages/postgres/src/probes.ts`, health.md §3): idle in a transaction or waiting on a lock
 * for 2 s of the 10 s, active for 20 s of the 30 s (and so of the 60 s of `stalled_sessions`),
 * and the client backends past 60 % of the usable slots of `connections_high` (75 %).
 */
const NEAR_A_CONDITION = `WITH a AS (
  SELECT pid, datname, application_name, state, wait_event_type, state_change, query_start
    FROM pg_catalog.pg_stat_activity
   WHERE backend_type = 'client backend' AND pid <> pg_catalog.pg_backend_pid()
), slots AS (
  SELECT current_setting('max_connections')::int
         - current_setting('superuser_reserved_connections')::int
         - coalesce(nullif(current_setting('reserved_connections', true), ''), '0')::int AS usable
)
SELECT pid, datname, application_name, state, wait_event_type
  FROM a
 WHERE (state IN ('idle in transaction', 'idle in transaction (aborted)') OR wait_event_type = 'Lock')
         AND clock_timestamp() - state_change >= interval '2 seconds'
    OR state = 'active' AND clock_timestamp() - query_start >= interval '20 seconds'
UNION ALL
SELECT NULL, NULL, 'client backends: ' || (SELECT count(*) FROM a) || ' of ' || usable, NULL, NULL
  FROM slots
 WHERE (SELECT count(*) FROM a) >= usable * 0.6`

/**
 * Waits until no session of the shared test server is near a health condition, for
 * {@link withQuietServer}. The activity probe reads the whole server
 * (`pg_stat_activity` of every database), and the server is shared by every suite of a run: the
 * probe suites hold 60 sessions idle in a transaction and a lock wait for 11 s on purpose, the
 * migration suites hold table locks in open transactions, so a target sampled while they hold is
 * `degraded` by sessions that are not its own (the flaky `http-registry` "registers a nonprod
 * target" case, 2026-12-06). No session is within 8 s of a condition when this returns, so a
 * sample that starts right after it cannot see one. A server that stays busy past the deadline
 * fails the test with the sessions, never passes it.
 */
async function waitForQuietServer(s: TestServer, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  await withSuperuser(s, 'postgres', async (c) => {
    for (;;) {
      const busy = (await c.query(NEAR_A_CONDITION)).rows
      if (busy.length === 0) return
      if (Date.now() > deadline) {
        throw new Error(`PostgreSQL ${s.major} stayed busy: ${JSON.stringify(busy)}`)
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  })
}

/** The advisory lock between {@link withQuietServer} and {@link withHealthCondition}. */
export const SERVER_ACTIVITY_LOCK = 7_270_003

/**
 * Runs `fn` (a health sample whose state the test asserts) while no other suite holds a health
 * condition on the shared test server. Waiting alone was not enough: a suite that keeps a session
 * near a condition on purpose for longer than the wait (a `COPY` that must run past the 60 s of
 * `stalled_sessions`) made the wait give up ("PostgreSQL 17 stayed busy", CI 2026-12-18), and a
 * sample without the wait read `degraded` (`mcp-replay`, the same day). The suites that make such
 * a condition say so ({@link withHealthCondition}, shared); this takes the lock exclusively, so it
 * waits for them to end and none begins until `fn` has returned. Conditions no suite declared are
 * still looked for, and fail the test by name after `quietMs`. Advisory locks are per database:
 * the lock lives in each server's `postgres` database.
 *
 * The wait for the lock is as long as the longest declared condition (over 60 s), on either side:
 * a test or hook that calls one of the two has a timeout of 240 s or more.
 */
export async function withQuietServer<T>(
  s: TestServer,
  fn: () => Promise<T>,
  quietMs = 40_000,
): Promise<T> {
  return withSuperuser(s, 'postgres', async (c) => {
    await acquireAdvisory(c, SERVER_ACTIVITY_LOCK)
    try {
      await waitForQuietServer(s, quietMs)
      return await fn()
    } finally {
      await releaseAdvisory(c, SERVER_ACTIVITY_LOCK).catch(() => undefined)
    }
  })
}

/**
 * Runs `fn`, which holds sessions of the shared test server in or near a health condition on
 * purpose (idle in a transaction or waiting for a lock for more than 2 s, a statement running for
 * more than 20 s, a large share of the connections). Several run at once; none runs while a suite
 * samples a target's health ({@link withQuietServer}). Not reentrant: never nest the two.
 */
export async function withHealthCondition<T>(s: TestServer, fn: () => Promise<T>): Promise<T> {
  return withSuperuser(s, 'postgres', async (c) => {
    await acquireAdvisory(c, SERVER_ACTIVITY_LOCK, 'shared')
    try {
      return await fn()
    } finally {
      await releaseAdvisory(c, SERVER_ACTIVITY_LOCK, 'shared').catch(() => undefined)
    }
  })
}

/** The advisory lock of {@link withClusterTurn} (any constant no other suite uses). */
const CLUSTER_TURN_LOCK = 7_270_001

/**
 * Runs `fn` while holding this cluster's worker turn: a session advisory
 * lock on a superuser connection (which no role connection limit counts).
 * The product's role connection limits are per cluster (migrator 2,
 * verifier 4: one installation's budget), and parallel suites are several
 * installations on one shared test cluster, so the suites that run the
 * worker against it take turns instead of exhausting each other's budget.
 */
export async function withClusterTurn<T>(s: TestServer, fn: () => Promise<T>): Promise<T> {
  return withSuperuser(s, 'postgres', async (c) => {
    await acquireAdvisory(c, CLUSTER_TURN_LOCK)
    try {
      return await fn()
    } finally {
      await releaseAdvisory(c, CLUSTER_TURN_LOCK).catch(() => undefined)
    }
  })
}

/** Drops a test database, ending its sessions first. */
export async function dropDatabase(s: TestServer, name: string): Promise<void> {
  if (!/^exdb_t_[a-z0-9_]+$/.test(name)) {
    throw new Error('only test databases are dropped')
  }
  await withSuperuser(s, 'postgres', async (c) => {
    await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
  })
}

/**
 * Runs statements in a database as the superuser, under a cluster-wide
 * advisory lock when `lock` is given (role creation is cluster-wide, so
 * parallel suites take turns).
 */
export async function runAsSuperuser(
  s: TestServer,
  database: string,
  statements: readonly string[],
  lock?: number,
): Promise<void> {
  await withSuperuser(s, database, async (c) => {
    if (lock !== undefined) {
      await acquireAdvisory(c, lock)
    }
    try {
      for (const statement of statements) {
        await c.query(statement)
      }
    } finally {
      if (lock !== undefined) {
        await releaseAdvisory(c, lock)
      }
    }
  })
}

/**
 * A checksum over everything a user could see change in a database's catalog
 * (relations with their columns, functions, schemas, large objects), read as
 * the superuser. Test assertions that a refused or read-only statement left
 * the database as it was; the temporary schemas of a session are excluded.
 */
export async function catalogChecksum(s: TestServer, database: string): Promise<string> {
  return withSuperuser(s, database, async (c) => {
    const { rows } = await c.query<{ checksum: string }>(
      `SELECT md5(string_agg(x, ',' ORDER BY x)) AS checksum FROM (
         SELECT 'rel:' || n.nspname || '.' || c.relname || ':' || c.relkind::text || ':' || c.relnatts AS x
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
         UNION ALL
         SELECT 'col:' || a.attrelid || '.' || a.attname || ':' || a.atttypid
           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE a.attnum > 0 AND NOT a.attisdropped
            AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
         UNION ALL
         SELECT 'fn:' || n.nspname || '.' || p.proname || ':' || p.oid
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
         UNION ALL
         SELECT 'ns:' || nspname FROM pg_namespace
          WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
         UNION ALL
         SELECT 'lo:' || count(*) FROM pg_largeobject_metadata
       ) t`,
    )
    return String(rows[0]?.checksum)
  })
}

export interface PsqlRun {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * Runs a script with psql as the superuser, the way a person runs the
 * product's bootstrap SQL: inside the server's container when it has one
 * (as `tooling/dev/targets.sh` and CI start them), else the host's psql
 * over verified TLS. `ON_ERROR_STOP` is on; the result carries the exit
 * status and both streams (psql writes notices and warnings to stderr).
 */
export async function runPsql(
  s: TestServer,
  script: string,
  database = 'postgres',
): Promise<PsqlRun> {
  const { spawn } = await import('node:child_process')
  const t = testTargets()
  const psqlArgs = ['-X', '-v', 'ON_ERROR_STOP=1']
  let command: string
  let args: string[]
  let env: NodeJS.ProcessEnv = process.env
  let cleanup = async () => {}
  if (s.container !== undefined) {
    command = 'docker'
    args = ['exec', '-i', s.container, 'psql', ...psqlArgs, '-U', t.superuser, '-d', database]
  } else {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { isIP } = await import('node:net')
    const dir = await mkdtemp(join(tmpdir(), 'exdb-psql-'))
    const ca = join(dir, 'ca.crt')
    await writeFile(ca, t.caPem, { mode: 0o600 })
    cleanup = () => rm(dir, { recursive: true, force: true })
    const address =
      isIP(s.host) === 0 ? `host=${s.host}` : `host=${t.serverName} hostaddr=${s.host}`
    command = 'psql'
    args = [
      ...psqlArgs,
      `${address} port=${s.port} user=${t.superuser} dbname=${database} sslmode=verify-full sslrootcert=${ca}`,
    ]
    env = { ...process.env, PGPASSWORD: t.superuserPassword }
  }
  try {
    return await new Promise<PsqlRun>((resolve, reject) => {
      const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString('utf8')
      })
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString('utf8')
      })
      child.on('error', reject)
      child.on('close', (code) => resolve({ status: code ?? -1, stdout, stderr }))
      child.stdin.end(script)
    })
  } finally {
    await cleanup()
  }
}
