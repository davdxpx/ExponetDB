import { createHash, type Hash } from 'node:crypto'
import {
  type DatabaseAccessComparison,
  DB_ACCESS_COMPARISON_LIMITS,
  type DbAccessHeld,
  type RelationPrivilege,
} from '@exponetdb/contracts'
import { brand } from '@exponetdb/registry'
import { DiagnosticsError } from '../errors.ts'
import { clip } from '../findings.ts'
import {
  type AccessFacts,
  type FunctionFact,
  PUBLIC_OID,
  type RelationFact,
  type RoleFact,
  type SchemaFact,
} from './facts.ts'
import { covers, type Held, hasPolicies, isTable } from './resolve.ts'
import { Bounded, jsonLength, sized } from './size.ts'
import {
  type AccessRead,
  type AnswerFor,
  byName,
  byPlace,
  type Calculation,
  calculation,
  furthest,
  head,
  listed,
  NAMES_SHOWN,
  nameList,
  newTables,
  reachKey,
  SWITCHES_SHOWN,
  sortedRelations,
} from './views.ts'
import { ACCESS_BUDGET_MS, Work } from './work.ts'

/**
 * Who may do what in two databases, side by side (`POST /access-comparisons`).
 * Roles, relations and functions belong together by name; roles that carry
 * their environment in the name are paired by the caller. What a role may do is
 * compared, not the way it got there. Relations that differ in the same way for
 * a role stand in one entry, and so do roles that differ in the same way on the
 * same relations: a grant to PUBLIC that is missing on 200 tables is one entry.
 */
export interface RolePair {
  readonly left: string
  readonly right: string
}

type Answer = DatabaseAccessComparison
type RoleItem = Answer['roles']['items'][number]
type RightsItem = Answer['rights']['items'][number]
type RelationItem = Answer['relations']['items'][number]
type SchemaItem = Answer['schemas']['items'][number]
type FunctionItem = Answer['functions']['items'][number]

export const ONE_SIDE_SHOWN = 200
export const ROLE_ITEMS_SHOWN = 200
export const RIGHTS_SHOWN = 500
export const RELATION_ITEMS_SHOWN = 500
export const FUNCTION_ITEMS_SHOWN = 200
export const SCHEMA_ITEMS_SHOWN = 200
/** Kinds of differences one comparison may hold before the list is cut. */
const RIGHTS_KEPT = 50_000
/** Names that the differences of one role may spell out before they are merged with those of the others. */
const SPELLED_PER_ROLE = 300_000

/** What each of the lists may take of the answer: seven of them, and room for the rest. */
const PART_CHARACTERS = 4_000_000

/** The first of `items` that fit, with how many there are. */
async function fitting<T, R>(
  items: readonly T[],
  most: number,
  work: Work,
  show: (item: T) => R | Promise<R>,
): Promise<{ total: number; items: R[] }> {
  const list = new Bounded<R>(most, PART_CHARACTERS)
  for (const item of items) {
    if (!list.next()) continue
    const its = await show(item)
    list.add(its, await jsonLength(its, work, PART_CHARACTERS))
  }
  return list.list()
}

type Two<T> = readonly [left: T, right: T]

/** One database of the two, with the names its roles have in the comparison. */
interface Side {
  readonly target: AnswerFor
  readonly read: AccessRead
  readonly facts: AccessFacts
  readonly c: Calculation
  /** Role oid to the name both sides share; a role without a counterpart has one of its own. */
  readonly shared: ReadonlyMap<string, string>
  /** The listed roles by the name both sides share, and by their own. */
  readonly byShared: ReadonlyMap<string, RoleFact>
  readonly creators: ReadonlyMap<string, RoleFact>
  /** The schemas it does not cover. */
  readonly excluded: ReadonlySet<string>
}

const unique = (facts: AccessFacts) => new Map(listed(facts).map((r) => [r.name, r]))

/** Which roles belong together, and the name they share. */
function matched(facts: Two<AccessFacts>, pairs: readonly RolePair[]) {
  const roles = [unique(facts[0]), unique(facts[1])] as const
  const errors: { path: string; code: string; message: string }[] = []
  const taken = [new Map<string, string>(), new Map<string, string>()] as const
  for (const [i, pair] of pairs.entries()) {
    for (const [at, name] of [
      [0, pair.left],
      [1, pair.right],
    ] as const) {
      const path = `/rolePairs/${i}/${at === 0 ? 'left' : 'right'}`
      if (!roles[at].has(name)) {
        errors.push({ path, code: 'unknown', message: 'No role of this name is compared there.' })
      } else if (taken[at].has(name)) {
        errors.push({ path, code: 'duplicate', message: 'The role stands in another pair.' })
      }
    }
    taken[0].set(pair.left, pair.right)
    taken[1].set(pair.right, pair.left)
  }
  if (errors.length > 0) throw new DiagnosticsError('VALIDATION_FAILED', { errors })

  const both: Two<RoleFact>[] = []
  const alone: [RoleFact[], RoleFact[]] = [[], []]
  const shared = [new Map<string, string>(), new Map<string, string>()] as const
  // No role can be called like this: a name holds no NUL.
  const own = (at: number, name: string) => `${at}\0${name}`
  for (const role of roles[0].values()) {
    const name = taken[0].get(role.name) ?? role.name
    const other = taken[0].has(role.name) || !taken[1].has(name) ? roles[1].get(name) : undefined
    if (other === undefined) {
      alone[0].push(role)
      shared[0].set(role.oid, own(0, role.name))
    } else {
      both.push([role, other])
      shared[0].set(role.oid, name)
      shared[1].set(other.oid, name)
    }
  }
  for (const role of roles[1].values()) {
    if (shared[1].has(role.oid)) continue
    alone[1].push(role)
    shared[1].set(role.oid, own(1, role.name))
  }
  // The same in every database, so they share their own name.
  for (const at of [0, 1] as const) {
    for (const r of facts[at].roles.values()) if (r.predefined) shared[at].set(r.oid, r.name)
  }
  // What was not read of the other side can hold the counterpart.
  if (!facts[1].complete) alone[0].length = 0
  if (!facts[0].complete) alone[1].length = 0
  return { both, alone, shared }
}

