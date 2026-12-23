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
} from './facts.ts'
import { covers, type Held, hasPolicies } from './resolve.ts'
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
type FunctionItem = Answer['functions']['items'][number]

export const ONE_SIDE_SHOWN = 200
export const ROLE_ITEMS_SHOWN = 200
export const RIGHTS_SHOWN = 500
export const RELATION_ITEMS_SHOWN = 500
export const FUNCTION_ITEMS_SHOWN = 200
/** Kinds of differences one comparison may hold before the list is cut. */
const RIGHTS_KEPT = 50_000

type Two<T> = readonly [left: T, right: T]

/** One database of the two, with the names its roles have in the comparison. */
interface Side {
  readonly target: AnswerFor
  readonly read: AccessRead
  readonly facts: AccessFacts
  readonly c: Calculation
  /** Role oid to the name both sides share; a role without a counterpart has one of its own. */
  readonly shared: ReadonlyMap<string, string>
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
  return { both, alone, shared }
}

const placeOf = (r: { readonly schema: string; readonly name: string }) => ({
  schema: r.schema,
  name: r.name,
})
const placeKey = (r: { readonly schema: string; readonly name: string }) =>
  JSON.stringify([r.schema, r.name])

/** Pairs what has the same key; the rest is on one side, unless the other does not cover its schema. */
function sidesOf<T extends { readonly schema: string }>(
  lists: Two<readonly T[]>,
  key: (item: T) => string,
  excluded: Two<readonly string[]>,
) {
  const rights = new Map(lists[1].map((r) => [key(r), r]))
  const both: Two<T>[] = []
  const alone: [T[], T[]] = [[], []]
  const covers = [new Set(excluded[0]), new Set(excluded[1])] as const
  for (const l of lists[0]) {
    const r = rights.get(key(l))
    if (r !== undefined) both.push([l, r])
    else if (!covers[1].has(l.schema)) alone[0].push(l)
    rights.delete(key(l))
  }
  for (const r of rights.values()) if (!covers[0].has(r.schema)) alone[1].push(r)
  return { both, alone }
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
    because: held.rows.because,
    noRows: held.rows.commands.filter((c) => c.noRows).map((c) => c.command),
  },
})

const policyNames = (held: Held) =>
  held.rows.commands.map((c) => [c.command, [...c.policies].sort()])

interface Rights {
  readonly side: RightsItem['left']
  /** Equal for two sides that allow the same, the names of policies apart. */
  readonly key: string
  readonly policies: string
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
  const side = {
    usableByName: access.schemaUsageByAnyRole(role, rel.schemaOid),
    asItself: itself === null ? null : shown(itself),
    bySwitching: {
      total: switched.length,
      items: switched.slice(0, SWITCHES_SHOWN).map((s) => ({ role: s.role, held: shown(s.held) })),
    },
  }
  return {
    side,
    key: JSON.stringify([
      side.usableByName,
      side.asItself,
      switched.map((s) => [s.name, shown(s.held)]),
    ]),
    policies: JSON.stringify([
      itself === null ? null : policyNames(itself),
      switched.map((s) => [s.name, policyNames(s.held)]),
    ]),
  }
}

