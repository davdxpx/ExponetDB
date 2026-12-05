import type { PgRoleList, PgSettingList } from '@exponetdb/contracts'
import { isJsonArray, isJsonObject } from '@exponetdb/kernel'
import { sql } from '@exponetdb/postgres'
import { brand, type TargetRecord } from '@exponetdb/registry'
import { clip } from './findings.ts'
import { isoOf, onObserver } from './live.ts'
import type { SnapshotDeps } from './snapshots.ts'

/**
 * The PostgreSQL settings and roles of a target's cluster (maturation DBX,
 * UXT-2 F9), read live through the diagnostics path: engine-authored,
 * read-only SQL on an identity-checked observer session with the diagnostic
 * limits ([sql-execution-security.md §1](../../../exponetdb-docs/03-database-model/sql-execution-security.md#1-engine-authored-sql-introspection-diagnostics-operator-actions)),
 * never the data-read path (which refuses `pg_settings` on purpose). The
 * observer holds `pg_read_all_settings`.
 *
 * Secrets stay out: a setting whose value can carry one (a custom or
 * extension setting with a dotted name, a connection string, a command, a
 * password or passphrase) is not read at all; the SQL itself returns NULL
 * for it. Roles come from `pg_roles` without `rolpassword` and without
 * `rolconfig` (role settings can hold application secrets).
 */

export const SETTINGS_CAP = 1000
export const ROLES_CAP = 1000

/** Names whose values are withheld; the same rule as the SQL below (tested together). */
export const WITHHELD_SETTING =
  /(\.|conninfo|_command$|password|passphrase|secret|_key$|_key_file$|_keyfile$|_token)/i

const WITHHELD_SQL = sql`(s.name ~ '\\.' OR s.name ~* '(conninfo|_command$|password|passphrase|secret|_key$|_key_file$|_keyfile$|_token)')`

const SETTINGS = sql`SELECT s.name, s.unit, s.category, s.context, s.source, s.pending_restart,
       ${WITHHELD_SQL} AS withheld,
       CASE WHEN ${WITHHELD_SQL} THEN NULL ELSE s.setting END AS setting,
       CASE WHEN ${WITHHELD_SQL} THEN NULL ELSE s.reset_val END AS reset_val,
       CASE WHEN ${WITHHELD_SQL} THEN NULL ELSE s.boot_val END AS boot_val
  FROM pg_catalog.pg_settings s
 ORDER BY s.name
 LIMIT $1`

const ROLES = sql`SELECT r.rolname, r.rolcanlogin, r.rolsuper, r.rolinherit, r.rolcreaterole,
       r.rolcreatedb, r.rolreplication, r.rolbypassrls, r.rolconnlimit,
       CASE WHEN r.rolvaliduntil IS NULL OR NOT pg_catalog.isfinite(r.rolvaliduntil) THEN NULL
            ELSE to_char(r.rolvaliduntil AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS valid_until,
       COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('role', g.rolname, 'admin', m.admin_option)
                                       ORDER BY g.rolname)
                   FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
                  WHERE m.member = r.oid), '[]'::jsonb) AS member_of
  FROM pg_catalog.pg_roles r
 ORDER BY r.rolname
 LIMIT $1`

/**
 * Settings the read's own session set (the connection's options, the observer role's own
 * settings, the diagnostic timeouts) show the read, not the cluster, and from this session the
 * cluster's value is not visible (`reset_val` is the connection's too). They are listed with no
 * value and the source `read_session`, never with the read's value (truthful reads).
 */
// `database user`: ALTER ROLE … IN DATABASE … SET of the observer (REV-DBX P3-2).
const OWN_SESSION_SOURCES = new Set(['session', 'client', 'user', 'database user'])

export async function listTargetSettings(
  deps: SnapshotDeps,
  target: TargetRecord,
): Promise<PgSettingList> {
  return onObserver(deps, target, 'settings', async (session) => {
    const rows = await session.query(SETTINGS, [SETTINGS_CAP + 1])
    const settings: PgSettingList['settings'] = rows.slice(0, SETTINGS_CAP).map((r) => {
      const name = r.text('name')
      // Defense in depth: the SQL already returned NULL for these.
      const withheld = r.bool('withheld') || WITHHELD_SETTING.test(name)
      const source = r.text('source')
      const own = OWN_SESSION_SOURCES.has(source)
      const value = withheld || own ? null : r.textOrNull('setting')
      const reset = withheld || own ? null : r.textOrNull('reset_val')
      const boot = withheld ? null : r.textOrNull('boot_val')
      return {
        name: clip(name, 128),
        value: value === null ? null : clip(value, 4096),
        unit: r.textOrNull('unit'),
        category: clip(r.text('category'), 256),
        context: clip(r.text('context'), 32),
        source: own ? 'read_session' : clip(source, 64),
        resetValue: reset === null ? null : clip(reset, 4096),
        bootValue: boot === null ? null : clip(boot, 4096),
        pendingRestart: r.bool('pending_restart'),
        withheld,
      }
    })
    return {
      targetId: brand('tgt', target.targetId),
      settings,
      truncated: rows.length > SETTINGS_CAP,
      cap: SETTINGS_CAP,
      source: 'live',
      observedAt: new Date().toISOString(),
    }
  })
}

export async function listTargetRoles(
  deps: SnapshotDeps,
  target: TargetRecord,
): Promise<PgRoleList> {
  return onObserver(deps, target, 'roles', async (session) => {
    const rows = await session.query(ROLES, [ROLES_CAP + 1])
    const roles: PgRoleList['roles'] = rows.slice(0, ROLES_CAP).map((r) => {
      const name = r.text('rolname')
      const members = r.json('member_of')
      const memberOf = (isJsonArray(members) ? members : [])
        .filter(isJsonObject)
        .flatMap((m) =>
          typeof m['role'] === 'string'
            ? [{ role: clip(m['role'], 63), admin: m['admin'] === true }]
            : [],
        )
        .slice(0, 256)
      const validUntil = r.textOrNull('valid_until')
      return {
        name: clip(name, 63),
        login: r.bool('rolcanlogin'),
        superuser: r.bool('rolsuper'),
        inherit: r.bool('rolinherit'),
        createRole: r.bool('rolcreaterole'),
        createDb: r.bool('rolcreatedb'),
        replication: r.bool('rolreplication'),
        bypassRls: r.bool('rolbypassrls'),
        connectionLimit: Math.max(-1, r.int('rolconnlimit')),
        validUntil: validUntil === null ? null : isoOf(validUntil),
        predefined: name.startsWith('pg_'),
        memberOf,
      }
    })
    return {
      targetId: brand('tgt', target.targetId),
      roles,
      truncated: rows.length > ROLES_CAP,
      cap: ROLES_CAP,
      source: 'live',
      observedAt: new Date().toISOString(),
    }
  })
}
