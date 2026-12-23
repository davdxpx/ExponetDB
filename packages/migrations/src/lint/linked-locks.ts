import {
  DURATION_ORDER,
  LOCK_ORDER,
  type LockFact,
  lockedRelation,
  lockName,
  type RelationLinks,
  type StatementFacts,
  stronger,
  worstSeverity,
} from '@exponetdb/postgres/parser'

/**
 * The locks a statement takes on relations it does not name, from the links the target has
 * (analysis.md §3): the other side of a foreign key that goes, comes with a partition or is
 * built again, the tables a `TRUNCATE … CASCADE` empties, the parent and the default partition
 * of a partition. Every rule here was measured with `pg_locks` (`second-table-locks.int.test.ts`).
 */

type Name = { readonly schema: string | null; readonly name: string }
type ForeignKey = RelationLinks['foreignKeys'][number]

const EXCLUSIVE = { mode: 'ACCESS EXCLUSIVE', duration: 'brief', severity: 'high' } as const
const NO_WRITES = { mode: 'SHARE ROW EXCLUSIVE', duration: 'brief', severity: 'medium' } as const

/** As many tables as one statement adds by name; the rest is counted. */
const MAX_LINKED = 100

export class LinkedLocks {
  readonly #links: RelationLinks | undefined
  readonly #from = new Map<string, ForeignKey[]>()
  readonly #to = new Map<string, ForeignKey[]>()
  readonly #parent = new Map<string, string>()
  readonly #children = new Map<string, string[]>()
  readonly #default = new Map<string, string>()
  readonly #relations: ReadonlyMap<string, unknown>
  /** Views that earlier statements of the request can have made; null once nobody can tell. */
  #made: Set<string> | null = new Set()

