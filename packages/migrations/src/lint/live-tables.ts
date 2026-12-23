import {
  lockedRelation,
  lockName,
  type ObjectRef,
  type RelationLinks,
  type StatementFacts,
} from '@exponetdb/postgres/parser'

export type Name = { readonly schema: string | null; readonly name: string }

export interface TargetSize {
  readonly relkind?: string
  readonly bytes: number | null
  readonly indexBytes?: number | null
  readonly rows: number | null
}

interface Size {
  readonly bytes: number | null
  readonly indexBytes: number | null
  readonly rows: number | null
  /** The part that is known where the whole is not. */
  readonly atLeast?: { readonly bytes: number; readonly rows: number }
}

const UNKNOWN: Size = { bytes: null, indexBytes: null, rows: null }
const NO_ROWS: Size = { bytes: 0, indexBytes: 0, rows: 0 }

/**
 * The tables of the target as the statements of a request change them: names that move, partitions
 * and heirs that come and go. Everything known about a table (its size, its foreign keys, the locks
 * held on it) hangs on its id: the name it had on the target, or a new one for a table the request
 * makes.
 */
export class LiveTables {
  readonly #relations: ReadonlyMap<string, TargetSize>
  readonly #views: ReadonlySet<string>
  /** A name that changed its meaning, and the id behind it; null when nothing is left there. */
  readonly #ids = new Map<string, string | null>()
  /** The name of an id that has another one now. */
  readonly #names = new Map<string, string>()
  readonly #parents = new Map<string, string[]>()
  readonly #children = new Map<string, string[]>()
  readonly #partitioned = new Set<string>()
  /** Tables that others inherit from. */
  readonly #elders = new Set<string>()
  readonly #default = new Map<string, string>()
  /** Tables whose tree is not the one of the target any more. */
  readonly #relinked = new Set<string>()
  /** The trees asked for, and the sum of their sizes: a change of the tree changes both. */
  readonly #below = new Map<string, Set<string>>()
  readonly #sums = new Map<string, Sum>()
  /** New tables that are certainly empty: made here, and nothing wrote to them. */
  readonly #empty = new Set<string>()
  /** New partitioned tables whose tree code can have changed. */
  readonly #open = new Set<string>()
  /** Code ran whose effects are not known. */
  #codeRan = false
  /** The request made a trigger or a rule: a write to one table can reach another. */
  #writesSpread = false
  readonly #linksKnown: boolean
  readonly #madeViews = new Set<string>()
  /** A materialized view that is made again counts as large as the one it replaces. */
  readonly #replaces = new Map<string, string>()
  readonly #dropped = new Map<string, string>()
  readonly #plain = new Map<string, string>()
  #made = 0

  constructor(relations: ReadonlyMap<string, TargetSize>, links?: RelationLinks | null) {
    this.#relations = relations
    this.#views = links?.views ?? new Set()
    this.#linksKnown = links !== undefined && links !== null
    for (const { parent, child } of links?.inheritors ?? []) this.#link(parent, child, false)
    for (const { parent, partition, isDefault } of links?.partitions ?? []) {
      this.#link(parent, partition, true, isDefault)
    }
    this.#relinked.clear()
  }

  /** The names a reference can mean, in the order PostgreSQL looks. */
  candidates(n: Name, searchPath: readonly string[]): string[] {
    return n.schema !== null
      ? [lockName(n)]
      : searchPath.map((schema) => lockName({ schema, name: n.name }))
  }

