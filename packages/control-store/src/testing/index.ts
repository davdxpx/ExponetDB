import { createHmac, randomBytes } from 'node:crypto'
import { type InstallationId, newId } from '@exponetdb/kernel'
import pg from 'pg'
import { createDatabaseSql, databaseGrantsSql, inDatabaseSql, rolesSql } from '../bootstrap-sql.ts'
import { loadBundleSet } from '../bundles.ts'
import { TEST_MIGRATE_LOCK, TEST_ROLES_LOCK } from '../locks.ts'
import { CONTROL_STORE_ROLES, type ControlStoreRole } from '../roles.ts'
import { migrateControlStore } from '../runner.ts'
import { scramSha256Verifier } from '../scram.ts'
import { ControlStore, type ControlStoreOptions } from '../store.ts'

/**
 * Integration test harness: real PostgreSQL 17, never an emulation (P-2).
 *
 * `EXDB_TEST_PG_URL` names a superuser of a disposable server (a local
 * container or the CI service). Without it, integration suites fail with an
 * explanation instead of being skipped. The harness creates the five roles
 * through the production bootstrap SQL, with passwords derived from the
 * superuser URL (so parallel suites in several packages agree on them), and a
 * fresh database per suite through the production database SQL. Test-only:
 * product code never imports this subpath.
 */
export const TEST_PG_URL_ENV = 'EXDB_TEST_PG_URL'

export function testSuperuserUrl(): string {
  const url = process.env[TEST_PG_URL_ENV]
  if (url === undefined || url.length === 0) {
    throw new Error(
      `${TEST_PG_URL_ENV} is not set. Integration tests need a disposable PostgreSQL 17 superuser URL (see exponetdb-docs/12-operations/local-development.md).`,
    )
  }
  return url
}

export function testPassword(superUrl: string, role: ControlStoreRole): string {
  return createHmac('sha256', superUrl).update(`exponetdb-test/${role}`).digest('base64url')
}

function withDatabase(
  url: string,
  database: string,
  user?: { name: string; password: string },
): string {
  const u = new URL(url)
  u.pathname = `/${database}`
  if (user !== undefined) {
    u.username = user.name
    u.password = user.password
  }
  return u.toString()
}

async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

/**
 * Whether the test server answers a query now (connection timeout
 * `timeoutMs`), or the error it gave: the host scenarios tell a lab whose
 * Control Store is down or shutting down from a product failure with it.
 */
export async function probeTestServer(
  timeoutMs = 5000,
): Promise<{ readonly code: string | undefined; readonly message: string } | undefined> {
  const url = process.env[TEST_PG_URL_ENV]
  if (url === undefined || url === '') {
    return { code: undefined, message: `${TEST_PG_URL_ENV} is not set` }
  }
  const client = new pg.Client({
    connectionString: withDatabase(url, 'postgres'),
    connectionTimeoutMillis: timeoutMs,
  })
  try {
    await client.connect()
    await client.query('SELECT 1')
    return undefined
  } catch (error) {
    const code = (error as { code?: unknown }).code
    return {
      code: typeof code === 'string' ? code : undefined,
      message: error instanceof Error ? error.message : String(error),
    }
  } finally {
    await client.end().catch(() => undefined)
  }
}

/**
 * The test Control Store server hosts every parallel test installation at once (integration
 * files in parallel, two packages at a time under turbo), all logging in as the same five roles,
 * while the product's limits (`ROLE_CONNECTION_LIMITS`) hold per installation: one cluster, one
 * ExponetDB. The shared runtime roles therefore get room for several installations here, as the
 * target servers' roles do (`packages/testkit` `SHARED_CONNECTION_LIMIT`). Measured on a full
 * parallel run (2026-12-06): serve peaked at 24 locally and reached the product's 50 on CI
 * (`53300 too many connections for role "exdb_serve"`). The migrate and audit roles keep the
 * product's limits: their suites take turns (`TEST_MIGRATE_LOCK`). The server's
 * `max_connections` is raised to match (`tooling/dev/control-store.sh`, the CI job). The product
 * limits are proven where one installation owns its cluster (the host tests, the local lab).
 */
export const TEST_CONNECTION_LIMITS: Readonly<Partial<Record<ControlStoreRole, number>>> = {
  exdb_serve: 120,
  exdb_worker: 120,
  exdb_gateway: 60,
}