const placeOf = (r: { readonly schema: string; readonly name: string }) => ({
  schema: r.schema,
  name: r.name,
})
const placeKey = (r: { readonly schema: string; readonly name: string }) =>
  JSON.stringify([r.schema, r.name])

/**
 * Pairs what has the same key; the rest is on one side, unless nobody knows: the
 * other does not cover its schema, or was not read to the end.
 */
async function sidesOf<T extends { readonly schema: string }>(
  lists: Two<readonly T[]>,
  key: (item: T) => string,
  facts: Two<AccessFacts>,
  work: Work,
) {
  const both: Two<T>[] = []
  const alone: [T[], T[]] = [[], []]
  /** How many of each side nobody can say anything about. */
  const unknown: [number, number] = [0, 0]
  const excluded = [new Set(facts[0].excludedSchemas), new Set(facts[1].excludedSchemas)] as const
  const only = (at: 0 | 1, item: T) => {
    const other = at === 0 ? 1 : 0
    if (facts[other].complete && !excluded[other].has(item.schema)) alone[at].push(item)
    else unknown[at]++
  }
  const rights = new Map<string, T>()
  for (const r of lists[1]) {
    if (work.due()) await work.pause()
    rights.set(key(r), r)
  }
  for (const l of lists[0]) {
    if (work.due()) await work.pause()
    const its = key(l)
    const r = rights.get(its)
    if (r === undefined) only(0, l)
    else both.push([l, r])
    rights.delete(its)
  }
  for (const r of rights.values()) only(1, r)
  return { both, alone, unknown }
}

/** What a role holds, reduced to what both versions of PostgreSQL know; `null`: nothing. */
function heldByBoth(held: Held | null, known: readonly RelationPrivilege[]): Held | null {
  if (held === null) return null
  const privileges = held.privileges.filter((p) => known.includes(p))
  const columnPrivileges = held.columnPrivileges
    .filter((c) => known.includes(c.privilege))
    .map((c) => ({ privilege: c.privilege, names: [...c.names].sort() }))
  if (!held.owner && privileges.length === 0 && columnPrivileges.length === 0) return null
  return { ...held, privileges, columnPrivileges }
}

const shown = (held: Held): DbAccessHeld => ({
  schemaUsage: held.schemaUsage,
  owner: held.owner,
  privileges: held.privileges,
  columnPrivileges: held.columnPrivileges,
  rows: {
    state: held.rows.state,
    noRows: held.rows.commands.filter((c) => c.noRows).map((c) => c.command),
  },
})

const policyNames = (held: Held) =>
  held.rows.commands.map((c) => [c.command, [...c.policies].sort()])

interface Rights {
  /** A digest: equal for two sides that allow the same, the names of policies apart. */
  readonly key: string
  readonly policies: string
  /** What the answer says; spelled out only for a difference. */
  side(): RightsItem['left']
}

const spelled = (held: DbAccessHeld): number =>
  held.columnPrivileges.reduce((n, c) => n + c.names.length, 1)

/** What `role` may do with `rel`; `null`: nothing at all. */
async function rightsOf(
  { c, shared }: Side,
  role: RoleFact,
  rel: RelationFact,
  known: readonly RelationPrivilege[],
): Promise<Rights | null> {
  const { access, work } = c
  const itself = heldByBoth(access.held(role, rel), known)
  const switched: { name: string; role: string; held: Held }[] = []
  for (const other of access.switches(role)) {
    if (work.due()) await work.pause()
    const more = heldByBoth(access.held(other, rel), known)
    if (more === null || (itself !== null && covers(itself, more))) continue
    switched.push({ name: shared.get(other.oid) ?? other.name, role: other.name, held: more })
  }
  if (itself === null && switched.length === 0) return null
  switched.sort(byName)
  const usableByName = access.schemaUsageByAnyRole(role, rel.schemaOid)
  // Digests: spelled out, the keys of a catalog made for it fill the memory.
  const key = createHash('sha256').update(String(usableByName))
  const policies = createHash('sha256')
  for (const s of [...(itself === null ? [] : [{ name: null, held: itself }]), ...switched]) {
    if (work.due()) await work.pause()
    key.update(JSON.stringify([s.name, shown(s.held)]))
    policies.update(JSON.stringify([s.name, policyNames(s.held)]))
  }
  return {
    key: key.digest('hex'),
    policies: policies.digest('hex'),
    side: () => ({
      usableByName,
      asItself: itself === null ? null : shown(itself),
      bySwitching: {
        total: switched.length,
        items: switched
          .slice(0, SWITCHES_SHOWN)
          .map((s) => ({ role: s.role, held: shown(s.held) })),
      },
    }),
  }
}

