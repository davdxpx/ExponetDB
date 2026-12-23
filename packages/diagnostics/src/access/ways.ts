import type { AccessFacts, RelationFact, RoleFact } from './facts.ts'
import { type AccessResolver, hasPolicies } from './resolve.ts'

type Edges = ReadonlyMap<string, readonly string[]>

function reversed(edges: Edges): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const [from, tos] of edges) {
    for (const to of tos) {
      const list = map.get(to)
      if (list === undefined) map.set(to, [from])
      else list.push(from)
    }
  }
  return map
}

/** Everything reached from `start` over `edges`, nearest first, `start` included. */
function closure(edges: Edges, start: Iterable<string>): Set<string> {
  const found = new Set(start)
  for (const oid of found) for (const next of edges.get(oid) ?? []) found.add(next)
  return found
}

/** Reading `rel` with the rights of `as` (`null`: whoever asks), or from a copy. */
interface Step {
  readonly rel: RelationFact
  readonly as: RoleFact | null
  readonly copy: boolean
  readonly from: Step | null
}

/** One way a view leads to a relation. */
export interface ViewWay {
  readonly on: RelationFact
  readonly as: RoleFact | null
  readonly copy: boolean
  /** The views between, nearest to the first one first. */
  readonly through: readonly RelationFact[]
}

/**
 * The ways to rows that do not name their table: views, materialized views,
 * parents and partitions. PostgreSQL checks a relation as the owner of the view
 * that names it, or, for a security_invoker view, as the role that runs the query;
 * a materialized view holds a copy, and no policy of a table covers a copy.
 */
export class Ways {
  readonly #access: AccessResolver
  readonly #facts: AccessFacts
  readonly #readBy: Edges
  readonly #children: Edges
  /** Relations whose rows can differ by the role that asks: tables, and what has an invoker view on the way. */
  readonly #asksCaller: Set<string>
  readonly #kinWithPolicies = new Map<string, readonly string[]>()
  readonly #leads = new Map<string, ReadonlySet<string>>()
  /** Relations through which rows of some other table with row security can be read. */
  readonly sensitive: ReadonlySet<string>

  constructor(access: AccessResolver) {
    this.#access = access
    this.#facts = access.facts
    this.#readBy = reversed(this.#facts.viewReads)
    this.#children = reversed(this.#facts.parents)
    const held = [...this.#facts.relations.values()].filter(hasPolicies).map((r) => r.oid)
    const family = new Set([
      ...closure(this.#facts.parents, held),
      ...closure(this.#children, held),
    ])
    this.sensitive = closure(this.#readBy, family)
    const asking = [...this.#facts.relations.values()].filter(
      (r) => r.securityInvoker || (r.kind !== 'view' && r.kind !== 'materialized_view'),
    )
    this.#asksCaller = new Set(asking.map((r) => r.oid))
    const above = asking.filter((r) => r.securityInvoker).map((r) => r.oid)
    for (const oid of closure(this.#readBy, above)) this.#asksCaller.add(oid)
  }

  #relations(oids: Iterable<string>): RelationFact[] {
    return [...oids].flatMap((oid) => this.#facts.relations.get(oid) ?? [])
  }

  parents(rel: RelationFact): RelationFact[] {
    return this.#relations(closure(this.#facts.parents, [rel.oid])).slice(1)
  }

  children(rel: RelationFact): RelationFact[] {
    return this.#relations(closure(this.#children, [rel.oid])).slice(1)
  }

  /** Every view that reads one of `rels`, directly or through others, nearest first. */
  viewsOver(rels: readonly RelationFact[]): RelationFact[] {
    const start = rels.map((r) => r.oid)
    return this.#relations(closure(this.#readBy, start)).slice(start.length)
  }

  /** The other tables with row security whose rows a query of the table `rel` can hold. */
  #kin(rel: RelationFact): readonly string[] {
    let kin = this.#kinWithPolicies.get(rel.oid)
    if (kin === undefined) {
      kin = [...this.parents(rel), ...this.children(rel)].filter(hasPolicies).map((r) => r.oid)
      this.#kinWithPolicies.set(rel.oid, kin)
    }
    return kin
  }

  /** Every step of a read of `start`, each once. */
  *#steps(start: Step, follow: (step: Step) => boolean): Generator<Step> {
    const queue: Step[] = [start]
    const seen = new Set<string>()
    for (const step of queue) {
      const key = `${step.rel.oid}/${step.as?.oid ?? ''}/${step.copy}`
      if (seen.has(key)) continue
      seen.add(key)
      yield step
      const { rel, copy } = step
      if ((rel.kind !== 'view' && rel.kind !== 'materialized_view') || !follow(step)) continue
      // Within a copy nothing is checked any more; it names the owner who refreshes it.
      // A security_invoker view reads as whoever runs the query, not as the owner of a view above it.
      const as = copy
        ? step.as
        : rel.kind === 'view' && rel.securityInvoker
          ? start.as
          : (this.#facts.roles.get(rel.owner) ?? null)
      const filled = copy || rel.kind === 'materialized_view'
      for (const next of this.#relations(this.#facts.viewReads.get(rel.oid) ?? [])) {
        queue.push({ rel: next, as, copy: filled, from: step })
      }
    }
  }

  /**
   * The tables with row security of which `role`, reading `rel` as itself, gets
   * rows that no policy of the table holds back. `rel` itself is among them
   * when its policies do not hold the role. The caller has checked that the
   * role may read `rel`.
   */
  leads(role: RoleFact, rel: RelationFact): ReadonlySet<string> {
    // Without an invoker view on the way a view shows everybody the same.
    const key = `${rel.oid}/${this.#asksCaller.has(rel.oid) ? role.oid : ''}`
    let found = this.#leads.get(key)
    if (found === undefined) {
      const tables = new Set<string>()
      const start: Step = { rel, as: role, copy: false, from: null }
      // A view whose owner may not read what it names fails for everybody.
      const readable = (s: Step) =>
        s === start || s.copy || (s.as !== null && this.#access.selects(s.as, s.rel))
      for (const step of this.#steps(start, readable)) {
        if (step.rel.kind === 'view' || step.rel.kind === 'materialized_view') continue
        if (step.as === null || !readable(step)) continue
        if (!step.copy && this.#access.rows(step.as, step.rel).state === 'policies') continue
        if (hasPolicies(step.rel)) tables.add(step.rel.oid)
        for (const oid of this.#kin(step.rel)) tables.add(oid)
      }
      found = tables
      this.#leads.set(key, found)
    }
    return found
  }

  /** Each way `view` leads to one of `targets`, once per outcome, shortest first. */
  waysTo(view: RelationFact, targets: ReadonlySet<string>): ViewWay[] {
    const ways: ViewWay[] = []
    const start: Step = { rel: view, as: null, copy: false, from: null }
    for (const step of this.#steps(start, () => true)) {
      if (step === start || !targets.has(step.rel.oid)) continue
      const through: RelationFact[] = []
      for (let s = step.from; s !== null && s !== start; s = s.from) through.unshift(s.rel)
      ways.push({ on: step.rel, as: step.as, copy: step.copy, through })
    }
    return ways
  }
}