const NOTHING: Rights = {
  side: { usableByName: false, asItself: null, bySwitching: { total: 0, items: [] } },
  key: '',
  policies: '',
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
  const groups = new Map<string, { item: RightsItem; where: Hash }>()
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
    const key = JSON.stringify([left.key, right.key])
    let group = groups.get(key)
    if (group === undefined) {
      const item = {
        roles: { total: 0, items: [] },
        left: left.side,
        right: right.side,
        onlyPolicies,
        relations: { total: 0, items: [] },
      }
      group = { item, where: createHash('sha256') }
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
  for (const [key, { item, where }] of ordered) {
    const id = createHash('sha256').update(key).update(where.digest()).digest('hex')
    let entry = found.get(id)
    if (entry === undefined) {
      entry = item
      found.set(id, entry)
      Work.within(found.size, RIGHTS_KEPT)
      item.relations.items.sort(byPlace)
      const helds = [item.left, item.right].flatMap((side) => [
        side.asItself,
        ...side.bySwitching.items.map((s) => s.held),
      ])
      sides[0].c.access.spell(helds.reduce((n, h) => n + (h === null ? 0 : spelled(h)), 0))
    }
    entry.roles.total++
    if (entry.roles.items.length < NAMES_SHOWN) entry.roles.items.push(pair)
  }
}

const onlyIn = (sides: Two<Side>, lists: Two<readonly RoleFact[]>) => {
  const names = lists.map(
    (list, i) => new Set(list.map((r) => sides[i]?.shared.get(r.oid) ?? r.name)),
  )
  const only = (at: 0 | 1) =>
    nameList(
      lists[at]
        .filter((r) => names[1 - at]?.has(sides[at].shared.get(r.oid) ?? r.name) !== true)
        .sort(byName),
    )
  return { onlyLeft: only(0), onlyRight: only(1) }
}

async function roleDiffers(
  sides: Two<Side>,
  roles: Two<RoleFact>,
  tables: readonly Two<RelationFact>[],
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
      superuser: access.acting(role).some((r) => r.superuser),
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
    if (pastPolicies.items.length === NAMES_SHOWN) continue
    pastPolicies.items.push({ ...placeOf(l), left: states[0], right: states[1] })
  }

  const of = (list: (side: Side, role: RoleFact) => readonly RoleFact[]) =>
    onlyIn(sides, [list(sides[0], roles[0]), list(sides[1], roles[1])])
  const canSwitchTo = of((s, r) => s.c.access.switches(r))
  const canGrantItself = of((s, r) => s.c.access.canGrantItself(r))
  const canSetPasswordOf = of((s, r) => s.c.access.canSetPasswordOf(r))

  const known = sides[0].c.access.privileges.filter((p) => sides[1].c.access.privileges.includes(p))
  const defaults = async (i: 0 | 1) => {
    const list = new Map<string, RoleItem['newTables']['onlyLeft'][number]>()
    // A superuser needs none.
    if (left.superuser || right.superuser) return list
    const { c, shared, facts } = sides[i]
    const oidOf = new Map(listed(facts).map((r) => [r.name, r.oid]))
    for (const d of await newTables(c, roles[i])) {
      const privileges = d.privileges.filter((p) => known.includes(p))
      if (privileges.length === 0) continue
      const creator = shared.get(oidOf.get(d.createdBy) ?? '') ?? d.createdBy
      list.set(JSON.stringify([creator, d.schema, privileges]), { ...d, privileges })
    }
    return list
  }
  const [defaultsLeft, defaultsRight] = [await defaults(0), await defaults(1)]
  const missing = (from: typeof defaultsLeft, other: typeof defaultsLeft) =>
    [...from].filter(([key]) => !other.has(key)).map(([, d]) => d)
  const tablesLeft = missing(defaultsLeft, defaultsRight)
  const tablesRight = missing(defaultsRight, defaultsLeft)

  const standsOut = (s: typeof left) =>
    s.standouts.map((x) => `${x.kind}:${x.bySwitchingTo === null}`).join()
  const some = (d: RoleItem['canSwitchTo']) => d.onlyLeft.total + d.onlyRight.total > 0
  const differs: RoleItem['differs'] = []
  if (pastPolicies.total > 0) differs.push('past_policies')
  if (standsOut(left) !== standsOut(right)) differs.push('standouts')
  if (left.login !== right.login) differs.push('login')
  if (left.connect !== right.connect) differs.push('connect')
  if (some(canSwitchTo)) differs.push('can_switch_to')
  if (some(canGrantItself)) differs.push('can_grant_itself')
  if (some(canSetPasswordOf)) differs.push('can_set_password_of')
  if (tablesLeft.length + tablesRight.length > 0) differs.push('new_tables')
  if (differs.length === 0) return null
  const attributes = ({ login, connect, standouts }: typeof left) => ({ login, connect, standouts })
  return {
    role: { left: roles[0].name, right: roles[1].name },
    differs,
    left: attributes(left),
    right: attributes(right),
    pastPolicies,
    canSwitchTo,
    canGrantItself,
    canSetPasswordOf,
    newTables: {
      onlyLeft: tablesLeft.slice(0, NAMES_SHOWN),
      onlyRight: tablesRight.slice(0, NAMES_SHOWN),
    },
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
    if (p.textDigest !== other.textDigest) differs.push('text')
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
  if (differs.length === 0) return null
  const side = (i: 0 | 1) => ({
    kind: rels[i].kind,
    owner: nameOf(i, rels[i].owner),
    schemaOwner: nameOf(i, schemaOwner(i)),
    rowSecurity: rels[i].rowSecurity,
    forced: rels[i].forced,
    securityInvoker: rels[i].securityInvoker,
  })
  return { ...placeOf(l), differs, left: side(0), right: side(1), policies }
}

async function functionsDiffer(
  sides: Two<Side>,
  roles: readonly Two<RoleFact>[],
): Promise<Answer['functions']> {
  const { work } = sides[0].c
  const { both, alone } = sidesOf<FunctionFact>(
    [sides[0].facts.functions, sides[1].facts.functions],
    (f) => JSON.stringify([f.schema, f.name, f.args]),
    [sides[0].facts.excludedSchemas, sides[1].facts.excludedSchemas],
  )
  /** The roles that both sides have and that need a grant on both. */
  const asked = roles.filter(([l, r]) => !l.superuser && !r.superuser)
  const compared = [
    new Set(asked.map(([l]) => l.oid)),
    new Set(asked.map(([, r]) => r.oid)),
  ] as const
  const everyRole = (f: FunctionFact) => f.acl.get(PUBLIC_OID)?.has('EXECUTE') === true
  const side = async (i: 0 | 1, f: FunctionFact) => ({
    owner: sides[i].facts.roles.get(f.owner)?.name ?? f.owner,
    trigger: f.trigger,
    everyRole: everyRole(f),
    callers: nameList(await sides[i].c.callers(f)),
  })
  const callers = async (i: 0 | 1, f: FunctionFact) =>
    JSON.stringify(
      (await sides[i].c.callers(f))
        .filter((r) => compared[i].has(r.oid))
        .map((r) => sides[i].shared.get(r.oid))
        .sort(),
    )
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
      (everyRole(left) || (await callers(0, left)) === (await callers(1, right)))
    if (!same) found.push({ fn: left, left, right })
  }
  found.sort((a, b) => byPlace(a.fn, b.fn))
  const items: FunctionItem[] = []
  for (const { fn, left, right } of found.slice(0, FUNCTION_ITEMS_SHOWN)) {
    items.push({
      ...placeOf(fn),
      arguments: clip(fn.args, 1024),
      left: left === null ? null : await side(0, left),
      right: right === null ? null : await side(1, right),
    })
  }
  return { total: found.length, items }
}

