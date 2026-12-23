import type { AccessFacts, RelationFact, RoleFact } from './facts.ts'
import { type AccessResolver, hasPolicies } from './resolve.ts'
import { Work } from './work.ts'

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
  readonly through: () => readonly RelationFact[]
}

/** Steps one walk may take: a graph of views made to have more is refused. */
const STEPS_PER_WALK = 200_000
/** Tables one walk may gather over all its views. */
const TABLES_PER_WALK = 2_000_000
/** Relatives followed for one answer, all tables together: 3000 parents of one child have 9 million. */
const RELATIVES_PER_ANSWER = 2_000_000
/** Tables kept from earlier walks before they are worked out again. */
const TABLES_KEPT = 500_000

/** Sets of tables by key, forgotten as a whole when they grow too large together. */
class Kept {
  readonly #sets = new Map<string, ReadonlySet<string>>()
  #size = 0

  get(key: string): ReadonlySet<string> | undefined {
    return this.#sets.get(key)
  }

  keep(key: string, set: ReadonlySet<string>): ReadonlySet<string> {
    this.#size += set.size + 1
    if (this.#size > TABLES_KEPT) {
      this.#sets.clear()
      this.#size = set.size + 1
    }
    this.#sets.set(key, set)
    return set
  }
}

function union(sets: readonly ReadonlySet<string>[]): Set<string> {
  const all = new Set<string>()
  for (const set of sets) for (const oid of set) all.add(oid)
  return all
}

