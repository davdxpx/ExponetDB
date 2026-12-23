import {
  DB_ACCESS_STANDOUTS,
  type DbAccessReach,
  type DbAccessRows,
  type DbAccessStandout,
  type DbAccessWay,
  RELATION_PRIVILEGES,
  type RelationPrivilege,
} from '@exponetdb/contracts'
import {
  type AccessFacts,
  type Acl,
  type FunctionFact,
  PUBLIC_OID,
  type RelationFact,
  type RoleFact,
} from './facts.ts'

/**
 * PostgreSQL's own rules for who may do what, over the facts of
 * `facts.ts` ([database-access.md](../../../../exponetdb-docs/03-database-model/database-access.md)).
 * Pure: the integration test compares it with `has_table_privilege` and its
 * relatives on every supported major version.
 *
 * Two closures over the memberships matter. A role *uses* the privileges of
 * every role it reaches through memberships with INHERIT; it may *switch*
 * (SET ROLE) to every role it reaches through memberships with SET, and then
 * uses what that role uses. The attributes SUPERUSER and BYPASSRLS are never
 * inherited, only taken on by switching.
 */
export type StandoutKind = (typeof DB_ACCESS_STANDOUTS)[number]

const COMMANDS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const
/** No policy ever applies to these (PostgreSQL, "Row Security Policies"). */
const NEVER_HELD_BACK: readonly RelationPrivilege[] = ['TRUNCATE', 'REFERENCES', 'TRIGGER']
export const READS: readonly RelationPrivilege[] = ['SELECT']
export const WRITES: readonly RelationPrivilege[] = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']

const PREDEFINED: Readonly<Record<string, readonly RelationPrivilege[]>> = {
  pg_read_all_data: ['SELECT'],
  pg_write_all_data: ['INSERT', 'UPDATE', 'DELETE'],
  pg_maintain: ['MAINTAIN'],
}

const STANDOUT_ROLES: readonly (readonly [string, StandoutKind])[] = [
  ['pg_execute_server_program', 'runs_server_programs'],
  ['pg_write_server_files', 'writes_server_files'],
  ['pg_read_server_files', 'reads_server_files'],
  ['pg_write_all_data', 'writes_all_data'],
  ['pg_read_all_data', 'reads_all_data'],
  ['pg_read_all_stats', 'reads_query_texts'],
]

const NO_ROWS_RULE: DbAccessRows = {
  state: 'not_applicable',
  because: null,
  commands: [],
  notHeldBack: [],
}

export interface Reaches {
  readonly asItself: DbAccessReach | null
  readonly bySwitching: readonly { readonly role: RoleFact; readonly reach: DbAccessReach }[]
}

type Edges = ReadonlyMap<string, readonly string[]>

export class AccessResolver {
  readonly facts: AccessFacts
  readonly privileges: readonly RelationPrivilege[]
  readonly #inherit: Edges
  readonly #set: Edges
  /** Every membership, whatever its options: what the ADMIN option is looked for along. */
  readonly #member: Edges
  readonly #named: ReadonlyMap<string, string>
  readonly #uses = new Map<string, ReadonlyMap<string, readonly string[]>>()
  readonly #switches = new Map<string, readonly RoleFact[]>()
  readonly #selects = new Map<RelationFact, Map<string, boolean>>()
  readonly #ownedWithPolicies = new Map<string, number>()
  readonly #standouts = new Map<string, readonly Omit<DbAccessStandout, 'bySwitchingTo'>[]>()