const NOTHING: Rights = {
  key: '',
  policies: '',
  side: () => ({ usableByName: false, asItself: null, bySwitching: { total: 0, items: [] } }),
}

/** Relations of both sides that no privilege of any role can tell apart. */
interface Alike {
  readonly rels: Two<RelationFact>
  readonly all: RelationFact[]
}

async function alikeOf(both: readonly Two<RelationFact>[], work: Work): Promise<Alike[]> {
  const kinds = new Map<string, Alike>()
  const ids = new Map<string, number>()
  const idOf = (rel: RelationFact) => {
    const key = reachKey(rel)
    const id = ids.get(key) ?? ids.size
    ids.set(key, id)
    return id
  }
  for (const rels of both) {
    if (work.due()) await work.pause()
    const key = `${idOf(rels[0])}:${idOf(rels[1])}`
    const kind = kinds.get(key)
    if (kind === undefined) kinds.set(key, { rels, all: [rels[0]] })
    else kind.all.push(rels[0])
  }
  return [...kinds.values()]
}

/** Adds what differs for one role to `found`, whose keys say what differs and where. */
async function rightsDiffer(
  sides: Two<Side>,
  roles: Two<RoleFact>,
  alike: readonly Alike[],
  found: Map<string, RightsItem>,
): Promise<void> {
  const { work } = sides[0].c
  const known = sides[0].c.access.privileges.filter((p) => sides[1].c.access.privileges.includes(p))
  const reached = [await sides[0].c.everything(roles[0]), await sides[1].c.everything(roles[1])]
  const groups = new Map<string, { item: RightsItem; names: number; where: Hash }>()
  let names = 0
  for (const [index, { rels, all }] of alike.entries()) {
    if (work.due()) await work.pause()
    const at = [0, 1].map((i) => {
      const side = sides[i]
      const bits = reached[i]
      const rel = rels[i]
      return side !== undefined && bits !== undefined && rel !== undefined
        ? side.c.isReached(bits, rel)
        : false
    })
    if (!at[0] && !at[1]) continue
    const left = (await rightsOf(sides[0], roles[0], rels[0], known)) ?? NOTHING
    const right = (await rightsOf(sides[1], roles[1], rels[1], known)) ?? NOTHING
    const onlyPolicies = left.key === right.key
    if (onlyPolicies && left.policies === right.policies) continue
    const key = `${left.key}:${right.key}`
    let group = groups.get(key)
    if (group === undefined) {
      const item = {
        roles: { total: 0, items: [] },
        left: left.side(),
        right: right.side(),
        onlyPolicies,
        relations: { total: 0, items: [] },
      }
      const helds = [item.left, item.right].flatMap((side) => [
        side.asItself,
        ...side.bySwitching.items.map((s) => s.held),
      ])
      group = {
        item,
        names: helds.reduce((n, h) => n + (h === null ? 0 : spelled(h)), 0),
        where: createHash('sha256'),
      }
      names += group.names
      Work.within(names, SPELLED_PER_ROLE)
      groups.set(key, group)
    }
    group.where.update(`${index},`)
    const { relations } = group.item
    relations.total += all.length
    relations.items.push(...all.slice(0, NAMES_SHOWN - relations.items.length).map(placeOf))
  }
  const pair = { left: roles[0].name, right: roles[1].name }
  const ordered = [...groups].sort(
    ([, a], [, b]) => b.item.relations.total - a.item.relations.total,
  )
  for (const [key, { item, names: its, where }] of ordered) {
    const id = createHash('sha256').update(key).update(where.digest()).digest('hex')
    let entry = found.get(id)
    if (entry === undefined) {
      entry = item
      found.set(id, entry)
      Work.within(found.size, RIGHTS_KEPT)
      item.relations.items.sort(byPlace)
      sides[0].c.access.spell(its)
    }
    entry.roles.total++
    if (entry.roles.items.length < NAMES_SHOWN) entry.roles.items.push(pair)
  }
}

/** The roles in one of two lists only, by the name both sides share; `except` is said elsewhere. */
const onlyIn = (
  sides: Two<Side>,
  lists: Two<readonly RoleFact[]>,
  except: Two<ReadonlySet<RoleFact>> = [new Set(), new Set()],
) => {
  const nameIn = (at: 0 | 1, r: RoleFact) => sides[at].shared.get(r.oid) ?? r.name
  const only = (at: 0 | 1, other: 0 | 1) => {
    const there = new Set(lists[other].map((r) => nameIn(other, r)))
    return lists[at].filter((r) => !except[at].has(r) && !there.has(nameIn(at, r)))
  }
  return [only(0, 1), only(1, 0)] as const
}