const isView = (r: RelationFact) => r.kind === 'view' || r.kind === 'materialized_view'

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
  /** Views whose rows can differ by the role that asks: an invoker view, and what is above one. */
  readonly #asksCaller: Set<string>
  readonly #work: Work
  readonly #kin = new Map<string, ReadonlySet<string>>()
  #relatives = 0
  readonly #leads = new Kept()
  /** Relations through which rows of some other table with row security can be read. */
  readonly sensitive: ReadonlySet<string>

  constructor(access: AccessResolver, work = new Work()) {
    this.#access = access
    this.#work = work
    this.#facts = access.facts
    this.#readBy = reversed(this.#facts.viewReads)
    this.#children = reversed(this.#facts.parents)
    const relations = [...this.#facts.relations.values()]
    const held = relations.filter(hasPolicies).map((r) => r.oid)
    this.sensitive = closure(this.#readBy, this.#sharing(held))
    const invokers = relations.filter((r) => r.securityInvoker).map((r) => r.oid)
    this.#asksCaller = closure(this.#readBy, invokers)
  }

  /**
   * The tables whose query returns rows that a query of `start` can return
   * too, `start` included. Rows are stored once and shown by every ancestor,
   * so a child with two parents makes each show rows of the other.
   */
  #sharing(start: readonly string[]): Set<string> {
    return closure(this.#facts.parents, closure(this.#children, start))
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

  /** Tables that share rows with `rel` through a common child and are neither parent nor child. */
  sharingChildren(rel: RelationFact): RelationFact[] {
    const known = new Set([rel, ...this.parents(rel), ...this.children(rel)])
    return this.#relations(this.#sharing([rel.oid])).filter((r) => !known.has(r))
  }

  /**
   * The other tables with row security whose rows a query of the table `rel`
   * can return. Their policies never apply to it, whatever the policies of
   * `rel` say: PostgreSQL checks the table that is named, and no other.
   */
  kinWithPolicies(rel: RelationFact): ReadonlySet<string> {
    const kin = this.#kin.get(rel.oid)
    if (kin !== undefined) return kin
    const sharing = this.#relations(this.#sharing([rel.oid]))
    this.#relatives += sharing.length
    Work.within(this.#relatives, RELATIVES_PER_ANSWER)
    const others = new Set(sharing.filter((r) => r !== rel && hasPolicies(r)).map((r) => r.oid))
    this.#kin.set(rel.oid, others)
    return others
  }

  /** Looks at every step of a read of `start` once, nearest first, and gives way to other work. */
  async #walk(start: Step, visit: (step: Step) => void): Promise<void> {
    const queue: Step[] = [start]
    const seen = new Set<string>()
    for (const step of queue) {
      if (this.#work.due()) await this.#work.pause()
      const { rel, copy } = step
      const key = `${rel.oid}/${step.as?.oid ?? ''}/${copy}`
      if (seen.has(key)) continue
      seen.add(key)
      visit(step)
      if (!isView(rel)) continue
      // A copy was filled with the rights of its own owner; within it nothing is checked any more.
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
      Work.within(queue.length, STEPS_PER_WALK)
    }
  }

  /**
   * The tables with row security of which `role`, reading `rel` as itself, gets
   * rows that no policy of the table holds back. `rel` itself is among them
   * when its policies do not hold the role. The caller has checked that the
   * role may read `rel`.
   */
  async leads(role: RoleFact, rel: RelationFact): Promise<ReadonlySet<string>> {
    return isView(rel) ? this.#leadsOfView(role, rel) : this.#leadsOfTable(role, rel)
  }

  #leadsOfTable(role: RoleFact, rel: RelationFact): ReadonlySet<string> {
    const kin = this.kinWithPolicies(rel)
    return this.#access.rowsState(role, rel) === 'bypassed' ? new Set([rel.oid, ...kin]) : kin
  }

  /** Whether what a relation leads to depends on the role that asks. */
  asksCaller(rel: RelationFact): boolean {
    return this.#asksCaller.has(rel.oid)
  }

  /**
   * A view leads where the relations it names lead, each read as its owner, or
   * as the caller for a security_invoker view. Deepest first and each view
   * once, without recursion: a ladder of views can be thousands high.
   */
  async #leadsOfView(caller: RoleFact, view: RelationFact): Promise<ReadonlySet<string>> {
    // Without an invoker view on the way a view shows everybody the same.
    const keyOf = (v: RelationFact) => `${v.oid}/${this.asksCaller(v) ? caller.oid : ''}`
    const done = new Map<string, ReadonlySet<string>>()
    const known = (v: RelationFact) => done.get(keyOf(v)) ?? this.#leads.get(keyOf(v))
    const open = new Set<string>()
    const stack = [view]
    let size = 0
    for (let v = stack.at(-1); v !== undefined; v = stack.at(-1)) {
      if (this.#work.due()) await this.#work.pause()
      if (known(v) !== undefined) {
        stack.pop()
        continue
      }
      let leads: ReadonlySet<string>
      if (v.kind === 'materialized_view') leads = this.#leadsOfCopy(v)
      else {
        const as = v.securityInvoker ? caller : this.#facts.roles.get(v.owner)
        // A view whose owner may not read what it names fails for everybody.
        const next =
          as === undefined
            ? []
            : this.#relations(this.#facts.viewReads.get(v.oid) ?? []).filter((r) =>
                this.#access.selects(as, r),
              )
        if (!open.has(v.oid)) {
          open.add(v.oid)
          // One that is open already names itself in a circle: PostgreSQL refuses to run it.
          const first = next.filter((r) => isView(r) && !open.has(r.oid) && !known(r))
          if (first.length > 0) {
            stack.push(...first)
            continue
          }
        }
        const parts = next.flatMap((r) => {
          const part = isView(r) ? known(r) : as && this.#leadsOfTable(as, r)
          return part === undefined || part.size === 0 ? [] : [part]
        })
        // One part is shared, not copied.
        const [only] = parts
        leads = parts.length === 1 && only ? only : union(parts)
        if (leads !== only) size += leads.size
      }
      Work.within(size, TABLES_PER_WALK)
      done.set(keyOf(v), leads)
      stack.pop()
    }
    for (const [key, leads] of done) this.#leads.keep(key, leads)
    return known(view) ?? new Set()
  }

  /** A copy is read without any check of what it was filled from. */
  #leadsOfCopy(copy: RelationFact): ReadonlySet<string> {
    const tables = this.#relations(closure(this.#facts.viewReads, [copy.oid])).filter(
      (r) => !isView(r),
    )
    return union([
      new Set(tables.filter(hasPolicies).map((r) => r.oid)),
      ...tables.map((r) => this.kinWithPolicies(r)),
    ])
  }

  /** Each way `view` leads to one of `targets`, once per outcome, shortest first. */
  async waysTo(view: RelationFact, targets: ReadonlySet<string>): Promise<ViewWay[]> {
    const ways: ViewWay[] = []
    const start: Step = { rel: view, as: null, copy: false, from: null }
    await this.#walk(start, (step) => {
      if (step === start || !targets.has(step.rel.oid)) return
      const through = () => {
        const views: RelationFact[] = []
        for (let s = step.from; s !== null && s !== start; s = s.from) views.push(s.rel)
        this.#access.spell(views.length)
        return views.reverse()
      }
      ways.push({ on: step.rel, as: step.as, copy: step.copy, through })
    })
    return ways
  }
}