  constructor(facts: AccessFacts) {
    this.facts = facts
    this.privileges = RELATION_PRIVILEGES.filter((p) => p !== 'MAINTAIN' || facts.major >= 17)
    this.#named = new Map(
      [...facts.roles.values()].filter((r) => r.predefined).map((r) => [r.name, r.oid]),
    )
    const edges = (wanted: 'inherit' | 'set' | null): Edges => {
      const map = new Map<string, string[]>()
      const add = (member: string, role: string) => {
        const list = map.get(member)
        if (list === undefined) map.set(member, [role])
        else list.push(role)
      }
      for (const m of facts.memberships) if (wanted === null || m[wanted]) add(m.member, m.role)
      // The database's owner is a member of pg_database_owner without a catalog row.
      const implicit = this.#named.get('pg_database_owner')
      if (implicit !== undefined) add(facts.database.owner, implicit)
      return map
    }
    this.#inherit = edges('inherit')
    this.#set = edges('set')
    this.#member = edges(null)
    for (const r of facts.relations.values()) {
      if (hasPolicies(r) && !r.forced) {
        this.#ownedWithPolicies.set(r.owner, (this.#ownedWithPolicies.get(r.owner) ?? 0) + 1)
      }
    }
  }

  #closure(edges: Edges, from: string): Map<string, readonly string[]> {
    const found = new Map<string, readonly string[]>([[from, []]])
    // A Map's iteration visits entries added while it runs: breadth first, shortest path first.
    for (const [role, path] of found) {
      for (const next of edges.get(role) ?? []) {
        if (!found.has(next)) found.set(next, [...path, next])
      }
    }
    return found
  }

  /** The roles whose privileges `role` uses as itself, each with the memberships that lead there. */
  uses(role: string): ReadonlyMap<string, readonly string[]> {
    let uses = this.#uses.get(role)
    if (uses === undefined) {
      uses = this.#closure(this.#inherit, role)
      this.#uses.set(role, uses)
    }
    return uses
  }

  /** The roles `role` may take on with SET ROLE. Empty for a superuser: it gains nothing by it. */
  switches(role: RoleFact): readonly RoleFact[] {
    let switches = this.#switches.get(role.oid)
    if (switches === undefined) {
      switches = role.superuser
        ? []
        : [...this.#closure(this.#set, role.oid).keys()].slice(1).flatMap((oid) => {
            const r = this.facts.roles.get(oid)
            return r === undefined ? [] : [r]
          })
      this.#switches.set(role.oid, switches)
    }
    return switches
  }

  /** Whether `role`, as itself, holds `privilege` of an access list. */
  holds(role: RoleFact, acl: Acl, privilege: string): boolean {
    if (role.superuser || acl.get(PUBLIC_OID)?.has(privilege) === true) return true
    const uses = this.uses(role.oid)
    for (const [grantee, privileges] of acl) {
      if (privileges.has(privilege) && uses.has(grantee)) return true
    }
    return false
  }

  /** Whether `role` holds the predefined role as itself (a superuser holds none of its own). */
  #predefinedPath(role: RoleFact, name: string): readonly string[] | undefined {
    const oid = this.#named.get(name)
    return oid === undefined ? undefined : this.uses(role.oid).get(oid)
  }

  schemaUsage(role: RoleFact, schemaOid: string): boolean {
    const schema = this.facts.schemas.get(schemaOid)
    return (
      (schema !== undefined && this.holds(role, schema.acl, 'USAGE')) ||
      this.#predefinedPath(role, 'pg_read_all_data') !== undefined ||
      this.#predefinedPath(role, 'pg_write_all_data') !== undefined
    )
  }

  connects(role: RoleFact): boolean {
    const { database } = this.facts
    return database.allowsConnections && this.holds(role, database.acl, 'CONNECT')
  }

  #names(oids: readonly string[]): string[] {
    return oids.map((oid) => this.facts.roles.get(oid)?.name ?? oid)
  }

  /** What `role` may do with `rel` as itself; `null`: nothing. */
  reach(role: RoleFact, rel: RelationFact): DbAccessReach | null {
    if (role.superuser) {
      return {
        schemaUsage: true,
        owner: true,
        privileges: [...this.privileges],
        columnPrivileges: [],
        ways: [{ kind: 'superuser', through: [], privileges: [...this.privileges], columns: [] }],
        rows: this.#rows(role, rel, this.privileges),
      }
    }
    const uses = this.uses(role.oid)
    const owner = uses.has(rel.owner)
    const ways: DbAccessWay[] = []
    const whole = new Set<RelationPrivilege>()
    const byColumn = new Map<RelationPrivilege, Set<string>>()

    const grantees = new Set([...rel.acl.keys(), ...[...rel.columns.values()].flatMap(keysOf)])
    for (const grantee of grantees) {
      const path = grantee === PUBLIC_OID ? [] : uses.get(grantee)
      if (path === undefined) continue
      const granted = rel.acl.get(grantee)
      const privileges = this.privileges.filter((p) => granted?.has(p) === true)
      const columns = this.privileges.flatMap((privilege) => {
        const names = [...rel.columns]
          .filter(([, acl]) => acl.get(grantee)?.has(privilege) === true)
          .map(([name]) => name)
        return names.length === 0 ? [] : [{ privilege, names }]
      })
      if (privileges.length === 0 && columns.length === 0) continue
      for (const p of privileges) whole.add(p)
      for (const c of columns) {
        const set = byColumn.get(c.privilege) ?? new Set()
        for (const n of c.names) set.add(n)
        byColumn.set(c.privilege, set)
      }
      ways.push({
        kind: grantee === PUBLIC_OID ? 'public' : grantee === rel.owner ? 'owner' : 'grant',
        through: this.#names(path),
        privileges,
        columns,
      })
    }
    for (const [name, granted] of Object.entries(PREDEFINED)) {
      const path = this.#predefinedPath(role, name)
      if (path === undefined) continue
      const privileges = granted.filter((p) => this.privileges.includes(p))
      for (const p of privileges) whole.add(p)
      ways.push({
        kind: 'predefined_role',
        through: this.#names(path),
        privileges: [...privileges],
        columns: [],
      })
    }
    if (ways.length === 0 && !owner) return null
    const columnPrivileges = [...byColumn]
      .filter(([privilege]) => !whole.has(privilege))
      .map(([privilege, names]) => ({ privilege, names: [...names] }))
    const privileges = this.privileges.filter((p) => whole.has(p))
    return {
      schemaUsage: this.schemaUsage(role, rel.schemaOid),
      owner,
      privileges,
      columnPrivileges,
      ways,
      rows: this.#rows(role, rel, [...privileges, ...columnPrivileges.map((c) => c.privilege)]),
    }
  }

  /** What row level security does to `role` as itself (PostgreSQL's `check_enable_rls`). */
  #rows(role: RoleFact, rel: RelationFact, held: readonly RelationPrivilege[]): DbAccessRows {
    if (rel.kind !== 'table' && rel.kind !== 'partitioned_table') return NO_ROWS_RULE
    if (!rel.rowSecurity) return { ...NO_ROWS_RULE, state: 'off' }
    const uses = this.uses(role.oid)
    const because = role.superuser
      ? 'superuser'
      : role.bypassRls
        ? 'bypass_rls'
        : uses.has(rel.owner) && !rel.forced
          ? 'owner'
          : null
    if (because !== null) return { ...NO_ROWS_RULE, state: 'bypassed', because }
    const mine = rel.policies.filter((p) => p.roles.some((r) => r === PUBLIC_OID || uses.has(r)))
    return {
      state: 'policies',
      because: null,
      commands: COMMANDS.filter((c) => held.includes(c)).map((command) => {
        const policies = mine.filter(
          (p) => p.command === 'all' || p.command === command.toLowerCase(),
        )
        return {
          command,
          policies: policies.map((p) => p.name),
          noRows: !policies.some((p) => p.permissive),
        }
      }),
      notHeldBack: NEVER_HELD_BACK.filter((p) => held.includes(p)),
    }
  }

  /** What the policies of `rel` do to `role` for every command, whatever it holds. */
  rows(role: RoleFact, rel: RelationFact): DbAccessRows {
    return this.#rows(role, rel, this.privileges)
  }

  /** What `role` reaches as itself, and what more by taking on one of `others`. */
  reaches(role: RoleFact, rel: RelationFact, others = this.switches(role)): Reaches {
    const asItself = this.reach(role, rel)
    return {
      asItself,
      bySwitching: others.flatMap((other) => {
        const reach = this.reach(other, rel)
        return reach === null || (asItself !== null && covers(asItself, reach))
          ? []
          : [{ role: other, reach }]
      }),
    }
  }

  /** Whether `role`, as itself, holds something on every relation, named in its list or not. */
  holdsEverywhere(role: RoleFact): boolean {
    return (
      role.superuser ||
      Object.keys(PREDEFINED).some((name) => this.#predefinedPath(role, name) !== undefined)
    )
  }

  /** Whether `role`, as itself, holds SELECT on `rel` or on a column of it. */
  selects(role: RoleFact, rel: RelationFact): boolean {
    let known = this.#selects.get(rel)
    if (known === undefined) {
      known = new Map()
      this.#selects.set(rel, known)
    }
    let selects = known.get(role.oid)
    if (selects === undefined) {
      const reach = this.reach(role, rel)
      selects = reach !== null && holdsOne(reach, READS)
      known.set(role.oid, selects)
    }
    return selects
  }

  /** EXECUTE is all it takes: without USAGE on the schema a view or a default can still run it. */
  mayExecute(role: RoleFact, fn: FunctionFact): boolean {
    return this.holds(role, fn.acl, 'EXECUTE')
  }

  /** What reaches past the ordinary checks for `role` as itself, the furthest first. */
  standoutsAsItself(role: RoleFact): readonly Omit<DbAccessStandout, 'bySwitchingTo'>[] {
    let list = this.#standouts.get(role.oid)
    if (list === undefined) {
      list = this.#standoutsOf(role)
      this.#standouts.set(role.oid, list)
    }
    return list
  }

  #standoutsOf(role: RoleFact): Omit<DbAccessStandout, 'bySwitchingTo'>[] {
    const list: Omit<DbAccessStandout, 'bySwitchingTo'>[] = []
    const own = (kind: StandoutKind) => list.push({ kind, through: [], tables: null })
    if (role.superuser) {
      own('superuser')
      return list
    }
    if (role.bypassRls) own('bypass_rls')
    if (role.replication) own('replication')
    const viaRoles = STANDOUT_ROLES.flatMap(([name, kind]) => {
      const path = this.#predefinedPath(role, name)
      return path === undefined ? [] : [{ kind, through: this.#names(path), tables: null }]
    })
    list.push(...viaRoles.filter((s) => s.kind.includes('_server_')))
    let tables = 0
    let through: readonly string[] = []
    for (const [oid, path] of this.uses(role.oid)) {
      const owned = this.#ownedWithPolicies.get(oid) ?? 0
      if (owned > 0 && tables === 0) through = path
      tables += owned
    }
    if (tables > 0) {
      list.push({ kind: 'owns_tables_with_policies', through: this.#names(through), tables })
    }
    list.push(...viaRoles.filter((s) => !s.kind.includes('_server_')))
    return list
  }

  standouts(role: RoleFact): DbAccessStandout[] {
    const list: DbAccessStandout[] = this.standoutsAsItself(role).map((s) => ({
      ...s,
      bySwitchingTo: null,
    }))
    for (const other of this.switches(role)) {
      for (const s of this.standoutsAsItself(other)) {
        const known = list.find((x) => x.kind === s.kind)
        if (known === undefined) list.push({ ...s, bySwitchingTo: other.name })
        else if (s.tables !== null && s.tables > (known.tables ?? 0)) {
          list.splice(list.indexOf(known), 1, { ...s, bySwitchingTo: other.name })
        }
      }
    }
    return list.sort((a, b) => rank(a.kind) - rank(b.kind))
  }

  /**
   * Roles that `role`, as itself or after switching, may grant to itself and
   * does not reach yet: PostgreSQL asks for the ADMIN option held by a role
   * whose privileges the grantor uses, and never lets anyone but a superuser
   * hand out a superuser.
   */
  canGrantItself(role: RoleFact): RoleFact[] {
    if (role.superuser) return []
    const have = new Set([role.oid, ...this.switches(role).map((r) => r.oid)])
    const acting = [role, ...this.switches(role)]
    // Reached by switching to a superuser: nothing is left to grant.
    if (acting.some((r) => r.superuser)) return []
    const using = new Set(acting.flatMap((r) => [...this.uses(r.oid).keys()]))
    const found = new Map<string, RoleFact>()
    for (const m of this.facts.memberships) {
      const granted = this.facts.roles.get(m.role)
      if (!m.admin || !using.has(m.member) || granted === undefined || have.has(m.role)) continue
      if (!granted.superuser) found.set(m.role, granted)
    }
    return [...found.values()]
  }

  /**
   * Roles whose password `role`, as itself or after switching, may set: it
   * takes CREATEROLE and the ADMIN option over any chain of memberships,
   * whatever their INHERIT and SET options, and never works on a superuser.
   */
  canSetPasswordOf(role: RoleFact): RoleFact[] {
    const acting = [role, ...this.switches(role)]
    if (acting.some((r) => r.superuser)) return []
    const have = new Set(acting.map((r) => r.oid))
    const reached = new Set(
      acting
        .filter((r) => r.createRole)
        .flatMap((r) => [...this.#closure(this.#member, r.oid).keys()]),
    )
    const found = new Map<string, RoleFact>()
    for (const m of this.facts.memberships) {
      const other = this.facts.roles.get(m.role)
      if (!m.admin || !reached.has(m.member) || other === undefined || have.has(m.role)) continue
      if (!other.superuser && !other.predefined) found.set(m.role, other)
    }
    return [...found.values()]
  }
}

export const rank = (kind: StandoutKind): number => DB_ACCESS_STANDOUTS.indexOf(kind)

const keysOf = (acl: Acl): string[] => [...acl.keys()]

/** A table whose row level security is on (with or without a policy). */
export const hasPolicies = (r: RelationFact): boolean =>
  r.rowSecurity && (r.kind === 'table' || r.kind === 'partitioned_table')

/** Whether one of `wanted` is held on the relation or on a column of it. */
export const holdsOne = (reach: DbAccessReach, wanted: readonly RelationPrivilege[]): boolean =>
  reach.privileges.some((p) => wanted.includes(p)) ||
  reach.columnPrivileges.some((c) => wanted.includes(c.privilege))

/** Whether `more` adds nothing to `base`. In doubt it does: the reader sees both. */
export function covers(base: DbAccessReach, more: DbAccessReach): boolean {
  if (more.schemaUsage && !base.schemaUsage) return false
  if (more.owner && !base.owner) return false
  if (more.privileges.some((p) => !base.privileges.includes(p))) return false
  for (const c of more.columnPrivileges) {
    if (base.privileges.includes(c.privilege)) continue
    const held = base.columnPrivileges.find((b) => b.privilege === c.privilege)?.names ?? []
    if (c.names.some((n) => !held.includes(n))) return false
  }
  if (base.rows.state !== 'policies') return true
  if (more.rows.state !== 'policies') return false
  return more.rows.commands.every((c) => {
    const held = base.rows.commands.find((b) => b.command === c.command)
    return (
      held !== undefined &&
      held.policies.length === c.policies.length &&
      held.policies.every((p) => c.policies.includes(p))
    )
  })
}
