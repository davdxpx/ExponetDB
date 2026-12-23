import { isJsonArray, type JsonValue } from '@exponetdb/kernel'
import { ALWAYS_EXCLUDED_SCHEMAS, sql, type TargetRow, type TrustedSql } from '@exponetdb/postgres'
import { DiagnosticsError } from '../errors.ts'
import { arrayParam } from '../live.ts'
import { Work } from './work.ts'

/**
 * What PostgreSQL's catalog says about access to relations
 * ([database-access.md](../../../../exponetdb-docs/03-database-model/database-access.md)):
 * roles, memberships, ownership, access lists, row security, and the ways
 * around a table's own list (views, inheritance parents, SECURITY DEFINER
 * functions, default privileges). Catalog reads only: no row of a table, no
 * other role, no function of the database. Roles are kept by oid, because a
 * name can look like another one. Everything else is decided in `resolve.ts`.
 */
export const PUBLIC_OID = '0'

/** Read at most; more is reported as an incomplete answer, never silently cut. */
export const ACCESS_CAPS = {
  roles: 2000,
  memberships: 20_000,
  schemas: 2000,
  relations: 20_000,
  columnGrants: 20_000,
  policies: 20_000,
  /** Roles named by all policies together; more is refused before they are sent. */
  policyRoles: 200_000,
  links: 50_000,
  functions: 5000,
  defaults: 5000,
  /** Entries of all access lists together; more is refused, because a list cannot be cut. */
  grants: 1_000_000,
} as const

/** An access list: per grantee oid ({@link PUBLIC_OID} for PUBLIC) the privileges it names. */
export type Acl = ReadonlyMap<string, ReadonlySet<string>>

export interface RoleFact {
  readonly oid: string
  readonly name: string
  readonly login: boolean
  readonly superuser: boolean
  readonly bypassRls: boolean
  readonly replication: boolean
  readonly createRole: boolean
  /** A role PostgreSQL defines (`pg_…`). */
  readonly predefined: boolean
}

export interface MembershipFact {
  readonly role: string
  readonly member: string
  readonly admin: boolean
  readonly inherit: boolean
  readonly set: boolean
}

export type RelationKind =
  | 'table'
  | 'partitioned_table'
  | 'foreign_table'
  | 'view'
  | 'materialized_view'

export interface SchemaFact {
  readonly oid: string
  readonly name: string
  readonly owner: string
  readonly acl: Acl
}

export interface RelationFact {
  readonly oid: string
  readonly schema: string
  readonly schemaOid: string
  readonly name: string
  readonly kind: RelationKind
  readonly owner: string
  readonly acl: Acl
  /** Column name to its own access list; only columns that have one. */
  readonly columns: ReadonlyMap<string, Acl>
  readonly rowSecurity: boolean
  readonly forced: boolean
  /** A view that reads with the rights of the role that queries it. */
  readonly securityInvoker: boolean
  readonly policies: readonly PolicyFact[]
}

export interface PolicyFact {
  readonly oid: string
  readonly name: string
  readonly command: 'all' | 'select' | 'insert' | 'update' | 'delete'
  readonly permissive: boolean
  /** How long its two expressions are as PostgreSQL stores them. */
  readonly textLength: number
  /** A digest of its two expressions; `null` until a comparison reads it (`policy-texts.ts`). */
  readonly textDigest: string | null
  readonly roles: readonly string[]
}

export interface FunctionFact {
  readonly schemaOid: string
  readonly schema: string
  readonly name: string
  /** The types of its arguments, cut when they are long. */
  readonly args: string
  /** A digest of all of them; a name of an argument does not tell two functions apart. */
  readonly signature: string
  /** Cannot be called, only attached to a table. */
  readonly trigger: boolean
  readonly owner: string
  readonly acl: Acl
}

/** `ALTER DEFAULT PRIVILEGES` of one creating role for tables; `schema` null: in every schema. */
export interface DefaultFact {
  readonly creator: string
  readonly schema: string | null
  readonly acl: Acl
}

export interface AccessFacts {
  readonly major: number
  readonly database: {
    readonly name: string
    readonly owner: string
    readonly allowsConnections: boolean
    readonly acl: Acl
  }
  readonly roles: ReadonlyMap<string, RoleFact>
  readonly memberships: readonly MembershipFact[]
  readonly schemas: ReadonlyMap<string, SchemaFact>
  readonly relations: ReadonlyMap<string, RelationFact>
  /** View oid to the relations its query names. */
  readonly viewReads: ReadonlyMap<string, readonly string[]>
  /** Child oid to its direct inheritance or partition parents. */
  readonly parents: ReadonlyMap<string, readonly string[]>
  readonly functions: readonly FunctionFact[]
  readonly defaults: readonly DefaultFact[]
  readonly excludedSchemas: readonly string[]
  readonly complete: boolean
}