const named = ([left, right]: Two<readonly RoleFact[]>) => ({
  onlyLeft: nameList([...left].sort(byName)),
  onlyRight: nameList([...right].sort(byName)),
})

type DefaultItem = RoleItem['newTables']['onlyLeft']['items'][number]

/**
 * What default privileges give the role on tables a role of both sides creates:
 * compared is what it ends up with in each schema, not which entry gives it.
 * Whoever uses the rights of the creating role owns those tables, which the
 * memberships say. A schema of one side only is listed as such.
 */
async function defaultsDiffer(
  sides: Two<Side>,
  roles: Two<RoleFact>,
): Promise<RoleItem['newTables']> {
  const { work } = sides[0].c
  const anyway = [
    sides[0].c.access.onEveryTable(roles[0]),
    sides[1].c.access.onEveryTable(roles[1]),
  ] as const
  const known = sides[0].c.access.privileges.filter((p) => sides[1].c.access.privileges.includes(p))
  const only: [DefaultItem[], DefaultItem[]] = [[], []]
  const at = async (i: 0 | 1) => {
    const { c, shared, creators, facts } = sides[i]
    const entries = new Map<string, Map<string | null, readonly RelationPrivilege[]>>()
    for (const d of await newTables(c, roles[i])) {
      const creator = shared.get(creators.get(d.createdBy)?.oid ?? '') ?? d.createdBy
      const of = entries.get(creator) ?? new Map<string | null, readonly RelationPrivilege[]>()
      entries.set(creator, of.set(d.schema, d.privileges))
    }
    return { entries, schemas: new Set([...facts.schemas.values()].map((s) => s.name)) }
  }
  const given = [await at(0), await at(1)] as const
  for (const creator of new Set([...given[0].entries.keys(), ...given[1].entries.keys()])) {
    if (work.due()) await work.pause()
    const by = [sides[0].byShared.get(creator), sides[1].byShared.get(creator)] as const
    if (by[0] === undefined || by[1] === undefined) continue
    if (sides[0].c.access.uses(roles[0]).has(by[0].oid)) continue
    if (sides[1].c.access.uses(roles[1]).has(by[1].oid)) continue
    const entries = [given[0].entries.get(creator), given[1].entries.get(creator)] as const
    const gets = (i: 0 | 1, schema: string | null) =>
      (entries[i]?.get(schema) ?? entries[i]?.get(null) ?? []).filter((p) => known.includes(p))
    const more = (i: 0 | 1, schema: string | null) => {
      const other = i === 0 ? 1 : 0
      const there = [...gets(other, schema), ...anyway[other]]
      return gets(i, schema).filter((p) => !there.includes(p))
    }
    const mentioned = new Set([...(entries[0]?.keys() ?? []), ...(entries[1]?.keys() ?? [])])
    const schemas = [...mentioned].filter(
      (s): s is string => s !== null && given[0].schemas.has(s) && given[1].schemas.has(s),
    )
    for (const [i, createdBy] of [
      [0, by[0].name],
      [1, by[1].name],
    ] as const) {
      const everywhere = more(i, null)
      const other = schemas.filter((s) => more(i, s).join() !== everywhere.join()).sort()
      if (everywhere.length > 0) {
        only[i].push({
          createdBy,
          schema: null,
          except: { total: other.length, names: other.slice(0, NAMES_SHOWN) },
          privileges: everywhere,
        })
      }
      for (const schema of other) {
        const privileges = more(i, schema)
        if (privileges.length === 0) continue
        only[i].push({ createdBy, schema, except: { total: 0, names: [] }, privileges })
      }
    }
  }
  const cut = (items: DefaultItem[]) => ({
    total: items.length,
    items: items.slice(0, NAMES_SHOWN),
  })
  return { onlyLeft: cut(only[0]), onlyRight: cut(only[1]) }
}

