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
  READS,
  type Reaches,
  rank,
  usable,
  WRITES,
} from './resolve.ts'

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

function head(target: AnswerFor, { facts, observedAt }: AccessRead) {
  const limits: DbAccessLimit[] = [
    'policy_text_not_judged',
    'code_not_read',
    'connection_rules_not_read',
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

const refOf = (r: RelationFact) => ({ schema: r.schema, name: r.name, kind: r.kind })

const reachesView = (r: Reaches) => ({
  asItself: r.asItself,
  bySwitching: r.bySwitching.map((s) => ({ role: s.role.name, reach: s.reach })),
})

interface RelationClass {
  readonly rel: RelationFact
  readonly count: number
}

const aclKey = (acl: Acl) => [...acl].map(([grantee, held]) => [grantee, [...held].sort()])

/** Everything the counts of a role depend on. */
const countKey = (rel: RelationFact) => [
  rel.schemaOid,
  rel.kind,
  rel.owner,
  rel.rowSecurity,
  rel.forced,
  aclKey(rel.acl),
  [...rel.columns].map(([name, acl]) => [name, aclKey(acl)]),
]

/** Everything the whole answer for a role and a relation depends on. */
const reachKey = (rel: RelationFact) =>
  JSON.stringify([
    countKey(rel),
    rel.policies.map((p) => [p.name, p.command, p.permissive, p.roles]),
  ])

/**
 * Relations that differ in nothing the counts depend on, counted once: most
 * tables of a database share owner and access list, and the counts are asked
 * for every role.
 */
function classes(relations: readonly RelationFact[]): RelationClass[] {
  const found = new Map<string, { rel: RelationFact; count: number }>()
  for (const rel of relations) {
    const key = JSON.stringify(countKey(rel))
    const known = found.get(key)
    if (known === undefined) found.set(key, { rel, count: 1 })
    else known.count++
  }
  return [...found.values()]
}

function roleView(
  access: AccessResolver,
  role: RoleFact,
  relations: readonly RelationClass[],
): DbAccessRole {
  let reads = 0
  let changes = 0
  let readsPastPolicies = 0
  const acting = [role, ...access.switches(role)]
  for (const { rel, count } of relations) {
    const all = acting.flatMap((as) => access.reach(as, rel) ?? [])
    const reading = all.filter((r) => usable(r, READS))
    if (reading.length > 0) reads += count
    if (all.some((r) => usable(r, WRITES))) changes += count
    if (reading.some((r) => r.rows.state === 'bypassed')) readsPastPolicies += count
  }
  return {
    name: role.name,
    login: role.login,
    connect: access.connects(role),
    standouts: access.standouts(role),
    canSwitchTo: access.switches(role).map((r) => r.name),
    canGrantItself: access.canGrantItself(role).map((r) => r.name),
    reads,
    changes,
    readsPastPolicies,
  }
}

const furthest = (role: DbAccessRole): number =>
  Math.min(...role.standouts.map((s) => rank(s.kind)), Number.MAX_SAFE_INTEGER)

export function databaseAccessView(target: AnswerFor, read: AccessRead): DatabaseAccess {
  const access = new AccessResolver(read.facts)
  const relations = [...read.facts.relations.values()]
  const counted = classes(relations)
  return {
    ...head(target, read),
    relations: relations.length,
    tablesWithRowSecurity: relations.filter(hasPolicies).length,
    roles: listed(read.facts)
      .map((r) => roleView(access, r, counted))
      .sort((a, b) => furthest(a) - furthest(b) || byName(a, b)),
  }
}

export function roleAccessView(target: AnswerFor, read: AccessRead, name: string): RoleAccess {
  const { facts } = read
  const role = [...facts.roles.values()].find((r) => r.name === name)
  if (role === undefined) throw new DiagnosticsError('NOT_FOUND')
  const access = new AccessResolver(facts)
  const relations = sortedRelations(facts)
  const acting = [role, ...access.switches(role)]
  const functions = [...facts.functions]
    .sort((a, b) => (a.schema === b.schema ? byName(a, b) : a.schema < b.schema ? -1 : 1))
    .flatMap((fn) => {
      const as = acting.find((r) => access.mayCall(r, fn))
      const owner = facts.roles.get(fn.owner)
      return as === undefined || owner === undefined
        ? []
        : [
            {
              schema: fn.schema,
              name: fn.name,
              arguments: clip(fn.args, 1024),
              owner: owner.name,
              ownerStandouts: access.standoutsAsItself(owner).map((s) => s.kind),
              bySwitchingTo: as === role ? null : as.name,
            },
          ]
    })
  const known = new Map<string, Reaches>()
  const reached = relations.flatMap((rel) => {
    const key = reachKey(rel)
    const r = known.get(key) ?? access.reaches(role, rel)
    known.set(key, r)
    return r.asItself === null && r.bySwitching.length === 0
      ? []
      : [{ ...refOf(rel), ...reachesView(r) }]
  })
  return {
    ...head(target, read),
    role: roleView(access, role, classes(relations)),
    relations: { total: reached.length, items: reached.slice(0, RELATIONS_SHOWN) },
    functions: { total: functions.length, items: functions.slice(0, FUNCTIONS_SHOWN) },
    newTables: newTables(access, role),
  }
}

export const FUNCTIONS_SHOWN = 200
export const NAMES_SHOWN = 100
export const RELATIONS_SHOWN = 2000
export const ROLES_SHOWN = 500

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

export function relationAccessView(
  target: AnswerFor,
  read: AccessRead,
  qualifiedName: string,
): RelationAccess {
  const { facts } = read
  const parsed = parseQualifiedName(qualifiedName)
  const rel =
    parsed === undefined || parsed.signature !== null || parsed.parts.length !== 2
      ? undefined
      : [...facts.relations.values()].find(
          (r) => r.schema === parsed.parts[0] && r.name === parsed.parts[1],
        )
  if (rel === undefined) throw new DiagnosticsError('NOT_FOUND')
  const access = new AccessResolver(facts)
  const roles = listed(facts)
  const ordinary = roles.filter((r) => !r.superuser)
  const names = (test: (r: RoleFact) => boolean) => {
    const all = ordinary.filter(test).map((r) => r.name)
    return { total: all.length, names: all.slice(0, NAMES_SHOWN) }
  }
  const users = (r: RelationFact) => ({
    readers: names((role) => access.able(role, r, READS)),
    writers: names((role) => access.able(role, r, WRITES)),
  })
  const kin = (r: RelationFact) => ({ ...refOf(r), rowSecurity: r.rowSecurity, ...users(r) })

  const functions = facts.functions.flatMap((fn) => {
    const owner = facts.roles.get(fn.owner)
    if (owner === undefined || access.reach(owner, rel) === null) return []
    return [
      {
        schema: fn.schema,
        name: fn.name,
        arguments: clip(fn.args, 1024),
        owner: owner.name,
        callers: names((r) => [r, ...access.switches(r)].some((as) => access.mayCall(as, fn))),
        everyRole: fn.acl.get(PUBLIC_OID)?.has('EXECUTE') === true,
      },
    ]
  })

  const reaching = roles
    .flatMap((role) => {
      const r = access.reaches(role, rel)
      return r.asItself === null && r.bySwitching.length === 0 ? [] : [{ role, reaches: r }]
    })
    .sort((a, b) => distance(a.reaches) - distance(b.reaches) || byName(a.role, b.role))
    .map(({ role, reaches }) => ({
      role: role.name,
      login: role.login,
      ...reachesView(reaches),
    }))

  return {
    ...head(target, read),
    relation: {
      ...refOf(rel),
      owner: facts.roles.get(rel.owner)?.name ?? rel.owner,
      rowSecurity: rel.rowSecurity,
      forced: rel.forced,
    },
    roles: { total: reaching.length, items: reaching.slice(0, ROLES_SHOWN) },
    views: viewsOn(facts, rel).map(({ view, nearest, through }) => {
      // Whoever refreshes a copy, its query runs with the rights of its owner.
      const copy = [nearest, ...[...through].reverse(), view].find(
        (v) => v.kind === 'materialized_view',
      )
      const reader = nearest.securityInvoker ? copy : nearest
      const owner = reader === undefined ? undefined : facts.roles.get(reader.owner)
      return {
        ...refOf(view),
        runsAs: copy !== undefined ? 'copy' : reader === undefined ? 'caller' : 'owner',
        rightsOf: owner?.name ?? null,
        rows: owner === undefined ? null : access.rows(owner, rel).state,
        through: through.map(refOf),
        ...users(view),
      }
    }),
    parents: walk(facts.parents, facts, rel).map(kin),
    children: walk(reversed(facts.parents), facts, rel).map(kin),
    functions: { total: functions.length, items: functions.slice(0, FUNCTIONS_SHOWN) },
  }
}

/** 0: every row whatever the policies say, 1: every row (no row security), 2: policies decide, 3: no use of a privilege. */
function distance(r: Reaches): number {
  const all = [...(r.asItself === null ? [] : [r.asItself]), ...r.bySwitching.map((s) => s.reach)]
  const each = all.map((reach) => {
    if (!usable(reach, [...READS, ...WRITES])) return reach.owner ? 2 : 3
    if (reach.rows.state === 'bypassed') return 0
    return reach.rows.state === 'policies' ? 2 : 1
  })
  return Math.min(...each)
}

function reversed(edges: ReadonlyMap<string, readonly string[]>): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const [from, tos] of edges) {
    for (const to of tos) map.set(to, [...(map.get(to) ?? []), from])
  }
  return map
}