export interface AccessReader {
  readonly facts: { readonly major: number }
  query(
    statement: TrustedSql,
    params?: readonly (string | number | boolean | null)[],
  ): Promise<TargetRow[]>
}

export interface AccessScope {
  /** Managed schemas; `null`: every schema that is not excluded. */
  readonly include: readonly string[] | null
  readonly exclude: readonly string[]
}

const aclJson = (acl: TrustedSql) => sql`(SELECT pg_catalog.json_agg(
    pg_catalog.json_build_array(g.grantee::text, g.privileges) ORDER BY g.grantee)
   FROM (SELECT x.grantee, pg_catalog.string_agg(DISTINCT x.privilege_type, ',') AS privileges
           FROM pg_catalog.aclexplode(${acl}) x GROUP BY x.grantee) g)`

const DATABASE = sql`SELECT d.datname::text AS name, d.datdba::text AS owner, d.datallowconn AS allows,
       ${aclJson(sql`COALESCE(d.datacl, pg_catalog.acldefault('d', d.datdba))`)} AS acl
  FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()`

const ROLES = sql`SELECT r.oid::text AS oid, r.rolname::text AS name, r.rolcanlogin AS login,
       r.rolsuper AS superuser, r.rolbypassrls AS bypassrls, r.rolreplication AS replication,
       r.rolcreaterole AS createrole,
       (r.oid < 16384 AND r.rolname::text ~ '^pg_') AS predefined
  FROM pg_catalog.pg_roles r ORDER BY r.oid LIMIT $1`

const MEMBERSHIPS = sql`SELECT m.roleid::text AS role, m.member::text AS member,
       pg_catalog.bool_or(m.admin_option) AS admin, pg_catalog.bool_or(m.inherit_option) AS inherit,
       pg_catalog.bool_or(m.set_option) AS set
  FROM pg_catalog.pg_auth_members m GROUP BY m.roleid, m.member
 ORDER BY m.roleid, m.member LIMIT $1`

const SCHEMAS = sql`SELECT n.oid::text AS oid, n.nspname::text AS name, n.nspowner::text AS owner,
       (($1::text[] IS NULL OR n.nspname::text = ANY($1::text[]))
         AND NOT (n.nspname::text = ANY($2::text[]))) AS managed,
       ${aclJson(sql`COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))`)} AS acl
  FROM pg_catalog.pg_namespace n
 WHERE n.nspname::text NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
 ORDER BY n.nspname COLLATE "C" LIMIT $3`

const RELATIONS = sql`SELECT c.oid::text AS oid, c.relnamespace::text AS schema, c.relname::text AS name,
       c.relkind::text AS kind, c.relowner::text AS owner, c.relrowsecurity AS rls,
       c.relforcerowsecurity AS forced,
       COALESCE((SELECT o.option_value::boolean FROM pg_catalog.pg_options_to_table(c.reloptions) o
                  WHERE c.relkind = 'v' AND o.option_name = 'security_invoker'), false) AS invoker,
       ${aclJson(sql`COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))`)} AS acl
  FROM pg_catalog.pg_class c
 WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND c.relnamespace = ANY($1::oid[])
 ORDER BY c.oid LIMIT $2`

const COLUMN_GRANTS = sql`SELECT a.attrelid::text AS rel, a.attname::text AS name, ${aclJson(sql`a.attacl`)} AS acl
  FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
 WHERE a.attacl IS NOT NULL AND NOT a.attisdropped
   AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND c.relnamespace = ANY($1::oid[])
 ORDER BY a.attrelid, a.attnum LIMIT $2`

const POLICIES = sql`SELECT p.oid::text AS oid, p.polrelid::text AS rel, p.polname::text AS name, p.polcmd::text AS cmd,
       p.polpermissive AS permissive, p.named > $2::bigint AS too_many,
       COALESCE(pg_catalog.length(p.polqual::text), 0)
         + COALESCE(pg_catalog.length(p.polwithcheck::text), 0) AS length,
       CASE WHEN p.named <= $2::bigint THEN pg_catalog.array_to_json(p.polroles::text[]) END AS roles
  FROM (SELECT o.*, pg_catalog.sum(pg_catalog.cardinality(o.polroles))
                      OVER (ORDER BY o.polrelid, o.polname COLLATE "C") AS named
          FROM pg_catalog.pg_policy o JOIN pg_catalog.pg_class c ON c.oid = o.polrelid
         WHERE c.relnamespace = ANY($1::oid[])) p
 ORDER BY p.polrelid, p.polname COLLATE "C" LIMIT $3`