async function roleDiffers(
  sides: Two<Side>,
  roles: Two<RoleFact>,
  tables: readonly Two<RelationFact>[],
  pastHere: Two<Set<RoleFact>>,
): Promise<RoleItem | null> {
  const { work } = sides[0].c
  const at = async (i: 0 | 1) => {
    const { access } = sides[i].c
    const role = roles[i]
    return {
      past: await sides[i].c.past(role),
      login: role.login,
      connect: access.connects(role),
      standouts: access.standouts(role),
      createsRoles: access.createsRoles(role),
    }
  }
  const [left, right] = [await at(0), await at(1)]

  const pastPolicies: RoleItem['pastPolicies'] = { total: 0, items: [] }
  for (const [l, r] of tables) {
    if (work.due()) await work.pause()
    const states = [
      sides[0].c.pastState(left.past, l),
      sides[1].c.pastState(right.past, r),
    ] as const
    const past = states.map((s) => s === 'directly' || s === 'elsewhere')
    if (past[0] === past[1]) continue
    pastPolicies.total++
    if (past[0]) pastHere[0].add(roles[0])
    else pastHere[1].add(roles[1])
    if (pastPolicies.items.length === NAMES_SHOWN) continue
    pastPolicies.items.push({ ...placeOf(l), left: states[0], right: states[1] })
  }

  // A superuser can do all of it, which is said where it stands out.
  const superuser = roles[0].superuser || roles[1].superuser
  const of = (list: (side: Side, role: RoleFact) => Iterable<RoleFact>) =>
    superuser
      ? ([[], []] as const)
      : ([[...list(sides[0], roles[0])], [...list(sides[1], roles[1])]] as const)
  const switches = of((s, r) => s.c.access.switches(r))
  const onlySwitches = onlyIn(sides, switches)
  const canSwitchTo = named(onlySwitches)
  const itself = of((s, r) => s.c.access.uses(r).roles())
  const usesRightsOf = named(
    onlyIn(sides, itself, [new Set(onlySwitches[0]), new Set(onlySwitches[1])]),
  )
  // A role between them can be one PostgreSQL defines, which is not compared for itself.
  const usesRightsAfterSwitching = named(
    onlyIn(
      sides,
      of((s, r) => s.c.access.everything(r).roles()),
      [new Set([...switches[0], ...itself[0]]), new Set([...switches[1], ...itself[1]])],
    ),
  )
  const canGrant = named(
    onlyIn(
      sides,
      of((s, r) => s.c.access.canGrant(r)),
    ),
  )
  const canSetPasswordOf = named(
    onlyIn(
      sides,
      of((s, r) => s.c.access.setsPasswordOf(r)),
    ),
  )
  const nothingNew = { total: 0, items: [] }
  const newTables = superuser
    ? { onlyLeft: nothingNew, onlyRight: nothingNew }
    : await defaultsDiffer(sides, roles)

  const standsOut = (s: typeof left) =>
    s.standouts.map((x) => `${x.kind}:${x.bySwitchingTo === null}`).join()
  const some = (d: RoleItem['canSwitchTo']) => d.onlyLeft.total + d.onlyRight.total > 0
  const differs: RoleItem['differs'] = []
  if (pastPolicies.total > 0) differs.push('past_policies')
  if (standsOut(left) !== standsOut(right)) differs.push('standouts')
  if (left.login !== right.login) differs.push('login')
  if (left.connect !== right.connect) differs.push('connect')
  if (left.createsRoles !== right.createsRoles) differs.push('creates_roles')
  if (some(canSwitchTo)) differs.push('can_switch_to')
  if (some(usesRightsOf)) differs.push('uses_rights_of')
  if (some(usesRightsAfterSwitching)) differs.push('uses_rights_after_switching')
  if (some(canGrant)) differs.push('can_grant')
  if (some(canSetPasswordOf)) differs.push('can_set_password_of')
  if (newTables.onlyLeft.total + newTables.onlyRight.total > 0) differs.push('new_tables')
  if (differs.length === 0) return null
  const attributes = ({ login, connect, createsRoles, standouts }: typeof left) => ({
    login,
    connect,
    createsRoles,
    standouts,
  })
  return {
    role: { left: roles[0].name, right: roles[1].name },
    differs,
    left: attributes(left),
    right: attributes(right),
    pastPolicies,
    canSwitchTo,
    usesRightsOf,
    usesRightsAfterSwitching,
    canGrant,
    canSetPasswordOf,
    newTables,
  }
}

