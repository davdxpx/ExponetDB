import { randomBytes } from 'node:crypto'
import type { DbAccessReach, RelationPrivilege } from '@exponetdb/contracts'
import { newId } from '@exponetdb/kernel'
import { dropDatabase, matrix, runAsSuperuser, withSuperuser } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { open, prepareDatabase } from '../../postgres/test/targets.ts'
import { type AccessFacts, readAccessFacts } from '../src/access/facts.ts'
import { AccessResolver } from '../src/access/resolve.ts'
import { databaseAccessView, relationAccessView, roleAccessView } from '../src/access/views.ts'

/**
 * Who may do what, held against PostgreSQL itself on every supported major
 * version ([database-access.md](../../../exponetdb-docs/03-database-model/database-access.md)).
 *
 * First over random roles, memberships and grants: every answer of the
 * resolver is compared with `has_table_privilege` and its relatives, with
 * `row_security_active`, and with what happens when the role really reads,
 * writes, creates a table or grants itself a role. Then hand-made cases for
 * the ways around a table's own list (views, copies, partitions, functions).
 * The facts are read as the observer, never as the superuser.
 */
type Client = Parameters<Parameters<typeof withSuperuser>[2]>[0]

const TARGET = { targetId: newId('tgt', Date.now()) }

/** A small seeded generator (mulberry32): a failure names its seed and repeats. */
function randomFrom(seed: number) {
  let a = seed
  const next = () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    chance: (p: number) => next() < p,
    pick: <T>(list: readonly T[]): T => {
      const item = list[Math.floor(next() * list.length)]
      if (item === undefined) throw new Error('nothing to pick from')
      return item
    },
  }
}

