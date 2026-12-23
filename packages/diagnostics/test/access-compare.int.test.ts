import { randomBytes } from 'node:crypto'
import { type DatabaseAccessComparison, DatabaseAccessComparisonSchema } from '@exponetdb/contracts'
import { newId } from '@exponetdb/kernel'
import { dropDatabase, matrix, runAsSuperuser, withSuperuser } from '@exponetdb/testkit'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { prepareDatabase } from '../../postgres/test/targets.ts'
import { accessComparisonView } from '../src/access/compare.ts'
import type { AccessFacts } from '../src/access/facts.ts'
import {
  acting,
  factsOf as allFactsOf,
  askCatalog,
  OBSERVED,
  privilegesFor,
  quoted,
  TABLES,
  world,
} from './access-world.ts'

/**
 * Two databases side by side, held against PostgreSQL itself: two random
 * databases that differ in everything must show every difference that the
 * catalog's own functions and real reads show; two that were built the same
 * way, with other role names, must show none. Then hand-made differences.
 */
type Server = ReturnType<typeof matrix>[number]
const LEFT = { targetId: newId('tgt', Date.now()) }
const RIGHT = { targetId: newId('tgt', Date.now()) }

const cleanups: (() => Promise<void>)[] = []
const cleanUp = async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
}
afterAll(cleanUp)

async function build(
  server: Server,
  roles: readonly string[],
  statements: (database: string) => readonly string[],
): Promise<string> {
  const database = await prepareDatabase(server, `access_cmp_${server.major}`)
  cleanups.push(async () => {
    await dropDatabase(server, database)
    await runAsSuperuser(
      server,
      'postgres',
      roles.map((r) => `DROP ROLE IF EXISTS ${quoted(r)}`),
    )
  })
  await runAsSuperuser(server, database, [...statements(database)])
  return database
}

async function compare(
  left: AccessFacts,
  right: AccessFacts,
  pairs: readonly { left: string; right: string }[] = [],
): Promise<DatabaseAccessComparison> {
  const answer = await accessComparisonView(
    [LEFT, RIGHT],
    [
      { facts: left, own: new Set(), observedAt: OBSERVED },
      { facts: right, own: new Set(), observedAt: OBSERVED },
    ],
    pairs,
  )
  return DatabaseAccessComparisonSchema.parse(answer)
}

const prefixes: string[] = []
const prefixed = (name: string) => {
  const prefix = `${name}_${randomBytes(5).toString('hex')}`
  prefixes.push(prefix)
  return prefix
}

/** Roles belong to the server: those another test makes at the same time are left out. */
async function factsOf(server: Server, database: string): Promise<AccessFacts> {
  const facts = await allFactsOf(server, database)
  const roles = [...facts.roles].filter(
    ([, r]) => r.predefined || r.name === 'postgres' || prefixes.some((p) => r.name.startsWith(p)),
  )
  return { ...facts, roles: new Map(roles) }
}

/** What each role holds on each table as itself, asked of PostgreSQL. */
async function rightsBySql(server: Server, database: string, roles: readonly string[]) {
  const answer = new Map<string, string>()
  await withSuperuser(server, database, async (c) => {
    const rows = await askCatalog(
      c,
      `SELECT pg_catalog.json_build_array(array_position($1::text[], m), n.nspname || '.' || t.relname,
                pg_catalog.has_schema_privilege(m, n.oid, 'USAGE'),
                pg_catalog.pg_has_role(m, t.relowner, 'USAGE'),
                (SELECT pg_catalog.array_agg(p ORDER BY p) FROM unnest($2::text[]) p
                  WHERE pg_catalog.has_table_privilege(m, t.oid, p)),
                (SELECT pg_catalog.array_agg(p || a.attname ORDER BY p, a.attname)
                   FROM unnest('{SELECT,INSERT,UPDATE,REFERENCES}'::text[]) p, pg_catalog.pg_attribute a
                  WHERE a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
                    AND pg_catalog.has_column_privilege(m, t.oid, a.attnum, p)))::text AS line
         FROM unnest($1::text[]) m, pg_catalog.pg_class t JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE t.relkind = 'r' AND n.nspname IN ('s0', 's1', 's2')`,
      [roles, privilegesFor(server.major)],
    )
    for (const row of rows) {
      const [role, table, ...rest] = JSON.parse(row) as [number, string, ...unknown[]]
      answer.set(`${role - 1} ${table}`, JSON.stringify(rest))
    }
    // The rows it really sees.
    for (const [i, role] of roles.entries()) {
      for (const t of TABLES) {
        const at = `${t.schema}.${t.name}`
        const tags = await acting(c, role, () =>
          askCatalog(c, `SELECT DISTINCT tag AS line FROM ONLY ${at}`, []),
        )
        answer.set(`${i} ${at}`, `${answer.get(`${i} ${at}`)} ${JSON.stringify(tags)}`)
      }
    }
  })
  return answer
}

