import type { RelationPrivilege } from '@exponetdb/contracts'
import { newId } from '@exponetdb/kernel'
import type { matrix, withSuperuser } from '@exponetdb/testkit'
import { open } from '../../postgres/test/targets.ts'
import { type AccessFacts, readAccessFacts } from '../src/access/facts.ts'
import { withPolicyTexts } from '../src/access/policy-texts.ts'

/**
 * Random roles, memberships, grants, policies and ways around them, and the
 * questions that hold an answer against PostgreSQL itself.
 */
export type Client = Parameters<Parameters<typeof withSuperuser>[2]>[0]

export const OBSERVED = '2026-01-01T00:00:00.000Z'
export const TARGET = { targetId: newId('tgt', Date.now()) }

/** A small seeded generator (mulberry32): a failure names its seed and repeats. */
export function randomFrom(seed: number) {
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
export const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`

export async function factsOf(
  server: ReturnType<typeof matrix>[number],
  database: string,
): Promise<AccessFacts> {
  const session = await open(server, database, 'observer')
  try {
    const facts = await session.readOnly((tx) =>
      readAccessFacts(tx, { include: null, exclude: [] }),
    )
    return await withPolicyTexts(session, facts)
  } finally {
    await session.close()
  }
}

/** Runs `fn` with `role` taken on and undoes everything it did; a refusal is `null`. */
export async function acting<T>(c: Client, role: string, fn: () => Promise<T>): Promise<T | null> {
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

export const privilegesFor = (major: number): RelationPrivilege[] => [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
  ...(major >= 17 ? (['MAINTAIN'] as const) : []),
]
export const BY_COLUMN: readonly RelationPrivilege[] = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']
export const COLUMNS = ['id', 'tag', 'note']
export const SCHEMAS = ['s0', 's1', 's2']
export const TABLES = Array.from({ length: 9 }, (_, i) => ({
  schema: SCHEMAS[i % 3] ?? 's0',
  name: `t${i}`,
}))

export interface World {
  readonly roles: readonly string[]
  readonly statements: readonly string[]
}

/** Random roles, memberships, owners, grants, policies and defaults. */
export function world(seed: number, major: number, prefix: string, database: string): World {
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

/** Sorted, for a comparison that names every difference at once. */
export const lines = (list: readonly string[]) => [...new Set(list)].sort()

export async function askCatalog(c: Client, query: string, params: unknown[]): Promise<string[]> {
  const { rows } = await c.query<{ line: string }>(query, params)
  return lines(rows.map((r: { line: string }) => r.line))
}
