import {
  DB_ACCESS_STANDOUTS,
  type DbAccessReach,
  type DbAccessRows,
  type DbAccessStandout,
  type DbAccessWay,
  RELATION_PRIVILEGES,
  type RelationPrivilege,
} from '@exponetdb/contracts'
import { DiagnosticsError } from '../errors.ts'
import {
  type AccessFacts,
  type Acl,
  type FunctionFact,
  PUBLIC_OID,
  type RelationFact,
  type RoleFact,
} from './facts.ts'
import { Work } from './work.ts'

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

/** What a role holds on a relation, before the ways that lead to it are named. */
export type Held = Omit<DbAccessReach, 'ways'>

type Edges = readonly (readonly number[])[]
const UNREACHED = -2
const START = -1

/** The roles reached over memberships, nearest first; numbers, because a server can have thousands. */
class Reached {
  readonly #roles: readonly RoleFact[]
  readonly #at: ReadonlyMap<string, number>
  readonly #order: Int32Array
  /** For each role the one it was reached from. */
  readonly #via: Int32Array

  constructor(
    roles: readonly RoleFact[],
    at: ReadonlyMap<string, number>,
    edges: Edges,
    from: Iterable<RoleFact>,
  ) {
    this.#roles = roles
    this.#at = at
    const via = new Int32Array(roles.length).fill(UNREACHED)
    const order: number[] = []
    const add = (i: number | undefined, by: number) => {
      if (i === undefined || via[i] !== UNREACHED) return
      via[i] = by
      order.push(i)
    }
    for (const role of from) add(at.get(role.oid), START)
    // Visits entries added while it runs: breadth first, shortest path first.
    for (const i of order) for (const next of edges[i] ?? []) add(next, i)
    this.#via = via
    this.#order = Int32Array.from(order)
  }

  has(oid: string): boolean {
    const i = this.#at.get(oid)
    return i !== undefined && this.#via[i] !== UNREACHED
  }

  *roles(): Generator<RoleFact> {
    for (const i of this.#order) {
      const role = this.#roles[i]
      if (role !== undefined) yield role
    }
  }

  /** The memberships that lead to a role that was reached, in order; empty: the start. */
  path(oid: string): string[] {
    const names: string[] = []
    let i = this.#at.get(oid) ?? START
    for (let by = this.#via[i]; by !== undefined && by !== START; by = this.#via[i]) {
      names.push(this.#roles[i]?.name ?? '')
      i = by
    }
    return names.reverse()
  }
}

/** Names one answer may spell out (ways, columns, policies): what bounds its size in memory. */
const NAMES_PER_ANSWER = 1_000_000

export class AccessResolver {
  readonly facts: AccessFacts
  readonly privileges: readonly RelationPrivilege[]
  readonly #work: Work
  readonly #roles: readonly RoleFact[]
  readonly #at: ReadonlyMap<string, number>
  readonly #inherit: Edges
  readonly #set: Edges
  /** Every membership, whatever its options: what the ADMIN option is looked for along. */
  readonly #member: Edges
  readonly #named: ReadonlyMap<string, string>
  readonly #uses = new Map<string, Reached>()
  readonly #everything = new Map<string, Reached>()
  readonly #switches = new Map<string, readonly RoleFact[]>()
  readonly #ownedWithPolicies = new Map<string, number>()
  readonly #standouts = new Map<string, readonly Omit<DbAccessStandout, 'bySwitchingTo'>[]>()
  #spelled = 0