/** Everything reached from `rel` over `edges`, nearest first, without `rel`. */
function walk(
  edges: ReadonlyMap<string, readonly string[]>,
  facts: AccessFacts,
  rel: RelationFact,
): RelationFact[] {
  const found = new Set([rel.oid])
  for (const oid of found) for (const next of edges.get(oid) ?? []) found.add(next)
  return [...found].slice(1).flatMap((oid) => facts.relations.get(oid) ?? [])
}

/**
 * The views that read `rel`, each with the one nearest to the relation: that
 * one decides whose rights read it, whatever stands above
 * (PostgreSQL checks a relation as the owner of the view that names it, or,
 * for a security_invoker view, as the role that runs the whole query).
 * A view that reaches the relation over several nearest views is listed once
 * for each.
 */
function viewsOn(facts: AccessFacts, rel: RelationFact) {
  const readBy = reversed(facts.viewReads)
  const found: { view: RelationFact; nearest: RelationFact; through: RelationFact[] }[] = []
  for (const oid of readBy.get(rel.oid) ?? []) {
    const nearest = facts.relations.get(oid)
    if (nearest === undefined) continue
    const paths = new Map<string, RelationFact[]>([[oid, []]])
    for (const [at, through] of paths) {
      const view = facts.relations.get(at)
      if (view === undefined) continue
      found.push({ view, nearest, through })
      for (const above of readBy.get(at) ?? []) {
        if (!paths.has(above)) paths.set(above, [view, ...through])
      }
    }
  }
  return found
}