  /** The id of the relation a name means now. */
  id(n: Name, searchPath: readonly string[]): string {
    const names = this.candidates(n, searchPath)
    const name = names.find((c) => this.#there(c)) ?? names[0] ?? lockName(n)
    const id = this.#ids.get(name)
    // Nothing known has this name: it is not the table that had it on the target.
    return id === null ? `none ${name}` : (id ?? name)
  }

  exists(n: Name, searchPath: readonly string[]): boolean {
    return this.candidates(n, searchPath).some((c) => this.#there(c))
  }

  /** The name an id has now. */
  name(id: string): string {
    return this.#names.get(id) ?? id
  }

  /** Whether the request made the table, and no table of the target became a part of it. */
  isNew(id: string): boolean {
    return isMade(id) && !this.adopted(id)
  }

  adopted(id: string): boolean {
    return isMade(id) && [...this.below(id)].some((t) => !isMade(t))
  }

  /** A table the request made and that has no row yet. */
  isEmpty(id: string): boolean {
    return this.#empty.has(id) && [...this.below(id)].every((t) => this.#empty.has(t))
  }

  isView(id: string): boolean {
    return this.#madeViews.has(id) || this.#views.has(id)
  }

  isPartitioned(id: string): boolean {
    return this.#partitioned.has(id) || this.#facts(id)?.relkind === 'p'
  }

  parent(id: string): string | undefined {
    const parent = this.#parents.get(id)?.[0]
    return parent !== undefined && this.isPartitioned(parent) ? parent : undefined
  }

  partitions(id: string): readonly string[] {
    return this.isPartitioned(id) ? (this.#children.get(id) ?? []) : []
  }

  defaultPartition(id: string): string | undefined {
    return this.#default.get(id)
  }

  /** Everything that inherits from the table, partitions too, without itself. */
  below(id: string): ReadonlySet<string> {
    const known = this.#below.get(id)
    if (known !== undefined) return known
    const out = new Set([id])
    for (const t of out) for (const c of this.#children.get(t) ?? []) out.add(c)
    out.delete(id)
    this.#below.set(id, out)
    return out
  }

  /** The size of the rows a statement on the table reaches; an index does not reach heirs. */
  size(id: string, index: boolean): Size {
    const partitioned = this.isPartitioned(id)
    const own = this.#own(id)
    if (partitioned) {
      // The target's own size counts the partitions it had there.
      if (!isMade(id) && !this.#relinked.has(id)) return own
      if (this.#open.has(id)) {
        const { bytes, rows } = this.#sum(id)
        return { ...UNKNOWN, atLeast: { bytes, rows } }
      }
      if (this.below(id).size === 0) {
        if (isMade(id)) return NO_ROWS
        if (!this.#linksKnown) return own
        return this.#codeRan ? UNKNOWN : NO_ROWS
      }
    } else if (index || !this.#elders.has(id)) return own
    const sum = this.#sum(id)
    // Without links the target's own size stands for the partitions it had there.
    const belowOnly = isMade(id) || (partitioned && this.#linksKnown)
    if (sum.members === 0) {
      if (!belowOnly) return own
      // Only new tables below: what the request wrote to them is not known.
      const noRows = !this.#codeRan && [...this.below(id)].every((t) => this.#empty.has(t))
      return noRows ? NO_ROWS : UNKNOWN
    }
    const total = (field: Field) => {
      if (sum.unknown[field] > 0) return null
      if (belowOnly) return sum[field]
      return own[field] === null ? null : sum[field] + own[field]
    }
    const atLeast = (field: Field) => sum[field] + (belowOnly ? 0 : (own[field] ?? 0))
    return {
      bytes: total('bytes'),
      indexBytes: total('indexBytes'),
      rows: total('rows'),
      atLeast: { bytes: atLeast('bytes'), rows: atLeast('rows') },
    }
  }

  #sum(id: string): Sum {
    const known = this.#sums.get(id)
    if (known !== undefined) return known
    const sum: Sum = {
      members: 0,
      bytes: 0,
      indexBytes: 0,
      rows: 0,
      unknown: { bytes: 0, indexBytes: 0, rows: 0 },
    }
    for (const t of this.below(id)) this.#count(sum, t, 1)
    this.#sums.set(id, sum)
    return sum
  }

  #count(sum: Sum, id: string, sign: 1 | -1): void {
    const partitioned = this.isPartitioned(id)
    if (isMade(id) ? !this.#open.has(id) : partitioned && this.#linksKnown) return
    const size = isMade(id) ? UNKNOWN : this.#own(id)
    sum.members += sign
    for (const field of FIELDS) {
      const value = size[field]
      if (value === null) sum.unknown[field] += sign
      else sum[field] += sign * value
    }
  }

  #own(id: string): Size {
    const facts = this.#facts(id)
    return facts === undefined
      ? UNKNOWN
      : { bytes: facts.bytes, indexBytes: facts.indexBytes ?? null, rows: facts.rows }
  }

  /** What the statement does to names and trees, for the statements after it. */
  note(s: StatementFacts, searchPath: readonly string[], uncertain: boolean): void {
    const { renamedTo, partitionOf, inherits, createdTable } = s.details
    const partition =
      partitionOf === undefined ? undefined : this.id(partitionOf.parent, searchPath)
    const elder = inherits === undefined ? undefined : this.id(inherits.parent, searchPath)
    for (const o of s.objects) {
      if (o.table !== undefined || !RELATIONS.has(o.kind)) continue
      if (o.action === 'drop') this.#drop(o, s.cascade, searchPath)
      if (o.action === 'create') this.#create(o, s, searchPath)
      if (o.action === 'rename' && renamedTo !== undefined) this.#rename(o, renamedTo, searchPath)
    }
    if (partitionOf !== undefined && partition !== undefined) {
      const child =
        partitionOf.attached ?? (partitionOf.bound ? createdTable : partitionOf.detached)
      if (child !== undefined && partitionOf.bound) {
        this.#link(partition, this.id(child, searchPath), true, partitionOf.isDefault === true)
      } else if (child !== undefined) this.#unlink(partition, this.id(child, searchPath))
    }
    if (inherits !== undefined && elder !== undefined) {
      const heir = this.id(inherits.heir, searchPath)
      if (inherits.ends) this.#unlink(elder, heir)
      else this.#link(elder, heir, false)
    }
    this.#noteWrites(s, searchPath, uncertain)
    if (!uncertain) return
    this.#codeRan = true
    for (const id of this.#partitioned) if (isMade(id)) this.#open.add(id)
    this.#sums.clear()
  }

  /** Ends the emptiness of every table the statement can have written to. */
  #noteWrites(s: StatementFacts, searchPath: readonly string[], uncertain: boolean): void {
    if (s.type === 'CreateTrigStmt' || s.type === 'RuleStmt') this.#writesSpread = true
    // LOCK TABLE takes the mode of a write and writes nothing.
    const written = s.locks
      .filter((l) => l.mode === 'ROW EXCLUSIVE' && s.type !== 'LockStmt')
      .map((l) => {
        const on = lockedRelation(l.on)
        return on === null ? null : this.id(on, searchPath)
      })
    if (!uncertain && written.length === 0 && s.details.dataChange === undefined) return
    // Rows also arrive through a parent, and count for it.
    const above = new Set(written.flatMap((id) => (id === null ? [] : [id])))
    for (const t of above) for (const p of this.#parents.get(t) ?? []) above.add(p)
    // Behind a view is another table, and a table of the target can have a trigger that writes
    // anywhere: its new partitions get it too.
    const anywhere =
      uncertain ||
      this.#codeRan ||
      this.#writesSpread ||
      s.details.dataChange === 'truncate' ||
      written.includes(null) ||
      [...above].some((id) => !isMade(id) || this.isView(id))
    if (anywhere) this.#empty.clear()
    for (const id of above) this.#empty.delete(id)
    for (const id of written) if (id !== null) for (const t of this.below(id)) this.#empty.delete(t)
  }

  #there(name: string): boolean {
    const id = this.#ids.get(name)
    if (id !== undefined) return id !== null
    return this.#relations.has(this.#plainName(name)) || this.#views.has(name)
  }

  #facts(id: string): TargetSize | undefined {
    const on = isMade(id) ? this.#replaces.get(id) : id
    return on === undefined ? undefined : this.#relations.get(this.#plainName(on))
  }

  #plainName(name: string): string {
    const known = this.#plain.get(name)
    if (known !== undefined) return known
    const value = plain(name)
    this.#plain.set(name, value)
    return value
  }

  #drop(n: Name, cascade: boolean, searchPath: readonly string[]): void {
    const name = this.candidates(n, searchPath).find((c) => this.#there(c))
    if (name === undefined) return
    const id = this.#ids.get(name) ?? name
    // Partitions go with their table, heirs with CASCADE.
    const gone = this.isPartitioned(id) || cascade ? [id, ...this.below(id)] : [id]
    for (const t of gone) {
      const at = this.name(t)
      this.#ids.set(at, null)
      this.#dropped.set(at, t)
    }
    for (const parent of [...(this.#parents.get(id) ?? [])]) this.#unlink(parent, id)
  }

  #create(o: ObjectRef, s: StatementFacts, searchPath: readonly string[]): void {
    const name = this.candidates(o, searchPath)[0]
    // IF NOT EXISTS and OR REPLACE keep what is there.
    const conditional = s.conditionalForm || s.conditional
    if (name === undefined || (conditional && this.#there(name))) return
    const certain = !conditional || this.#ids.get(name) === null
    this.#made += 1
    const id = `new ${this.#made} ${name}`
    this.#ids.set(name, id)
    this.#names.set(id, name)
    if (s.expectations.some((e) => e.kind === 'relation' && e.relkinds.includes('p'))) {
      this.#partitioned.add(id)
    }
    if (o.kind === 'view') this.#madeViews.add(id)
    const before = this.#dropped.get(name)
    if (
      o.kind === 'materialized_view' &&
      before !== undefined &&
      this.#facts(before)?.relkind === 'm'
    ) {
      this.#replaces.set(id, this.#replaces.get(before) ?? before)
    }
    if (s.details.createdTable !== undefined && certain) this.#empty.add(id)
  }

  #rename(from: Name, to: Name, searchPath: readonly string[]): void {
    const names = this.candidates(from, searchPath)
    const was = names.find((c) => this.#there(c))
    // With IF EXISTS nothing may have happened; the name after it means what it meant.
    if (was === undefined && this.exists(to, searchPath)) return
    const old = was ?? names[0] ?? lockName(from)
    const id = this.#ids.get(old) ?? old
    const now = lockName({
      schema: to.schema ?? lockedRelation(old)?.schema ?? null,
      name: to.name,
    })
    this.#ids.set(old, null)
    this.#ids.set(now, id)
    this.#names.set(id, now)
  }

  #link(parent: string, child: string, partition: boolean, isDefault = false): void {
    push(this.#children, parent, child)
    push(this.#parents, child, parent)
    if (partition) this.#partitioned.add(parent)
    else this.#elders.add(parent)
    if (isDefault) this.#default.set(parent, child)
    this.#changed(parent, child, 1)
  }

  #unlink(parent: string, child: string): void {
    const without = (map: Map<string, string[]>, at: string, gone: string) => {
      const known = map.get(at) ?? []
      const i = known.indexOf(gone)
      if (i >= 0) known.splice(i, 1)
    }
    without(this.#children, parent, child)
    without(this.#parents, child, parent)
    if (this.#default.get(parent) === child) this.#default.delete(parent)
    this.#changed(parent, child, -1)
  }

  /** Keeps the trees and sums that are known, instead of walking a large tree again. */
  #changed(parent: string, child: string, sign: 1 | -1): void {
    const above = new Set([parent])
    for (const t of above) for (const p of this.#parents.get(t) ?? []) above.add(p)
    for (const t of above) this.#relinked.add(t)
    if (![...above].some((t) => this.#below.has(t))) return
    const members = [child, ...this.below(child)]
    // A table with two parents can be in a tree twice: then the walk decides.
    const twice = members.some((t) => (this.#parents.get(t)?.length ?? 0) > 1)
    const left = sign < 0 && (this.#parents.get(child)?.length ?? 0) > 0
    for (const t of above) {
      const below = this.#below.get(t)
      if (twice || left || below === undefined) {
        this.#below.delete(t)
        this.#sums.delete(t)
        continue
      }
      const sum = this.#sums.get(t)
      for (const m of members) {
        const isIn = below.has(m)
        if (sign > 0) below.add(m)
        else below.delete(m)
        if (sum !== undefined && isIn === sign < 0) this.#count(sum, m, sign)
      }
    }
  }
}

const RELATIONS: ReadonlySet<string> = new Set([
  'table',
  'relation',
  'view',
  'materialized_view',
  // A foreign table that is dropped has no kind of its own.
  'other',
])

const isMade = (id: string) => id.startsWith('new ')

/** A name as the sizes of the target have it: without quotes. */
export function plain(name: string): string {
  const relation = lockedRelation(name)
  if (relation === null) return name
  return relation.schema === null ? relation.name : `${relation.schema}.${relation.name}`
}

interface Sum {
  members: number
  bytes: number
  indexBytes: number
  rows: number
  readonly unknown: Record<Field, number>
}

const FIELDS = ['bytes', 'indexBytes', 'rows'] as const
type Field = (typeof FIELDS)[number]

export function push<T>(map: Map<string, T[]>, at: string, value: T): void {
  const known = map.get(at)
  if (known === undefined) map.set(at, [value])
  else known.push(value)
}