const VIEW_READS = sql`SELECT DISTINCT w.ev_class::text AS child, d.refobjid::text AS parent
  FROM pg_catalog.pg_rewrite w
  JOIN pg_catalog.pg_class v ON v.oid = w.ev_class
  JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = w.oid
   AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid <> w.ev_class
  JOIN pg_catalog.pg_class t ON t.oid = d.refobjid
 WHERE w.rulename = '_RETURN' AND v.relkind IN ('v', 'm') AND t.relkind IN ('r', 'p', 'v', 'm', 'f')
   AND v.relnamespace = ANY($1::oid[]) AND t.relnamespace = ANY($1::oid[])
 ORDER BY 1, 2 LIMIT $2`

const PARENTS = sql`SELECT i.inhrelid::text AS child, i.inhparent::text AS parent
  FROM pg_catalog.pg_inherits i
  JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid JOIN pg_catalog.pg_class t ON t.oid = i.inhparent
 WHERE c.relkind IN ('r', 'p', 'f') AND c.relnamespace = ANY($1::oid[]) AND t.relnamespace = ANY($1::oid[])
 ORDER BY i.inhrelid, i.inhseqno LIMIT $2`

/**
 * A trigger function is part of it: a role that holds EXECUTE can attach it to a table of its own.
 * An event trigger takes a superuser.
 */
const DEFINER_FUNCTIONS = sql`SELECT p.pronamespace::text AS schema, p.proname::text AS name,
       pg_catalog.left(pg_catalog.oidvectortypes(p.proargtypes), 1025) AS args,
       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
         pg_catalog.oidvectortypes(p.proargtypes), 'UTF8')), 'hex') AS signature,
       p.proowner::text AS owner,
       p.prorettype = 'pg_catalog.trigger'::regtype AS trigger,
       ${aclJson(sql`COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))`)} AS acl
  FROM pg_catalog.pg_proc p
 WHERE p.prosecdef AND p.pronamespace = ANY($1::oid[])
   AND p.prorettype <> 'pg_catalog.event_trigger'::regtype
 ORDER BY p.oid LIMIT $2`

const DEFAULTS = sql`SELECT d.defaclrole::text AS creator, nullif(d.defaclnamespace, 0)::text AS schema,
       ${aclJson(sql`d.defaclacl`)} AS acl
  FROM pg_catalog.pg_default_acl d
 WHERE d.defaclobjtype = 'r' AND (d.defaclnamespace = 0 OR d.defaclnamespace = ANY($1::oid[]))
 ORDER BY d.defaclrole, d.defaclnamespace LIMIT $2`

const KINDS: Readonly<Record<string, RelationKind>> = {
  r: 'table',
  p: 'partitioned_table',
  f: 'foreign_table',
  v: 'view',
  m: 'materialized_view',
}

const COMMANDS: Readonly<Record<string, PolicyFact['command']>> = {
  '*': 'all',
  r: 'select',
  a: 'insert',
  w: 'update',
  d: 'delete',
}

/** A shape the queries above cannot return: an error, never a shorter answer. */
function broken(): never {
  throw new DiagnosticsError('INTERNAL')
}

function readAcl(row: TargetRow, column = 'acl'): Acl {
  const acl = new Map<string, ReadonlySet<string>>()
  for (const item of row.jsonArray(column)) {
    const [grantee, privileges] = isJsonArray(item) ? item : []
    if (typeof grantee !== 'string' || typeof privileges !== 'string') broken()
    acl.set(grantee, new Set(privileges.split(',')))
  }
  return acl
}

const strings = (values: readonly JsonValue[]): string[] =>
  values.map((v) => (typeof v === 'string' ? v : broken()))