const bool = (value: boolean) => (value ? 'TRUE' : 'FALSE')
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`

async function factsOf(
  server: ReturnType<typeof matrix>[number],
  database: string,
): Promise<AccessFacts> {
  const session = await open(server, database, 'observer')
  try {
    return await session.readOnly((tx) => readAccessFacts(tx, { include: null, exclude: [] }))
  } finally {
    await session.close()
  }
}

/** Runs `fn` with `role` taken on and undoes everything it did; a refusal is `null`. */
async function acting<T>(c: Client, role: string, fn: () => Promise<T>): Promise<T | null> {
  await c.query('BEGIN')
  try {
    await c.query(`SET LOCAL ROLE ${quoted(role)}`)
    return await fn()
  } catch (error) {
    const { code, message } = error as Error & { code?: string }
    // insufficient_privilege, invalid_grant_operation (a circle)
    if (code === '42501' || code === '0LP01') return null
    // The ADMIN option is reached only through a membership without INHERIT.
    if (message === 'no possible grantors') return null
    throw error
  } finally {
    await c.query('ROLLBACK')
  }
}

const privilegesFor = (major: number): RelationPrivilege[] => [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
  ...(major >= 17 ? (['MAINTAIN'] as const) : []),
]
const BY_COLUMN: readonly RelationPrivilege[] = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']
const COLUMNS = ['id', 'tag', 'note']
const SCHEMAS = ['s0', 's1', 's2']
const TABLES = Array.from({ length: 9 }, (_, i) => ({
  schema: SCHEMAS[i % 3] ?? 's0',
  name: `t${i}`,
}))

interface World {
  readonly roles: readonly string[]
  readonly statements: readonly string[]
}

/** Random roles, memberships, owners, grants, policies and defaults. */
function world(seed: number, major: number, prefix: string, database: string): World {
  const r = randomFrom(seed)
  const roles = Array.from({ length: 12 }, (_, i) => `${prefix}_${i}`)
  const grantee = () => (r.chance(0.12) ? 'PUBLIC' : r.pick(roles))
  const all = privilegesFor(major)
  const some = () => all.filter(() => r.chance(0.3))
  const out: string[] = roles.map(
    (name) =>
      `CREATE ROLE ${name} ${r.chance(0.5) ? 'LOGIN' : 'NOLOGIN'} ${r.chance(0.05) ? 'SUPERUSER' : 'NOSUPERUSER'} ${r.chance(0.12) ? 'BYPASSRLS' : 'NOBYPASSRLS'} ${r.chance(0.1) ? 'REPLICATION' : 'NOREPLICATION'} ${r.chance(0.3) ? 'CREATEROLE' : 'NOCREATEROLE'}`,
  )
  // Members come before and after the roles they are members of, never in a circle.
  const order = roles.map((name) => ({ name, at: r.pick([0, 1, 2, 3, 4, 5, 6, 7]) }))
  for (const role of order) {
    for (const member of order) {
      if (role.at >= member.at || !r.chance(0.22)) continue
      out.push(
        `GRANT ${role.name} TO ${member.name} WITH INHERIT ${bool(r.chance(0.6))}, SET ${bool(r.chance(0.6))}, ADMIN ${bool(r.chance(0.25))}`,
      )
    }
  }
  const predefined = [
    'pg_read_all_data',
    'pg_write_all_data',
    'pg_read_server_files',
    'pg_execute_server_program',
    ...(major >= 17 ? ['pg_maintain'] : []),
  ]
  for (const name of predefined) {
    if (r.chance(0.4)) {
      out.push(
        `GRANT ${name} TO ${r.pick(roles)} WITH INHERIT ${bool(r.chance(0.7))}, SET ${bool(r.chance(0.7))}`,
      )
    }
  }
  out.push(`ALTER DATABASE "${database}" OWNER TO ${r.pick(roles)}`)
  if (r.chance(0.6)) out.push(`REVOKE CONNECT ON DATABASE "${database}" FROM PUBLIC`)
  out.push(`GRANT CONNECT ON DATABASE "${database}" TO ${r.pick(roles)}`)
  for (const schema of SCHEMAS) {
    out.push(`CREATE SCHEMA ${schema} AUTHORIZATION ${r.pick(roles)}`)
    out.push(`GRANT CREATE ON SCHEMA ${schema} TO PUBLIC`)
    for (let i = 0; i < 3; i++) out.push(`GRANT USAGE ON SCHEMA ${schema} TO ${grantee()}`)
    if (r.chance(0.2)) out.push(`REVOKE USAGE ON SCHEMA ${schema} FROM CURRENT_USER`)
  }
  for (const [i, t] of TABLES.entries()) {
    const at = `${t.schema}.${t.name}`
    const owner = r.pick(roles)
    out.push(`CREATE TABLE ${at} (id integer, tag text, note text)`)
    out.push(`INSERT INTO ${at} VALUES (0, 'none', '')`)
    out.push(`ALTER TABLE ${at} OWNER TO ${owner}`)
    if (r.chance(0.25)) out.push(`REVOKE ALL ON ${at} FROM ${owner}`)
    for (let g = 0; g < 4; g++) {
      const list = some()
      if (list.length > 0) out.push(`GRANT ${list.join(', ')} ON ${at} TO ${grantee()}`)
    }
    if (r.chance(0.3)) out.push(`GRANT SELECT ON ${at} TO pg_database_owner`)
    for (let g = 0; g < 3; g++) {
      // Not `tag`: the policies read it, and an update must leave it alone.
      out.push(`GRANT ${r.pick(BY_COLUMN)} (${r.pick(['id', 'note'])}) ON ${at} TO ${grantee()}`)
    }
    if (i % 3 === 0) continue
    out.push(`ALTER TABLE ${at} ENABLE ROW LEVEL SECURITY`)
    if (r.chance(0.4)) out.push(`ALTER TABLE ${at} FORCE ROW LEVEL SECURITY`)
    for (let p = 0; p < 4; p++) {
      if (r.chance(0.2)) continue
      const command = r.pick(['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'])
      const permissive = r.chance(0.75)
      const test = permissive ? `tag = 'p${p}'` : `tag <> 'p${p}'`
      out.push(`INSERT INTO ${at} VALUES (${p + 1}, 'p${p}', '')`)
      out.push(
        `CREATE POLICY ${permissive ? 'allow' : 'deny'}_p${p} ON ${at} AS ${permissive ? 'PERMISSIVE' : 'RESTRICTIVE'} FOR ${command} TO ${[grantee(), r.pick(roles)].join(', ')} ${command === 'INSERT' ? 'WITH CHECK' : 'USING'} (${test})`,
      )
    }
  }
  for (let i = 0; i < 4; i++) {
    const at = `${r.pick(SCHEMAS)}.f${i}`
    out.push(
      `CREATE FUNCTION ${at}(integer) RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`,
      `ALTER FUNCTION ${at}(integer) OWNER TO ${r.pick(roles)}`,
    )
    if (r.chance(0.7)) out.push(`REVOKE EXECUTE ON FUNCTION ${at}(integer) FROM PUBLIC`)
    out.push(`GRANT EXECUTE ON FUNCTION ${at}(integer) TO ${r.pick(roles)}`)
  }
  for (let i = 0; i < 5; i++) {
    const list = some()
    if (list.length === 0) continue
    out.push(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${r.pick(roles.slice(0, 4))} ${r.chance(0.5) ? `IN SCHEMA ${r.pick(SCHEMAS)}` : ''} GRANT ${list.join(', ')} ON TABLES TO ${grantee()}`,
    )
  }
  return { roles, statements: out }
}