  constructor(facts: AccessFacts, work = new Work()) {
    this.facts = facts
    this.#work = work
    this.privileges = RELATION_PRIVILEGES.filter((p) => p !== 'MAINTAIN' || facts.major >= 17)
    this.#roles = [...facts.roles.values()]
    this.#at = new Map(this.#roles.map((r, i) => [r.oid, i]))
    this.#named = new Map(this.#roles.filter((r) => r.predefined).map((r) => [r.name, r.oid]))
    const edges = (wanted: 'inherit' | 'set' | null): Edges => {
      const lists: number[][] = this.#roles.map(() => [])
      const add = (member: string, role: string) => {
        const to = this.#at.get(role)
        if (to !== undefined) lists[this.#at.get(member) ?? -1]?.push(to)
      }
      for (const m of facts.memberships) if (wanted === null || m[wanted]) add(m.member, m.role)
      // The database's owner is a member of pg_database_owner without a catalog row.
      const implicit = this.#named.get('pg_database_owner')
      if (implicit !== undefined) add(facts.database.owner, implicit)
      return lists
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

  /** Counts what an answer spells out; a catalog made to blow it up is refused. */
  spell(names: number): void {
    this.#spelled += names
    if (this.#spelled > NAMES_PER_ANSWER) throw new DiagnosticsError('CATALOG_TOO_LARGE')
  }

  /** Follows the memberships of every role once, giving way in between; later looks are cheap. */
  async prepare(): Promise<void> {
    for (const role of this.#roles) {
      if (this.#work.due()) await this.#work.pause()
      this.uses(role)
      this.everything(role)
    }
  }

  #reached(edges: Edges, from: Iterable<RoleFact>): Reached {
    return new Reached(this.#roles, this.#at, edges, from)
  }

  /** The roles whose privileges `role` uses as itself, each with the memberships that lead there. */
  uses(role: RoleFact): Reached {
    let uses = this.#uses.get(role.oid)
    if (uses === undefined) {
      uses = this.#reached(this.#inherit, [role])
      this.#uses.set(role.oid, uses)
    }
    return uses
  }

  /** The roles `role` may take on with SET ROLE. Empty for a superuser: it gains nothing by it. */
  switches(role: RoleFact): readonly RoleFact[] {
    let switches = this.#switches.get(role.oid)
    if (switches === undefined) {
      switches = role.superuser ? [] : [...this.#reached(this.#set, [role]).roles()].slice(1)
      this.#switches.set(role.oid, switches)
    }
    return switches
  }

  /** `role` itself, then every role it may take on. */
  acting(role: RoleFact): readonly RoleFact[] {
    return [role, ...this.switches(role)]
  }

  /** The roles whose privileges `role` uses, as itself or after switching. */
  everything(role: RoleFact): Reached {
    let everything = this.#everything.get(role.oid)
    if (everything === undefined) {
      everything = this.#reached(this.#inherit, this.acting(role))
      this.#everything.set(role.oid, everything)
    }
    return everything
  }

  /** Whether `role`, as itself, holds `privilege` of an access list. */
  holds(role: RoleFact, acl: Acl, privilege: string): boolean {
    return role.superuser || granted(acl, privilege, this.uses(role))
  }

  /** The same, switching included. */
  holdsByAnyRole(role: RoleFact, acl: Acl, privilege: string): boolean {
    return (
      granted(acl, privilege, this.everything(role)) || this.acting(role).some((r) => r.superuser)
    )
  }

  /** Whether the predefined role is among `reached` (a superuser holds none of its own). */
  #predefined(reached: Reached, name: string): string | undefined {
    const oid = this.#named.get(name)
    return oid !== undefined && reached.has(oid) ? oid : undefined
  }

  #allData(reached: Reached): boolean {
    return ['pg_read_all_data', 'pg_write_all_data'].some(
      (name) => this.#predefined(reached, name) !== undefined,
    )
  }

  /** What `role`, as itself, holds on every table there is and will be, through a predefined role. */
  onEveryTable(role: RoleFact): readonly RelationPrivilege[] {
    return Object.entries(PREDEFINED).flatMap(([name, held]) =>
      this.#predefined(this.uses(role), name) === undefined ? [] : held,
    )
  }

  schemaUsage(role: RoleFact, schemaOid: string): boolean {
    const schema = this.facts.schemas.get(schemaOid)
    return (
      (schema !== undefined && this.holds(role, schema.acl, 'USAGE')) ||
      this.#allData(this.uses(role))
    )
  }

  /** USAGE counts on its own: a role can combine what two roles it takes on hold. */
  schemaUsageByAnyRole(role: RoleFact, schemaOid: string): boolean {
    const schema = this.facts.schemas.get(schemaOid)
    return (
      (schema !== undefined && this.holdsByAnyRole(role, schema.acl, 'USAGE')) ||
      this.#allData(this.everything(role))
    )
  }

  connects(role: RoleFact): boolean {
    const { database } = this.facts
    return database.allowsConnections && this.holds(role, database.acl, 'CONNECT')
  }

  /** What `role` holds on `rel` as itself; `null`: nothing. */
  held(role: RoleFact, rel: RelationFact): Held | null {
    if (role.superuser) {
      return {
        schemaUsage: true,
        owner: true,
        privileges: [...this.privileges],
        columnPrivileges: [],
        rows: this.#rows(role, rel, this.privileges),
      }
    }
    const uses = this.uses(role)
    const owner = uses.has(rel.owner)
    const whole = new Set<string>()
    for (const [grantee, held] of rel.acl) {
      if (grantee === PUBLIC_OID || uses.has(grantee)) for (const p of held) whole.add(p)
    }
    for (const [name, held] of Object.entries(PREDEFINED)) {
      if (this.#predefined(uses, name) !== undefined) for (const p of held) whole.add(p)
    }
    const byColumn = new Map<string, string[]>()
    for (const [column, acl] of rel.columns) {
      const here = new Set<string>()
      for (const [grantee, held] of acl) {
        if (grantee === PUBLIC_OID || uses.has(grantee)) for (const p of held) here.add(p)
      }
      for (const p of here) {
        const names = byColumn.get(p)
        if (names === undefined) byColumn.set(p, [column])
        else names.push(column)
      }
    }
    const privileges = this.privileges.filter((p) => whole.has(p))
    const columnPrivileges = this.privileges.flatMap((privilege) => {
      const names = byColumn.get(privilege)
      return whole.has(privilege) || names === undefined ? [] : [{ privilege, names }]
    })
    if (!owner && privileges.length === 0 && columnPrivileges.length === 0) return null
    return {
      schemaUsage: this.schemaUsage(role, rel.schemaOid),
      owner,
      privileges,
      columnPrivileges,
      rows: this.#rows(role, rel, [...privileges, ...columnPrivileges.map((c) => c.privilege)]),
    }
  }

  /** What `role` may do with `rel` as itself, with the ways that lead there; `null`: nothing. */
  reach(role: RoleFact, rel: RelationFact): DbAccessReach | null {
    const held = this.held(role, rel)
    if (held === null) return null
    const ways = role.superuser
      ? [
          {
            kind: 'superuser' as const,
            through: [],
            privileges: [...this.privileges],
            columns: [],
          },
        ]
      : this.#ways(role, rel)
    this.spell(
      ways.reduce(
        (n, w) => w.columns.reduce((m, c) => m + c.names.length, n + w.through.length),
        0,
      ) +
        held.columnPrivileges.reduce((n, c) => n + c.names.length, 0) +
        held.rows.commands.reduce((n, c) => n + c.policies.length, 0),
    )
    return { ...held, ways }
  }

  #ways(role: RoleFact, rel: RelationFact): DbAccessWay[] {
    const uses = this.uses(role)
    const columnsOf = new Map<string, Map<string, string[]>>()
    for (const [column, acl] of rel.columns) {
      for (const [grantee, held] of acl) {
        if (grantee !== PUBLIC_OID && !uses.has(grantee)) continue
        const by = columnsOf.get(grantee) ?? new Map<string, string[]>()
        columnsOf.set(grantee, by)
        for (const p of held) {
          const names = by.get(p)
          if (names === undefined) by.set(p, [column])
          else names.push(column)
        }
      }
    }
    const ways: DbAccessWay[] = []
    for (const grantee of new Set([...rel.acl.keys(), ...columnsOf.keys()])) {
      if (grantee !== PUBLIC_OID && !uses.has(grantee)) continue
      const held = rel.acl.get(grantee)
      const privileges = this.privileges.filter((p) => held?.has(p) === true)
      const columns = this.privileges.flatMap((privilege) => {
        const names = columnsOf.get(grantee)?.get(privilege)
        return names === undefined ? [] : [{ privilege, names }]
      })
      if (privileges.length === 0 && columns.length === 0) continue
      ways.push({
        kind: grantee === PUBLIC_OID ? 'public' : grantee === rel.owner ? 'owner' : 'grant',
        through: grantee === PUBLIC_OID ? [] : uses.path(grantee),
        privileges,
        columns,
      })
    }
    for (const [name, held] of Object.entries(PREDEFINED)) {
      const oid = this.#predefined(uses, name)
      if (oid === undefined) continue
      const privileges = held.filter((p) => this.privileges.includes(p))
      ways.push({ kind: 'predefined_role', through: uses.path(oid), privileges, columns: [] })
    }
    return ways
  }

  /** Why row security does not hold `role` as itself (PostgreSQL's `check_enable_rls`). */
  #past(role: RoleFact, rel: RelationFact): DbAccessRows['because'] {
    if (role.superuser) return 'superuser'
    if (role.bypassRls) return 'bypass_rls'
    return !rel.forced && this.uses(role).has(rel.owner) ? 'owner' : null
  }

  /** What row level security does to `role` as itself, whatever it holds. */
  rowsState(role: RoleFact, rel: RelationFact): DbAccessRows['state'] {
    if (rel.kind !== 'table' && rel.kind !== 'partitioned_table') return 'not_applicable'
    if (!rel.rowSecurity) return 'off'
    return this.#past(role, rel) === null ? 'policies' : 'bypassed'
  }

  #rows(role: RoleFact, rel: RelationFact, held: readonly RelationPrivilege[]): DbAccessRows {
    const state = this.rowsState(role, rel)
    if (state === 'bypassed') return { ...NO_ROWS_RULE, state, because: this.#past(role, rel) }
    if (state !== 'policies') return { ...NO_ROWS_RULE, state }
    const uses = this.uses(role)
    const mine = rel.policies.filter((p) => p.roles.some((r) => r === PUBLIC_OID || uses.has(r)))
    return {
      state,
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

  /** Whether `role`, as itself, holds something on every relation, named in its list or not. */
  holdsEverywhere(role: RoleFact): boolean {
    return (
      role.superuser ||
      Object.keys(PREDEFINED).some((name) => this.#predefined(this.uses(role), name) !== undefined)
    )
  }

  /** Whether `role`, as itself, holds SELECT on `rel` or on a column of it. */
  selects(role: RoleFact, rel: RelationFact): boolean {
    return (
      this.holds(role, rel.acl, 'SELECT') ||
      this.#predefined(this.uses(role), 'pg_read_all_data') !== undefined ||
      [...rel.columns.values()].some((acl) => this.holds(role, acl, 'SELECT'))
    )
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
    const uses = this.uses(role)
    for (const [name, kind] of STANDOUT_ROLES) {
      const oid = this.#predefined(uses, name)
      if (oid !== undefined) list.push({ kind, through: uses.path(oid), tables: null })
    }
    let tables = 0
    let nearest: string | undefined
    for (const { oid } of uses.roles()) {
      const owned = this.#ownedWithPolicies.get(oid) ?? 0
      if (owned > 0) nearest ??= oid
      tables += owned
    }
    if (nearest !== undefined) {
      list.push({ kind: 'owns_tables_with_policies', through: uses.path(nearest), tables })
    }
    return list.sort((a, b) => rank(a.kind) - rank(b.kind))
  }

  /** Whether `role` stands out, as itself or after switching. */
  standsOut(role: RoleFact): boolean {
    return this.acting(role).some((r) => this.standoutsAsItself(r).length > 0)
  }

  standouts(role: RoleFact): DbAccessStandout[] {
    const furthest = new Map<StandoutKind, DbAccessStandout>()
    for (const as of this.acting(role)) {
      for (const s of this.standoutsAsItself(as)) {
        const known = furthest.get(s.kind)
        if (known === undefined || (s.tables ?? 0) > (known.tables ?? 0)) {
          furthest.set(s.kind, { ...s, bySwitchingTo: as === role ? null : as.name })
        }
      }
    }
    const list = [...furthest.values()].sort((a, b) => rank(a.kind) - rank(b.kind))
    this.spell(list.reduce((n, s) => n + s.through.length, 0))
    return list
  }

  /**
   * Roles that `role`, as itself or after switching, may grant to itself and
   * does not reach yet: PostgreSQL asks for the ADMIN option held by a role
   * whose privileges the grantor uses, and never lets anyone but a superuser
   * hand out a superuser.
   */
  canGrantItself(role: RoleFact): RoleFact[] {
    return this.#notYet(role, this.canGrant(role))
  }

  /** The same with the roles it takes on already: it may hand out those to others too. */
  canGrant(role: RoleFact): RoleFact[] {
    return this.#administered(this.everything(role))
  }

  /**
   * Roles whose password `role`, as itself or after switching, may set: it
   * takes CREATEROLE and the ADMIN option over any chain of memberships,
   * whatever their INHERIT and SET options, and never works on a superuser.
   */
  canSetPasswordOf(role: RoleFact): RoleFact[] {
    return this.#notYet(role, this.setsPasswordOf(role))
  }

  /** The same with the roles it takes on already. */
  setsPasswordOf(role: RoleFact): RoleFact[] {
    return this.#administered(this.#reached(this.#member, this.#creators(role))).filter(
      (r) => !r.predefined,
    )
  }

  #creators(role: RoleFact): RoleFact[] {
    return this.acting(role).filter((r) => r.createRole)
  }

  /** Whether `role`, as itself or after switching, may create roles. */
  createsRoles(role: RoleFact): boolean {
    return this.isSuperuser(role) || this.#creators(role).length > 0
  }

  /** Whether `role` is a superuser, by itself or by switching. */
  isSuperuser(role: RoleFact): boolean {
    return this.acting(role).some((r) => r.superuser)
  }

  /** Those of `roles` that `role` cannot take on; for a superuser nothing is left to gain. */
  #notYet(role: RoleFact, roles: readonly RoleFact[]): RoleFact[] {
    if (this.isSuperuser(role)) return []
    const have = new Set(this.acting(role).map((r) => r.oid))
    return roles.filter((r) => !have.has(r.oid))
  }

  /** The roles over which one of `holders` has the ADMIN option. */
  #administered(holders: Reached): RoleFact[] {
    const found = new Set<RoleFact>()
    for (const m of this.facts.memberships) {
      if (!m.admin || !holders.has(m.member)) continue
      const other = this.facts.roles.get(m.role)
      if (other !== undefined && !other.superuser) found.add(other)
    }
    return [...found]
  }
}

function granted(acl: Acl, privilege: string, to: Reached): boolean {
  if (acl.get(PUBLIC_OID)?.has(privilege) === true) return true
  for (const [grantee, privileges] of acl) {
    if (privileges.has(privilege) && to.has(grantee)) return true
  }
  return false
}

export const rank = (kind: StandoutKind): number => DB_ACCESS_STANDOUTS.indexOf(kind)

/** A table whose row level security is on (with or without a policy). */
export const hasPolicies = (r: RelationFact): boolean => r.rowSecurity && isTable(r)

/** The kinds that can have row level security. */
export const isTable = (r: RelationFact): boolean =>
  r.kind === 'table' || r.kind === 'partitioned_table'

/** Whether one of `wanted` is held on the relation or on a column of it. */
export const holdsOne = (reach: Held, wanted: readonly RelationPrivilege[]): boolean =>
  reach.privileges.some((p) => wanted.includes(p)) ||
  reach.columnPrivileges.some((c) => wanted.includes(c.privilege))

/** Whether `more` adds nothing to `base`. In doubt it does: the reader sees both. */
export function covers(base: Held, more: Held): boolean {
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
    if (held === undefined || held.policies.length !== c.policies.length) return false
    // A table can have thousands of policies.
    const names = new Set(c.policies)
    return held.policies.every((p) => names.has(p))
  })
}