/** The roles of one side only, those that stand out first. */
async function aloneOf({ c }: Side, roles: readonly RoleFact[]) {
  const ranked: { role: RoleFact; at: number }[] = []
  for (const role of roles) {
    if (c.work.due()) await c.work.pause()
    ranked.push({ role, at: furthest({ standouts: c.access.standouts(role) }) })
  }
  ranked.sort((a, b) => a.at - b.at || byName(a.role, b.role))
  const items: Answer['rolesOnOneSide']['left']['items'] = []
  for (const { role } of ranked.slice(0, ONE_SIDE_SHOWN)) items.push(await c.role(role))
  return { total: roles.length, items }
}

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
    return { target: targets[i], read: reads[i], facts, c, shared: roles.shared[i] }
  }
  const sides = [await sideOf(0), await sideOf(1)] as const
  const relations = sidesOf(
    [sortedRelations(sides[0].facts), sortedRelations(sides[1].facts)],
    placeKey,
    [sides[0].facts.excludedSchemas, sides[1].facts.excludedSchemas],
  )
  const tables = relations.both.filter(([l, r]) => hasPolicies(l) && hasPolicies(r))
  const alike = await alikeOf(relations.both, work)

  const roleItems: RoleItem[] = []
  const differing = new Map<string, RightsItem>()
  for (const two of [...roles.both].sort((a, b) => byName(a[0], b[0]))) {
    const item = await roleDiffers(sides, two, tables)
    if (item !== null) roleItems.push(item)
    if (two[0].superuser && two[1].superuser) continue
    await rightsDiffer(sides, two, alike, differing)
  }
  const rights = [...differing.values()]
  const first = (item: RoleItem) =>
    item.pastPolicies.total > 0 ? 0 : item.differs.includes('standouts') ? 1 : 2
  // Sorting keeps the order of the names within each.
  roleItems.sort((a, b) => first(a) - first(b))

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
  const heads = [head(targets[0], reads[0]), head(targets[1], reads[1])] as const
  const limits = new Set<string>([
    ...heads[0].limits,
    ...heads[1].limits,
    'matched_by_name',
    'ways_not_compared',
    'view_text_not_compared',
  ])
  if (sides[0].facts.major !== sides[1].facts.major) limits.add('versions_differ')
  const compared = (i: 0 | 1) => ({
    targetId: brand('tgt', targets[i].targetId),
    database: heads[i].database,
    pgMajor: sides[i].facts.major,
    schemasNotCovered: heads[i].schemasNotCovered,
    observedAt: heads[i].observedAt,
  })
  const places = (list: readonly RelationFact[]) => ({
    total: list.length,
    items: list.slice(0, ONE_SIDE_SHOWN).map(placeOf),
  })
  const differences =
    roles.alone[0].length +
    roles.alone[1].length +
    relations.alone[0].length +
    relations.alone[1].length +
    roleItems.length +
    rights.length +
    relationItems.length +
    functions.total
  return {
    left: compared(0),
    right: compared(1),
    limits: DB_ACCESS_COMPARISON_LIMITS.filter((l) => limits.has(l)),
    same: differences === 0 && sides[0].facts.complete && sides[1].facts.complete,
    compared: { roles: roles.both.length, relations: relations.both.length },
    rowSecurityOnOneSide: relationItems.filter(unprotected).length,
    pastPoliciesOnOneSide: roleItems.filter((r) => r.pastPolicies.total > 0).length,
    rolesOnOneSide: {
      left: await aloneOf(sides[0], roles.alone[0]),
      right: await aloneOf(sides[1], roles.alone[1]),
    },
    relationsOnOneSide: { left: places(relations.alone[0]), right: places(relations.alone[1]) },
    roles: { total: roleItems.length, items: roleItems.slice(0, ROLE_ITEMS_SHOWN) },
    rights: { total: rights.length, items: rights.slice(0, RIGHTS_SHOWN) },
    relations: {
      total: relationItems.length,
      items: relationItems.slice(0, RELATION_ITEMS_SHOWN),
    },
    functions,
    source: 'live',
  }
}