/** The tags a command reaches by the policies the answer names. */
function tagsBy(reach: DbAccessReach, command: string, tags: readonly string[]): string[] {
  if (reach.rows.state !== 'policies') return [...tags]
  const policies = reach.rows.commands.find((c) => c.command === command)?.policies ?? []
  const named = (kind: string) =>
    policies.filter((p) => p.startsWith(kind)).map((p) => p.slice(kind.length))
  return tags.filter((t) => named('allow_').includes(t) && !named('deny_').includes(t))
}

const holding = (reach: DbAccessReach | null, p: RelationPrivilege) =>
  reach?.privileges.includes(p) === true
const holdingSome = (reach: DbAccessReach | null, p: RelationPrivilege) =>
  holding(reach, p) || reach?.columnPrivileges.some((c) => c.privilege === p) === true

/** Sorted, for a comparison that names every difference at once. */
const lines = (list: readonly string[]) => [...new Set(list)].sort()

async function askCatalog(c: Client, query: string, params: unknown[]): Promise<string[]> {
  const { rows } = await c.query<{ line: string }>(query, params)
  return lines(rows.map((r: { line: string }) => r.line))
}

describe.each(matrix().map((s) => [s.major, s] as const))(
  'access on PostgreSQL %i, against PostgreSQL itself',
  (major, server) => {
    const cleanups: (() => Promise<void>)[] = []
    const privileges = privilegesFor(major)

    afterAll(async () => {
      for (const cleanup of cleanups) await cleanup()
    })

    async function build(statements: (database: string, prefix: string) => World) {
      const prefix = `acc_${randomBytes(5).toString('hex')}`
      const database = await prepareDatabase(server, `access_${major}`)
      const { roles, statements: list } = statements(database, prefix)
      cleanups.push(async () => {
        await dropDatabase(server, database)
        await runAsSuperuser(
          server,
          'postgres',
          roles.map((name) => `DROP ROLE IF EXISTS ${name}`),
        )
      })
      await runAsSuperuser(server, database, list)
      return { database, prefix, roles }
    }

    it.each([1, 2, 3, 4, 5, 6])('agrees over random grants (seed %i)', async (seed) => {
      const { database, roles } = await build((db, prefix) => world(seed, major, prefix, db))
      const access = new AccessResolver(await factsOf(server, database))
      const { facts } = access
      expect(facts.complete).toBe(true)
      const mine = [...facts.roles.values()].filter((r) => roles.includes(r.name))
      expect(mine).toHaveLength(roles.length)
      const relations = [...facts.relations.values()].filter((r) => r.name.startsWith('t'))
      expect(relations).toHaveLength(TABLES.length)
      const roleOf = (name: string) => {
        const role = mine.find((r) => r.name === name)
        if (role === undefined) throw new Error(`no role ${name}`)
        return role
      }

      await withSuperuser(server, database, async (c) => {
        // Memberships: whose privileges a role uses, whom it may become.
        const pairs = 'unnest($1::text[]) m CROSS JOIN pg_catalog.pg_roles r WHERE r.rolname <> m'
        const known = [...facts.roles.values()]
        expect(
          lines(
            mine.flatMap((m) =>
              m.superuser
                ? []
                : known
                    .filter((r) => r.oid !== m.oid && access.uses(m.oid).has(r.oid))
                    .map((r) => `${m.name} uses ${r.name}`),
            ),
          ),
        ).toEqual(
          await askCatalog(
            c,
            `SELECT m || ' uses ' || r.rolname AS line FROM ${pairs}
                AND NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = m)
                AND pg_catalog.pg_has_role(m, r.oid, 'USAGE')`,
            [roles],
          ),
        )
        expect(
          lines(mine.flatMap((m) => access.switches(m).map((r) => `${m.name} becomes ${r.name}`))),
        ).toEqual(
          await askCatalog(
            c,
            `SELECT m || ' becomes ' || r.rolname AS line FROM ${pairs}
                AND NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = m)
                AND pg_catalog.pg_has_role(m, r.oid, 'SET')`,
            [roles],
          ),
        )

        // Every privilege on every table, whole, on some column and on each column.
        const reaches = mine.flatMap((role) =>
          relations.map((rel) => ({ role, rel, reach: access.reach(role, rel) })),
        )
        expect(
          lines(
            reaches.flatMap(({ role, rel, reach }) =>
              privileges.flatMap((p) => [
                ...(holding(reach, p) ? [`${role.name} ${p} ${rel.name}`] : []),
                ...(BY_COLUMN.includes(p) && holdingSome(reach, p)
                  ? [`${role.name} ${p} ${rel.name} some`]
                  : []),
                ...(BY_COLUMN.includes(p)
                  ? COLUMNS.filter(
                      (col) =>
                        holding(reach, p) ||
                        reach?.columnPrivileges.some(
                          (x) => x.privilege === p && x.names.includes(col),
                        ),
                    ).map((col) => `${role.name} ${p} ${rel.name}.${col}`)
                  : []),
              ]),
            ),
          ),
        ).toEqual(
          await askCatalog(
            c,
            `WITH asked AS (SELECT m, t.oid, t.relname, p FROM unnest($1::text[]) m, unnest($2::oid[]) o
                 JOIN pg_catalog.pg_class t ON t.oid = o, unnest($3::text[]) p)
             SELECT m || ' ' || p || ' ' || relname AS line FROM asked
              WHERE pg_catalog.has_table_privilege(m, oid, p)
             UNION ALL SELECT m || ' ' || p || ' ' || relname || ' some' FROM asked
              WHERE p = ANY($4) AND CASE WHEN p = ANY($4) THEN pg_catalog.has_any_column_privilege(m, oid, p) END
             UNION ALL SELECT m || ' ' || p || ' ' || relname || '.' || col FROM asked, unnest($5::text[]) col
              WHERE p = ANY($4) AND CASE WHEN p = ANY($4) THEN pg_catalog.has_column_privilege(m, oid, col, p) END`,
            [roles, relations.map((r) => r.oid), privileges, BY_COLUMN, COLUMNS],
          ),
        )

        // The ways named add up to exactly what is held.
        for (const { role, rel, reach } of reaches) {
          if (reach === null) continue
          const label = `${role.name} on ${rel.name}`
          expect(lines(reach.ways.flatMap((w) => w.privileges)), label).toEqual(
            lines(reach.privileges),
          )
        }

        // Schemas, the database, functions.
        expect(
          lines([
            ...mine.flatMap((m) =>
              [...facts.schemas.values()]
                .filter((s) => access.schemaUsage(m, s.oid))
                .map((s) => `${m.name} in ${s.name}`),
            ),
            ...mine.filter((m) => access.connects(m)).map((m) => `${m.name} connects`),
            ...mine.flatMap((m) =>
              facts.functions
                .filter((f) => access.mayCall(m, f))
                .map((f) => `${m.name} calls ${f.name}`),
            ),
          ]),
        ).toEqual(
          await askCatalog(
            c,
            `SELECT m || ' in ' || n.nspname AS line FROM unnest($1::text[]) m, pg_catalog.pg_namespace n
              WHERE n.oid = ANY($2::oid[]) AND pg_catalog.has_schema_privilege(m, n.oid, 'USAGE')
             UNION ALL SELECT m || ' connects' FROM unnest($1::text[]) m
              WHERE pg_catalog.has_database_privilege(m, pg_catalog.current_database(), 'CONNECT')
             UNION ALL SELECT m || ' calls ' || f.proname FROM unnest($1::text[]) m, pg_catalog.pg_proc f
              WHERE f.prosecdef AND f.pronamespace = ANY($2::oid[])
                AND pg_catalog.has_function_privilege(m, f.oid, 'EXECUTE')
                AND pg_catalog.has_schema_privilege(m, f.pronamespace, 'USAGE')`,
            [roles, [...facts.schemas.keys()]],
          ),
        )

        // Row security: what PostgreSQL says, and what really comes back.
        for (const { role, rel, reach } of reaches) {
          const at = `${rel.schema}.${rel.name}`
          const label = `${role.name} on ${at}`
          const tags = (await c.query<{ tag: string }>(`SELECT tag FROM ${at}`)).rows.map(
            (x) => x.tag,
          )
          if (reach?.schemaUsage === true && holding(reach, 'SELECT')) {
            const { rows } = (await acting(c, role.name, () =>
              c.query<{ on: boolean }>(`SELECT pg_catalog.row_security_active('${at}') AS on`),
            )) ?? { rows: [] }
            expect(rows[0]?.on, label).toBe(reach.rows.state === 'policies')
          }
          const can = (p: RelationPrivilege) => reach?.schemaUsage === true && holdingSome(reach, p)
          const expected = (p: RelationPrivilege) =>
            reach !== null && can(p) ? tagsBy(reach, p, tags).length : null

          const seen = await acting(c, role.name, async () =>
            Number((await c.query(`SELECT count(*) AS n FROM ${at}`)).rows[0]?.n),
          )
          expect(seen, `${label}: reads`).toBe(expected('SELECT'))

          for (const { command, policies, noRows } of reach?.rows.commands ?? []) {
            const allowed = policies.some((name) => name.startsWith('allow_'))
            expect(noRows, `${label}: ${command} without a permissive policy`).toBe(!allowed)
          }

          const deleted = await acting(
            c,
            role.name,
            async () => (await c.query(`DELETE FROM ${at}`)).rowCount,
          )
          expect(deleted, `${label}: deletes`).toBe(expected('DELETE'))

          const column = holding(reach, 'UPDATE')
            ? 'note'
            : (reach?.columnPrivileges.find((x) => x.privilege === 'UPDATE')?.names[0] ?? 'note')
          const updated = await acting(
            c,
            role.name,
            async () => (await c.query(`UPDATE ${at} SET ${column} = NULL`)).rowCount,
          )
          expect(updated, `${label}: updates`).toBe(expected('UPDATE'))

          if (reach?.schemaUsage === true && holding(reach, 'INSERT')) {
            const inserted: string[] = []
            for (const tag of tags) {
              const done = await acting(c, role.name, () =>
                c.query(`INSERT INTO ${at} (tag) VALUES ('${tag}')`),
              )
              if (done !== null) inserted.push(tag)
            }
            expect(lines(inserted), `${label}: inserts`).toEqual(
              lines(tagsBy(reach, 'INSERT', tags)),
            )
          }
        }

        // A role it says it can grant itself, it can; and no other.
        for (const role of mine) {
          const as = [role, ...access.switches(role)]
          if (as.some((r) => r.superuser)) {
            expect(access.canGrantItself(role)).toEqual([])
            continue
          }
          const already = new Set(as.map((r) => r.oid))
          const granted: string[] = []
          for (const other of mine.filter((r) => !already.has(r.oid))) {
            for (const by of as) {
              const got = await acting(c, by.name, async () => {
                await c.query(`GRANT ${other.name} TO ${role.name} WITH SET TRUE`)
                const { rows } = await c.query<{ ok: boolean }>(
                  `SELECT pg_catalog.pg_has_role('${role.name}', '${other.name}', 'SET') AS ok`,
                )
                return rows[0]?.ok
              })
              if (got === true) granted.push(other.name)
            }
          }
          expect(lines(access.canGrantItself(role).map((r) => r.name)), role.name).toEqual(
            lines(granted),
          )
        }

        // Default privileges: what a table created now would really carry.
        for (const creator of mine) {
          for (const schema of SCHEMAS) {
            const real = await acting(c, creator.name, async () => {
              await c.query('RESET ROLE')
              await c.query(`GRANT USAGE ON SCHEMA ${schema} TO PUBLIC`)
              await c.query(`SET LOCAL ROLE ${creator.name}`)
              await c.query(`CREATE TABLE ${schema}.fresh (id integer)`)
              await c.query('RESET ROLE')
              return askCatalog(
                c,
                `SELECT m || ' ' || p AS line FROM unnest($1::text[]) m, unnest($2::text[]) p
                  WHERE pg_catalog.has_table_privilege(m, '${schema}.fresh', p)
                    AND NOT pg_catalog.pg_has_role(m, '${creator.name}', 'USAGE')
                    AND p <> ALL (CASE WHEN pg_catalog.pg_has_role(m, 'pg_read_all_data', 'USAGE') THEN '{SELECT}'::text[] ELSE '{}' END)
                    AND p <> ALL (CASE WHEN pg_catalog.pg_has_role(m, 'pg_write_all_data', 'USAGE') THEN '{INSERT,UPDATE,DELETE}'::text[] ELSE '{}' END)
                    ${major >= 17 ? "AND NOT (p = 'MAINTAIN' AND pg_catalog.pg_has_role(m, 'pg_maintain', 'USAGE'))" : ''}`,
                [roles, privileges],
              )
            })
            const covered = (m: string, p: RelationPrivilege) =>
              [...access.uses(roleOf(m).oid).keys()].some((oid) => {
                const name = facts.roles.get(oid)?.name
                return (
                  (name === 'pg_read_all_data' && p === 'SELECT') ||
                  (name === 'pg_write_all_data' && ['INSERT', 'UPDATE', 'DELETE'].includes(p)) ||
                  (name === 'pg_maintain' && p === 'MAINTAIN')
                )
              })
            const told = roles.flatMap((m) => {
              const all = roleAccessView(TARGET, { facts, observedAt: '' }, m).newTables.filter(
                (n) => n.createdBy === creator.name,
              )
              const entry =
                all.find((n) => n.schema === schema) ?? all.find((n) => n.schema === null)
              return (entry?.privileges ?? []).filter((p) => !covered(m, p)).map((p) => `${m} ${p}`)
            })
            expect(lines(told), `a table of ${creator.name} in ${schema}`).toEqual(real)
          }
        }
      })
    })

    describe('the ways around a list', () => {
      let database = ''
      let p = ''
      let facts: AccessFacts
      const relation = (name: string) => relationAccessView(TARGET, { facts, observedAt: '' }, name)
      const role = (name: string) => roleAccessView(TARGET, { facts, observedAt: '' }, name)
      /** The rows a role really gets, `null` when refused. */
      const count = (as: string, from: string) =>
        withSuperuser(server, database, (c) =>
          acting(c, as, async () =>
            Number((await c.query(`SELECT count(*) AS n FROM ${from}`)).rows[0]?.n),
          ),
        )

      beforeAll(async () => {
        const built = await build((_db, prefix) => {
          p = prefix
          const roles = ['owner', 'viewer', 'app', 'admin', 'bypass'].map((n) => `${prefix}_${n}`)
          const [owner, viewer, app, admin, bypass] = roles
          return {
            roles,
            statements: [
              ...roles.map((n) => `CREATE ROLE ${n}`),
              `ALTER ROLE ${bypass} BYPASSRLS`,
              `GRANT ${bypass} TO ${admin} WITH INHERIT TRUE, SET TRUE`,
              `CREATE TABLE public.notes (id integer, office integer)`,
              `INSERT INTO public.notes SELECT i, i FROM generate_series(1, 5) i`,
              `ALTER TABLE public.notes OWNER TO ${owner}`,
              `ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY`,
              `CREATE POLICY one_office ON public.notes TO ${app}, ${admin} USING (office = 1)`,
              `GRANT SELECT ON public.notes TO ${app}, ${admin}, ${viewer}, ${bypass}`,
              `CREATE VIEW public.by_owner AS SELECT * FROM public.notes`,
              `ALTER VIEW public.by_owner OWNER TO ${owner}`,
              `CREATE VIEW public.by_viewer AS SELECT * FROM public.notes`,
              `ALTER VIEW public.by_viewer OWNER TO ${viewer}`,
              `CREATE VIEW public.by_caller WITH (security_invoker = true) AS SELECT * FROM public.notes`,
              `ALTER VIEW public.by_caller OWNER TO ${owner}`,
              `CREATE VIEW public.nested AS SELECT * FROM public.by_caller`,
              `ALTER VIEW public.nested OWNER TO ${owner}`,
              `CREATE VIEW public.caller_over_owner WITH (security_invoker) AS SELECT * FROM public.by_owner`,
              `GRANT SELECT ON public.by_owner, public.by_viewer, public.by_caller, public.nested, public.caller_over_owner TO ${app}`,
              `CREATE MATERIALIZED VIEW public.copied AS SELECT * FROM public.by_caller WITH NO DATA`,
              `ALTER MATERIALIZED VIEW public.copied OWNER TO ${owner}`,
              `REFRESH MATERIALIZED VIEW public.copied`,
              `GRANT SELECT ON public.copied TO ${app}`,
              `CREATE TABLE public.logs (day integer, office integer) PARTITION BY LIST (day)`,
              `CREATE TABLE public.logs_1 PARTITION OF public.logs FOR VALUES IN (1)`,
              `INSERT INTO public.logs VALUES (1, 1), (1, 2)`,
              `ALTER TABLE public.logs ENABLE ROW LEVEL SECURITY`,
              `GRANT SELECT ON public.logs, public.logs_1 TO ${app}`,
              `CREATE FUNCTION public.peek() RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = '' AS 'SELECT count(*) FROM public.notes'`,
              `ALTER FUNCTION public.peek() OWNER TO ${owner}`,
              `CREATE FUNCTION public.on_write() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS 'BEGIN RETURN NEW; END'`,
              `CREATE SCHEMA closed`,
              `CREATE TABLE closed.secret (id integer)`,
              `GRANT SELECT ON closed.secret TO ${app}`,
              `CREATE TABLE public."odd "".name" (id integer)`,
              `GRANT SELECT ON public."odd "".name" TO ${app}`,
            ],
          }
        })
        database = built.database
        facts = await factsOf(server, database)
      })

      const view = (name: string) => {
        const found = relation('public.notes').views.filter((v) => v.name === name)
        expect(found, name).toHaveLength(1)
        return found[0]
      }

      it("reads a view with its owner's rights, past the policies when it owns the table", async () => {
        expect(view('by_owner')).toMatchObject({
          runsAs: 'owner',
          rightsOf: `${p}_owner`,
          rows: 'bypassed',
          readers: { names: expect.arrayContaining([`${p}_app`]) },
        })
        expect(await count(`${p}_app`, 'public.by_owner')).toBe(5)
        // Its owner may read the table but no policy names it.
        expect(view('by_viewer')).toMatchObject({ rightsOf: `${p}_viewer`, rows: 'policies' })
        expect(await count(`${p}_app`, 'public.by_viewer')).toBe(0)
      })

      it('reads a security_invoker view as the caller, also below another view', async () => {
        expect(view('by_caller')).toMatchObject({ runsAs: 'caller', rightsOf: null, rows: null })
        expect(await count(`${p}_app`, 'public.by_caller')).toBe(1)
        expect(view('nested')).toMatchObject({
          runsAs: 'caller',
          rightsOf: null,
          through: [{ name: 'by_caller' }],
        })
        expect(await count(`${p}_app`, 'public.nested')).toBe(1)
      })

      it('keeps the owner below a security_invoker view', async () => {
        expect(view('caller_over_owner')).toMatchObject({
          runsAs: 'owner',
          rightsOf: `${p}_owner`,
          rows: 'bypassed',
        })
        expect(await count(`${p}_app`, 'public.caller_over_owner')).toBe(5)
      })

      it('names a materialized view a copy made with the rights of its owner', async () => {
        expect(view('copied')).toMatchObject({
          runsAs: 'copy',
          rightsOf: `${p}_owner`,
          rows: 'bypassed',
          through: [{ name: 'by_caller' }],
        })
        expect(await count(`${p}_app`, 'public.copied')).toBe(5)
      })

      it('checks a partition by its own list and policies', async () => {
        const children = relation('public.logs').children
        expect(children).toMatchObject([{ name: 'logs_1', rowSecurity: false }])
        expect(children[0]?.readers.names).toContain(`${p}_app`)
        expect(await count(`${p}_app`, 'public.logs')).toBe(0)
        expect(await count(`${p}_app`, 'public.logs_1')).toBe(2)
        expect(relation('public.logs_1').parents).toMatchObject([
          { name: 'logs', rowSecurity: true },
        ])
      })

      it('lists the functions that run with the rights of the owner, never a trigger', () => {
        const { functions } = relation('public.notes')
        const names = functions.items.map((f) => f.name)
        expect(names).toContain('peek')
        expect(names).not.toContain('on_write')
        expect(functions.items.find((f) => f.name === 'peek')).toMatchObject({
          owner: `${p}_owner`,
          everyRole: true,
        })
      })

      it('takes BYPASSRLS on by switching only, never by inheritance', async () => {
        const admin = role(`${p}_admin`)
        expect(admin.role.standouts).toMatchObject([
          { kind: 'bypass_rls', bySwitchingTo: `${p}_bypass` },
        ])
        const notes = admin.relations.items.find((r) => r.name === 'notes')
        expect(notes?.asItself?.rows.state).toBe('policies')
        expect(notes?.bySwitching).toMatchObject([
          { role: `${p}_bypass`, reach: { rows: { state: 'bypassed', because: 'bypass_rls' } } },
        ])
        expect(await count(`${p}_admin`, 'public.notes')).toBe(1)
        expect(await count(`${p}_bypass`, 'public.notes')).toBe(5)
      })

      it('says that a privilege cannot be used without the schema', async () => {
        const secret = role(`${p}_app`).relations.items.find((r) => r.name === 'secret')
        expect(secret?.asItself).toMatchObject({ schemaUsage: false, privileges: ['SELECT'] })
        expect(await count(`${p}_app`, 'closed.secret')).toBeNull()
      })

      it('finds a relation by its quoted name and refuses an unknown one', () => {
        expect(relation('public."odd "".name"').relation.name).toBe('odd ".name')
        expect(() => relation('public.nothing')).toThrow()
        expect(() => role(`${p}_nobody`)).toThrow()
      })

      it('lists every role, the ones that stand out first', () => {
        const all = databaseAccessView(TARGET, { facts, observedAt: '' })
        const first = all.roles.findIndex((r) => r.standouts.length === 0)
        expect(all.roles.slice(first).every((r) => r.standouts.length === 0)).toBe(true)
        expect(all.roles[0]?.standouts[0]?.kind).toBe('superuser')
        expect(all.roles.find((r) => r.name === `${p}_owner`)?.standouts).toMatchObject([
          { kind: 'owns_tables_with_policies', tables: 1 },
        ])
        expect(all.limits).toContain('policy_text_not_judged')
      })
    })
  },
)
