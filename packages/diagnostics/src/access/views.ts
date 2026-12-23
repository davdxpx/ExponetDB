import type {
  DatabaseAccess,
  DbAccessLimit,
  DbAccessPastState,
  DbAccessRole,
  RelationAccess,
  RoleAccess,
} from '@exponetdb/contracts'
import { brand, listCredentials, type TargetRecord } from '@exponetdb/registry'
import { DiagnosticsError } from '../errors.ts'
import { clip } from '../findings.ts'
import { onObserver } from '../live.ts'
import { parseQualifiedName } from '../schema.ts'
import { projectScope, type SnapshotDeps } from '../snapshots.ts'
import {
  type AccessFacts,
  type Acl,
  type FunctionFact,
  PUBLIC_OID,
  type RelationFact,
  type RoleFact,
  readAccessFacts,
} from './facts.ts'
import { withPolicyTexts } from './policy-texts.ts'
import { AccessResolver, covers, hasPolicies, holdsOne, READS, rank, WRITES } from './resolve.ts'
import { Bounded, jsonLength, LIST_CHARACTERS, sized } from './size.ts'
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
  /** The roles this installation holds an active credential for on the cluster. */
  readonly own: ReadonlySet<string>
  readonly observedAt: string
}

type Reaches = Pick<
  RelationAccess['roles']['items'][number],
  'usableByName' | 'asItself' | 'bySwitching'
>

/** The target an answer is about. */
export type AnswerFor = Pick<TargetRecord, 'targetId'>

export async function readDatabaseAccess(
  deps: SnapshotDeps,
  target: TargetRecord,
  /** Reads also what the policies say: a comparison needs it, one database alone does not. */
  texts = false,
): Promise<AccessRead> {
  const scope = await projectScope(deps.store, target)
  const credentials =
    target.placement === null ? [] : await listCredentials(deps.store, target.placement.clusterId)
  const facts = await onObserver(deps, target, 'access', async (session) => {
    const read = await session.readOnly((tx) =>
      readAccessFacts(
        tx,
        { include: scope.includeSchemas ?? null, exclude: scope.excludeSchemas ?? [] },
        new Work(),
      ),
    )
    return texts ? withPolicyTexts(session, read) : read
  })
  return {
    facts,
    own: new Set(credentials.filter((c) => c.state === 'active').map((c) => c.roleName)),
    observedAt: new Date().toISOString(),
  }
}