function relationDiffers(sides: Two<Side>, rels: Two<RelationFact>): RelationItem | null {
  const nameOf = (i: 0 | 1, oid: string | undefined) =>
    sides[i].facts.roles.get(oid ?? '')?.name ?? oid ?? ''
  const sharedName = (i: 0 | 1, oid: string | undefined) =>
    oid === PUBLIC_OID ? '' : (sides[i].shared.get(oid ?? '') ?? oid ?? '')
  const schemaOwner = (i: 0 | 1) => sides[i].facts.schemas.get(rels[i].schemaOid)?.owner
  const [l, r] = rels

  const policies: RelationItem['policies'] = { onlyLeft: [], onlyRight: [], changed: [] }
  const others = new Map(r.policies.map((p) => [p.name, p]))
  for (const p of l.policies) {
    const other = others.get(p.name)
    others.delete(p.name)
    if (other === undefined) {
      policies.onlyLeft.push(p.name)
      continue
    }
    const roles = (i: 0 | 1, oids: readonly string[]) =>
      JSON.stringify(oids.map((oid) => sharedName(i, oid)).sort())
    const differs: RelationItem['policies']['changed'][number]['differs'] = []
    if (p.command !== other.command) differs.push('command')
    if (p.permissive !== other.permissive) differs.push('permissive')
    if (roles(0, p.roles) !== roles(1, other.roles)) differs.push('roles')
    if (p.textDigest !== null && other.textDigest !== null && p.textDigest !== other.textDigest) {
      differs.push('text')
    }
    if (differs.length > 0) policies.changed.push({ name: p.name, differs })
  }
  policies.onlyRight.push(...others.keys())

  const differs: RelationItem['differs'] = []
  if (l.rowSecurity !== r.rowSecurity) differs.push('row_security')
  if (l.forced !== r.forced) differs.push('forced')
  if (policies.onlyLeft.length + policies.onlyRight.length + policies.changed.length > 0) {
    differs.push('policies')
  }
  if (l.securityInvoker !== r.securityInvoker) differs.push('security_invoker')
  if (sharedName(0, l.owner) !== sharedName(1, r.owner)) differs.push('owner')
  if (sharedName(0, schemaOwner(0)) !== sharedName(1, schemaOwner(1))) differs.push('schema_owner')
  if (l.kind !== r.kind) differs.push('kind')
  // A parent in a schema that the other side leaves out would only look missing there.
  const parents = (i: 0 | 1) => {
    const { facts } = sides[i]
    return (facts.parents.get(rels[i].oid) ?? [])
      .flatMap((oid) => facts.relations.get(oid) ?? [])
      .filter((p) => !sides[i === 0 ? 1 : 0].excluded.has(p.schema))
      .sort(byPlace)
  }
  const inherits = [parents(0), parents(1)] as const
  if (inherits[0].map(placeKey).join() !== inherits[1].map(placeKey).join()) differs.push('parents')
  if (differs.length === 0) return null
  const side = (i: 0 | 1) => ({
    kind: rels[i].kind,
    owner: nameOf(i, rels[i].owner),
    schemaOwner: nameOf(i, schemaOwner(i)),
    rowSecurity: rels[i].rowSecurity,
    forced: rels[i].forced,
    securityInvoker: rels[i].securityInvoker,
    parents: { total: inherits[i].length, items: inherits[i].slice(0, NAMES_SHOWN).map(placeOf) },
  })
  return { ...placeOf(l), differs, left: side(0), right: side(1), policies }
}

/**
 * Schemas, also those that hold no relation yet: whoever may use one reaches
 * what is created there. A role that differs is named once for each schema.
 */
async function schemasDiffer(
  sides: Two<Side>,
  both: readonly Two<SchemaFact>[],
  roles: readonly Two<RoleFact>[],
): Promise<Answer['schemas']> {
  const { work } = sides[0].c
  const found = new Bounded<SchemaItem>(SCHEMA_ITEMS_SHOWN, PART_CHARACTERS)
  /** Most schemas share their list of rights with others. */
  const looked = new Map<string, SchemaItem['usage']>()
  const like = (s: SchemaFact) => [...s.acl].map(([grantee, held]) => [grantee, [...held]])
  for (const [l, r] of both) {
    if (work.due()) await work.pause()
    const key = JSON.stringify([like(l), like(r)])
    let usage = looked.get(key)
    if (usage === undefined) {
      const only: [RoleFact[], RoleFact[]] = [[], []]
      for (const [left, right] of roles) {
        if (work.due()) await work.pause()
        const here = sides[0].c.access.schemaUsageByAnyRole(left, l.oid)
        const there = sides[1].c.access.schemaUsageByAnyRole(right, r.oid)
        if (here && !there) only[0].push(left)
        if (there && !here) only[1].push(right)
      }
      usage = named(only)
      looked.set(key, usage)
    }
    const owner = (i: 0 | 1, s: SchemaFact) => sides[i].shared.get(s.owner) ?? s.owner
    const same = owner(0, l) === owner(1, r)
    const differs: SchemaItem['differs'] = [
      ...(same ? [] : (['owner'] as const)),
      ...(usage.onlyLeft.total + usage.onlyRight.total === 0 ? [] : (['usage'] as const)),
    ]
    if (differs.length === 0) continue
    if (!found.next()) continue
    const nameOf = (i: 0 | 1, s: SchemaFact) => ({
      owner: sides[i].facts.roles.get(s.owner)?.name ?? s.owner,
    })
    const item = { name: l.name, differs, left: nameOf(0, l), right: nameOf(1, r), usage }
    found.add(item, await jsonLength(item, work, PART_CHARACTERS))
  }
  return found.list()
}

interface Callers {
  readonly all: ReturnType<typeof nameList>
  readonly without: ReturnType<typeof nameList>
  /** Equal for two sides where the roles that both have may do the same. */
  readonly key: string
}