describe.each(matrix().map((s) => [s.major, s] as const))(
  'two databases on PostgreSQL %i, against PostgreSQL itself',
  (major, server) => {
    // Roles belong to the server: what one test leaves is a difference in the next.
    describe('random databases', () => {
      afterEach(cleanUp)

      it.each([11, 12, 13])(
        'misses no difference of two random databases (seed %i)',
        async (seed) => {
          const names = [prefixed('cl'), prefixed('cr')] as const
          const worlds: string[][] = []
          const databases: string[] = []
          for (const [i, prefix] of names.entries()) {
            const roles = Array.from({ length: 12 }, (_, n) => `${prefix}_${n}`)
            worlds.push(roles)
            databases.push(
              await build(
                server,
                roles,
                (db) => world(seed + i * 100, major, prefix, db).statements,
              ),
            )
          }
          const [leftRoles = [], rightRoles = []] = worlds
          const [leftDb = '', rightDb = ''] = databases
          const pairs = leftRoles.map((left, i) => ({ left, right: rightRoles[i] ?? '' }))
          const answer = await compare(
            await factsOf(server, leftDb),
            await factsOf(server, rightDb),
            pairs,
          )
          const [left, right] = [
            await rightsBySql(server, leftDb, leftRoles),
            await rightsBySql(server, rightDb, rightRoles),
          ]
          expect(answer.rights.items).toHaveLength(answer.rights.total)
          const named = new Set(
            answer.rights.items.flatMap((g) =>
              g.roles.items.flatMap((role) =>
                g.relations.items.map(
                  (r) => `${leftRoles.indexOf(role.left)} ${r.schema}.${r.name}`,
                ),
              ),
            ),
          )
          const superusers = await withSuperuser(server, leftDb, (c) =>
            askCatalog(
              c,
              'SELECT rolname::text AS line FROM pg_catalog.pg_roles WHERE rolsuper',
              [],
            ),
          )
          const both = (key: string) => {
            const pair = pairs[Number(key.split(' ')[0])]
            return pair && superusers.includes(pair.left) && superusers.includes(pair.right)
          }
          // A policy of the same name with another text stands with the relation.
          const texts = new Set(
            answer.relations.items
              .filter((r) => r.differs.includes('policies'))
              .map((r) => `${r.schema}.${r.name}`),
          )
          const catalogOnly = (line = '') =>
            line.slice(0, line.lastIndexOf(']') + 1).split('] [')[0]
          // USAGE on the schema alone is no right on the table.
          const nothing = (line = '') => /^\[(true|false),false,null,null\]/.test(line)
          const missed: string[] = []
          let differing = 0
          for (const [key, line] of left) {
            const other = right.get(key)
            if (line === other || both(key) || (nothing(line) && nothing(other))) continue
            differing++
            if (named.has(key)) continue
            if (catalogOnly(line) === catalogOnly(other) && texts.has(key.split(' ')[1] ?? ''))
              continue
            missed.push(`${key}: ${line} / ${other}`)
          }
          expect(differing).toBeGreaterThan(40)
          expect(missed).toEqual([])
        },
      )

      it.each([21, 22])(
        'finds nothing where only the role names differ (seed %i)',
        async (seed) => {
          const names = [prefixed('cl'), prefixed('cr')]
          const databases: string[] = []
          for (const prefix of names) {
            const roles = Array.from({ length: 12 }, (_, n) => `${prefix}_${n}`)
            databases.push(
              await build(server, roles, (d) => world(seed, major, prefix, d).statements),
            )
          }
          const left = await factsOf(server, databases[0] ?? '')
          const right = await factsOf(server, databases[1] ?? '')
          const pairs = Array.from({ length: 12 }, (_, n) => ({
            left: `${names[0]}_${n}`,
            right: `${names[1]}_${n}`,
          }))
          const answer = await compare(left, right, pairs)
          expect(answer.roles.items).toEqual([])
          expect(answer.rights.items).toEqual([])
          expect(answer.relations.items).toEqual([])
          expect(answer.functions.items).toEqual([])
          expect(answer.relationsOnOneSide.left.total + answer.relationsOnOneSide.right.total).toBe(
            0,
          )
          // One server holds the roles of both: the namesake of a paired role has no counterpart.
          const alone = answer.rolesOnOneSide.left.items.map((r) => r.name)
          expect(alone).toContain(`${names[1]}_3`)
          expect(alone).not.toContain(`${names[0]}_3`)
          expect((await compare(left, left)).same).toBe(true)
        },
      )
    })

    describe('one difference at a time', () => {
      const p = prefixed('cone')
      const [owner, app, team, viewer] = ['owner', 'app', 'team', 'viewer'].map((n) => `${p}_${n}`)
      const roles = [owner, app, team, viewer] as string[]
      const base = [
        ...roles.map((r) => `CREATE ROLE ${r} NOLOGIN`),
        `GRANT ${team} TO ${app} WITH INHERIT FALSE, SET TRUE`,
      ]
      const schema = [
        `CREATE SCHEMA shop AUTHORIZATION ${owner}`,
        `GRANT USAGE ON SCHEMA shop TO ${app}, ${team}, ${viewer}`,
        ...['orders', 'items', 'notes'].flatMap((t) => [
          `CREATE TABLE shop.${t} (id integer, tenant integer)`,
          `ALTER TABLE shop.${t} OWNER TO ${owner}`,
          `ALTER TABLE shop.${t} ENABLE ROW LEVEL SECURITY`,
          `ALTER TABLE shop.${t} FORCE ROW LEVEL SECURITY`,
          `GRANT SELECT, INSERT ON shop.${t} TO ${app}`,
          `CREATE POLICY own ON shop.${t} TO ${app}, ${team} USING (tenant = 1)`,
        ]),
        'CREATE VIEW shop.recent WITH (security_invoker) AS SELECT * FROM shop.orders',
        `ALTER VIEW shop.recent OWNER TO ${owner}`,
        `GRANT SELECT ON shop.recent TO ${app}`,
        "CREATE FUNCTION shop.total(integer) RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'",
        `ALTER FUNCTION shop.total(integer) OWNER TO ${owner}`,
        'REVOKE EXECUTE ON FUNCTION shop.total(integer) FROM PUBLIC',
      ]
      let left: AccessFacts

      beforeAll(async () => {
        const db = await build(server, roles, () => [...base, ...schema])
        left = await factsOf(server, db)
      })

      /** The same database with `changes`; roles belong to the server, so only what is in the database changes. */
      async function changed(...changes: string[]) {
        const db = await build(server, [], () => [...schema, ...changes])
        return compare(left, await factsOf(server, db))
      }

      const only = (answer: DatabaseAccessComparison, ...parts: string[]) => {
        const totals = {
          roles: answer.roles.total,
          schemas: answer.schemas.total,
          rights: answer.rights.total,
          relations: answer.relations.total,
          functions: answer.functions.total,
          left: answer.relationsOnOneSide.left.total,
          right: answer.relationsOnOneSide.right.total,
          leftSchemas: answer.schemasOnOneSide.left.total,
          rightSchemas: answer.schemasOnOneSide.right.total,
        }
        expect(Object.entries(totals).flatMap(([k, n]) => (n > 0 ? [k] : []))).toEqual(parts)
        expect(answer.same).toBe(parts.length === 0)
      }

      it('says that nothing differs, and what it did not look at', async () => {
        const answer = await changed()
        only(answer)
        expect(answer.compared.relations).toBe(4)
        expect(answer.limits).toEqual(
          expect.arrayContaining([
            'other_rights_not_covered',
            'matched_by_name',
            'ways_not_compared',
            'text_not_compared',
          ]),
        )
        expect(answer.limits).not.toContain('versions_differ')
      })

      it('puts tables that miss the same grant into one entry', async () => {
        const answer = await changed(
          `REVOKE INSERT ON shop.orders, shop.items FROM ${app}`,
          `GRANT DELETE ON shop.notes TO ${app}`,
        )
        only(answer, 'rights')
        expect(answer.rights.items).toEqual([
          expect.objectContaining({
            roles: { total: 1, items: [{ left: app, right: app }] },
            onlyPolicies: false,
            left: expect.objectContaining({
              asItself: expect.objectContaining({ privileges: ['SELECT', 'INSERT'] }),
            }),
            right: expect.objectContaining({
              asItself: expect.objectContaining({ privileges: ['SELECT'] }),
            }),
            relations: {
              total: 2,
              items: [
                { schema: 'shop', name: 'items' },
                { schema: 'shop', name: 'orders' },
              ],
            },
          }),
          expect.objectContaining({
            relations: { total: 1, items: [{ schema: 'shop', name: 'notes' }] },
          }),
        ])
      })

      it('puts a grant to every role into one entry', async () => {
        const answer = await changed('GRANT TRUNCATE ON shop.orders TO PUBLIC')
        const roles = answer.rights.items.flatMap((g) => g.roles.items.map((r) => r.left))
        expect(roles).toEqual(expect.arrayContaining([app, viewer, team]))
        expect(answer.rights.total).toBeLessThan(roles.length)
      })

      it('does not call another way to the same right a difference', async () => {
        const answer = await changed(
          `REVOKE SELECT, INSERT ON shop.orders FROM ${app}`,
          'GRANT SELECT, INSERT ON shop.orders TO PUBLIC',
          `REVOKE SELECT, INSERT ON shop.orders FROM PUBLIC`,
          `GRANT INSERT, SELECT ON shop.orders TO ${app}`,
        )
        only(answer)
      })

      it('names a right that is reached by switching only', async () => {
        const answer = await changed(`GRANT UPDATE ON shop.orders TO ${team}`)
        only(answer, 'rights')
        const first = (g: DatabaseAccessComparison['rights']['items'][number]) =>
          g.roles.items[0]?.left
        const ofApp = answer.rights.items.find((g) => first(g) === app)
        expect(ofApp?.left.bySwitching.total).toBe(0)
        expect(ofApp?.right.bySwitching.items).toEqual([
          { role: team, held: expect.objectContaining({ privileges: ['UPDATE'] }) },
        ])
        expect(answer.rights.items.map(first)).toEqual([app, team])
      })

      it('finds a policy with the same name and another text, and never shows the text', async () => {
        const answer = await changed(
          'ALTER POLICY own ON shop.orders USING (true)',
          `ALTER POLICY own ON shop.items TO ${app}`,
          `CREATE POLICY more ON shop.notes AS RESTRICTIVE TO ${viewer} USING (false)`,
        )
        only(answer, 'relations')
        expect(answer.relations.items.map((r) => [r.name, r.policies])).toEqual([
          [
            'items',
            { onlyLeft: [], onlyRight: [], changed: [{ name: 'own', differs: ['roles'] }] },
          ],
          ['notes', { onlyLeft: [], onlyRight: ['more'], changed: [] }],
          [
            'orders',
            { onlyLeft: [], onlyRight: [], changed: [{ name: 'own', differs: ['text'] }] },
          ],
        ])
        expect(JSON.stringify(answer)).not.toContain('tenant')
      })

      it('shows row security that is off on one side with the table and with the role', async () => {
        const answer = await changed('ALTER TABLE shop.orders DISABLE ROW LEVEL SECURITY')
        only(answer, 'rights', 'relations')
        const none = { withoutRowSecurity: 0, pastPolicies: 0, pastPoliciesAlone: 0 }
        expect(answer.weaker).toEqual({ left: none, right: { ...none, withoutRowSecurity: 1 } })
        expect([answer.left, answer.right].map((s) => s.tablesWithRowSecurity)).toEqual([3, 2])
        expect(answer.relations.items[0]).toMatchObject({
          name: 'orders',
          differs: ['row_security'],
          left: { rowSecurity: true },
          right: { rowSecurity: false },
        })
        const rows = answer.rights.items
          .filter((g) => g.roles.items.some((r) => r.left === app))
          .map((g) => [g.left.asItself?.rows.state, g.right.asItself?.rows.state])
        expect(rows).toEqual([['policies', 'off']])
      })

      it('puts first who reads past the policies on one side only', async () => {
        const answer = await changed(
          'ALTER VIEW shop.recent SET (security_invoker = false)',
          'ALTER TABLE shop.orders NO FORCE ROW LEVEL SECURITY',
        )
        only(answer, 'roles', 'rights', 'relations')
        expect(answer.roles.items.map((r) => [r.role.left, r.differs])).toEqual([
          [app, ['past_policies']],
          [owner, ['past_policies', 'standouts']],
        ])
        expect(answer.weaker.left.pastPolicies).toBe(0)
        expect(answer.weaker.right).toEqual({
          withoutRowSecurity: 0,
          pastPolicies: 2,
          pastPoliciesAlone: 0,
        })
        expect(answer.roles.items[0]?.pastPolicies.items).toEqual([
          { schema: 'shop', name: 'orders', left: 'held_by_policies', right: 'elsewhere' },
        ])
        expect(answer.roles.items[1]?.pastPolicies.items).toEqual([
          { schema: 'shop', name: 'orders', left: 'held_by_policies', right: 'directly' },
        ])
      })

      it('compares functions that run with the rights of another role', async () => {
        const more = await changed(`GRANT EXECUTE ON FUNCTION shop.total(integer) TO ${viewer}`)
        only(more, 'functions')
        expect(more.functions.items[0]).toMatchObject({
          name: 'total',
          arguments: 'integer',
          left: { callers: { names: [owner] } },
          right: { callers: { names: [owner, viewer] } },
        })
        const gone = await changed('ALTER FUNCTION shop.total(integer) SECURITY INVOKER')
        only(gone, 'functions')
        expect(gone.functions.items[0]?.right).toBeNull()
      })

      it('compares what a role gets on tables created from now on', async () => {
        const answer = await changed(
          `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA shop GRANT SELECT ON TABLES TO ${viewer}`,
        )
        only(answer, 'roles')
        expect(answer.roles.items).toEqual([
          expect.objectContaining({
            role: { left: viewer, right: viewer },
            differs: ['new_tables'],
            newTables: {
              onlyLeft: { total: 0, items: [] },
              onlyRight: {
                total: 1,
                items: [
                  {
                    createdBy: owner,
                    schema: 'shop',
                    except: { total: 0, names: [] },
                    privileges: ['SELECT'],
                  },
                ],
              },
            },
          }),
        ])
      })

      it('compares what new tables end up with, not which default gives it', async () => {
        const grant = (where: string) =>
          `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} ${where} GRANT SELECT ON TABLES TO ${viewer}`
        const of = async (...changes: string[]) =>
          factsOf(server, await build(server, [], () => [...schema, ...changes]))
        const everywhere = await of(grant(''))
        const both = await compare(everywhere, await of(grant(''), grant('IN SCHEMA shop')))
        only(both)
        // One schema has it on both sides, the others on one.
        const some = await compare(await of(grant('IN SCHEMA shop')), everywhere)
        only(some, 'roles')
        expect(some.roles.items[0]?.newTables.onlyRight.items).toEqual([
          {
            createdBy: owner,
            schema: null,
            except: { total: 1, names: ['shop'] },
            privileges: ['SELECT'],
          },
        ])
      })

      it('compares who can name a function, also when nothing else differs', async () => {
        const lend = [
          'CREATE SCHEMA fn',
          `GRANT USAGE ON SCHEMA fn TO ${app}, ${viewer}`,
          "CREATE FUNCTION fn.f(a integer) RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'",
          `ALTER FUNCTION fn.f(integer) OWNER TO ${owner}`,
        ]
        const of = async (...changes: string[]) =>
          factsOf(server, await build(server, [], () => [...schema, ...lend, ...changes]))
        const answer = await compare(await of(), await of(`REVOKE USAGE ON SCHEMA fn FROM ${app}`))
        only(answer, 'schemas', 'functions')
        const [item] = answer.functions.items
        expect(item?.left?.withoutUsage.names).not.toContain(app)
        expect(item?.right?.withoutUsage.names).toContain(app)
        // The name of an argument is no part of the function.
        const renamed = await of(
          'DROP FUNCTION fn.f(integer)',
          "CREATE FUNCTION fn.f(b integer) RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'",
          `ALTER FUNCTION fn.f(integer) OWNER TO ${owner}`,
        )
        only(await compare(await of(), renamed))
      })

      it('finds a table whose rows show through another one', async () => {
        const tables = [
          'CREATE TABLE shop.pub (id integer)',
          'CREATE TABLE shop.secret (id integer)',
          'INSERT INTO shop.secret VALUES (1)',
          `GRANT SELECT ON shop.pub TO ${viewer}`,
        ]
        const seen: number[] = []
        const of = async (...changes: string[]) => {
          const db = await build(server, [], () => [...schema, ...tables, ...changes])
          await withSuperuser(server, db, async (c) => {
            const rows = await acting(c, viewer ?? '', () => c.query('SELECT * FROM shop.pub'))
            seen.push(rows?.rowCount ?? -1)
          })
          return factsOf(server, db)
        }
        const inherits = await of('ALTER TABLE shop.secret INHERIT shop.pub')
        const answer = await compare(await of(), inherits)
        expect(seen).toEqual([1, 0])
        only(answer, 'relations')
        expect(answer.relations.items).toEqual([
          expect.objectContaining({
            name: 'secret',
            differs: ['parents'],
            left: expect.objectContaining({ parents: { total: 0, items: [] } }),
            right: expect.objectContaining({
              parents: { total: 1, items: [{ schema: 'shop', name: 'pub' }] },
            }),
          }),
        ])
        only(await compare(inherits, inherits))
      })

      it('finds an empty schema that a role may use, that has another owner, or that is not there', async () => {
        const of = async (...changes: string[]) =>
          factsOf(server, await build(server, [], () => [...schema, ...changes]))
        const none = await of()
        const some = await of('CREATE SCHEMA extra')
        const there = await compare(none, some)
        only(there, 'rightSchemas')
        expect(there.schemasOnOneSide.right.names).toEqual(['extra'])
        const uncovered = await compare({ ...none, excludedSchemas: ['extra'] }, some)
        // In no list, but counted: nobody compared it.
        expect(uncovered.schemasOnOneSide.right.total).toBe(0)
        expect(uncovered.right.notCompared).toBe(1)
        expect(uncovered.same).toBe(false)
        const usable = await compare(
          some,
          await of('CREATE SCHEMA extra', `GRANT USAGE ON SCHEMA extra TO ${viewer}`),
        )
        only(usable, 'schemas')
        expect(usable.schemas.items).toMatchObject([
          { name: 'extra', usage: { onlyLeft: { total: 0 }, onlyRight: { names: [viewer] } } },
        ])
        const owned = await compare(some, await of(`CREATE SCHEMA extra AUTHORIZATION ${owner}`))
        expect(owned.schemas.items).toMatchObject([
          { left: { owner: 'postgres' }, right: { owner } },
        ])
      })

      describe('of the roles themselves', () => {
        /** The facts after `changes` to the roles of the server, which `undo` takes back. */
        async function after(changes: readonly string[], undo: readonly string[]) {
          const db = await build(server, [], () => schema)
          const run = (statements: readonly string[]) =>
            withSuperuser(server, db, async (c) => {
              for (const statement of statements) await c.query(statement)
            })
          await run(changes)
          try {
            return await factsOf(server, db)
          } finally {
            await run(undo)
          }
        }
        const again = `GRANT ${team} TO ${app} WITH ADMIN FALSE, INHERIT FALSE, SET TRUE`
        const nobody = { onlyLeft: { total: 0, names: [] }, onlyRight: { total: 0, names: [] } }

        it.each([
          [
            'handing out a role it already takes on',
            [`GRANT ${team} TO ${app} WITH ADMIN TRUE`],
            [`REVOKE ${team} FROM ${app}`, again],
            { differs: ['can_grant'], canGrant: { onlyRight: { names: [team] } } },
          ],
          [
            'creating roles',
            [`ALTER ROLE ${app} CREATEROLE`],
            [`ALTER ROLE ${app} NOCREATEROLE`],
            { differs: ['creates_roles'], right: { createsRoles: true } },
          ],
          [
            'setting the password of a role it already takes on',
            [`GRANT ${team} TO ${app} WITH ADMIN TRUE`, `ALTER ROLE ${app} CREATEROLE`],
            [`ALTER ROLE ${app} NOCREATEROLE`, `REVOKE ${team} FROM ${app}`, again],
            {
              differs: ['creates_roles', 'can_grant', 'can_set_password_of'],
              canSetPasswordOf: { onlyRight: { names: [team] } },
            },
          ],
          [
            'using a role that it could only take on',
            [`GRANT ${team} TO ${app} WITH INHERIT TRUE`],
            [`GRANT ${team} TO ${app} WITH INHERIT FALSE`],
            {
              differs: ['uses_rights_of'],
              canSwitchTo: nobody,
              usesRightsOf: { onlyRight: { names: [team] } },
              usesRightsAfterSwitching: nobody,
            },
          ],
          [
            'using a role it cannot take on',
            [`GRANT pg_checkpoint, ${viewer} TO ${app} WITH INHERIT TRUE, SET FALSE`],
            [`REVOKE pg_checkpoint, ${viewer} FROM ${app}`],
            {
              differs: ['uses_rights_of'],
              canSwitchTo: nobody,
              usesRightsOf: { onlyRight: { names: [viewer, 'pg_checkpoint'].sort() } },
            },
          ],
        ])('finds %s', async (_, changes, undo, expected) => {
          const answer = await compare(left, await after(changes, undo))
          only(answer, 'roles')
          expect(answer.roles.items).toHaveLength(1)
          expect(answer.roles.items[0]).toMatchObject({ role: { left: app }, ...expected })
        })

        it('says nothing of a role that the superuser on the other side lacks', async () => {
          const right = await after(
            [`ALTER ROLE ${app} SUPERUSER`],
            [`ALTER ROLE ${app} NOSUPERUSER`],
          )
          const answer = await compare(left, right)
          const item = answer.roles.items.find((r) => r.role.left === app)
          expect(item).toMatchObject({
            canSwitchTo: nobody,
            usesRightsOf: nobody,
            usesRightsAfterSwitching: nobody,
            canGrant: nobody,
            canSetPasswordOf: nobody,
          })
          expect(item?.differs).toContain('standouts')
        })

        it('finds that a role owns new tables where it only could take on their creator', async () => {
          const db = await build(server, [], () => [
            ...schema,
            `ALTER DEFAULT PRIVILEGES FOR ROLE ${team} GRANT SELECT ON TABLES TO ${app}`,
          ])
          const answer = await compare(
            await factsOf(server, db),
            await after(
              [`GRANT ${team} TO ${app} WITH INHERIT TRUE`],
              [`GRANT ${team} TO ${app} WITH INHERIT FALSE`],
            ),
          )
          expect(answer.roles.items).toMatchObject([
            { role: { left: app }, usesRightsOf: { onlyRight: { names: [team] } } },
          ])
        })

        it('compares a role as itself, also when it can take on a superuser on both sides', async () => {
          const boss = `${p}_boss`
          const roles = [
            `CREATE ROLE ${boss} SUPERUSER`,
            `GRANT ${boss} TO ${app} WITH INHERIT FALSE, SET TRUE`,
          ]
          const answer = await compare(
            await after(roles, [`DROP ROLE ${boss}`]),
            await after(
              [...roles, `GRANT ${team} TO ${app} WITH INHERIT TRUE`],
              [`GRANT ${team} TO ${app} WITH INHERIT FALSE`, `DROP ROLE ${boss}`],
            ),
          )
          only(answer, 'roles')
          expect(answer.roles.items).toMatchObject([
            { role: { left: app }, differs: ['uses_rights_of'] },
          ])
        })

        it('finds no new tables where a role reads every table anyway', async () => {
          const right = await build(server, [], () => [
            ...schema,
            `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} GRANT SELECT, DELETE ON TABLES TO ${viewer}`,
          ])
          const answer = await compare(
            await after(
              [`GRANT pg_read_all_data TO ${viewer}`],
              [`REVOKE pg_read_all_data FROM ${viewer}`],
            ),
            await factsOf(server, right),
          )
          const item = answer.roles.items.find((r) => r.role.left === viewer)
          expect(item?.newTables.onlyRight.items.map((n) => n.privileges)).toEqual([['DELETE']])
        })

        it('compares that every row is seen, not why', async () => {
          const db = await build(server, [], () => [
            ...schema,
            'ALTER TABLE shop.orders NO FORCE ROW LEVEL SECURITY',
          ])
          const before = await factsOf(server, db)
          await withSuperuser(server, db, (c) => c.query(`ALTER ROLE ${owner} BYPASSRLS`))
          const bypassing = await factsOf(server, db)
          await withSuperuser(server, db, (c) => c.query(`ALTER ROLE ${owner} NOBYPASSRLS`))
          const answer = await compare(before, bypassing)
          const orders = answer.rights.items.filter((g) =>
            g.relations.items.some((r) => r.name === 'orders'),
          )
          expect(orders).toEqual([])
          expect(answer.roles.items[0]?.differs).toContain('standouts')
        })

        it('counts a role of one side only that reads past policies', async () => {
          const extra = `${p}_support`
          const right = await after(
            [`CREATE ROLE ${extra} BYPASSRLS`, `GRANT pg_read_all_data TO ${extra}`],
            [`DROP ROLE ${extra}`],
          )
          const answer = await compare(left, right)
          expect(answer.same).toBe(false)
          expect(answer.weaker.right).toMatchObject({ pastPolicies: 0, pastPoliciesAlone: 1 })
          expect(answer.weaker.left.pastPoliciesAlone).toBe(0)
        })
      })

      it('lists a table of one side, but not one in a schema the other side leaves out', async () => {
        const db = await build(server, [], () => [
          ...schema,
          'CREATE TABLE shop.extra (id integer)',
          'CREATE SCHEMA side',
          'CREATE TABLE side.t (id integer)',
        ])
        const right = await factsOf(server, db)
        const answer = await compare(left, right)
        expect(answer.relationsOnOneSide.right.items).toEqual([
          { schema: 'shop', name: 'extra' },
          { schema: 'side', name: 't' },
        ])
        const without = await compare({ ...left, excludedSchemas: ['side'] }, right)
        expect(without.relationsOnOneSide.right.items).toEqual([{ schema: 'shop', name: 'extra' }])
        expect(without.limits).toContain('schemas_not_covered')
        // The schema and its table; the left holds nothing that the right leaves out.
        expect([without.left.notCompared, without.right.notCompared]).toEqual([0, 2])
        expect([answer.left.notCompared, answer.right.notCompared]).toEqual([0, 0])
      })

      it('never says the same of two databases whose schemas nobody compared', async () => {
        const db = await build(server, [], () => ['CREATE SCHEMA side'])
        const other = { ...(await factsOf(server, db)), excludedSchemas: ['shop'] }
        const answer = await compare({ ...left, excludedSchemas: ['side', 'public'] }, other)
        expect(answer.compared.relations).toBe(0)
        expect(answer.left.notCompared).toBeGreaterThan(4)
        expect(answer.same).toBe(false)
      })

      it('goes on without the condition of a policy whose table somebody locks', async () => {
        const db = await build(server, [], () => [
          ...schema,
          'CREATE TABLE shop.tenants (id integer)',
          'CREATE POLICY more ON shop.notes USING (tenant IN (SELECT id FROM shop.tenants))',
        ])
        const read = await factsOf(server, db)
        expect((await compare(read, read)).same).toBe(true)
        await withSuperuser(server, db, async (c) => {
          await c.query('BEGIN')
          await c.query('LOCK TABLE shop.tenants IN ACCESS EXCLUSIVE MODE')
          const locked = await factsOf(server, db)
          const answer = await compare(read, locked)
          expect(answer.limits).toContain('policy_texts_not_read')
          expect(answer.relations.total).toBe(0)
          expect(answer.same).toBe(false)
          await c.query('ROLLBACK')
        })
        // One that is dropped while its condition is read has none: no difference is made up.
        await withSuperuser(server, db, async (c) => {
          await c.query('BEGIN')
          await c.query('DROP TABLE shop.notes')
          const [dropped] = await Promise.all([
            factsOf(server, db),
            new Promise((done) => setTimeout(done, 600)).then(() => c.query('COMMIT')),
          ])
          const answer = await compare(read, dropped)
          expect(answer.relations.items).toEqual([])
          expect(answer.same).toBe(false)
        })
      })

      it('refuses pairs it cannot follow, and says which', async () => {
        const pairs = [
          { left: app ?? '', right: team ?? '' },
          { left: app ?? '', right: 'nobody_here' },
        ]
        await expect(compare(left, left, pairs)).rejects.toMatchObject({
          code: 'VALIDATION_FAILED',
          details: {
            errors: [
              expect.objectContaining({ path: '/rolePairs/1/left', code: 'duplicate' }),
              expect.objectContaining({ path: '/rolePairs/1/right', code: 'unknown' }),
            ],
          },
        })
      })

      it('never says the same of a list that was cut', async () => {
        expect((await compare(left, { ...left, complete: false })).same).toBe(false)
        const relations = new Map([...left.relations].filter(([, r]) => r.name !== 'notes'))
        const roles = new Map([...left.roles].filter(([, r]) => r.name !== viewer))
        const answer = await compare(left, { ...left, relations, roles, complete: false })
        // Nobody knows whether they are there.
        expect(answer.relationsOnOneSide.left.total).toBe(0)
        expect(answer.rolesOnOneSide.left.total).toBe(0)
      })
    })
  },
)

