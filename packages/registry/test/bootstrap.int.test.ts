import { bootstrapScript } from '@exponetdb/postgres'
import {
  createDatabase,
  dropDatabase,
  loginClient,
  matrix,
  runAsSuperuser,
  runPsql,
  type TestServer,
  withRolesHeld,
  withSuperuser,
} from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  clusterBootstrapSql,
  planEnvironmentCreate,
  planExecutionRoleExceptionDeclare,
  planProductCreate,
  planProjectCreate,
  planProjectUpdate,
  planTargetRegister,
  type RegistryActor,
} from '../src/index.ts'
import {
  actor,
  ensureRoles,
  type Harness,
  harness,
  password,
  planContent,
  readyCluster,
  registerDatabase,
  run,
  submit,
  targetDatabase,
  verifyCredentials,
} from './harness.ts'

/**
 * The bootstrap SQL of an external cluster run with psql on real
 * PostgreSQL 16, 17 and 18 (Wave 9 order A8):
 *
 * - generated from the registry: the registered database, a database named
 *   in the request before its registration, the execution roles of the
 *   project placed on the cluster (and of a project named in the request),
 *   the legacy ledger read;
 * - run twice it converges: no error, the same roles, memberships,
 *   settings and privileges; a role created later is granted on the next
 *   run;
 * - the migrator gets `SET`, never `INHERIT`, on each fit execution role;
 *   a role that can log in, reaches a predefined role or holds `BYPASSRLS`
 *   without a declared exception is never granted (a warning names it), a
 *   missing one gets a notice.
 *
 * The test servers are shared, and their ExponetDB roles carry the shared
 * connection limit of the test kit (several installations per cluster), so
 * the run replaces the product's per-installation limits with that value
 * and holds the kit's role lock; everything else is the product's text.
 * The unit tests pin the limits.
 */
const suffix = Date.now().toString(36)
const role = (name: string) => `exdb_it_bs_${name}_${suffix}`
const OWNER = role('owner')
const ADOPTED = role('adopted')
const LOGIN = role('login')
const REACH = role('reach')
const LATER = role('later')
const OTHER = role('other')
// ADR-0039 §5: a hosted provider's administrator, not a superuser (CREATEROLE, pg_monitor admin).
const ADMIN = role('admin')
const ROLES = [OWNER, ADOPTED, LOGIN, REACH, LATER, OTHER, ADMIN]
const MISSING = `exdb_t_aaa_missing_${suffix}`

const SHARED_CONNECTION_LIMIT = 32
const shared = (script: string) =>
  script.replaceAll(/CONNECTION LIMIT [0-9]+/g, `CONNECTION LIMIT ${SHARED_CONNECTION_LIMIT}`)
/**
 * The script alters ExponetDB's shared roles: it runs under the test kit's role lock, so
 * no parallel suite provisions them at the same time (`tuple concurrently updated`).
 */
const runBootstrap = (s: TestServer, script: string) =>
  withRolesHeld(s, () => runPsql(s, shared(script)))

let h: Harness
let a: RegistryActor
let projectId = ''
let otherProjectId = ''
let productIdOf = ''
const created: { server: TestServer; database: string }[] = []

beforeAll(async () => {
  h = await harness('exdb_it_bootstrap')
  a = actor()
  const slug = `bs${suffix}`
  const product = await run(h, a, (tx) =>
    planProductCreate(tx, h.context, a, { slug, displayName: 'Bootstrap' }),
  )
  const productId = String((await planContent(h, product.plan.planId))['productId'])
  productIdOf = productId
  for (const [name, roles] of [
    ['platform', { owner: OWNER, adopted: ADOPTED, login: LOGIN, reach: REACH, later: LATER }],
    ['other', { owner: OTHER }],
  ] as const) {
    const project = await run(h, a, (tx) =>
      planProjectCreate(tx, h.context, a, { product: slug, slug: name, displayName: name }),
    )
    const id = String((await planContent(h, project.plan.planId))['projectId'])
    const update = await run(h, a, (tx) =>
      planProjectUpdate(tx, h.context, a, id, { executionRoles: roles }),
    )
    expect(update.operation.state).toBe('succeeded')
    if (name === 'platform') projectId = id
    else otherProjectId = id
  }
}, 120_000)