  constructor(relations: ReadonlyMap<string, unknown>, links?: RelationLinks | null) {
    this.#relations = relations
    this.#links = links ?? undefined
    const add = <T>(map: Map<string, T[]>, key: string, value: T) => {
      const known = map.get(key)
      if (known === undefined) map.set(key, [value])
      else known.push(value)
    }
    for (const fk of links?.foreignKeys ?? []) {
      add(this.#from, fk.from, fk)
      add(this.#to, fk.to, fk)
    }
    for (const i of links?.inheritors ?? []) add(this.#children, i.parent, i.child)
    for (const p of links?.partitions ?? []) {
      this.#parent.set(p.partition, p.parent)
      add(this.#children, p.parent, p.partition)
      if (p.isDefault) this.#default.set(p.parent, p.partition)
    }
  }

  /** The statements of one file, in order, with the locks the target's links add. */
  apply(
    statements: readonly StatementFacts[],
    searchPath: readonly string[],
  ): readonly StatementFacts[] {
    const links = this.#links
    if (links === undefined) return statements
    return statements.map((s) => {
      const gone =
        s.type === 'ViewStmt' && s.locks.length > 0 && !this.#canBeThere(s, links, searchPath)
      this.#note(s, searchPath)
      const own = gone ? [] : s.locks
      const more = this.#linked(s, searchPath)
      if (!gone && more.length === 0) return s
      return { ...s, locks: this.#merged(own, more, searchPath) }
    })
  }

  /** One lock per relation, the strongest; the names of the statement itself come first. */
  #merged(own: readonly LockFact[], more: readonly LockFact[], path: readonly string[]) {
    const out = [...own]
    const at = new Map<string, number>()
    own.forEach((l, i) => {
      const relation = lockedRelation(l.on)
      const name = relation === null ? l.on : this.#resolve(relation, path)
      if (!at.has(name)) at.set(name, i)
    })
    let left = 0
    for (const l of more) {
      const i = at.get(l.on)
      const known = i === undefined ? undefined : out[i]
      if (i === undefined || known === undefined) {
        if (out.length - own.length >= MAX_LINKED) {
          left += 1
          continue
        }
        at.set(l.on, out.length)
        out.push(l)
        continue
      }
      out[i] = {
        on: known.on,
        mode: stronger(LOCK_ORDER, known.mode, l.mode),
        duration: stronger(DURATION_ORDER, known.duration, l.duration),
        severity: worstSeverity([l.severity, known.severity]),
      }
    }
    if (left > 0) out.push({ ...EXCLUSIVE, on: `${left} more locks on linked tables` })
    return out
  }

  #candidates(n: Name, searchPath: readonly string[]): Name[] {
    return n.schema !== null ? [n] : searchPath.map((schema) => ({ schema, name: n.name }))
  }

  /** The relation a name means on the target, or the name where the target has none. */
  #resolve(n: Name, searchPath: readonly string[]): string {
    const names = this.#candidates(n, searchPath)
    return lockName(
      names.find((c) => this.#relations.has(`${c.schema}.${c.name}`)) ?? names[0] ?? n,
    )
  }

  #canBeThere(s: StatementFacts, links: RelationLinks, searchPath: readonly string[]): boolean {
    const made = this.#made
    if (made === null) return true
    return s.locks.some((l) => {
      const relation = lockedRelation(l.on)
      return (
        relation === null ||
        this.#candidates(relation, searchPath)
          .map(lockName)
          .some((n) => links.views.has(n) || made.has(n))
      )
    })
  }

  #note(s: StatementFacts, searchPath: readonly string[]): void {
    if (this.#made === null) return
    const renamed = s.details.renamedTo
    // What else can bring a view under a name: code, an extension, a schema that is renamed or
    // made with its views, a view that is moved.
    if (
      s.procedural ||
      s.compatibility.includes('unknown') ||
      s.type === 'CreateExtensionStmt' ||
      s.type === 'CreateSchemaStmt' ||
      (s.type === 'RenameStmt' && renamed === undefined && s.locks.length === 0)
    ) {
      this.#made = null
      return
    }
    const names: Name[] = s.objects.filter((o) => o.kind === 'view' && o.action === 'create')
    if (renamed !== undefined) names.push(renamed)
    for (const n of names) {
      for (const c of this.#candidates(n, searchPath)) this.#made.add(lockName(c))
    }
  }

  /** The table and everything that inherits from it, partitions too. */
  #tree(table: string): Set<string> {
    const out = new Set([table])
    for (const t of out) for (const c of this.#children.get(t) ?? []) out.add(c)
    return out
  }

  #linked(s: StatementFacts, searchPath: readonly string[]): LockFact[] {
    const out: LockFact[] = []
    const name = (n: Name) => this.#resolve(n, searchPath)
    const brief = (on: string) => out.push({ ...EXCLUSIVE, on })
    this.#partition(s, name, out)
    for (const o of s.objects) {
      // A foreign table has no kind of its own; it can be a partition.
      const foreign = s.type === 'DropStmt' && o.kind === 'other'
      if ((o.kind === 'table' || foreign) && o.action === 'drop') {
        const tree = this.#tree(name(o))
        for (const table of tree) {
          // The referenced table knows the constraint of the partitioned table only.
          for (const fk of this.#from.get(table) ?? []) {
            if (!tree.has(fk.to) && !fk.inherited) brief(fk.to)
          }
          if (s.cascade) {
            for (const fk of this.#to.get(table) ?? []) if (!tree.has(fk.from)) brief(fk.from)
          }
        }
        const of = this.#parent.get(name(o))
        if (of !== undefined) {
          brief(of)
          const other = this.#default.get(of)
          if (other !== undefined) brief(other)
        }
      }
      if (o.kind === 'column' && o.table !== undefined) {
        const table = name(o.table)
        const rebuilt = o.action === 'alter' && s.details.typeChange === true
        if (o.action !== 'drop' && !rebuilt) continue
        const lock = (on: string) =>
          out.push({ ...EXCLUSIVE, on, duration: rebuilt ? 'scan' : 'brief' })
        for (const t of this.#tree(table)) {
          for (const fk of this.#from.get(t) ?? []) {
            if (fk.columns.includes(o.name) && !(fk.inherited && t !== table)) lock(fk.to)
          }
          if (!s.cascade && !rebuilt) continue
          for (const fk of this.#to.get(t) ?? []) {
            if (fk.referenced.includes(o.name)) lock(fk.from)
          }
        }
      }
    }
    for (const c of s.details.droppedConstraints ?? []) {
      const table = name(c.table)
      for (const fk of this.#from.get(table) ?? []) if (fk.name === c.name) brief(fk.to)
      if (s.cascade) {
        for (const fk of this.#to.get(table) ?? []) if (fk.key === c.name) brief(fk.from)
      }
    }
    if (s.type === 'TruncateStmt' && s.cascade) {
      const reached = new Set(s.objects.flatMap((o) => [...this.#tree(name(o))]))
      for (const table of reached) {
        for (const fk of this.#to.get(table) ?? []) {
          if (!reached.has(fk.from)) brief(fk.from)
          reached.add(fk.from)
        }
      }
    }
    // PostgreSQL 18 joins a new foreign key with the one a partition has, and drops its triggers.
    if (s.type === 'AlterTableStmt' && s.locks[0] !== undefined) {
      const table = lockedRelation(s.locks[0].on)
      const below =
        table === null
          ? []
          : [...this.#tree(name(table))].slice(1).filter((t) => this.#parent.has(t))
      if (below.length > 0) {
        for (const l of s.locks.slice(1)) {
          const to = lockedRelation(l.on)
          if (to === null || l.mode !== 'SHARE ROW EXCLUSIVE') continue
          const other = name(to)
          if (below.some((p) => (this.#from.get(p) ?? []).some((fk) => fk.to === other)))
            brief(other)
        }
      }
    }
    return out
  }

  /** A partition brings and takes the foreign keys of its table, on both sides. */
  #partition(s: StatementFacts, name: (n: Name) => string, out: LockFact[]): void {
    const change = s.details.partitionOf
    if (change === undefined) return
    const parent = name(change.parent)
    const other = this.#default.get(parent)
    // Its rows are read: one that belongs to the new partition refuses the statement.
    if (other !== undefined && change.concurrent !== true) {
      out.push({ ...EXCLUSIVE, on: other, duration: change.bound ? 'scan' : 'brief' })
    }
    const own = new Set<string>()
    if (change.attached !== undefined) {
      for (const t of this.#tree(name(change.attached))) {
        for (const fk of this.#from.get(t) ?? []) own.add(fk.to)
      }
    }
    for (const fk of this.#from.get(parent) ?? []) {
      // A foreign key the attached table has already becomes part of the parent's.
      out.push({ ...(own.has(fk.to) ? EXCLUSIVE : NO_WRITES), on: fk.to })
    }
    const referencing = this.#to.get(parent) ?? []
    const tables = new Set(referencing.map((fk) => fk.from))
    for (const fk of referencing) {
      // Of a partitioned table that references it only the table itself is locked.
      if (tables.has(this.#parent.get(fk.from) ?? '')) continue
      const light = change.bound || change.concurrent === true
      out.push({ ...(light ? NO_WRITES : EXCLUSIVE), on: fk.from })
    }
  }
}
