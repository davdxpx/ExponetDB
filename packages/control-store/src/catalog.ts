import { CONTROL_STORE_ROLES } from './roles.ts'
import type { Queryable } from './store.ts'

/**
 * Everything the bundles define in a Control Store, as one line per fact:
 * roles with their attributes, settings and memberships, and in the database
 * every schema, table, column, constraint, index, trigger, policy, function,
 * view, sequence and type with its owner and its grants. Two stores with the
 * same bundles give the same lines, whether they were migrated or restored.
 *
 * - Names, definitions and grants only; no rows and no role verifiers.
 * - A superuser is written as `<superuser>`: its name belongs to the platform.
 * - An unset ACL is written out as PostgreSQL's default, because an export
 *   leaves a default ACL away.
 * - Expressions are read in PostgreSQL's reduced form, without needless
 *   parentheses: an export parses them again, which nests them differently.
 * - The periodic partitions (`…_y2026m12`, `…_m202612`, `…_d20261205`) depend on the day,
 *   so their period and bounds are written as `<period>`: the shape of every
 *   partition is compared, their number is not. Of their grants only those are
 *   written that their parent does not have: a bundle's `GRANT … ON ALL TABLES`
 *   reaches the partitions of its day and not those created later.
 * - Only the five ExponetDB roles are described in full; other roles belong to
 *   the platform. What they may do in this database shows as a grant, and what
 *   reaches past every grant (see {@link REACH}) shows as a line of its own.
 */
const ROLE = (oid: string): string =>
  `(SELECT CASE WHEN r.rolsuper THEN '<superuser>' ELSE r.rolname::text END FROM pg_catalog.pg_roles r WHERE r.oid = ${oid})`

const ACL = (acl: string, type: string, owner: string): string =>
  `(SELECT coalesce(string_agg(g.line, ', ' ORDER BY g.line), 'none') FROM (
      SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE ${ROLE('a.grantee')} END
             || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '*' ELSE '' END AS line
        FROM pg_catalog.aclexplode(coalesce(${acl}, pg_catalog.acldefault('${type}', ${owner}))) a) g)`

/** The grants of a partition (`c`) that its parent does not have. */
const BEYOND_PARENT = `(SELECT coalesce(string_agg(g.line, ', ' ORDER BY g.line), 'none') FROM (
      SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE ${ROLE('a.grantee')} END || ':' || a.privilege_type AS line
        FROM (SELECT a.grantee, a.privilege_type, a.is_grantable
                FROM pg_catalog.aclexplode(coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
              EXCEPT
              SELECT a.grantee, a.privilege_type, a.is_grantable
                FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class p ON p.oid = i.inhparent,
                     pg_catalog.aclexplode(coalesce(p.relacl, pg_catalog.acldefault('r', p.relowner))) a
               WHERE i.inhrelid = c.oid) a) g)`