afterAll(async () => {
  await h?.close()
  for (const c of created) await dropDatabase(c.server, c.database).catch(() => undefined)
  for (const s of matrix()) {
    await runAsSuperuser(
      s,
      'postgres',
      ROLES.map((r) => `DROP ROLE IF EXISTS ${r}`),
    ).catch(() => undefined)
  }
})

/** The state the script sets, read from the catalogs as the superuser. */
async function state(s: TestServer, databases: readonly string[]) {
  return withSuperuser(s, 'postgres', async (c) => {
    const roles = await c.query(
      `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls,
              rolinherit, rolconnlimit,
              -- The script sets PostgreSQL's own settings only. A custom one (its name holds a
              -- dot) is a suite's running at the same time (settings-leak.int gives the shared
              -- reader one), never the script's.
              (SELECT array_agg(x ORDER BY x) FROM unnest(s.setconfig) x
                WHERE split_part(x, '=', 1) NOT LIKE '%.%') AS settings
         FROM pg_catalog.pg_roles r
         LEFT JOIN pg_catalog.pg_db_role_setting s ON s.setrole = r.oid AND s.setdatabase = 0
        WHERE rolname LIKE 'exponetdb\\_%' OR rolname = ANY ($1)
        ORDER BY rolname`,
      [ROLES],
    )
    const members = await c.query(
      `SELECT g.rolname AS granted, m.rolname AS member, a.inherit_option, a.set_option, a.admin_option
         FROM pg_catalog.pg_auth_members a
         JOIN pg_catalog.pg_roles g ON g.oid = a.roleid
         JOIN pg_catalog.pg_roles m ON m.oid = a.member
        -- The memberships the script grants: ExponetDB's roles in ExponetDB's and the
        -- predefined roles, and this file's roles. A suite running at the same time grants
        -- its own test roles to the migrator (credential-db-owner.int), never one of these.
        WHERE (m.rolname LIKE 'exponetdb\\_%'
               AND (g.rolname LIKE 'exponetdb\\_%' OR g.rolname LIKE 'pg\\_%'))
           OR g.rolname = ANY ($1)
        ORDER BY 1, 2`,
      [ROLES],
    )
    const acls = await c.query(
      `SELECT datname, datacl::text FROM pg_catalog.pg_database WHERE datname = ANY ($1) ORDER BY 1`,
      [databases],
    )
    return { roles: roles.rows, members: members.rows, acls: acls.rows }
  })
}

const ledgerAcl = (s: TestServer, database: string) =>
  withSuperuser(s, database, async (c) => {
    const r = await c.query(
      `SELECT n.nspacl::text AS schema, c.relacl::text AS ledger
         FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'supabase_migrations' AND c.relname = 'schema_migrations'`,
    )
    return r.rows[0]
  })

const migratorGrants = async (s: TestServer) =>
  withSuperuser(s, 'postgres', async (c) => {
    const r = await c.query(
      `SELECT g.rolname AS role, a.inherit_option AS inherit, a.set_option AS set
         FROM pg_catalog.pg_auth_members a
         JOIN pg_catalog.pg_roles g ON g.oid = a.roleid
        WHERE a.member = 'exponetdb_migrator'::regrole AND g.rolname = ANY ($1)
        ORDER BY 1`,
      [ROLES],
    )
    return r.rows
  })

