import {
  createDatabase,
  databaseFromFixture,
  ensureTemplate,
  type Fixture,
  loginPassword,
  provisionRoles,
  runAsSuperuser,
  type TestServer,
  testTargets,
} from '@exponetdb/testkit'
import { beforeAll } from 'vitest'
import {
  type AccessRole,
  type ConnectionSpec,
  clusterBootstrapStatements,
  databaseBootstrapStatements,
  type Endpoint,
  type OpenOptions,
  passwordStatements,
  ROLE_NAMES,
  TargetSession,
} from '../src/index.ts'

const provisioned = new Map<TestServer, Promise<void>>()

/**
 * Test glue: the run's servers with ExponetDB's roles from the product bootstrap SQL. Once per
 * server and test file: every call takes the role lock all suites of the run share, and the
 * roles are the same each time.
 */
export function ensureRoles(server: TestServer): Promise<void> {
  const known = provisioned.get(server)
  if (known !== undefined) return known
  const roles = provisionRoles(server, {
    roles: ROLE_NAMES,
    cluster: (v) => clusterBootstrapStatements(v),
    passwords: (v) => passwordStatements(v),
  })
  provisioned.set(server, roles)
  // A failure belongs to the test it hit; the next one tries again.
  roles.catch(() => provisioned.delete(server))
  return roles
}

/**
 * For the tests of the enclosing `describe` that call {@link prepareDatabase} themselves: takes
 * this file's turns on the shared server before them, in a hook. The roles and the templates are
 * built one suite at a time (testkit role and template locks), so a small fixture may wait
 * until another file has built its catalog of thousands of tables. That wait is not the test's: in
 * its body it used up the test's own limit (`fp1-001`, CI 2026-12-25). After this hook the body
 * only copies the finished template and takes neither lock. A `fixture` missing here still
 * works, but its test waits in its body again.
 */
export function prepareServer(server: TestServer, fixtures: readonly Fixture[] = []): void {
  beforeAll(async () => {
    await ensureRoles(server)
    for (const fixture of fixtures) await ensureTemplate(server, fixture)
  })
}

export function endpoint(server: TestServer, overrides: Partial<Endpoint> = {}): Endpoint {
  const t = testTargets()
  return {
    host: server.host,
    port: server.port,
    tlsServerName: t.serverName,
    caPem: t.caPem,
    ...overrides,
  }
}

export function spec(
  server: TestServer,
  database: string,
  role: AccessRole,
  overrides: Partial<ConnectionSpec> = {},
): ConnectionSpec {
  return {
    endpoint: endpoint(server),
    database,
    role,
    user: ROLE_NAMES[role],
    password: loginPassword(ROLE_NAMES[role]),
    applicationName: `exponetdb/test/${role}`,
    ...overrides,
  }
}

/** A fresh database (empty or from a fixture) with the per-database bootstrap grants. */
export async function prepareDatabase(
  server: TestServer,
  label: string,
  fixture?: Fixture,
  extra: readonly string[] = [],
): Promise<string> {
  await ensureRoles(server)
  const database =
    fixture === undefined
      ? await createDatabase(server, label)
      : await databaseFromFixture(server, fixture, label)
  await runAsSuperuser(server, database, [...databaseBootstrapStatements(database), ...extra])
  return database
}

export function open(
  server: TestServer,
  database: string,
  role: AccessRole,
  options: OpenOptions = {},
  overrides: Partial<ConnectionSpec> = {},
): Promise<TargetSession> {
  return TargetSession.open(spec(server, database, role, overrides), options)
}