async function functionsDiffer(
  sides: Two<Side>,
  roles: readonly Two<RoleFact>[],
): Promise<{ list: Answer['functions']; unknown: Two<number> }> {
  const { work } = sides[0].c
  const { both, alone, unknown } = await sidesOf<FunctionFact>(
    [sides[0].facts.functions, sides[1].facts.functions],
    (f) => JSON.stringify([f.schema, f.name, f.signature]),
    [sides[0].facts, sides[1].facts],
    work,
  )
  /** The roles that both sides have and that need a grant on both. */
  const asked = roles.filter(([l, r]) => !l.superuser && !r.superuser)
  const compared = [
    new Set(asked.map(([l]) => l.oid)),
    new Set(asked.map(([, r]) => r.oid)),
  ] as const
  const everyRole = (f: FunctionFact) => f.acl.get(PUBLIC_OID)?.has('EXECUTE') === true
  const looked = [new Map<string, Callers>(), new Map<string, Callers>()] as const
  /** Who may execute it, and who of them cannot name it; most functions share both. */
  const callersOf = async (i: 0 | 1, f: FunctionFact): Promise<Callers> => {
    const like = JSON.stringify([f.schemaOid, [...f.acl].map(([g, held]) => [g, [...held]])])
    let found = looked[i].get(like)
    if (found === undefined) {
      const { c, shared } = sides[i]
      const all = await c.callers(f)
      const without: RoleFact[] = []
      for (const role of all) {
        if (work.due()) await work.pause()
        if (!c.access.schemaUsageByAnyRole(role, f.schemaOid)) without.push(role)
      }
      const names = (list: readonly RoleFact[]) =>
        list
          .filter((r) => compared[i].has(r.oid))
          .map((r) => shared.get(r.oid))
          .sort()
      found = {
        all: nameList(all),
        without: nameList(without),
        key: createHash('sha256')
          .update(JSON.stringify([names(all), names(without)]))
          .digest('hex'),
      }
      looked[i].set(like, found)
    }
    return found
  }
  const side = async (i: 0 | 1, f: FunctionFact) => {
    const callers = await callersOf(i, f)
    return {
      owner: sides[i].facts.roles.get(f.owner)?.name ?? f.owner,
      trigger: f.trigger,
      everyRole: everyRole(f),
      callers: callers.all,
      withoutUsage: callers.without,
    }
  }
  const found: { fn: FunctionFact; left: FunctionFact | null; right: FunctionFact | null }[] = [
    ...alone[0].map((fn) => ({ fn, left: fn, right: null })),
    ...alone[1].map((fn) => ({ fn, left: null, right: fn })),
  ]
  for (const [left, right] of both) {
    if (work.due()) await work.pause()
    const same =
      sides[0].shared.get(left.owner) === sides[1].shared.get(right.owner) &&
      left.trigger === right.trigger &&
      everyRole(left) === everyRole(right) &&
      (await callersOf(0, left)).key === (await callersOf(1, right)).key
    if (!same) found.push({ fn: left, left, right })
  }
  found.sort((a, b) => byPlace(a.fn, b.fn))
  const list = await fitting(
    found,
    FUNCTION_ITEMS_SHOWN,
    work,
    async ({ fn, left, right }): Promise<FunctionItem> => ({
      ...placeOf(fn),
      arguments: clip(fn.args, 1024),
      left: left === null ? null : await side(0, left),
      right: right === null ? null : await side(1, right),
    }),
  )
  return { list, unknown }
}

/** The roles of one side only, those that stand out first, and how many read past policies. */
async function aloneOf({ c }: Side, roles: readonly RoleFact[]) {
  const all: Answer['rolesOnOneSide']['left']['items'] = []
  for (const role of roles) all.push(await c.role(role))
  all.sort((a, b) => furthest(a) - furthest(b) || byName(a, b))
  return {
    past: all.filter((r) => r.readsPastPolicies + r.readsPastPoliciesElsewhere > 0).length,
    list: await fitting(all, ONE_SIDE_SHOWN, c.work, (r) => r),
  }
}

const weightOf = (item: RoleItem): 0 | 1 | 2 =>
  item.pastPolicies.total > 0 ? 0 : item.differs.includes('standouts') ? 1 : 2

const schemasOf = (facts: AccessFacts) =>
  [...facts.schemas.values()].map((s) => ({ ...s, schema: s.name })).sort(byName)

