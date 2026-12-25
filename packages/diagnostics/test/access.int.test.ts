import { randomBytes } from 'node:crypto'
import {
  DatabaseAccessSchema,
  type DbAccessReach,
  RelationAccessSchema,
  type RelationPrivilege,
  type RoleAccess,
  RoleAccessSchema,
} from '@exponetdb/contracts'
import { newId } from '@exponetdb/kernel'
import { dropDatabase, matrix, runAsSuperuser, withSuperuser } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { open, prepareDatabase, prepareServer } from '../../postgres/test/targets.ts'
import {
  type AccessFacts,
  type RelationFact,
  type RoleFact,
  readAccessFacts,
} from '../src/access/facts.ts'
import { AccessResolver, hasPolicies } from '../src/access/resolve.ts'
import { databaseAccessView, relationAccessView, roleAccessView } from '../src/access/views.ts'
import { Ways } from '../src/access/ways.ts'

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

const OBSERVED = '2026-01-01T00:00:00.000Z'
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
    // object_not_in_prerequisite_state: a copy that was never filled.
    if (code === '55000') return null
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
    out.push(`INSERT INTO ${at} VALUES (0, '${t.name}/none', '')`)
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
      const test = permissive ? `tag = '${t.name}/p${p}'` : `tag <> '${t.name}/p${p}'`
      out.push(`INSERT INTO ${at} VALUES (${p + 1}, '${t.name}/p${p}', '')`)
      out.push(
        `CREATE POLICY ${permissive ? 'allow' : 'deny'}_p${p} ON ${at} AS ${permissive ? 'PERMISSIVE' : 'RESTRICTIVE'} FOR ${command} TO ${[grantee(), r.pick(roles)].join(', ')} ${command === 'INSERT' ? 'WITH CHECK' : 'USING'} (${test})`,
      )
    }
  }
  if (r.chance(0.7)) out.push('ALTER TABLE s1.t7 INHERIT s0.t6')
  if (r.chance(0.7)) out.push('ALTER TABLE s2.t8 INHERIT s1.t7')
  // A second parent: its rows are the child's too.
  if (r.chance(0.5)) out.push('ALTER TABLE s2.t8 INHERIT s2.t5')
  if (r.chance(0.5)) out.push('ALTER TABLE s1.t4 INHERIT s0.t3', 'ALTER TABLE s1.t4 INHERIT s0.t0')
  const sources = TABLES.map((t) => `${t.schema}.${t.name}`)
  for (let i = 0; i < 9; i++) {
    const at = `${r.pick(SCHEMAS)}.v${i}`
    const query = `SELECT tag FROM ${r.pick(sources)}${r.chance(0.3) ? ` UNION ALL SELECT tag FROM ${r.pick(sources)}` : ''}`
    const copy = r.chance(0.2)
    out.push(
      copy
        ? `CREATE MATERIALIZED VIEW ${at} AS ${query} WITH NO DATA`
        : `CREATE VIEW ${at} WITH (security_invoker = ${r.chance(0.4)}) AS ${query}`,
      `ALTER ${copy ? 'MATERIALIZED ' : ''}VIEW ${at} OWNER TO ${r.pick(roles)}`,
      `GRANT SELECT ON ${at} TO ${grantee()}, ${r.pick(roles)}`,
    )
    // It fails where the owner may not read what the query names; the copy then stays empty.
    if (copy) {
      out.push(
        `DO $$ BEGIN REFRESH MATERIALIZED VIEW ${at}; EXCEPTION WHEN insufficient_privilege OR object_not_in_prerequisite_state THEN NULL; END $$`,
      )
    }
    sources.push(at)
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
function tagsBy(
  reach: DbAccessReach,
  command: string,
  table: string,
  tags: readonly string[],
): string[] {
  if (reach.rows.state !== 'policies') return [...tags]
  const policies = reach.rows.commands.find((c) => c.command === command)?.policies ?? []
  const named = (kind: string) =>
    policies.filter((p) => p.startsWith(kind)).map((p) => `${table}/${p.slice(kind.length)}`)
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
    prepareServer(server)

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
                    .filter((r) => r.oid !== m.oid && access.uses(m).has(r.oid))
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
                .filter((f) => access.mayExecute(m, f) && access.schemaUsage(m, f.schemaOid))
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
            reach !== null && can(p) ? tagsBy(reach, p, rel.name, tags).length : null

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
              lines(tagsBy(reach, 'INSERT', rel.name, tags)),
            )
          }
        }

        // Views, copies, parents and children: the row `none` satisfies no policy, so whoever sees
        // it reads the table past its policies.
        const ways = new Ways(access)
        const kin = (oid: string): string[] => [
          oid,
          ...[...facts.parents].filter(([, up]) => up.includes(oid)).flatMap(([down]) => kin(down)),
        ]
        const family = new Map(
          (
            await c.query<{ oid: string; others: string[] }>(
              `WITH RECURSIVE down AS (SELECT oid AS start, oid FROM unnest($1::oid[]) oid
                 UNION SELECT d.start, i.inhrelid FROM down d JOIN pg_catalog.pg_inherits i ON i.inhparent = d.oid),
               up AS (SELECT start, oid FROM down
                 UNION SELECT u.start, i.inhparent FROM up u JOIN pg_catalog.pg_inherits i ON i.inhrelid = u.oid)
               SELECT u.start::text AS oid, array_agg(c.oid::text) FILTER (WHERE c.relrowsecurity AND c.oid <> u.start) AS others
                 FROM up u JOIN pg_catalog.pg_class c ON c.oid = u.oid GROUP BY u.start`,
              [relations.map((r) => r.oid)],
            )
          ).rows.map((x) => [x.oid, x.others ?? []] as const),
        )
        /** Whether the policies of `table` would let `role` read a row with this tag. */
        const letsThrough = (role: RoleFact, table: RelationFact, tag: string) => {
          if (role.superuser || role.bypassRls) return true
          if (!table.forced && access.uses(role).has(table.owner)) return true
          const applying = table.policies.filter(
            (x) =>
              ['all', 'select'].includes(x.command) &&
              x.roles.some((oid) => oid === '0' || access.uses(role).has(oid)),
          )
          const named = (kind: string) =>
            applying.some((x) => x.name === `${kind}_${tag.split('/')[1]}`) &&
            tag.startsWith(`${table.name}/`)
          return named('allow') && !named('deny')
        }
        let compared = 0
        for (const role of mine) {
          for (const from of facts.relations.values()) {
            if (!access.selects(role, from) || !access.schemaUsage(role, from.schemaOid)) continue
            const at = `${from.schema}.${from.name}`
            const seen = await acting(c, role.name, async () =>
              (await c.query<{ tag: string }>(`SELECT DISTINCT tag FROM ${at}`)).rows.map(
                (x: { tag: string }) => x.tag,
              ),
            )
            if (seen === null) continue
            compared++
            const leads = await ways.leads(role, from)
            const label = `${role.name} through ${at}`
            if (relations.includes(from)) {
              expect(lines([...leads].filter((oid) => oid !== from.oid)), label).toEqual(
                lines(family.get(from.oid) ?? []),
              )
            }
            for (const table of relations.filter(hasPolicies)) {
              // A row of the table that its policies would hold back from this role.
              const past = seen.some(
                (tag) =>
                  kin(table.oid).some((oid) =>
                    tag.startsWith(`${facts.relations.get(oid)?.name}/`),
                  ) && !letsThrough(role, table, tag),
              )
              if (relations.includes(from) && past) {
                expect(leads.has(table.oid), `${label}: past the policies of ${table.name}`).toBe(
                  true,
                )
              }
              if (seen.includes(`${table.name}/none`)) {
                expect(leads.has(table.oid), `${label}: sees all of ${table.name}`).toBe(true)
              }
              const copied = [...facts.relations.values()].some(
                (r) => r.kind === 'materialized_view',
              )
              const alone = kin(table.oid).length === 1 && !facts.parents.has(table.oid)
              if (leads.has(table.oid) && !copied && alone) {
                expect(
                  seen.includes(`${table.name}/none`),
                  `${label}: said to see rows of ${table.name}`,
                ).toBe(true)
              }
              if (!leads.has(table.oid)) continue
              expect(ways.sensitive.has(from.oid), label).toBe(true)
            }
          }
        }
        expect(compared).toBeGreaterThan(0)

        // Whose password it says it can set, it can; and no other.
        for (const role of mine) {
          const as = [role, ...access.switches(role)]
          if (as.some((r) => r.superuser)) continue
          const already = new Set(as.map((r) => r.oid))
          const set: string[] = []
          for (const other of mine.filter((r) => !already.has(r.oid))) {
            for (const by of as) {
              const done = await acting(c, by.name, () =>
                c.query(`ALTER ROLE ${other.name} PASSWORD NULL`),
              )
              if (done !== null) set.push(other.name)
            }
          }
          expect(lines(access.canSetPasswordOf(role).map((r) => r.name)), role.name).toEqual(
            lines(set),
          )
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
        const newTables = new Map<string, RoleAccess['newTables']>()
        for (const name of roles) {
          const view = await roleAccessView(TARGET, { facts, observedAt: OBSERVED }, name)
          expect(RoleAccessSchema.safeParse(view).error, name).toBeUndefined()
          newTables.set(name, view.newTables)
        }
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
              [...access.uses(roleOf(m)).roles()].some(({ name }) => {
                return (
                  (name === 'pg_read_all_data' && p === 'SELECT') ||
                  (name === 'pg_write_all_data' && ['INSERT', 'UPDATE', 'DELETE'].includes(p)) ||
                  (name === 'pg_maintain' && p === 'MAINTAIN')
                )
              })
            const told = roles.flatMap((m) => {
              const all = (newTables.get(m) ?? []).filter((n) => n.createdBy === creator.name)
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
      const relation = (name: string) =>
        relationAccessView(TARGET, { facts, observedAt: OBSERVED }, name)
      const role = (name: string) => roleAccessView(TARGET, { facts, observedAt: OBSERVED }, name)
      /** The rows a role really gets, `null` when refused. */
      const count = (as: string, from: string) =>
        withSuperuser(server, database, (c) =>
          acting(c, as, async () =>
            Number((await c.query(`SELECT count(*) AS n FROM ${from}`)).rows[0]?.n),
          ),
        )

      beforeAll(async () => {
        const built = await build((db, prefix) => {
          p = prefix
          const roles = [
            'owner',
            'viewer',
            'app',
            'admin',
            'bypass',
            'teller',
            'nobody',
            'joiner',
          ].map((n) => `${prefix}_${n}`)
          const [owner, viewer, app, admin, bypass, teller, nobody, joiner] = roles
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
              `CREATE VIEW public.both AS SELECT * FROM public.by_caller UNION ALL SELECT * FROM public.copied`,
              `ALTER VIEW public.both OWNER TO ${owner}`,
              `GRANT SELECT ON public.both TO ${app}`,
              `GRANT SELECT ON public.by_owner TO ${teller}`,
              `GRANT SELECT ON public.by_caller TO ${admin}, ${bypass}`,
              `CREATE TABLE public.logs (day integer, office integer) PARTITION BY LIST (day)`,
              `CREATE TABLE public.logs_1 PARTITION OF public.logs FOR VALUES IN (1)`,
              `INSERT INTO public.logs VALUES (1, 1), (1, 2)`,
              `ALTER TABLE public.logs ENABLE ROW LEVEL SECURITY`,
              `GRANT SELECT ON public.logs, public.logs_1 TO ${app}`,
              `CREATE FUNCTION public.peek() RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = '' AS 'SELECT count(*) FROM public.notes'`,
              `ALTER FUNCTION public.peek() OWNER TO ${owner}`,
              `CREATE FUNCTION public.peek_view() RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = '' AS 'SELECT count(*) FROM public.by_owner'`,
              `ALTER FUNCTION public.peek_view() OWNER TO ${teller}`,
              `CREATE TABLE public.events (day integer) PARTITION BY LIST (day)`,
              `CREATE TABLE public.events_1 PARTITION OF public.events FOR VALUES IN (1)`,
              `INSERT INTO public.events VALUES (1), (1)`,
              `ALTER TABLE public.events_1 ENABLE ROW LEVEL SECURITY`,
              `CREATE VIEW public.all_events AS SELECT * FROM public.events`,
              `GRANT SELECT ON public.events_1, public.all_events TO ${app}`,
              // A parent and its partition with different policies.
              `CREATE TABLE public.sales (day integer, office integer) PARTITION BY LIST (day)`,
              `CREATE TABLE public.sales_1 PARTITION OF public.sales FOR VALUES IN (1)`,
              `INSERT INTO public.sales VALUES (1, 1), (1, 2), (1, 9)`,
              `ALTER TABLE public.sales ENABLE ROW LEVEL SECURITY`,
              `ALTER TABLE public.sales_1 ENABLE ROW LEVEL SECURITY`,
              `CREATE POLICY one ON public.sales USING (office = 1)`,
              `CREATE POLICY most ON public.sales_1 USING (office < 9)`,
              `GRANT SELECT ON public.sales, public.sales_1 TO ${app}`,
              // Two parents of one child.
              `CREATE TABLE public.left_side (id integer)`,
              `CREATE TABLE public.right_side (id integer)`,
              `CREATE TABLE public.shared () INHERITS (public.left_side, public.right_side)`,
              `INSERT INTO public.shared VALUES (1)`,
              `ALTER TABLE public.right_side ENABLE ROW LEVEL SECURITY`,
              `GRANT SELECT ON public.left_side, public.right_side TO ${app}`,
              // Rights that only two roles together have.
              `CREATE SCHEMA half`,
              `CREATE TABLE half.pair (id integer)`,
              `INSERT INTO half.pair VALUES (1)`,
              `GRANT USAGE ON SCHEMA half TO ${viewer}`,
              `GRANT SELECT ON half.pair TO ${teller}`,
              `GRANT ${viewer}, ${teller} TO ${joiner} WITH INHERIT FALSE, SET TRUE`,
              `GRANT ${bypass} TO ${joiner} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
              `GRANT DELETE ON public.by_owner TO ${nobody}`,
              `GRANT SELECT (ctid) ON public.events TO ${nobody}`,
              `CREATE FUNCTION public.on_ddl() RETURNS event_trigger LANGUAGE plpgsql SECURITY DEFINER AS 'BEGIN END'`,
              `CREATE SCHEMA IF NOT EXISTS exponetdb`,
              `CREATE FUNCTION public.on_write() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS 'BEGIN NEW.n := (SELECT count(*) FROM public.notes); RETURN NEW; END'`,
              `ALTER FUNCTION public.on_write() OWNER TO ${owner}`,
              `GRANT TEMPORARY ON DATABASE "${db}" TO ${nobody}`,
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

      const viewsNamed = async (name: string, on = 'public.notes') =>
        (await relation(on)).views.items.filter((v) => v.name === name)
      const view = async (name: string) => {
        const found = await viewsNamed(name)
        expect(found, name).toHaveLength(1)
        return found[0]
      }

      it("reads a view with its owner's rights, past the policies when it owns the table", async () => {
        expect(await view('by_owner')).toMatchObject({
          runsAs: 'owner',
          rightsOf: `${p}_owner`,
          rows: 'bypassed',
          on: { name: 'notes' },
          readers: { names: expect.arrayContaining([`${p}_app`]) },
        })
        expect(await count(`${p}_app`, 'public.by_owner')).toBe(5)
        // Its owner may read the table but no policy names it.
        expect(await view('by_viewer')).toMatchObject({ rightsOf: `${p}_viewer`, rows: 'policies' })
        expect(await count(`${p}_app`, 'public.by_viewer')).toBe(0)
      })

      it('says of the role that it reads past the policies through a view', async () => {
        const app = await role(`${p}_app`)
        const leads = (name: string) =>
          app.relations.items.find((r) => r.name === name)?.leadsPast.items.map((t) => t.name)
        expect(leads('by_owner')).toEqual(['notes'])
        expect(leads('caller_over_owner')).toEqual(['notes'])
        expect(leads('copied')).toEqual(['notes'])
        expect(leads('by_viewer')).toEqual([])
        expect(leads('by_caller')).toEqual([])
        expect(leads('nested')).toEqual([])
        // The partition without row security shows rows of its parent.
        expect(leads('logs_1')).toEqual(['logs'])
        expect(app.role).toMatchObject({ readsPastPolicies: 0, readsPastPoliciesElsewhere: 6 })
      })

      it('reads a security_invoker view as the caller, also below another view', async () => {
        expect(await view('by_caller')).toMatchObject({
          runsAs: 'caller',
          rightsOf: null,
          rows: null,
        })
        expect(await count(`${p}_app`, 'public.by_caller')).toBe(1)
        expect(await view('nested')).toMatchObject({
          runsAs: 'caller',
          rightsOf: null,
          through: [{ name: 'by_caller' }],
        })
        expect(await count(`${p}_app`, 'public.nested')).toBe(1)
      })

      it('keeps the owner below a security_invoker view', async () => {
        expect(await view('caller_over_owner')).toMatchObject({
          runsAs: 'owner',
          rightsOf: `${p}_owner`,
          rows: 'bypassed',
        })
        expect(await count(`${p}_app`, 'public.caller_over_owner')).toBe(5)
      })

      it('names a copy and never says which rows it holds', async () => {
        expect(await view('copied')).toMatchObject({
          runsAs: 'copy',
          rightsOf: `${p}_owner`,
          rows: null,
          through: [{ name: 'by_caller' }],
        })
        expect(await count(`${p}_app`, 'public.copied')).toBe(5)
      })

      it('lists every way of a view that reads the table and a copy of it', async () => {
        const ways = await viewsNamed('both')
        expect(ways.map((w) => w.runsAs).sort()).toEqual(['caller', 'copy'])
        expect(await count(`${p}_app`, 'public.both')).toBe(6)
      })

      it('checks a partition by its own list and policies', async () => {
        const { children } = await relation('public.logs')
        expect(children).toMatchObject({
          total: 1,
          items: [{ name: 'logs_1', rowSecurity: false }],
        })
        expect(children.items[0]?.readers.names).toContain(`${p}_app`)
        expect(await count(`${p}_app`, 'public.logs')).toBe(0)
        expect(await count(`${p}_app`, 'public.logs_1')).toBe(2)
      })

      it('shows for a partition what leads through its parent', async () => {
        const part = await relation('public.events_1')
        expect(part.parents.items).toMatchObject([{ name: 'events', rowSecurity: false }])
        expect(part.views.items).toMatchObject([
          { name: 'all_events', on: { name: 'events' }, runsAs: 'owner', rows: 'off' },
        ])
        expect(await count(`${p}_app`, 'public.events_1')).toBe(0)
        expect(await count(`${p}_app`, 'public.all_events')).toBe(2)
        const app = await role(`${p}_app`)
        expect(
          app.relations.items.find((r) => r.name === 'all_events')?.leadsPast.items,
        ).toMatchObject([{ name: 'events_1' }])
      })

      it('says that a partition with policies of its own shows rows the parent holds back', async () => {
        const app = await role(`${p}_app`)
        const past = (name: string) =>
          app.relations.items.find((r) => r.name === name)?.leadsPast.items.map((t) => t.name)
        expect(past('sales_1')).toEqual(['sales'])
        expect(past('sales')).toEqual(['sales_1'])
        expect(await count(`${p}_app`, 'public.sales')).toBe(1)
        expect(await count(`${p}_app`, 'public.sales_1')).toBe(2)
      })

      it('follows a child to its other parent', async () => {
        const right = await relation('public.right_side')
        expect(right.children.items).toMatchObject([{ name: 'shared' }])
        expect(right.parents.total).toBe(0)
        expect(right.sharesChildren.items).toMatchObject([{ name: 'left_side' }])
        const app = await role(`${p}_app`)
        expect(
          app.relations.items.find((r) => r.name === 'left_side')?.leadsPast.items,
        ).toMatchObject([{ name: 'right_side' }])
        expect(await count(`${p}_app`, 'public.right_side')).toBe(0)
        expect(await count(`${p}_app`, 'public.left_side')).toBe(1)
      })

      it('combines the schema of one role with the table of another', async () => {
        const joiner = await role(`${p}_joiner`)
        const pair = joiner.relations.items.find((r) => r.name === 'pair')
        expect(pair).toMatchObject({
          usableByName: true,
          asItself: null,
          bySwitching: { items: [{ role: `${p}_teller`, reach: { schemaUsage: false } }] },
        })
        expect((await relation('half.pair')).roles.items.map((r) => r.role)).toContain(
          `${p}_joiner`,
        )
        const rows = await withSuperuser(server, database, (c) =>
          acting(c, `${p}_viewer`, async () => {
            await c.query('PREPARE both_roles AS SELECT id FROM half.pair')
            await c.query('RESET ROLE')
            await c.query(`SET LOCAL ROLE ${p}_teller`)
            return (await c.query('EXECUTE both_roles')).rowCount
          }),
        )
        expect(rows).toBe(1)
      })

      it('names who is one statement away from standing out', async () => {
        const joiner = await role(`${p}_joiner`)
        expect(joiner.role.standouts).toEqual([])
        expect(joiner.role.oneStepFromStandingOut).toEqual({ total: 1, names: [`${p}_bypass`] })
      })

      it('shows who changes a table through a view, past its policies', async () => {
        expect((await view('by_owner'))?.writers.names).toContain(`${p}_nobody`)
        const deleted = await withSuperuser(server, database, (c) =>
          acting(
            c,
            `${p}_nobody`,
            async () => (await c.query('DELETE FROM public.by_owner')).rowCount,
          ),
        )
        expect(deleted).toBe(5)
        const nobody = await role(`${p}_nobody`)
        expect(nobody.limits).toContain('indirect_changes_not_followed')
      })

      it('lists the functions that run with rights that reach the table, by whatever way', async () => {
        const { functions } = await relation('public.notes')
        const found = (name: string) => functions.items.find((f) => f.name === name)
        expect(found('peek')).toMatchObject({
          owner: `${p}_owner`,
          everyRole: true,
          trigger: false,
        })
        // Its owner reaches the view alone.
        expect(found('peek_view')).toMatchObject({ owner: `${p}_teller` })
        expect(found('on_write')).toMatchObject({ trigger: true })
        // Nobody but a superuser can use an event trigger.
        expect(found('on_ddl')).toBeUndefined()
      })

      it('proves that a trigger function is a way in', async () => {
        const seen = await withSuperuser(server, database, (c) =>
          acting(c, `${p}_nobody`, async () => {
            await c.query('CREATE TEMP TABLE mine (n bigint)')
            await c.query(
              'CREATE TRIGGER t BEFORE INSERT ON mine FOR EACH ROW EXECUTE FUNCTION public.on_write()',
            )
            return Number((await c.query('INSERT INTO mine VALUES (0) RETURNING n')).rows[0]?.n)
          }),
        )
        expect(seen).toBe(5)
        const nobody = await role(`${p}_nobody`)
        expect(nobody.functions.items.find((f) => f.name === 'on_write')).toMatchObject({
          trigger: true,
          owner: `${p}_owner`,
        })
      })

      it('takes BYPASSRLS on by switching only, never by inheritance', async () => {
        const admin = await role(`${p}_admin`)
        expect(admin.role.standouts).toMatchObject([
          { kind: 'bypass_rls', bySwitchingTo: `${p}_bypass` },
        ])
        // The same privilege on an invoker view, and yet more rows after switching.
        const byCaller = admin.relations.items.find((r) => r.name === 'by_caller')
        expect(byCaller?.bySwitching.total).toBe(0)
        expect(byCaller?.leadsPast.items).toMatchObject([{ name: 'notes' }])
        expect(await count(`${p}_admin`, 'public.by_caller')).toBe(1)
        expect(await count(`${p}_bypass`, 'public.by_caller')).toBe(5)
        const notes = admin.relations.items.find((r) => r.name === 'notes')
        expect(notes?.asItself?.rows.state).toBe('policies')
        expect(notes?.bySwitching).toMatchObject({
          total: 1,
          items: [
            {
              role: `${p}_bypass`,
              reach: { rows: { state: 'bypassed', because: 'bypass_rls' } },
            },
          ],
        })
        expect(await count(`${p}_admin`, 'public.notes')).toBe(1)
        expect(await count(`${p}_bypass`, 'public.notes')).toBe(5)
      })

      it('says that a privilege cannot be used by name without the schema', async () => {
        const app = await role(`${p}_app`)
        const secret = app.relations.items.find((r) => r.name === 'secret')
        expect(secret?.asItself).toMatchObject({ schemaUsage: false, privileges: ['SELECT'] })
        expect(await count(`${p}_app`, 'closed.secret')).toBeNull()
      })

      it('counts a grant on a system column', async () => {
        const nobody = await role(`${p}_nobody`)
        expect(
          nobody.relations.items.find((r) => r.name === 'events')?.asItself?.columnPrivileges,
        ).toEqual([{ privilege: 'SELECT', names: ['ctid'] }])
      })

      it('finds a relation by its quoted name and refuses an unknown one', async () => {
        expect((await relation('public."odd "".name"')).relation.name).toBe('odd ".name')
        await expect(relation('public.nothing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
        await expect(role(`${p}_not_there`)).rejects.toMatchObject({ code: 'NOT_FOUND' })
        // A list that was cut cannot say that something does not exist.
        await expect(
          relationAccessView(
            TARGET,
            { facts: { ...facts, complete: false }, observedAt: OBSERVED },
            'public.nothing',
          ),
        ).rejects.toMatchObject({ code: 'CATALOG_TOO_LARGE' })
      })

      it('lists every role, the ones that stand out first', async () => {
        const all = await databaseAccessView(TARGET, { facts, observedAt: OBSERVED })
        expect(DatabaseAccessSchema.safeParse(all).error).toBeUndefined()
        const table = await relation('public.notes')
        expect(RelationAccessSchema.safeParse(table).error).toBeUndefined()
        const first = all.roles.findIndex((r) => r.standouts.length === 0)
        expect(all.roles.slice(first).every((r) => r.standouts.length === 0)).toBe(true)
        expect(all.roles[0]?.standouts[0]?.kind).toBe('superuser')
        expect(all.roles.find((r) => r.name === `${p}_owner`)?.standouts).toMatchObject([
          { kind: 'owns_tables_with_policies', tables: 1 },
        ])
        expect(all.limits).toContain('policy_text_not_judged')
        expect(all.limits).toContain('content_of_copies_not_known')
        // The ledger's own schema is outside the managed ones and named like any other.
        expect(all.schemasNotCovered).toContain('exponetdb')
      })
    })
  },
)