describe.each(matrix().map((s) => [s.major, s] as const))(
  'the observer-only bootstrap SQL as a non-superuser administrator on PostgreSQL %i (ADR-0039 §5)',
  (_major, s) => {
    it('runs twice as the administrator and leaves the observer, pg_monitor, its settings and CONNECT', async () => {
      // The test servers share exponetdb_observer (created by the superuser): the administrator
      // holds ADMIN on it as the creator of a role does, and owns the database it grants on.
      // The roles are provisioned here, not assumed: on a fresh server this file can run before
      // any suite that creates them (provisioning takes the same advisory lock as withRolesHeld,
      // so it runs first, outside it).
      await ensureRoles(s)
      const database = await createDatabase(s, 'bsobs')
      created.push({ server: s, database })
      await withRolesHeld(s, () =>
        runAsSuperuser(s, 'postgres', [
          `CREATE ROLE ${ADMIN} LOGIN NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`,
          `GRANT pg_monitor TO ${ADMIN} WITH ADMIN OPTION, INHERIT FALSE, SET FALSE`,
          `GRANT exponetdb_observer TO ${ADMIN} WITH ADMIN OPTION, INHERIT FALSE, SET FALSE`,
          `ALTER DATABASE "${database}" OWNER TO ${ADMIN}`,
        ]),
      )
      try {
        const asAdmin = (script: string) => `SET ROLE ${ADMIN};\n${script}`
        // The full script needs a superuser (temp_file_limit, BYPASSRLS): it stops on its first error.
        const full = await runBootstrap(s, asAdmin(bootstrapScript([database])))
        expect(full.status).not.toBe(0)
        const observerOnly = bootstrapScript([database], { roles: 'observer' })
        for (const attempt of ['first', 'second']) {
          const r = await runBootstrap(s, asAdmin(observerOnly))
          expect(r.status, `${attempt}: ${r.stderr}`).toBe(0)
          expect(r.stderr, attempt).not.toMatch(/ERROR/)
        }
        const facts = await withSuperuser(s, 'postgres', async (c) => {
          const observer = await c.query(
            `SELECT r.rolcanlogin, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls,
                    (SELECT array_agg(x ORDER BY x) FROM unnest(st.setconfig) x) AS settings,
                    (SELECT a.inherit_option::text || a.set_option::text FROM pg_catalog.pg_auth_members a
                      WHERE a.member = r.oid AND a.roleid = 'pg_monitor'::regrole
                        AND a.grantor = '${ADMIN}'::regrole) AS monitor_by_admin
               FROM pg_catalog.pg_roles r
               LEFT JOIN pg_catalog.pg_db_role_setting st ON st.setrole = r.oid AND st.setdatabase = 0
              WHERE r.rolname = 'exponetdb_observer'`,
          )
          const acl = await c.query(
            'SELECT datacl::text AS acl FROM pg_catalog.pg_database WHERE datname = $1',
            [database],
          )
          return { observer: observer.rows[0], acl: String(acl.rows[0]?.acl) }
        })
        expect(facts.observer).toMatchObject({
          rolcanlogin: true,
          rolsuper: false,
          rolcreatedb: false,
          rolcreaterole: false,
          rolreplication: false,
          rolbypassrls: false,
          monitor_by_admin: 'truefalse',
        })
        expect(facts.observer?.settings).toEqual(
          expect.arrayContaining([
            'default_transaction_read_only=on',
            'idle_in_transaction_session_timeout=30s',
            'statement_timeout=30s',
          ]),
        )
        expect(facts.acl).toContain(`exponetdb_observer=c/${ADMIN}`)
        // Nothing else was granted on the database (no CREATE for a ledger owner, no other role).
        expect(facts.acl).not.toMatch(/exponetdb_(ledger_owner|reader|verifier|operator|migrator)=/)
        // An observer that is a member of another role is refused, and nothing is granted.
        const other = await createDatabase(s, 'bsobs2')
        created.push({ server: s, database: other })
        // The membership that makes the script refuse is granted in the same psql session and
        // transaction as the refused script, so it is never committed: the test servers' observer
        // role is shared, and every suite that verifies an observer credential on this server
        // meanwhile would see the membership and fail it (observer_credential_missing; the CI
        // failure of database-retire and registry after this test began to run its body).
        await runAsSuperuser(s, 'postgres', [`ALTER DATABASE "${other}" OWNER TO ${ADMIN}`])
        await withRolesHeld(s, async () => {
          const refused = await runPsql(
            s,
            [
              'BEGIN;',
              'GRANT pg_read_all_settings TO exponetdb_observer;',
              asAdmin(shared(bootstrapScript([other], { roles: 'observer' }))),
            ].join('\n'),
          )
          expect(refused.status).not.toBe(0)
          expect(refused.stderr).toContain('is a member of a role other than pg_monitor')
        })
        // Nothing of it stayed: the shared observer has no other membership.
        const memberships = await withSuperuser(s, 'postgres', (c) =>
          c.query(
            `SELECT count(*)::int AS n FROM pg_catalog.pg_auth_members a
              WHERE a.member = 'exponetdb_observer'::regrole
                AND a.roleid = 'pg_read_all_settings'::regrole`,
          ),
        )
        expect(memberships.rows[0]?.n).toBe(0)
        const untouched = await withSuperuser(s, 'postgres', (c) =>
          c.query('SELECT datacl::text AS acl FROM pg_catalog.pg_database WHERE datname = $1', [
            other,
          ]),
        )
        expect(String(untouched.rows[0]?.acl)).not.toContain('exponetdb_observer')
        await runAsSuperuser(s, 'postgres', [`ALTER DATABASE "${other}" OWNER TO CURRENT_USER`])
      } finally {
        // Cleanup also after a failure: afterAll drops the administrator, which must own nothing.
        await withRolesHeld(s, () =>
          runAsSuperuser(s, 'postgres', [
            `ALTER DATABASE "${database}" OWNER TO CURRENT_USER`,
            `REASSIGN OWNED BY ${ADMIN} TO CURRENT_USER`,
            `REVOKE pg_monitor FROM exponetdb_observer GRANTED BY ${ADMIN}`,
            `REVOKE exponetdb_observer FROM ${ADMIN}`,
            `REVOKE pg_monitor FROM ${ADMIN}`,
          ]),
        )
      }
    })
  },
)

