import type {
  DatabaseAccess,
  DbAccessLimit,
  DbAccessRole,
  RelationAccess,
  RelationPrivilege,
  RoleAccess,
} from '@exponetdb/contracts'
import { brand, type TargetRecord } from '@exponetdb/registry'
import { DiagnosticsError } from '../errors.ts'
import { clip } from '../findings.ts'
import { onObserver } from '../live.ts'
import { parseQualifiedName } from '../schema.ts'
import { projectScope, type SnapshotDeps } from '../snapshots.ts'
import {
  type AccessFacts,
  type Acl,
  PUBLIC_OID,
  type RelationFact,
  type RoleFact,
  readAccessFacts,
} from './facts.ts'
import {
  AccessResolver,
  hasPolicies,
  holdsOne,
  READS,
  type Reaches,
  rank,
  WRITES,
} from './resolve.ts'
import { Ways } from './ways.ts'
import { Work } from './work.ts'

/**
 * The three answers about access to a target's database (`GET
 * /targets/{id}/access…`): every role at a glance, one role, one relation.
 * Each is computed from one live read of the catalog and says what it does
 * not cover (`limits`), so a short list never reads as "nobody else".
 */
export interface AccessRead {
  readonly facts: AccessFacts
  readonly observedAt: string
}

/** The target an answer is about. */
type AnswerFor = Pick<TargetRecord, 'targetId'>

export async function readDatabaseAccess(
  deps: SnapshotDeps,
  target: TargetRecord,
): Promise<AccessRead> {
  const scope = await projectScope(deps.store, target)
  const facts = await onObserver(deps, target, 'access', (session) =>
    session.readOnly((tx) =>
      readAccessFacts(tx, {
        include: scope.includeSchemas ?? null,
        exclude: scope.excludeSchemas ?? [],
      }),
    ),
  )
  return { facts, observedAt: new Date().toISOString() }
}