/** Reads the facts. The caller opens one repeatable-read transaction, so all of them are of one moment. */
export async function readAccessFacts(
  tx: AccessReader,
  scope: AccessScope,
  work = new Work(),
): Promise<AccessFacts> {
  let complete = true
  let grants = 0
  const aclOf = (row: TargetRow): Acl => {
    const acl = readAcl(row)
    grants += acl.size
    Work.within(grants, ACCESS_CAPS.grants)
    return acl
  }
  /** One entry for each row; an access list can be long, so it gives way in between. */
  const each = async <T>(rows: readonly TargetRow[], read: (row: TargetRow) => T): Promise<T[]> => {
    const list: T[] = []
    for (const row of rows) {
      if (work.due()) await work.pause()
      list.push(read(row))
    }
    return list
  }
  const grouped = async <T>(
    rows: readonly TargetRow[],
    column: string,
    read: (row: TargetRow) => T,
  ): Promise<Map<string, T[]>> => {
    const map = new Map<string, T[]>()
    for (const [key, value] of await each(rows, (r) => [r.text(column), read(r)] as const)) {
      const list = map.get(key)
      if (list === undefined) map.set(key, [value])
      else list.push(value)
    }
    return map
  }
  const capped = async (
    statement: TrustedSql,
    params: readonly (string | null)[],
    cap: number,
  ): Promise<TargetRow[]> => {
    const rows = await work.outside(() => tx.query(statement, [...params, cap + 1]))
    if (rows.length > cap) complete = false
    return rows.slice(0, cap)
  }

  const db = (await work.outside(() => tx.query(DATABASE)))[0] ?? broken()
  const roles = await capped(ROLES, [], ACCESS_CAPS.roles)
  const memberships = await capped(MEMBERSHIPS, [], ACCESS_CAPS.memberships)
  const allSchemas = await capped(
    SCHEMAS,
    [
      scope.include === null ? null : arrayParam(scope.include),
      arrayParam([...new Set([...scope.exclude, ...ALWAYS_EXCLUDED_SCHEMAS])]),
    ],
    ACCESS_CAPS.schemas,
  )
  const managed = allSchemas.filter((r) => r.bool('managed'))
  const oids = arrayParam(managed.map((r) => r.text('oid')))
  const relations = await capped(RELATIONS, [oids], ACCESS_CAPS.relations)
  const columns = await grouped(
    await capped(COLUMN_GRANTS, [oids], ACCESS_CAPS.columnGrants),
    'rel',
    (r) => [r.text('name'), aclOf(r)] as const,
  )
  const policies = await grouped(
    await capped(POLICIES, [oids, String(ACCESS_CAPS.policyRoles)], ACCESS_CAPS.policies),
    'rel',
    (r): PolicyFact => {
      if (r.bool('too_many')) throw new DiagnosticsError('CATALOG_TOO_LARGE')
      return {
        oid: r.text('oid'),
        name: r.text('name'),
        command: COMMANDS[r.text('cmd')] ?? broken(),
        permissive: r.bool('permissive'),
        textLength: Number(r.text('length')),
        textDigest: null,
        roles: strings(r.jsonArray('roles')),
      }
    },
  )
  const links = async (statement: TrustedSql) =>
    grouped(await capped(statement, [oids], ACCESS_CAPS.links), 'child', (r) => r.text('parent'))
  const viewReads = await links(VIEW_READS)
  const parents = await links(PARENTS)
  const functions = await capped(DEFINER_FUNCTIONS, [oids], ACCESS_CAPS.functions)
  const defaults = await capped(DEFAULTS, [oids], ACCESS_CAPS.defaults)

  const schemas = new Map(
    await each(
      managed,
      (r) =>
        [
          r.text('oid'),
          {
            oid: r.text('oid'),
            name: r.text('name'),
            owner: r.text('owner'),
            acl: aclOf(r),
          } satisfies SchemaFact,
        ] as const,
    ),
  )
  const schemaName = (oid: string) => schemas.get(oid)?.name ?? broken()

  return {
    major: tx.facts.major,
    database: {
      name: db.text('name'),
      owner: db.text('owner'),
      allowsConnections: db.bool('allows'),
      acl: aclOf(db),
    },
    roles: new Map(
      roles.map((r) => [
        r.text('oid'),
        {
          oid: r.text('oid'),
          name: r.text('name'),
          login: r.bool('login'),
          superuser: r.bool('superuser'),
          bypassRls: r.bool('bypassrls'),
          replication: r.bool('replication'),
          createRole: r.bool('createrole'),
          predefined: r.bool('predefined'),
        },
      ]),
    ),
    memberships: memberships.map((r) => ({
      role: r.text('role'),
      member: r.text('member'),
      admin: r.bool('admin'),
      inherit: r.bool('inherit'),
      set: r.bool('set'),
    })),
    schemas,
    relations: new Map(
      await each(relations, (r): [string, RelationFact] => {
        const oid = r.text('oid')
        return [
          oid,
          {
            oid,
            schema: schemaName(r.text('schema')),
            schemaOid: r.text('schema'),
            name: r.text('name'),
            kind: KINDS[r.text('kind')] ?? broken(),
            owner: r.text('owner'),
            acl: aclOf(r),
            columns: new Map(columns.get(oid)),
            rowSecurity: r.bool('rls'),
            forced: r.bool('forced'),
            securityInvoker: r.bool('invoker'),
            policies: policies.get(oid) ?? [],
          },
        ]
      }),
    ),
    viewReads,
    parents,
    functions: await each(functions, (r) => ({
      schemaOid: r.text('schema'),
      schema: schemaName(r.text('schema')),
      name: r.text('name'),
      args: r.text('args'),
      signature: r.text('signature'),
      trigger: r.bool('trigger'),
      owner: r.text('owner'),
      acl: aclOf(r),
    })),
    defaults: await each(defaults, (r) => {
      const schema = r.textOrNull('schema')
      return {
        creator: r.text('creator'),
        schema: schema === null ? null : schemaName(schema),
        acl: aclOf(r),
      }
    }),
    excludedSchemas: allSchemas.filter((r) => !r.bool('managed')).map((r) => r.text('name')),
    complete,
  }
}