export const byName = (a: { readonly name: string }, b: { readonly name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

/** The roles an answer lists: a role PostgreSQL defines shows as the way it gives a member. */
export const listed = (facts: AccessFacts): RoleFact[] =>
  [...facts.roles.values()].filter((r) => !r.predefined).sort(byName)

export const sortedRelations = (facts: AccessFacts): RelationFact[] =>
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
/** Pairs of a role and a kind of relation one calculation may hold: 200 roles that each see 20,000 of them. */
const LOOKS_KEPT = 4_000_000

export function head(target: AnswerFor, { facts, observedAt }: AccessRead) {
  const limits: DbAccessLimit[] = [
    'policy_text_not_judged',
    'code_not_read',
    'connection_rules_not_read',
    'indirect_changes_not_followed',
    'indirect_reads_not_named',
    'system_catalogs_not_covered',
    'creating_not_covered',
    'other_rights_not_covered',
  ]
  if ([...facts.relations.values()].some((r) => r.kind === 'materialized_view')) {
    limits.push('content_of_copies_not_known')
  }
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

export const nameList = (roles: readonly { readonly name: string }[]) => ({
  total: roles.length,
  names: roles.slice(0, NAMES_SHOWN).map((r) => r.name),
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
export const reachKey = (rel: RelationFact) =>
  classKey(rel) +
  JSON.stringify(rel.policies.map((p) => [p.name, p.command, p.permissive, p.roles]))

/** What a role, as itself, holds on a relation, as bits. */
const READ = 1
const WRITE = 2
/** Reads, and row security is on and does not hold it. */
const PAST = 4
/** Holds anything at all, or is the owner. */
const REACH = 8
/** Looked at already. */
const KNOWN = 16

interface Past {
  /** The bits of the role for each class it can use by name. */
  readonly all: Uint8Array
  readonly elsewhere: ReadonlySet<string>
}

type Users = Pick<RelationAccess['parents']['items'][number], 'readers' | 'writers'>

/**
 * One answer's calculation. Relations that differ in nothing a privilege
 * depends on are looked at once: most tables of a database, and nearly all
 * partitions, share owner and access list.
 */
export class Calculation {
  readonly facts: AccessFacts
  readonly access: AccessResolver
  readonly ways: Ways
  readonly work: Work
  readonly #classOf = new Map<string, number>()
  readonly #classes: {
    readonly rel: RelationFact
    count: number
    /** Tables with row security whose rows its tables show whatever the role that reads them. */
    readonly kin: Set<string>
    /** Its views that lead to rows of a table with row security. */
    readonly views: RelationFact[]
  }[] = []
  /** Role to the classes that name it, as owner or in an access list. */
  readonly #naming = new Map<string, Set<number>>()
  /** Role to the bits of each class. */
  readonly #flags = new Map<string, Uint8Array>()
  readonly #looks = new Map<string, readonly number[]>()
  readonly #users = new Map<number, Users>()
  readonly #ordinary: readonly RoleFact[]
  readonly #own: ReadonlySet<string>

  constructor({ facts, own }: Omit<AccessRead, 'observedAt'>, work: Work) {
    this.facts = facts
    this.#own = own
    this.work = work
    this.access = new AccessResolver(facts, this.work)
    this.ways = new Ways(this.access, this.work)
    this.#ordinary = listed(facts).filter((r) => !r.superuser)
  }

  /** Sorts the relations into classes; the first thing every answer does. */
  async prepare(): Promise<void> {
    await this.access.prepare()
    const byKey = new Map<string, number>()
    for (const rel of this.facts.relations.values()) {
      if (this.work.due()) await this.work.pause()
      const key = classKey(rel)
      let index = byKey.get(key)
      if (index === undefined) {
        index = this.#classes.push({ rel, count: 0, kin: new Set(), views: [] }) - 1
        byKey.set(key, index)
        this.#name(rel.owner, index)
        for (const acl of [rel.acl, ...rel.columns.values()]) {
          for (const oid of acl.keys()) this.#name(oid, index)
        }
      }
      this.#classOf.set(rel.oid, index)
      const its = this.#classes[index]
      if (its === undefined) continue
      its.count++
      if (!this.ways.sensitive.has(rel.oid)) continue
      if (rel.kind === 'view' || rel.kind === 'materialized_view') its.views.push(rel)
      else for (const oid of this.ways.kinWithPolicies(rel)) its.kin.add(oid)
    }
  }

  #name(oid: string, index: number): void {
    const naming = this.#naming.get(oid)
    if (naming === undefined) this.#naming.set(oid, new Set([index]))
    else naming.add(index)
  }

  /**
   * The classes `role` can hold something of as itself. A database with a role
   * for each tenant has many classes and few that name any one role; what
   * holds everywhere looks at all of them.
   */
  #look(role: RoleFact): readonly number[] {
    let look = this.#looks.get(role.oid)
    if (look === undefined) {
      const classes = new Set<number>()
      if (this.access.holdsEverywhere(role)) for (const i of this.#classes.keys()) classes.add(i)
      else {
        for (const i of this.#naming.get(PUBLIC_OID) ?? []) classes.add(i)
        for (const { oid } of this.access.uses(role).roles()) {
          for (const i of this.#naming.get(oid) ?? []) classes.add(i)
        }
      }
      look = [...classes]
      this.#kept += look.length
      Work.within(this.#kept, LOOKS_KEPT)
      this.#looks.set(role.oid, look)
    }
    return look
  }
  #kept = 0

  /** What `role` as itself holds on the relations of a class. */
  #flag(role: RoleFact, at: number): number {
    let flags = this.#flags.get(role.oid)
    if (flags === undefined) {
      flags = new Uint8Array(this.#classes.length)
      this.#flags.set(role.oid, flags)
    }
    let flag = flags[at] ?? 0
    if (flag === 0) {
      flag = KNOWN | this.#held(role, this.#classes[at]?.rel)
      flags[at] = flag
    }
    return flag
  }

  #held(role: RoleFact, rel: RelationFact | undefined): number {
    const held = rel === undefined ? null : this.access.held(role, rel)
    if (held === null) return 0
    const reads = holdsOne(held, READS)
    return (
      REACH |
      (reads ? READ : 0) |
      (holdsOne(held, WRITES) ? WRITE : 0) |
      (reads && held.rows.state === 'bypassed' ? PAST : 0)
    )
  }

  /** The bits of `role` for each class, switching included, whether it can name the schema or not. */
  async everything(role: RoleFact): Promise<Uint8Array> {
    const all = new Uint8Array(this.#classes.length)
    for (const as of this.access.acting(role)) {
      if (this.work.due()) await this.work.pause()
      for (const i of this.#look(as)) {
        if (this.work.due()) await this.work.pause()
        all[i] = (all[i] ?? 0) | this.#flag(as, i)
      }
    }
    return all
  }

  /** Whether those bits say that the relation is reached at all. */
  isReached(everything: Uint8Array, rel: RelationFact): boolean {
    return ((everything[this.#classOf.get(rel.oid) ?? -1] ?? 0) & REACH) !== 0
  }

  /** What `role` reaches: as itself, and by which of the roles it may take on further. */
  async reaches(role: RoleFact, rel: RelationFact) {
    const { access, work } = this
    const at = this.#classOf.get(rel.oid) ?? -1
    if (work.due()) await work.pause()
    const asItself = access.reach(role, rel)
    const bySwitching: Reaches['bySwitching'] = { total: 0, items: [] }
    for (const other of access.switches(role)) {
      if (work.due()) await work.pause()
      if ((this.#flag(other, at) & REACH) === 0) continue
      const more = access.held(other, rel)
      if (more === null || (asItself !== null && covers(asItself, more))) continue
      bySwitching.total++
      if (bySwitching.items.length === SWITCHES_SHOWN) continue
      const reach = access.reach(other, rel)
      if (reach !== null) bySwitching.items.push({ role: other.name, reach })
    }
    return {
      usableByName: access.schemaUsageByAnyRole(role, rel.schemaOid),
      asItself,
      bySwitching,
    }
  }

  /**
   * How far `role` gets, switching included. 0: every row whatever the policies
   * say, 1: every row (no row security), 2: policies decide, 3: no use of a
   * privilege, `null`: it does not reach the relation.
   */
  async distance(role: RoleFact, rel: RelationFact): Promise<number | null> {
    if (this.work.due()) await this.work.pause()
    const at = this.#classOf.get(rel.oid) ?? -1
    const usable = this.access.schemaUsageByAnyRole(role, rel.schemaOid)
    let nearest: number | null = null
    for (const as of this.access.acting(role)) {
      if (this.work.due()) await this.work.pause()
      const flag = this.#flag(as, at)
      if ((flag & REACH) === 0) continue
      const state = this.access.rowsState(as, rel)
      const far =
        !usable || (flag & (READ | WRITE)) === 0
          ? this.access.uses(as).has(rel.owner)
            ? 2
            : 3
          : state === 'bypassed'
            ? 0
            : state === 'policies'
              ? 2
              : 1
      nearest = Math.min(nearest ?? far, far)
    }
    return nearest
  }

  /** What `role` can do, switching included, for each class it can use by name: the bits. */
  async #inAll(role: RoleFact): Promise<Uint8Array> {
    const all = await this.everything(role)
    const usable = new Map<string, boolean>()
    for (const [i, { rel }] of this.#classes.entries()) {
      if (all[i] === 0) continue
      if (this.work.due()) await this.work.pause()
      let use = usable.get(rel.schemaOid)
      if (use === undefined) {
        use = this.access.schemaUsageByAnyRole(role, rel.schemaOid)
        usable.set(rel.schemaOid, use)
      }
      if (!use) all[i] = 0
    }
    return all
  }

  /** What `role` can do for each class, and the tables it reads past their policies another way. */
  async past(role: RoleFact): Promise<Past> {
    const { access, work } = this
    const all = await this.#inAll(role)
    const elsewhere = new Set<string>()
    for (const [i, its] of this.#classes.entries()) {
      if (((all[i] ?? 0) & READ) === 0) continue
      if (work.due()) await work.pause()
      for (const oid of its.kin) elsewhere.add(oid)
    }
    for (const as of access.acting(role)) {
      for (const at of this.#look(as)) {
        if (work.due()) await work.pause()
        if (((all[at] ?? 0) & READ) === 0 || (this.#flag(as, at) & READ) === 0) continue
        for (const view of this.#classes[at]?.views ?? []) {
          for (const table of await this.ways.leads(as, view)) elsewhere.add(table)
        }
      }
    }
    for (const oid of elsewhere) {
      const at = this.#classOf.get(oid)
      if (at !== undefined && ((all[at] ?? 0) & PAST) !== 0) elsewhere.delete(oid)
    }
    return { all, elsewhere }
  }

  /** What the policies of `rel`, a table with row security, are to the role of `past` when it reads. */
  pastState({ all, elsewhere }: Past, rel: RelationFact): DbAccessPastState {
    const flag = all[this.#classOf.get(rel.oid) ?? -1] ?? 0
    if ((flag & PAST) !== 0) return 'directly'
    if (elsewhere.has(rel.oid)) return 'elsewhere'
    return (flag & READ) !== 0 ? 'held_by_policies' : 'not_read'
  }

  async role(role: RoleFact): Promise<DbAccessRole> {
    const { access, work } = this
    const { all, elsewhere } = await this.past(role)
    const count = { reads: 0, changes: 0, past: 0 }
    for (const [i, its] of this.#classes.entries()) {
      const flag = all[i] ?? 0
      if ((flag & WRITE) !== 0) count.changes += its.count
      if ((flag & PAST) !== 0) count.past += its.count
      if ((flag & READ) !== 0) count.reads += its.count
    }

    if (work.due()) await work.pause()
    const canGrantItself = access.canGrantItself(role)
    const canSetPasswordOf = access.canSetPasswordOf(role)
    const oneStep: RoleFact[] = []
    for (const other of new Set([...canGrantItself, ...canSetPasswordOf])) {
      if (work.due()) await work.pause()
      if (access.standsOut(other)) oneStep.push(other)
    }
    return {
      name: role.name,
      login: role.login,
      usedByExponetdb: this.#own.has(role.name),
      connect: access.connects(role),
      standouts: access.standouts(role),
      canSwitchTo: nameList(access.switches(role)),
      canGrantItself: nameList(canGrantItself),
      canSetPasswordOf: nameList(canSetPasswordOf),
      oneStepFromStandingOut: nameList(oneStep),
      reads: count.reads,
      changes: count.changes,
      readsPastPolicies: count.past,
      readsPastPoliciesElsewhere: elsewhere.size,
    }
  }

  /** The other tables whose policies do not hold `role` when it reads `rel`. */
  async leadsPast(role: RoleFact, rel: RelationFact) {
    const tables = new Set<string>()
    if (this.ways.sensitive.has(rel.oid)) {
      const at = this.#classOf.get(rel.oid) ?? -1
      // One that holds the same privilege can still see more, but only through an invoker view.
      for (const as of this.access.acting(role)) {
        if (this.work.due()) await this.work.pause()
        if ((this.#flag(as, at) & READ) === 0) continue
        for (const oid of await this.ways.leads(as, rel)) if (oid !== rel.oid) tables.add(oid)
        if (!this.ways.asksCaller(rel)) break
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

  /** The roles that may execute `fn`, switching included; superusers are left out. */
  async callers(fn: FunctionFact): Promise<RoleFact[]> {
    const found: RoleFact[] = []
    for (const role of this.#ordinary) {
      if (this.work.due()) await this.work.pause()
      if (this.access.holdsByAnyRole(role, fn.acl, 'EXECUTE')) found.push(role)
    }
    return found
  }

  /** Who may read and who may change `rel`, switching included. */
  async users(rel: RelationFact): Promise<Users> {
    const at = this.#classOf.get(rel.oid) ?? -1
    let users = this.#users.get(at)
    if (users === undefined) {
      const readers: RoleFact[] = []
      const writers: RoleFact[] = []
      for (const role of this.#ordinary) {
        if (this.work.due()) await this.work.pause()
        if (!this.access.schemaUsageByAnyRole(role, rel.schemaOid)) continue
        let flags = 0
        for (const as of this.access.acting(role)) {
          if (this.work.due()) await this.work.pause()
          flags |= this.#flag(as, at)
        }
        if ((flags & READ) !== 0) readers.push(role)
        if ((flags & WRITE) !== 0) writers.push(role)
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
    for (const at of new Set(rels.map((r) => this.#classOf.get(r.oid) ?? -1))) {
      if (this.work.due()) await this.work.pause()
      if ((this.#flag(owner, at) & REACH) !== 0) return true
    }
    return false
  }
}

export async function calculation(read: AccessRead, work: Work): Promise<Calculation> {
  const c = new Calculation(read, work)
  await c.prepare()
  return c
}

export const furthest = (role: Pick<DbAccessRole, 'standouts'>): number =>
  Math.min(...role.standouts.map((s) => rank(s.kind)), Number.MAX_SAFE_INTEGER)

export async function databaseAccessView(
  target: AnswerFor,
  read: AccessRead,
  work = new Work(),
): Promise<DatabaseAccess> {
  const c = await calculation(read, work)
  const relations = [...read.facts.relations.values()]
  const roles: DbAccessRole[] = []
  for (const role of listed(read.facts)) roles.push(await c.role(role))
  return sized(
    {
      ...head(target, read),
      relations: relations.length,
      tablesWithRowSecurity: relations.filter(hasPolicies).length,
      roles: roles.sort((a, b) => furthest(a) - furthest(b) || byName(a, b)),
    },
    work,
  )
}

export const byPlace = (
  a: { readonly schema: string; readonly name: string },
  b: { readonly schema: string; readonly name: string },
) => (a.schema === b.schema ? byName(a, b) : a.schema < b.schema ? -1 : 1)

export async function roleAccessView(
  target: AnswerFor,
  read: AccessRead,
  name: string,
  work = new Work(),
): Promise<RoleAccess> {
  const { facts } = read
  const role = [...facts.roles.values()].find((r) => r.name === name)
  if (role === undefined) throw missing(facts)
  const c = await calculation(read, work)
  const { access } = c

  const everything = await c.everything(role)
  const known = new Map<string, { readonly reaches: Reaches; readonly size: number }>()
  const relations = new Bounded<RoleAccess['relations']['items'][number]>(RELATIONS_SHOWN)
  for (const rel of sortedRelations(facts)) {
    if (work.due()) await work.pause()
    if (!c.isReached(everything, rel)) continue
    if (!relations.next()) continue
    const key = reachKey(rel)
    let its = known.get(key)
    if (its === undefined) {
      const reaches = await c.reaches(role, rel)
      its = { reaches, size: await jsonLength(reaches, work, LIST_CHARACTERS) }
      known.set(key, its)
    }
    const leadsPast = await c.leadsPast(role, rel)
    const rest = { ...refOf(rel), leadsPast }
    relations.add(
      { ...rest, ...its.reaches },
      its.size + (await jsonLength(rest, work, LIST_CHARACTERS)),
    )
  }

  const acting = access.acting(role)
  const functions: RoleAccess['functions'] = { total: 0, items: [] }
  for (const fn of [...facts.functions].sort(byPlace)) {
    if (work.due()) await work.pause()
    const owner = facts.roles.get(fn.owner)
    if (owner === undefined || !access.holdsByAnyRole(role, fn.acl, 'EXECUTE')) continue
    functions.total++
    if (functions.items.length === FUNCTIONS_SHOWN) continue
    let as = role
    for (const other of acting) {
      if (work.due()) await work.pause()
      if (!access.mayExecute(other, fn)) continue
      as = other
      break
    }
    functions.items.push({
      schema: fn.schema,
      name: fn.name,
      arguments: clip(fn.args, 1024),
      owner: owner.name,
      ownerStandouts: access.standoutsAsItself(owner).map((s) => s.kind),
      trigger: fn.trigger,
      schemaUsage: access.schemaUsageByAnyRole(role, fn.schemaOid),
      bySwitchingTo: as === role ? null : as.name,
    })
  }
  return sized(
    {
      ...head(target, read),
      role: await c.role(role),
      relations: relations.list(),
      functions,
      newTables: await newTables(c, role),
    },
    work,
  )
}

/**
 * What default privileges give `role` on tables created from now on. For one
 * creating role the entry for every schema replaces PostgreSQL's own default
 * (the owner alone), and the entry of a schema is added to it.
 */
export async function newTables(c: Calculation, role: RoleFact): Promise<RoleAccess['newTables']> {
  const { access, facts, work } = c
  if (role.superuser) return []
  const creators = new Map<string, (typeof facts.defaults)[number][]>()
  for (const d of facts.defaults) {
    const entries = creators.get(d.creator)
    if (entries === undefined) creators.set(d.creator, [d])
    else entries.push(d)
  }
  const list: RoleAccess['newTables'] = []
  for (const [creator, entries] of creators) {
    const createdBy = facts.roles.get(creator)?.name
    // Its own tables, or those of a role whose rights it uses: it owns them.
    if (createdBy === undefined || access.uses(role).has(creator)) continue
    const everywhere = entries.find((e) => e.schema === null)
    for (const e of [everywhere, ...entries.filter((x) => x.schema !== null)]) {
      if (work.due()) await work.pause()
      if (e === undefined) continue
      const privileges = access.privileges.filter(
        (p) =>
          access.holds(role, e.acl, p) ||
          (everywhere !== undefined && access.holds(role, everywhere.acl, p)),
      )
      if (privileges.length > 0) list.push({ createdBy, schema: e.schema, privileges })
    }
  }
  return list
}

export async function relationAccessView(
  target: AnswerFor,
  read: AccessRead,
  qualifiedName: string,
  work = new Work(),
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
  const c = await calculation(read, work)
  const { access, ways } = c

  const reaching: { role: RoleFact; distance: number }[] = []
  for (const role of listed(facts)) {
    const distance = await c.distance(role, rel)
    if (distance !== null) reaching.push({ role, distance })
  }
  reaching.sort((a, b) => a.distance - b.distance || byName(a.role, b.role))
  const roles = new Bounded<RelationAccess['roles']['items'][number]>(ROLES_SHOWN)
  for (const { role } of reaching) {
    if (!roles.next()) continue
    const item = { role: role.name, login: role.login, ...(await c.reaches(role, rel)) }
    roles.add(item, await jsonLength(item, work, LIST_CHARACTERS))
  }

  const parents = ways.parents(rel)
  const children = ways.children(rel)
  const sharing = ways.sharingChildren(rel)
  // A query of any of these holds rows of the relation.
  const family = [rel, ...parents, ...children, ...sharing]
  const targets = new Set(family.map((r) => r.oid))
  const over = ways.viewsOver(family)
  const views: RelationAccess['views'] = { total: 0, items: [] }
  for (const view of over) {
    for (const way of await ways.waysTo(view, targets)) {
      views.total++
      if (views.items.length === WAYS_SHOWN) continue
      views.items.push({
        ...refOf(view),
        on: refOf(way.on),
        runsAs: way.copy ? 'copy' : way.as === null ? 'caller' : 'owner',
        rightsOf: way.as?.name ?? null,
        // Who filled a copy, and when, is not in the catalog.
        rows: way.copy || way.as === null ? null : access.rowsState(way.as, way.on),
        through: way.through().map(refOf),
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
      callers: nameList(await c.callers(fn)),
      everyRole: fn.acl.get(PUBLIC_OID)?.has('EXECUTE') === true,
    })
  }

  const nameOf = (oid: string | undefined) => facts.roles.get(oid ?? '')?.name ?? oid ?? ''
  return sized(
    {
      ...head(target, read),
      relation: {
        ...refOf(rel),
        owner: nameOf(rel.owner),
        schemaOwner: nameOf(facts.schemas.get(rel.schemaOid)?.owner),
        rowSecurity: rel.rowSecurity,
        forced: rel.forced,
      },
      roles: roles.list(),
      views,
      parents: await c.relatives(parents),
      children: await c.relatives(children),
      sharesChildren: await c.relatives(sharing),
      functions,
    },
    work,
  )
}