/** Creates or updates the five roles with the production role SQL. Serialized across suites. */
export async function ensureTestRoles(superUrl = testSuperuserUrl()): Promise<void> {
  const verifiers = Object.fromEntries(
    CONTROL_STORE_ROLES.map((role) => [role, scramSha256Verifier(testPassword(superUrl, role))]),
  )
  await withClient(withDatabase(superUrl, 'postgres'), async (client) => {
    await client.query('SELECT pg_advisory_lock($1::int, $2::int)', [
      TEST_ROLES_LOCK.key1,
      TEST_ROLES_LOCK.key2,
    ])
    try {
      const statements = rolesSql({
        exdb_migrate: verifiers['exdb_migrate'] ?? '',
        exdb_serve: verifiers['exdb_serve'] ?? '',
        exdb_worker: verifiers['exdb_worker'] ?? '',
        exdb_gateway: verifiers['exdb_gateway'] ?? '',
        exdb_audit_maint: verifiers['exdb_audit_maint'] ?? '',
      })
      // One transaction: the product's role SQL sets the product limits, the test limits follow,
      // and no other session sees the product limits in between.
      await client.query('BEGIN')
      for (const statement of statements) {
        await client.query(statement)
      }
      for (const [role, limit] of Object.entries(TEST_CONNECTION_LIMITS)) {
        await client.query(`ALTER ROLE ${role} CONNECTION LIMIT ${limit}`)
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      await client.query('SELECT pg_advisory_unlock($1::int, $2::int)', [
        TEST_ROLES_LOCK.key1,
        TEST_ROLES_LOCK.key2,
      ])
    }
  })
}

export interface TestDatabase {
  readonly name: string
  readonly superuserUrl: string
  url(role: ControlStoreRole): string
  store(role: ControlStoreRole, options?: Partial<ControlStoreOptions>): ControlStore
  /** Runs SQL as the bootstrap superuser in this database (fixtures, inspection). */
  asSuperuser<T>(fn: (client: pg.Client) => Promise<T>): Promise<T>
  /** Runs `fn` on a plain connection of `role` (assertions on SQLSTATE and server message). */
  asRole<T>(role: ControlStoreRole, fn: (client: pg.Client) => Promise<T>): Promise<T>
  drop(): Promise<void>
}

/** A new, empty Control Store database bootstrapped with the production SQL. */
export async function createTestDatabase(prefix = 'exdb_it'): Promise<TestDatabase> {
  const superUrl = testSuperuserUrl()
  await ensureTestRoles(superUrl)
  const name = `${prefix}_${randomBytes(6).toString('hex')}`
  await withClient(withDatabase(superUrl, 'postgres'), async (client) => {
    await client.query(createDatabaseSql(name))
    for (const statement of databaseGrantsSql(name)) {
      await client.query(statement)
    }
  })
  const dbSuperUrl = withDatabase(superUrl, name)
  await withClient(dbSuperUrl, async (client) => {
    for (const statement of inDatabaseSql()) {
      await client.query(statement)
    }
  })
  const stores: ControlStore[] = []
  const url = (role: ControlStoreRole): string =>
    withDatabase(superUrl, name, { name: role, password: testPassword(superUrl, role) })
  return {
    name,
    superuserUrl: dbSuperUrl,
    url,
    store(role, options) {
      const store = new ControlStore({ url: url(role), role, poolMax: 4, ...options })
      stores.push(store)
      return store
    },
    asSuperuser: (fn) => withClient(dbSuperUrl, fn),
    asRole: (role, fn) => withClient(url(role), fn),
    async drop() {
      await Promise.all(stores.map((s) => s.close()))
      await withClient(withDatabase(superUrl, 'postgres'), async (client) => {
        await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
      })
    },
  }
}

export interface MigratedTestDatabase extends TestDatabase {
  readonly installationId: InstallationId
}

/**
 * A test database with the shipped Control Store bundles applied and verified.
 * Migrations of parallel suites take turns (`TEST_MIGRATE_LOCK`): the migrate
 * role's connection limit is cluster-wide, and a refused connection would
 * leave a bundle unverified.
 */
export async function migratedTestDatabase(prefix?: string): Promise<MigratedTestDatabase> {
  const db = await createTestDatabase(prefix)
  const superUrl = withDatabase(testSuperuserUrl(), 'postgres')
  return withClient(superUrl, async (lock) => {
    await lock.query('SELECT pg_advisory_lock($1::int, $2::int)', [
      TEST_MIGRATE_LOCK.key1,
      TEST_MIGRATE_LOCK.key2,
    ])
    const store = db.store('exdb_migrate', { poolMax: 2 })
    try {
      const report = await migrateControlStore({
        store,
        bundles: await loadBundleSet(),
        engineVersion: 'test',
        newInstallationId: () => newId('ins', Date.now()),
      })
      if (report.state.status !== 'current') {
        const failed = report.verifications
          .filter((v) => v.status !== 'passed')
          .map(
            (v) =>
              `${v.migrationId} ${v.status} ${v.errorCode ?? ''} [${v.failedChecks.join(', ')}]`,
          )
        throw new Error(
          `test database not current after migration: ${report.state.status} (${failed.join('; ')})`,
        )
      }
      return { ...db, installationId: report.installationId }
    } finally {
      await store.close()
      await lock.query('SELECT pg_advisory_unlock($1::int, $2::int)', [
        TEST_MIGRATE_LOCK.key1,
        TEST_MIGRATE_LOCK.key2,
      ])
    }
  })
}