const byName = (a: { readonly name: string }, b: { readonly name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

/** The roles an answer lists: a role PostgreSQL defines shows as the way it gives a member. */
const listed = (facts: AccessFacts): RoleFact[] =>
  [...facts.roles.values()].filter((r) => !r.predefined).sort(byName)

const sortedRelations = (facts: AccessFacts): RelationFact[] =>
  [...facts.relations.values()].sort((a, b) =>
    a.schema === b.schema ? byName(a, b) : a.schema < b.schema ? -1 : 1,
  )

export const FUNCTIONS_SHOWN = 200
export const NAMES_SHOWN = 100
export const RELATIONS_SHOWN = 2000
export const ROLES_SHOWN = 500
export const SWITCHES_SHOWN = 20
export const WAYS_SHOWN = 100
export const LEADS_SHOWN = 20

function head(target: AnswerFor, { facts, observedAt }: AccessRead) {
  const limits: DbAccessLimit[] = [
    'policy_text_not_judged',
    'code_not_read',
    'connection_rules_not_read',
    'indirect_changes_not_followed',
  ]
  if (facts.excludedSchemas.length > 0) limits.push('schemas_not_covered')
  if (!facts.complete) limits.push('list_incomplete')
  return {
    targetId: brand('tgt', target.targetId),
    database: clip(facts.database.name, 63),
    limits,
    schemasNotCovered: [...facts.excludedSchemas],
    source: 'live',
    observedAt,
  }
}

/** What is not in a list that was cut may exist all the same. */
const missing = (facts: AccessFacts): DiagnosticsError =>
  new DiagnosticsError(facts.complete ? 'NOT_FOUND' : 'CATALOG_TOO_LARGE')

const refOf = (r: RelationFact) => ({ schema: r.schema, name: r.name, kind: r.kind })

const nameList = (roles: readonly RoleFact[]) => ({
  total: roles.length,
  names: roles.slice(0, NAMES_SHOWN).map((r) => r.name),
})

const reachesView = (r: Reaches) => ({
  asItself: r.asItself,
  bySwitching: {
    total: r.bySwitching.length,
    items: r.bySwitching
      .slice(0, SWITCHES_SHOWN)
      .map((s) => ({ role: s.role.name, reach: s.reach })),
  },
})

const aclKey = (acl: Acl) => [...acl].map(([grantee, held]) => [grantee, [...held].sort()])

/** Everything the privileges of a role on `rel` depend on. */
const classKey = (rel: RelationFact) =>
  JSON.stringify([
    rel.schemaOid,
    rel.kind,
    rel.owner,
    rel.rowSecurity,
    rel.forced,
    aclKey(rel.acl),
    [...rel.columns].map(([name, acl]) => [name, aclKey(acl)]),
  ])

/** Everything the whole answer for a role and a relation depends on. */
const reachKey = (rel: RelationFact) =>
  classKey(rel) +
  JSON.stringify(rel.policies.map((p) => [p.name, p.command, p.permissive, p.roles]))

/** What a role holds on a relation, as bits: what a role can do by switching is their union. */
const READ = 1
const WRITE = 2
/** Reads, and row security is on and does not hold it. */
const PAST = 4
const has = (flags: number, wanted: number) => (flags & wanted) === wanted

/** With every role that `role` can take on and that reaches the relation at all. */
type Reaching = Reaches & { readonly others: readonly RoleFact[] }
type Users = Pick<RelationAccess['parents']['items'][number], 'readers' | 'writers'>

/**
 * One answer's calculation. Relations that differ in nothing a privilege
 * depends on are looked at once: most tables of a database, and nearly all
 * partitions, share owner and access list.
 */
class Calculation {
  readonly facts: AccessFacts
  readonly access: AccessResolver
  readonly ways: Ways
  readonly work = new Work()
  /** Class to its relations that lead to rows of a table with row security. */
  readonly #sensitive = new Map<number, RelationFact[]>()
  readonly #classOf = new Map<string, number>()
  readonly #classes: { readonly rel: RelationFact; count: number }[] = []
  /** Role to the classes that name it, as owner or in an access list. */
  readonly #naming = new Map<string, Set<number>>()
  readonly #own = new Map<string, ReadonlyMap<number, number>>()
  readonly #users = new Map<number, Users>()
  readonly #ordinary: readonly RoleFact[]

  constructor(facts: AccessFacts) {
    this.facts = facts
    this.access = new AccessResolver(facts)
    this.ways = new Ways(this.access)
    this.#ordinary = listed(facts).filter((r) => !r.superuser)
  }

  /** Sorts the relations into classes; the first thing every answer does. */
  async prepare(): Promise<void> {
    const byKey = new Map<string, number>()
    for (const rel of this.facts.relations.values()) {
      if (this.work.due()) await this.work.pause()
      const key = classKey(rel)
      let index = byKey.get(key)
      if (index === undefined) {
        index = this.#classes.push({ rel, count: 0 }) - 1
        byKey.set(key, index)
        const grantees = [...rel.columns.values()].flatMap((acl) => [...acl.keys()])
        for (const oid of [rel.owner, ...rel.acl.keys(), ...grantees]) {
          const naming = this.#naming.get(oid)
          if (naming === undefined) this.#naming.set(oid, new Set([index]))
          else naming.add(index)
        }
      }
      const known = this.#classes[index]
      if (known !== undefined) known.count++
      this.#classOf.set(rel.oid, index)
      if (this.ways.sensitive.has(rel.oid)) {
        const list = this.#sensitive.get(index)
        if (list === undefined) this.#sensitive.set(index, [rel])
        else list.push(rel)
      }
    }
  }

  acting(role: RoleFact): readonly RoleFact[] {
    return [role, ...this.access.switches(role)]
  }

  /**
   * What `role` as itself holds, for each class it reaches. A database with a
   * role for each tenant has many classes and few that name any one role, so
   * only those are looked at; what holds everywhere looks at all of them.
   */
  async #asItself(role: RoleFact): Promise<ReadonlyMap<number, number>> {
    let own = this.#own.get(role.oid)
    if (own === undefined) {
      const flags = new Map<number, number>()
      const look = this.access.holdsEverywhere(role)
        ? this.#classes.keys()
        : new Set(
            [PUBLIC_OID, ...this.access.uses(role.oid).keys()].flatMap((oid) => [
              ...(this.#naming.get(oid) ?? []),
            ]),
          )
      for (const i of look) {
        if (this.work.due()) await this.work.pause()
        const rel = this.#classes[i]?.rel
        const reach = rel === undefined ? null : this.access.reach(role, rel)
        if (reach === null) continue
        const reads = holdsOne(reach, READS)
        flags.set(
          i,
          (reads ? READ : 0) |
            (holdsOne(reach, WRITES) ? WRITE : 0) |
            (reads && reach.rows.state === 'bypassed' ? PAST : 0),
        )
      }
      own = flags
      this.#own.set(role.oid, own)
    }
    return own
  }

  readonly #all = new Map<string, ReadonlyMap<number, number>>()

  /** What `role` can do, switching included: for each class it can use by name, the bits. */
  async #inAll(role: RoleFact): Promise<ReadonlyMap<number, number>> {
    const known = this.#all.get(role.oid)
    if (known !== undefined) return known
    const all = new Map<number, number>()
    const usable = new Set<string>()
    for (const as of this.acting(role)) {
      if (this.work.due()) await this.work.pause()
      for (const [i, flags] of await this.#asItself(as)) all.set(i, (all.get(i) ?? 0) | flags)
      // USAGE counts on its own: a role can combine what two roles it takes on hold.
      for (const oid of this.facts.schemas.keys()) {
        if (!usable.has(oid) && this.access.schemaUsage(as, oid)) usable.add(oid)
      }
    }
    for (const i of all.keys()) {
      if (!usable.has(this.#classes[i]?.rel.schemaOid ?? '')) all.delete(i)
    }
    this.#all.set(role.oid, all)
    return all
  }

  /** What `role` reaches: as itself, and by which of the roles it may take on further. */
  async reaches(role: RoleFact): Promise<(rel: RelationFact) => Reaching> {
    const by = new Map<number, RoleFact[]>()
    for (const other of this.access.switches(role)) {
      for (const i of (await this.#asItself(other)).keys()) {
        const list = by.get(i)
        if (list === undefined) by.set(i, [other])
        else list.push(other)
      }
    }
    return (rel) => {
      const others = by.get(this.#classOf.get(rel.oid) ?? -1) ?? []
      return { ...this.access.reaches(role, rel, others), others }
    }
  }

  async role(role: RoleFact): Promise<DbAccessRole> {
    const { access, work } = this
    const all = await this.#inAll(role)
    const sum = (wanted: number) =>
      [...all].reduce((n, [i, f]) => (has(f, wanted) ? n + (this.#classes[i]?.count ?? 0) : n), 0)

    const elsewhere = new Set<string>()
    for (const as of this.acting(role)) {
      for (const [at, flags] of await this.#asItself(as)) {
        if (!has(flags, READ) || !all.has(at)) continue
        for (const rel of this.#sensitive.get(at) ?? []) {
          if (work.due()) await work.pause()
          for (const table of this.ways.leads(as, rel)) elsewhere.add(table)
        }
      }
    }
    for (const oid of elsewhere) {
      const at = this.#classOf.get(oid)
      if (at !== undefined && has(all.get(at) ?? 0, PAST)) elsewhere.delete(oid)
    }
    return {
      name: role.name,
      login: role.login,
      connect: access.connects(role),
      standouts: access.standouts(role),
      canSwitchTo: nameList(access.switches(role)),
      canGrantItself: nameList(access.canGrantItself(role)),
      canSetPasswordOf: nameList(access.canSetPasswordOf(role)),
      reads: sum(READ),
      changes: sum(WRITE),
      readsPastPolicies: sum(PAST),
      readsPastPoliciesElsewhere: elsewhere.size,
    }
  }

  /** The other tables whose policies do not hold `role` when it reads `rel`. */
  async leadsPast({ others }: Reaching, role: RoleFact, rel: RelationFact) {
    const tables = new Set<string>()
    if (this.ways.sensitive.has(rel.oid)) {
      // All of them: one that holds the same privilege can still see more through an invoker view.
      for (const as of [role, ...others]) {
        if (this.work.due()) await this.work.pause()
        if (!this.access.selects(as, rel)) continue
        for (const oid of this.ways.leads(as, rel)) if (oid !== rel.oid) tables.add(oid)
      }
    }
    return {
      total: tables.size,
      items: [...tables].slice(0, LEADS_SHOWN).flatMap((oid) => {
        const t = this.facts.relations.get(oid)
        return t === undefined ? [] : [{ schema: t.schema, name: t.name }]
      }),
    }
  }

  async names(test: (role: RoleFact) => boolean) {
    const found: RoleFact[] = []
    for (const role of this.#ordinary) {
      if (this.work.due()) await this.work.pause()
      if (this.acting(role).some(test)) found.push(role)
    }
    return nameList(found)
  }

  /** Who may read and who may change `rel`, switching included. */
  async users(rel: RelationFact): Promise<Users> {
    const at = this.#classOf.get(rel.oid) ?? -1
    let users = this.#users.get(at)
    if (users === undefined) {
      const readers: RoleFact[] = []
      const writers: RoleFact[] = []
      for (const role of this.#ordinary) {
        const flags = (await this.#inAll(role)).get(at) ?? 0
        if (has(flags, READ)) readers.push(role)
        if (has(flags, WRITE)) writers.push(role)
      }
      users = { readers: nameList(readers), writers: nameList(writers) }
      this.#users.set(at, users)
    }
    return users
  }

  async relatives(rels: readonly RelationFact[]) {
    const items = []
    for (const r of rels.slice(0, WAYS_SHOWN)) {
      items.push({ ...refOf(r), rowSecurity: r.rowSecurity, ...(await this.users(r)) })
    }
    return { total: rels.length, items }
  }

  /** Whether the owner of a function reaches one of `rels`. */
  async reachesOne(owner: RoleFact, rels: readonly RelationFact[]): Promise<boolean> {
    const seen = new Set<number>()
    for (const rel of rels) {
      const at = this.#classOf.get(rel.oid) ?? -1
      if (seen.has(at)) continue
      seen.add(at)
      if (this.work.due()) await this.work.pause()
      if (this.access.reach(owner, rel) !== null) return true
    }
    return false
  }
}

async function calculation(facts: AccessFacts): Promise<Calculation> {
  const c = new Calculation(facts)
  await c.prepare()
  return c
}

const furthest = (role: DbAccessRole): number =>
  Math.min(...role.standouts.map((s) => rank(s.kind)), Number.MAX_SAFE_INTEGER)

export async function databaseAccessView(
  target: AnswerFor,
  read: AccessRead,
): Promise<DatabaseAccess> {
  const c = await calculation(read.facts)
  const relations = [...read.facts.relations.values()]
  const roles: DbAccessRole[] = []
  for (const role of listed(read.facts)) roles.push(await c.role(role))
  return {
    ...head(target, read),
    relations: relations.length,
    tablesWithRowSecurity: relations.filter(hasPolicies).length,
    roles: roles.sort((a, b) => furthest(a) - furthest(b) || byName(a, b)),
  }
}

const byPlace = (
  a: { readonly schema: string; readonly name: string },
  b: { readonly schema: string; readonly name: string },
) => (a.schema === b.schema ? byName(a, b) : a.schema < b.schema ? -1 : 1)

export async function roleAccessView(
  target: AnswerFor,
  read: AccessRead,
  name: string,
): Promise<RoleAccess> {
  const { facts } = read
  const role = [...facts.roles.values()].find((r) => r.name === name)
  if (role === undefined) throw missing(facts)
  const c = await calculation(facts)
  const { access, work } = c

  const reachesOf = await c.reaches(role)
  const known = new Map<string, Reaching>()
  const items: RoleAccess['relations']['items'] = []
  let total = 0
  for (const rel of sortedRelations(facts)) {
    if (work.due()) await work.pause()
    const key = reachKey(rel)
    const r = known.get(key) ?? reachesOf(rel)
    known.set(key, r)
    if (r.asItself === null && r.bySwitching.length === 0) continue
    total++
    if (items.length === RELATIONS_SHOWN) continue
    items.push({ ...refOf(rel), ...reachesView(r), leadsPast: await c.leadsPast(r, role, rel) })
  }

  const acting = c.acting(role)
  const functions: RoleAccess['functions']['items'] = []
  for (const fn of [...facts.functions].sort(byPlace)) {
    if (work.due()) await work.pause()
    const as = acting.find((r) => access.mayExecute(r, fn))
    const owner = facts.roles.get(fn.owner)
    if (as === undefined || owner === undefined) continue
    functions.push({
      schema: fn.schema,
      name: fn.name,
      arguments: clip(fn.args, 1024),
      owner: owner.name,
      ownerStandouts: access.standoutsAsItself(owner).map((s) => s.kind),
      trigger: fn.trigger,
      schemaUsage: acting.some((r) => access.schemaUsage(r, fn.schemaOid)),
      bySwitchingTo: as === role ? null : as.name,
    })
  }
  return {
    ...head(target, read),
    role: await c.role(role),
    relations: { total, items },
    functions: { total: functions.length, items: functions.slice(0, FUNCTIONS_SHOWN) },
    newTables: newTables(access, role),
  }
}

/**
 * What default privileges give `role` on tables created from now on. For one
 * creating role the entry for every schema replaces PostgreSQL's own default
 * (the owner alone), and the entry of a schema is added to it.
 */
function newTables(access: AccessResolver, role: RoleFact): RoleAccess['newTables'] {
  const { facts } = access
  if (role.superuser) return []
  const creators = new Map<string, typeof facts.defaults>()
  for (const d of facts.defaults) {
    creators.set(d.creator, [...(creators.get(d.creator) ?? []), d])
  }
  return [...creators].flatMap(([creator, entries]) => {
    const createdBy = facts.roles.get(creator)?.name
    // Its own tables, or those of a role whose rights it uses: it owns them.
    if (createdBy === undefined || access.uses(role.oid).has(creator)) return []
    const everywhere = entries.find((e) => e.schema === null)
    const gets = (acls: readonly (typeof everywhere)[]): RelationPrivilege[] =>
      access.privileges.filter((p) =>
        acls.some((d) => d !== undefined && access.holds(role, d.acl, p)),
      )
    return [everywhere, ...entries.filter((e) => e.schema !== null)].flatMap((e) => {
      const privileges = gets(e === everywhere ? [e] : [everywhere, e])
      return e === undefined || privileges.length === 0
        ? []
        : [{ createdBy, schema: e.schema, privileges }]
    })
  })
}

export async function relationAccessView(
  target: AnswerFor,
  read: AccessRead,
  qualifiedName: string,
): Promise<RelationAccess> {
  const { facts } = read
  const parsed = parseQualifiedName(qualifiedName)
  const rel =
    parsed === undefined || parsed.signature !== null || parsed.parts.length !== 2
      ? undefined
      : [...facts.relations.values()].find(
          (r) => r.schema === parsed.parts[0] && r.name === parsed.parts[1],
        )
  if (rel === undefined) throw missing(facts)
  const c = await calculation(facts)
  const { access, ways, work } = c

  const reaching: { role: RoleFact; reaches: Reaches }[] = []
  for (const role of listed(facts)) {
    if (work.due()) await work.pause()
    const reaches = (await c.reaches(role))(rel)
    if (reaches.asItself !== null || reaches.bySwitching.length > 0) {
      reaching.push({ role, reaches })
    }
  }
  reaching.sort((a, b) => distance(a.reaches) - distance(b.reaches) || byName(a.role, b.role))

  const parents = ways.parents(rel)
  const children = ways.children(rel)
  // A query of any of these holds rows of the relation.
  const family = [rel, ...parents, ...children]
  const targets = new Set(family.map((r) => r.oid))
  const over = ways.viewsOver(family)
  const views: RelationAccess['views'] = { total: 0, items: [] }
  for (const view of over) {
    if (work.due()) await work.pause()
    for (const way of ways.waysTo(view, targets)) {
      views.total++
      if (views.items.length === WAYS_SHOWN) continue
      views.items.push({
        ...refOf(view),
        on: refOf(way.on),
        runsAs: way.copy ? 'copy' : way.as === null ? 'caller' : 'owner',
        rightsOf: way.as?.name ?? null,
        // Who filled a copy, and when, is not in the catalog.
        rows: way.copy || way.as === null ? null : access.rows(way.as, way.on).state,
        through: way.through.map(refOf),
        ...(await c.users(view)),
      })
    }
  }

  const functions: RelationAccess['functions'] = { total: 0, items: [] }
  const reachable = new Map<string, boolean>()
  for (const fn of [...facts.functions].sort(byPlace)) {
    const owner = facts.roles.get(fn.owner)
    if (owner === undefined) continue
    const reaches = reachable.get(owner.oid) ?? (await c.reachesOne(owner, [...family, ...over]))
    reachable.set(owner.oid, reaches)
    if (!reaches) continue
    functions.total++
    if (functions.items.length === FUNCTIONS_SHOWN) continue
    functions.items.push({
      schema: fn.schema,
      name: fn.name,
      arguments: clip(fn.args, 1024),
      owner: owner.name,
      trigger: fn.trigger,
      callers: await c.names((r) => access.mayExecute(r, fn)),
      everyRole: fn.acl.get(PUBLIC_OID)?.has('EXECUTE') === true,
    })
  }

  const nameOf = (oid: string | undefined) => facts.roles.get(oid ?? '')?.name ?? oid ?? ''
  return {
    ...head(target, read),
    relation: {
      ...refOf(rel),
      owner: nameOf(rel.owner),
      schemaOwner: nameOf(facts.schemas.get(rel.schemaOid)?.owner),
      rowSecurity: rel.rowSecurity,
      forced: rel.forced,
    },
    roles: {
      total: reaching.length,
      items: reaching.slice(0, ROLES_SHOWN).map(({ role, reaches }) => ({
        role: role.name,
        login: role.login,
        ...reachesView(reaches),
      })),
    },
    views,
    parents: await c.relatives(parents),
    children: await c.relatives(children),
    functions,
  }
}

/** 0: every row whatever the policies say, 1: every row (no row security), 2: policies decide, 3: no use of a privilege. */
function distance(r: Reaches): number {
  const all = [...(r.asItself === null ? [] : [r.asItself]), ...r.bySwitching.map((s) => s.reach)]
  const each = all.map((reach) => {
    if (!(reach.schemaUsage && holdsOne(reach, [...READS, ...WRITES]))) return reach.owner ? 2 : 3
    if (reach.rows.state === 'bypassed') return 0
    return reach.rows.state === 'policies' ? 2 : 1
  })
  return Math.min(...each)
}