export async function accessComparisonView(
  targets: Two<AnswerFor>,
  reads: Two<AccessRead>,
  pairs: readonly RolePair[],
  work = new Work(2 * ACCESS_BUDGET_MS),
): Promise<DatabaseAccessComparison> {
  const roles = matched([reads[0].facts, reads[1].facts], pairs)
  const sideOf = async (i: 0 | 1): Promise<Side> => {
    const { facts } = reads[i]
    const c = await calculation(reads[i], work)
    const shared = roles.shared[i]
    const list = [...facts.roles.values()]
    return {
      target: targets[i],
      read: reads[i],
      facts,
      c,
      shared,
      byShared: new Map(list.map((r) => [shared.get(r.oid) ?? r.name, r])),
      creators: new Map(list.map((r) => [r.name, r])),
      excluded: new Set(facts.excludedSchemas),
    }
  }
  const sides = [await sideOf(0), await sideOf(1)] as const
  const relations = await sidesOf(
    [sortedRelations(sides[0].facts), sortedRelations(sides[1].facts)],
    placeKey,
    [sides[0].facts, sides[1].facts],
    work,
  )
  const schemas = await sidesOf<SchemaFact & { readonly schema: string }>(
    [schemasOf(sides[0].facts), schemasOf(sides[1].facts)],
    (s) => s.name,
    [sides[0].facts, sides[1].facts],
    work,
  )
  const tables = relations.both.filter(([l, r]) => hasPolicies(l) && hasPolicies(r))
  const alike = await alikeOf(relations.both, work)

  /** By what weighs most, each in the order of the names: only what can be shown is kept. */
  const roleItems: [RoleItem[], RoleItem[], RoleItem[]] = [[], [], []]
  let differentRoles = 0
  /** The roles that read past the policies of a table on this side and not on the other. */
  const past = [new Set<RoleFact>(), new Set<RoleFact>()] as const
  const differing = new Map<string, RightsItem>()
  for (const two of [...roles.both].sort((a, b) => byName(a[0], b[0]))) {
    const item = await roleDiffers(sides, two, tables, past)
    if (item !== null) {
      differentRoles++
      const list = roleItems[weightOf(item)]
      if (list.length < ROLE_ITEMS_SHOWN) list.push(item)
    }
    if (two[0].superuser && two[1].superuser) continue
    await rightsDiffer(sides, two, alike, differing)
  }
  const rights = [...differing.values()]

  const relationItems: RelationItem[] = []
  for (const rels of relations.both) {
    if (work.due()) await work.pause()
    const item = relationDiffers(sides, rels)
    if (item !== null) relationItems.push(item)
  }
  const unprotected = (item: RelationItem) => item.differs.includes('row_security')
  const weight = (item: RelationItem) =>
    unprotected(item)
      ? 0
      : item.differs.some((d) => ['forced', 'policies', 'security_invoker'].includes(d))
        ? 1
        : 2
  relationItems.sort((a, b) => weight(a) - weight(b))

  const functions = await functionsDiffer(sides, roles.both)
  const differentSchemas = await schemasDiffer(
    sides,
    schemas.both,
    roles.both.filter(([l, r]) => !l.superuser && !r.superuser),
  )
  const heads = [head(targets[0], reads[0]), head(targets[1], reads[1])] as const
  const limits = new Set<string>([
    ...heads[0].limits,
    ...heads[1].limits,
    'matched_by_name',
    'ways_not_compared',
    'text_not_compared',
  ])
  const unread = relations.both.some(([l, r]) => {
    const others = new Map(r.policies.map((p) => [p.name, p]))
    return l.policies.some((p) => {
      const other = others.get(p.name)
      return other !== undefined && (p.textDigest === null || other.textDigest === null)
    })
  })
  if (unread) limits.add('policy_texts_not_read')
  if (sides[0].facts.major !== sides[1].facts.major) limits.add('versions_differ')
  const notCompared = (i: 0 | 1) => relations.unknown[i] + schemas.unknown[i] + functions.unknown[i]
  const compared = (i: 0 | 1) => ({
    targetId: brand('tgt', targets[i].targetId),
    database: heads[i].database,
    pgMajor: sides[i].facts.major,
    complete: sides[i].facts.complete,
    schemasNotCovered: heads[i].schemasNotCovered,
    notCompared: notCompared(i),
    tablesWithRowSecurity: [...sides[i].facts.relations.values()].filter(hasPolicies).length,
    observedAt: heads[i].observedAt,
  })
  const places = (list: readonly RelationFact[]) => ({
    total: list.length,
    items: list.slice(0, ONE_SIDE_SHOWN).map(placeOf),
  })
  const alone = [
    await aloneOf(sides[0], roles.alone[0]),
    await aloneOf(sides[1], roles.alone[1]),
  ] as const
  const weaker = (i: 0 | 1) => {
    const other = i === 0 ? 1 : 0
    return {
      withoutRowSecurity: relations.both.filter(
        (r) => !r[i].rowSecurity && hasPolicies(r[other]) && isTable(r[i]),
      ).length,
      pastPolicies: past[i].size,
      pastPoliciesAlone: alone[i].past,
    }
  }
  const differences =
    roles.alone[0].length +
    roles.alone[1].length +
    schemas.alone[0].length +
    schemas.alone[1].length +
    relations.alone[0].length +
    relations.alone[1].length +
    differentRoles +
    differentSchemas.total +
    rights.length +
    relationItems.length +
    functions.list.total
  const answer: DatabaseAccessComparison = {
    left: compared(0),
    right: compared(1),
    limits: DB_ACCESS_COMPARISON_LIMITS.filter((l) => limits.has(l)),
    same:
      differences === 0 &&
      !unread &&
      notCompared(0) + notCompared(1) === 0 &&
      sides[0].facts.complete &&
      sides[1].facts.complete,
    compared: { roles: roles.both.length, relations: relations.both.length },
    weaker: { left: weaker(0), right: weaker(1) },
    rolesOnOneSide: { left: alone[0].list, right: alone[1].list },
    schemasOnOneSide: { left: nameList(schemas.alone[0]), right: nameList(schemas.alone[1]) },
    relationsOnOneSide: { left: places(relations.alone[0]), right: places(relations.alone[1]) },
    roles: {
      ...(await fitting(roleItems.flat(), ROLE_ITEMS_SHOWN, work, (item) => item)),
      total: differentRoles,
    },
    schemas: differentSchemas,
    rights: await fitting(rights, RIGHTS_SHOWN, work, (item) => item),
    relations: await fitting(relationItems, RELATION_ITEMS_SHOWN, work, (item) => item),
    functions: functions.list,
    source: 'live',
  }
  return sized(answer, work)
}