const ROLES = CONTROL_STORE_ROLES.map((role) => `'${role}'`).join(', ')
const OURS = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`
const NOT_OF_EXTENSION = (catalog: string, oid: string): string =>
  `NOT EXISTS (SELECT FROM pg_catalog.pg_depend x WHERE x.classid = 'pg_catalog.${catalog}'::regclass AND x.objid = ${oid} AND x.deptype = 'e')`

/** Predefined roles that read, change or leave the database whatever its grants say. */
const REACH = [
  'pg_read_all_data',
  'pg_write_all_data',
  'pg_execute_server_program',
  'pg_read_server_files',
  'pg_write_server_files',
]
  .map((role) => `'${role}'`)
  .join(', ')

/** Settings that, stored on a role, switch triggers off or load code at its login. */
const LOGIN_SETTINGS = [
  'session_replication_role',
  'session_preload_libraries',
  'local_preload_libraries',
]
  .map((name) => `'${name}'`)
  .join(', ')

const QUERIES: readonly string[] = [
  // Roles. A verifier is only said to exist and to be SCRAM; `pg_authid` needs a superuser.
  `SELECT 'role ' || a.rolname || ': login=' || a.rolcanlogin || ' createdb=' || a.rolcreatedb
          || ' createrole=' || a.rolcreaterole || ' inherit=' || a.rolinherit
          || ' replication=' || a.rolreplication || ' bypassrls=' || a.rolbypassrls
          || ' limit=' || a.rolconnlimit || ' scram=' || coalesce(a.rolpassword LIKE 'SCRAM-SHA-256$%', false)
          || ' expires=' || coalesce(a.rolvaliduntil::text, 'never') AS line
     FROM pg_catalog.pg_authid a WHERE a.rolname IN (${ROLES})`,
  `SELECT 'platform role ' || r.rolname || ' can ' || p.power AS line
     FROM pg_catalog.pg_roles r, LATERAL (
       SELECT 'create roles' AS power WHERE r.rolcreaterole
       UNION ALL SELECT 'replicate' WHERE r.rolreplication
       UNION ALL SELECT 'bypass row security' WHERE r.rolbypassrls
       UNION ALL SELECT 'act as ' || CASE WHEN x.rolsuper THEN '<superuser>' ELSE x.rolname::text END
         FROM pg_catalog.pg_roles x
        WHERE (x.rolsuper OR x.rolname IN (${REACH})) AND pg_catalog.pg_has_role(r.oid, x.oid, 'MEMBER')) p
    WHERE NOT r.rolsuper AND r.rolname !~ '^pg_' AND r.rolname NOT IN (${ROLES})`,
  `SELECT 'membership ' || ${ROLE('m.member')} || ' in ' || g.rolname || ' admin=' || m.admin_option
          || ' inherit=' || m.inherit_option || ' set=' || m.set_option AS line
     FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
     JOIN pg_catalog.pg_roles w ON w.oid = m.member
    WHERE w.rolname IN (${ROLES}) OR g.rolname IN (${ROLES})`,
  `SELECT 'setting of ' || CASE WHEN s.setrole = 0 THEN 'every role' ELSE ${ROLE('s.setrole')} END
          || CASE WHEN s.setdatabase = 0 THEN '' ELSE ' in this database' END || ': ' || c.value AS line
     FROM pg_catalog.pg_db_role_setting s, LATERAL unnest(s.setconfig) AS c(value)
    WHERE s.setdatabase IN (0, (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))
      AND (s.setrole = 0 OR s.setrole IN (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname IN (${ROLES})))`,
  `SELECT 'platform role ' || r.rolname || ' logs in with ' || c.value AS line
     FROM pg_catalog.pg_db_role_setting s JOIN pg_catalog.pg_roles r ON r.oid = s.setrole,
          LATERAL unnest(s.setconfig) AS c(value)
    WHERE s.setdatabase IN (0, (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))
      AND r.rolname NOT IN (${ROLES}) AND lower(split_part(c.value, '=', 1)) IN (${LOGIN_SETTINGS})`,
  // ALTER SYSTEM takes effect for every role at the next reload. `pg_dumpall` never writes it.
  // Both what the file says and what the running server took from it: a reset leaves the second
  // until the next reload. The name only: a value may hold a password.
  `SELECT 'server setting ' || f.name || ' stored with ALTER SYSTEM' AS line
     FROM (SELECT name, sourcefile FROM pg_catalog.pg_file_settings
           UNION SELECT name, sourcefile FROM pg_catalog.pg_settings) f
    WHERE f.sourcefile ~ 'postgresql\\.auto\\.conf$'`,
  // The right to change a setting only superusers may (it can switch off triggers).
  `SELECT 'parameter ' || p.parname || ' may be changed: ' || CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE ${ROLE('a.grantee')} END
          || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '*' ELSE '' END AS line
     FROM pg_catalog.pg_parameter_acl p, pg_catalog.aclexplode(p.paracl) a
    WHERE a.grantee = 0 OR NOT (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.oid = a.grantee)`,
  `SELECT 'database: owner=' || ${ROLE('d.datdba')} || ' encoding=' || pg_catalog.pg_encoding_to_char(d.encoding)
          || ' collate=' || d.datcollate || ' ctype=' || d.datctype
          || ' grants=' || ${ACL('d.datacl', 'd', 'd.datdba')} AS line
     FROM pg_catalog.pg_database d WHERE d.datname = current_database()`,
  `SELECT 'schema ' || n.nspname || ': owner=' || ${ROLE('n.nspowner')}
          || ' grants=' || ${ACL('n.nspacl', 'n', 'n.nspowner')} AS line
     FROM pg_catalog.pg_namespace n WHERE ${OURS}`,
  `SELECT 'extension ' || e.extname AS line FROM pg_catalog.pg_extension e`,
  `SELECT 'default grants of ' || ${ROLE('d.defaclrole')} || ' in ' || coalesce(n.nspname::text, 'every schema')
          || ' on ' || d.defaclobjtype::text || ': ' || ${ACL('d.defaclacl', 'r', 'd.defaclrole')} AS line
     FROM pg_catalog.pg_default_acl d LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace`,
  // Tables, views, sequences.
  `SELECT 'relation ' || n.nspname || '.' || c.relname || ': kind=' || c.relkind::text
          || ' persistence=' || c.relpersistence::text || ' owner=' || ${ROLE('c.relowner')}
          || ' rls=' || c.relrowsecurity || ' forced=' || c.relforcerowsecurity
          || ' options=' || coalesce(array_to_string(c.reloptions, ','), 'none')
          || CASE WHEN c.relkind = 'p' THEN ' by ' || pg_catalog.pg_get_partkeydef(c.oid) ELSE '' END
          || CASE WHEN c.relispartition THEN ' partition of ' || (
               SELECT i.inhparent::regclass::text FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid)
               || ' ' || pg_catalog.pg_get_expr(c.relpartbound, c.oid) ELSE '' END
          || ' grants=' || CASE WHEN c.relispartition THEN 'as its parent, beyond it: ' || ${BEYOND_PARENT}
                                WHEN c.relkind = 'S' THEN ${ACL('c.relacl', 's', 'c.relowner')}
                                ELSE ${ACL('c.relacl', 'r', 'c.relowner')} END AS line
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${OURS} AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND ${NOT_OF_EXTENSION('pg_class', 'c.oid')}`,
  `SELECT 'view ' || n.nspname || '.' || c.relname || ': ' || pg_catalog.pg_get_viewdef(c.oid, true) AS line
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${OURS} AND c.relkind IN ('v', 'm')`,
  `SELECT 'sequence ' || s.schemaname || '.' || s.sequencename || ': type=' || s.data_type::text
          || ' start=' || s.start_value || ' min=' || s.min_value || ' max=' || s.max_value
          || ' by=' || s.increment_by || ' cycle=' || s.cycle || ' cache=' || s.cache_size AS line
     FROM pg_catalog.pg_sequences s`,
  // Columns by their place among the living ones: an export forgets dropped columns.
  `SELECT 'column ' || n.nspname || '.' || c.relname || '.' || a.attname || ': place='
          || row_number() OVER (PARTITION BY c.oid ORDER BY a.attnum)
          || ' type=' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ' notnull=' || a.attnotnull
          || ' identity=' || a.attidentity::text || ' generated=' || a.attgenerated::text
          || ' collation=' || a.attcollation::regcollation::text
          || ' default=' || coalesce(pg_catalog.pg_get_expr(d.adbin, d.adrelid, true), 'none')
          || ' grants=' || CASE WHEN a.attacl IS NULL THEN 'none' ELSE ${ACL('a.attacl', 'c', 'c.relowner')} END AS line
     FROM pg_catalog.pg_attribute a
     JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE ${OURS} AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'c') AND a.attnum > 0 AND NOT a.attisdropped
      AND ${NOT_OF_EXTENSION('pg_class', 'c.oid')}`,
  `SELECT 'constraint ' || n.nspname || '.' || coalesce(c.relname, t.typname) || '.' || k.conname || ': '
          || pg_catalog.pg_get_constraintdef(k.oid, true) || ' validated=' || k.convalidated AS line
     FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_namespace n ON n.oid = k.connamespace
     LEFT JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
     LEFT JOIN pg_catalog.pg_type t ON t.oid = k.contypid
    WHERE ${OURS} AND k.contype <> 't'`,
  `SELECT 'index ' || pg_catalog.pg_get_indexdef(i.indexrelid, 0, true) || ' valid=' || i.indisvalid
          || ' identity=' || i.indisreplident AS line
     FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE ${OURS}`,
  `SELECT 'trigger ' || pg_catalog.pg_get_triggerdef(t.oid, true) || ' enabled=' || t.tgenabled::text AS line
     FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE ${OURS} AND NOT t.tgisinternal`,
  `SELECT 'event trigger ' || e.evtname || ' on ' || e.evtevent || ' enabled=' || e.evtenabled::text
          || ' runs ' || e.evtfoid::regprocedure::text AS line FROM pg_catalog.pg_event_trigger e`,
  `SELECT 'policy ' || n.nspname || '.' || c.relname || '.' || p.polname || ': for=' || p.polcmd::text
          || ' permissive=' || p.polpermissive || ' to='
          || (SELECT string_agg(CASE WHEN u.oid = 0 THEN 'PUBLIC' ELSE ${ROLE('u.oid')} END, ',' ORDER BY u.oid = 0, ${ROLE('u.oid')})
                FROM unnest(p.polroles) AS u(oid))
          || ' using=' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid, true), 'none')
          || ' check=' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid, true), 'none') AS line
     FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE ${OURS}`,
  `SELECT 'function ' || p.oid::regprocedure::text || ': owner=' || ${ROLE('p.proowner')}
          || ' grants=' || ${ACL('p.proacl', 'f', 'p.proowner')}
          || ' ' || CASE WHEN p.prokind = 'a' THEN 'aggregate' ELSE pg_catalog.pg_get_functiondef(p.oid) END AS line
     FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE ${OURS} AND ${NOT_OF_EXTENSION('pg_proc', 'p.oid')}`,
  `SELECT 'type ' || n.nspname || '.' || t.typname || ': kind=' || t.typtype::text || ' owner=' || ${ROLE('t.typowner')}
          || ' base=' || CASE WHEN t.typbasetype = 0 THEN 'none' ELSE pg_catalog.format_type(t.typbasetype, t.typtypmod) END
          || ' notnull=' || t.typnotnull || ' default=' || coalesce(t.typdefault, 'none')
          || ' labels=' || coalesce((SELECT string_agg(e.enumlabel::text, ',' ORDER BY e.enumsortorder)
                                       FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid), 'none')
          || ' grants=' || ${ACL('t.typacl', 'T', 't.typowner')} AS line
     FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
     LEFT JOIN pg_catalog.pg_class c ON c.oid = t.typrelid
    WHERE ${OURS} AND t.typcategory <> 'A' AND (c.oid IS NULL OR c.relkind = 'c')
      AND ${NOT_OF_EXTENSION('pg_type', 't.oid')}`,
]

const PERIOD = /_(?:y\d{4}m\d{2}|m\d{6}|d\d{8})(?!\d)/g
const BOUNDS = /FOR VALUES FROM \('[^']*'\) TO \('[^']*'\)/g

/** The facts of the connected database, sorted, each once. Needs a superuser and an empty search path. */
export async function catalogLines(q: Queryable): Promise<ReadonlySet<string>> {
  const lines = new Set<string>()
  for (const sql of QUERIES) {
    const { rows } = await q.query('restore_check.catalog', sql)
    for (const row of rows) {
      const line = row.text('line')
      const undated = line.replace(PERIOD, '_<period>')
      lines.add(undated === line ? line : undated.replace(BOUNDS, 'FOR VALUES <period>'))
    }
  }
  return lines
}

export interface CatalogDifference {
  /** `missing`: the bundles define it and the restored store lacks it; `unexpected`: the reverse. */
  readonly kind: 'missing' | 'unexpected'
  /** The start of the fact; a changed object appears once as missing and once as unexpected. */
  readonly fact: string
}

const FACT_LENGTH = 400
/**
 * The bootstrap drops the empty schema `public`; an export cannot say so, and every new database has
 * it again. It is let through only exactly as PostgreSQL creates it (nobody may create in it);
 * another owner or grant, or anything inside it, is a difference. The runbook drops it after a restore.
 */
const NEW_DATABASE_FACT =
  'schema public: owner=pg_database_owner grants=PUBLIC:USAGE, pg_database_owner:CREATE, pg_database_owner:USAGE'

export function compareCatalogs(
  reference: ReadonlySet<string>,
  restored: ReadonlySet<string>,
): CatalogDifference[] {
  const only = (a: ReadonlySet<string>, b: ReadonlySet<string>): string[] =>
    [...a].filter((line) => !b.has(line)).sort()
  const cut = (line: string): string =>
    line.length > FACT_LENGTH ? `${line.slice(0, FACT_LENGTH)}…` : line
  return [
    ...only(reference, restored).map((l) => ({ kind: 'missing' as const, fact: cut(l) })),
    ...only(restored, reference)
      .filter((l) => l !== NEW_DATABASE_FACT)
      .map((l) => ({ kind: 'unexpected' as const, fact: cut(l) })),
  ]
}