describe.each(matrix().map((s) => [s.major, s] as const))(
  'the bootstrap SQL on PostgreSQL %i',
  (_major, s) => {
    it('converges when run twice, grants only fit execution roles and lets the observer read the ledger', async () => {
      // One staging environment per server (one target per path), with the declared exception.
      const env = await run(h, a, (tx) =>
        planEnvironmentCreate(tx, h.context, a, productIdOf, {
          slug: `staging${s.major}`,
          displayName: `Staging ${s.major}`,
          tier: 'nonprod',
        }),
      )
      const environmentId = String((await planContent(h, env.plan.planId))['environmentId'])
      const declared = await run(h, a, (tx) =>
        planExecutionRoleExceptionDeclare(tx, h.context, a, projectId, environmentId, {
          role: ADOPTED,
          reason: 'Definer functions of the adopted schema read FORCE tables.',
        }),
      )
      expect(declared.operation.state).toBe('succeeded')
      const clusterId = await readyCluster(h, a, s, 'ip', `bootstrap pg${s.major}`)
      await submit(h, a, clusterId, 'verifier')
      await verifyCredentials(h)
      await runAsSuperuser(s, 'postgres', [
        `CREATE ROLE ${OWNER} NOLOGIN`,
        `CREATE ROLE ${ADOPTED} NOLOGIN BYPASSRLS`,
        `CREATE ROLE ${LOGIN} LOGIN`,
        `CREATE ROLE ${REACH} NOLOGIN`,
        `GRANT pg_read_all_data TO ${REACH}`,
        `CREATE ROLE ${OTHER} NOLOGIN`,
      ])
      // A registered database with a placed target of the project, and one not registered yet.
      const registered = await targetDatabase(s, 'bs_registered')
      created.push({ server: s, database: registered })
      const databaseId = await registerDatabase(h, a, clusterId, registered)
      const target = await run(h, a, (tx) =>
        planTargetRegister(tx, h.context, a, {
          projectId: projectId as never,
          environmentId: environmentId as never,
          databaseId: databaseId as never,
        }),
      )
      expect(target.operation.state).toBe('succeeded')
      const pending = await createDatabase(s, 'bs_pending')
      created.push({ server: s, database: pending })
      await runAsSuperuser(s, pending, [
        'CREATE SCHEMA supabase_migrations',
        'CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, name text, statements text[])',
        `INSERT INTO supabase_migrations.schema_migrations VALUES ('20260101000000', 'init', ARRAY['select 1'])`,
      ])

      const generate = (projects: { projectId?: string } = {}) =>
        clusterBootstrapSql(h.worker, clusterId, {
          // A database not created yet, sorted before the pending one: psql goes on after it.
          databases: [pending, registered, MISSING],
          ledgers: ['supabase', 'drizzle'],
          ...projects,
        })
      const bootstrap = await generate()
      expect(bootstrap.databases).toEqual([registered, MISSING, pending])
      expect(bootstrap.pendingDatabases).toEqual([MISSING, pending])
      expect(bootstrap.legacyLedgers).toEqual(['drizzle', 'supabase'])
      expect(bootstrap.executionRoles).toEqual(
        [
          { name: ADOPTED, bypassRlsExcused: true },
          { name: LATER, bypassRlsExcused: false },
          { name: LOGIN, bypassRlsExcused: false },
          { name: OWNER, bypassRlsExcused: false },
          { name: REACH, bypassRlsExcused: false },
        ].sort((x, y) => (x.name < y.name ? -1 : 1)),
      )
      expect(bootstrap.script).not.toMatch(/PASSWORD/)
      // A project named in the request (no target here yet) adds its roles.
      const withOther = await generate({ projectId: otherProjectId })
      expect(withOther.executionRoles.map((r) => r.name)).toContain(OTHER)

      const first = await runBootstrap(s, withOther.script)
      expect(first.stderr).not.toMatch(/ERROR/)
      expect(first.status).toBe(0)
      expect(first.stderr).toContain(`execution role ${LATER} does not exist yet`)
      expect(first.stderr).toContain(`database ${MISSING} does not exist yet`)
      expect(first.stdout).toContain(`database ${MISSING} does not exist yet`)
      expect(first.stderr).toContain(`WARNING:  execution role ${LOGIN} is not granted`)
      expect(first.stderr).toContain(`WARNING:  execution role ${REACH} is not granted`)
      expect(await migratorGrants(s)).toEqual(
        [ADOPTED, OTHER, OWNER].sort().map((r) => ({ role: r, inherit: false, set: true })),
      )
      const after = await state(s, [registered, pending])
      const ledgerAfter = await ledgerAcl(s, pending)
      expect(ledgerAfter?.ledger).toContain('exponetdb_observer=r/')
      expect(ledgerAfter?.schema).toContain('exponetdb_observer=U/')
      for (const row of after.acls) {
        expect(String(row.datacl)).toContain('exponetdb_migrator=c/')
        expect(String(row.datacl)).toContain('exponetdb_ledger_owner=C/')
      }

      // Again: the same state, the same notices, no error.
      const second = await runBootstrap(s, withOther.script)
      expect(second.status).toBe(0)
      expect(second.stderr).not.toMatch(/ERROR/)
      expect(await state(s, [registered, pending])).toEqual(after)
      expect(await ledgerAcl(s, pending)).toEqual(ledgerAfter)

      // The observer reads the declared ledger, and only through the grant.
      const observer = await loginClient(s, 'exponetdb_observer', password('observer'), pending)
      try {
        const rows = await observer.query(
          'SELECT version FROM supabase_migrations.schema_migrations',
        )
        expect(rows.rows).toEqual([{ version: '20260101000000' }])
      } finally {
        await observer.end()
      }

      // A role created afterwards is granted on the next run.
      await runAsSuperuser(s, 'postgres', [`CREATE ROLE ${LATER} NOLOGIN`])
      const third = await runBootstrap(s, withOther.script)
      expect(third.status).toBe(0)
      expect(third.stderr).not.toContain(`execution role ${LATER}`)
      expect((await migratorGrants(s)).map((r) => r.role)).toContain(LATER)
      await runAsSuperuser(s, 'postgres', [
        `REVOKE ${OWNER}, ${ADOPTED}, ${OTHER}, ${LATER} FROM exponetdb_migrator`,
        ...ROLES.map((r) => `DROP ROLE ${r}`),
      ])
    }, 180_000)

    it('runs no event trigger of a database it connects to', async () => {
      const name = await createDatabase(s, 'bs_events')
      created.push({ server: s, database: name })
      await runAsSuperuser(s, name, [
        'CREATE SCHEMA supabase_migrations',
        'CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY)',
        'CREATE TABLE public.ran (at text)',
        `CREATE FUNCTION public.note() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO public.ran VALUES (tg_event || ' ' || pg_catalog.current_setting('application_name')); END $$`,
        'CREATE EVENT TRIGGER note_ddl ON ddl_command_start EXECUTE FUNCTION public.note()',
        ...(s.major < 17
          ? []
          : ['CREATE EVENT TRIGGER note_login ON login EXECUTE FUNCTION public.note()']),
      ])
      const bootstrap = () =>
        runBootstrap(s, bootstrapScript([name], { legacyLedgers: ['supabase'] }))
      const first = await bootstrap()
      if (s.major < 17) {
        expect(first.status).not.toBe(0)
        expect(first.stderr).toMatch(/enabled event triggers \(note_ddl\)/)
        await runAsSuperuser(s, name, ['ALTER EVENT TRIGGER note_ddl DISABLE'])
        expect((await bootstrap()).status).toBe(0)
      } else {
        expect(first.status, first.stderr).toBe(0)
      }
      // The test's own connections log in too; psql's leaves nothing.
      const ran = await withSuperuser(s, name, (c) =>
        c.query(`SELECT at FROM public.ran WHERE at LIKE '%psql%'`),
      )
      expect(ran.rows).toEqual([])
      expect(String((await ledgerAcl(s, name))?.ledger)).toContain('exponetdb_observer')
    }, 120_000)

    it('lets an administrator without superuser rights work beside the event triggers of the provider', async () => {
      const admin = role(`evadmin${s.major}`)
      const other = role(`evother${s.major}`)
      const name = await createDatabase(s, 'bs_evadmin')
      created.push({ server: s, database: name })
      await runAsSuperuser(s, 'postgres', [
        `CREATE ROLE ${admin} NOLOGIN CREATEROLE`,
        `CREATE ROLE ${other} NOLOGIN`,
        `GRANT pg_monitor TO ${admin} WITH ADMIN OPTION`,
        `GRANT exponetdb_observer TO ${admin} WITH ADMIN OPTION`,
        `GRANT CONNECT ON DATABASE ${name} TO ${admin} WITH GRANT OPTION`,
      ])
      try {
        await runAsSuperuser(s, name, [
          `CREATE SCHEMA supabase_migrations AUTHORIZATION ${admin}`,
          'CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY)',
          `ALTER TABLE supabase_migrations.schema_migrations OWNER TO ${admin}`,
          'CREATE FUNCTION public.note() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END $$',
          'CREATE EVENT TRIGGER note_ddl ON ddl_command_start EXECUTE FUNCTION public.note()',
        ])
        // The block that grants, as the script has it, in a session of the administrator.
        const script = bootstrapScript([name], { legacyLedgers: ['supabase'], roles: 'observer' })
        const block = script.slice(script.lastIndexOf('DO $exdb$'), script.lastIndexOf('\\else'))
        const grant = () =>
          runPsql(
            s,
            `\\set ON_ERROR_STOP on\n\\connect ${name}\nSET SESSION AUTHORIZATION ${admin};\n${block}`,
          )
        const own = await grant()
        expect(own.status, own.stderr).toBe(0)
        // A function of a third role stops the script.
        await runAsSuperuser(s, name, [`ALTER FUNCTION public.note() OWNER TO ${other}`])
        const foreign = await grant()
        expect(foreign.status).not.toBe(0)
        expect(foreign.stderr).toMatch(/enabled event triggers \(note_ddl\)/)
      } finally {
        await runAsSuperuser(s, name, [
          `REASSIGN OWNED BY ${admin}, ${other} TO postgres`,
          `DROP OWNED BY ${admin}, ${other} CASCADE`,
        ])
        await runAsSuperuser(s, 'postgres', [
          `DROP OWNED BY ${admin}, ${other} CASCADE`,
          `DROP ROLE ${admin}`,
          `DROP ROLE ${other}`,
        ])
      }
    }, 120_000)

    it('never grants the ledger read in another database than the one named', async () => {
      // psql drops double quotes from a \connect argument: a \connect to exdb"_t_… would
      // reach exdb_t_…, which holds a ledger table.
      const lookalike = await createDatabase(s, 'bs_lookalike')
      created.push({ server: s, database: lookalike })
      const quoted = `${lookalike.slice(0, 4)}"${lookalike.slice(4)}`
      await runAsSuperuser(s, lookalike, [
        'CREATE SCHEMA supabase_migrations',
        'CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY)',
      ])
      const r = await runBootstrap(s, bootstrapScript([quoted], { legacyLedgers: ['supabase'] }))
      expect(r.status, r.stderr).toBe(0)
      expect(r.stdout).toContain(`database ${quoted}: its name holds a double quote`)
      expect(String((await ledgerAcl(s, lookalike))?.ledger)).not.toContain('exponetdb_observer')
    }, 120_000)
  },
)