const servers = matrix()
const [oldest, newest] = [servers[0], servers.at(-1)]
describe.runIf(oldest !== undefined && newest !== undefined && oldest.major !== newest.major)(
  'two databases on different versions of PostgreSQL',
  () => {
    it('leaves out what one of them does not know, and roles are matched by name', async () => {
      if (oldest === undefined || newest === undefined) throw new Error('no servers')
      const prefix = prefixed('cv')
      const roles = Array.from({ length: 12 }, (_, n) => `${prefix}_${n}`)
      const facts: AccessFacts[] = []
      for (const server of [oldest, newest]) {
        const db = await build(server, roles, (d) => world(31, 16, prefix, d).statements)
        facts.push(await factsOf(server, db))
      }
      const [left, right] = facts
      if (left === undefined || right === undefined) throw new Error('no facts')
      const answer = await compare(left, right)
      expect(answer.limits).toContain('versions_differ')
      const mine = (role: { left: string }) => roles.includes(role.left)
      expect(answer.roles.items.filter((r) => mine(r.role))).toEqual([])
      expect(answer.rights.items.filter((r) => r.roles.items.some(mine))).toEqual([])
      expect(answer.relations.items).toEqual([])
      expect([answer.left.pgMajor, answer.right.pgMajor]).toEqual([oldest.major, newest.major])
    })
  },
)
