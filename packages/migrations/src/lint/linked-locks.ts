import {
  BUILT_IN_TYPES,
  DURATION_ORDER,
  LOCK_ORDER,
  type LockFact,
  type LockMode,
  lockedRelation,
  lockName,
  type RelationLinks,
  type StatementDetails,
  type StatementFacts,
  stronger,
  type TableReach,
  worstSeverity,
} from '@exponetdb/postgres/parser'
import { LiveTables, type Name, push, type TargetSize } from './live-tables.ts'

/**
 * The locks a statement takes on relations it does not name, from the links the target has
 * (analysis.md §3): the other side of a foreign key that goes, comes with a partition or is
 * built again, the tables a `TRUNCATE … CASCADE` empties, the parent and the default partition
 * of a partition. Every rule here was measured with `pg_locks` (`second-table-locks.int.test.ts`).
 */

type ForeignKey = RelationLinks['foreignKeys'][number]
type Held = {
  readonly mode: LockMode
  /** The statement that took a lock nobody can write beside. */
  readonly since: TableReach['heldSince']
}

const EXCLUSIVE = { mode: 'ACCESS EXCLUSIVE', duration: 'brief', severity: 'high' } as const
/**
 * Whether the lock counts as held against writers until COMMIT (`lock_held_across_slow_statement`).
 * LOCK TABLE names its mode, and SHARE and EXCLUSIVE keep every writer out like the other two.
 */
export const keepsWritersOut = (s: StatementFacts, mode: string): boolean =>
  mode === 'ACCESS EXCLUSIVE' ||
  mode === 'SHARE ROW EXCLUSIVE' ||
  (s.type === 'LockStmt' && (mode === 'SHARE' || mode === 'EXCLUSIVE'))

const NO_WRITES = { mode: 'SHARE ROW EXCLUSIVE', duration: 'brief', severity: 'medium' } as const

/**
 * Whether the statement can bring, take or change what its text does not name: code, an
 * extension, a schema that is renamed.
 */
export function uncertain(s: StatementFacts): boolean {
  return (
    s.procedural ||
    s.compatibility.includes('unknown') ||
    s.type === 'CreateExtensionStmt' ||
    (s.type === 'RenameStmt' &&
      s.details.renamedTo === undefined &&
      s.details.domain === undefined &&
      s.locks.length === 0)
  )
}

/** Whether the foreign keys of the target, or the tables that have them, change. */
function changesKeys(s: StatementFacts): boolean {
  return (
    uncertain(s) ||
    s.type === 'RenameStmt' ||
    s.type === 'DropStmt' ||
    s.details.droppedConstraints !== undefined ||
    s.details.dropColumn === true ||
    s.details.typeChange === true ||
    s.details.partitionOf !== undefined ||
    s.details.inherits !== undefined
  )
}

/** As many tables as one statement adds by name; the rest is counted. */
const MAX_LINKED = 100

export class LinkedLocks {
  readonly #links: RelationLinks | undefined
  readonly #from = new Map<string, ForeignKey[]>()
  readonly #to = new Map<string, ForeignKey[]>()
  readonly #tables: LiveTables
  /** Views that earlier statements of the request can have made; null once nobody can tell. */
  #made: Set<string> | null = new Set()
  readonly #checked = new Set<string>()
  readonly #computed = new Set<string>()
  /** The domains made from a domain. */
  readonly #derived = new Map<string, string[]>()
  /** False once a domain can have changed without a trace here, or when the target told none. */
  #domainsKnown: boolean
  /** The types of the target and of the request; one that is not here can be anything. */
  readonly #types = new Map<string, 'plain' | 'row' | 'domain'>()
  /** False once the request changed a foreign key, or what has one. */
  #keysKnown = true

  constructor(relations: ReadonlyMap<string, TargetSize>, links?: RelationLinks | null) {
    this.#tables = new LiveTables(relations, links)
    this.#links = links ?? undefined
    this.#domainsKnown = links !== null
    for (const fk of links?.foreignKeys ?? []) {
      push(this.#from, fk.from, fk)
      push(this.#to, fk.to, fk)
    }
    for (const [name, kind] of links?.types ?? []) this.#types.set(name, kind)
    for (const d of links?.derivedDomains ?? []) push(this.#derived, d.base, d.domain)
    for (const d of links?.checkedDomains ?? []) this.#checked.add(d)
    for (const d of links?.computedDomains ?? []) this.#computed.add(d)
  }

  /** The statements of one file, in order, with the locks the target's links add. */
  apply(
    statements: readonly StatementFacts[],
    searchPath: readonly string[],
  ): readonly StatementFacts[] {
    const links = this.#links
    const held = new Map<string, Held>()
    let unsure = false
    return statements.map((statement) => {
      const s = this.#withoutRows(this.#withDomains(statement, searchPath), searchPath)
      let locks = s.locks
      if (links !== undefined) {
        const gone =
          s.type === 'ViewStmt' && locks.length > 0 && !this.#canBeThere(s, links, searchPath)
        this.#note(s, searchPath)
        const more = this.#linked(s, searchPath)
        if (gone || more.length > 0) locks = this.#merged(gone ? [] : locks, more, searchPath)
      }
      const table = locks[0] === undefined ? null : lockedRelation(locks[0].on)
      const on = table === null ? '' : this.#resolve(table, searchPath)
      // Nothing is looked up in the other table for a new one without rows.
      if (s.details.foreignKeys !== undefined && this.#tables.isEmpty(on)) {
        locks = locks.map((l, i) => (i === 0 ? l : { ...l, duration: 'brief' }))
      }
      const reach = locks.map((l) => this.#reach(s, l, held, unsure, searchPath))
      const ready = this.#keysReady(s, searchPath)
      locks.forEach((l, i) => {
        const on = reach[i]?.table
        if (on === undefined) return
        const known = held.get(on)
        const strong = keepsWritersOut(s, l.mode)
        held.set(on, {
          mode: stronger(LOCK_ORDER, known?.mode ?? l.mode, l.mode),
          since:
            known?.since ?? (strong ? { statement: s.index, on: this.#tables.name(on) } : null),
        })
      })
      unsure ||=
        uncertain(s) ||
        s.type === 'ReindexStmt' ||
        s.objects.some((o) => o.kind === 'index' && o.action !== 'create') ||
        locks.some((l) => lockedRelation(l.on) === null)
      const loses = this.#loses(s, on)
      this.#noteKeys(s, on, searchPath)
      this.#tables.note(s, searchPath, uncertain(s))
      this.#noteTypes(s, searchPath)
      if (uncertain(s)) this.#domainsKnown = false
      if (changesKeys(s)) this.#keysKnown = false
      return {
        ...s,
        locks,
        reach,
        details: {
          ...s.details,
          ...(ready ? { foreignKeysReady: true } : {}),
          ...(loses === undefined ? {} : { loses }),
        },
      }
    })
  }

  /** The columns and constraints that go, with the tables that lose them. */
  #loses(s: StatementFacts, table: string): StatementDetails['loses'] {
    const gone = s.objects.filter(
      (o) => o.action === 'drop' && (o.kind === 'column' || o.kind === 'constraint'),
    )
    if (gone.length === 0) return undefined
    return {
      tables: [...this.#tree(table)],
      columns: gone.filter((o) => o.kind === 'column').map((o) => o.name),
      constraints: gone.filter((o) => o.kind === 'constraint').map((o) => o.name),
    }
  }

  /** The foreign keys the statement adds and drops, for the statements after it. */
  #noteKeys(s: StatementFacts, table: string, searchPath: readonly string[]): void {
    const drop = (gone: (fk: ForeignKey) => boolean, on: string) => {
      for (const fk of this.#from.get(on) ?? []) {
        if (!gone(fk)) continue
        this.#to.set(
          fk.to,
          (this.#to.get(fk.to) ?? []).filter((k) => k !== fk),
        )
      }
      this.#from.set(
        on,
        (this.#from.get(on) ?? []).filter((fk) => !gone(fk)),
      )
    }
    for (const c of s.details.droppedConstraints ?? []) {
      for (const t of this.#tree(table)) drop((fk) => fk.name === c.name, t)
    }
    for (const o of s.objects) {
      if (o.action !== 'drop') continue
      if (o.kind === 'column') drop((fk) => fk.columns.includes(o.name), table)
      if (o.kind === 'table') {
        for (const t of this.#tree(this.#resolve(o, searchPath))) {
          drop(() => true, t)
          for (const fk of this.#to.get(t) ?? []) {
            this.#from.set(
              fk.from,
              (this.#from.get(fk.from) ?? []).filter((k) => k !== fk),
            )
          }
          this.#to.delete(t)
        }
      }
    }
    for (const added of s.details.foreignKeys ?? []) {
      if (added.to === null) continue
      const fk: ForeignKey = {
        from: table,
        to: this.#resolve(added.to, searchPath),
        name: added.name,
        inherited: false,
        columns: added.columns,
        referenced: added.referenced ?? [],
        key: '',
      }
      push(this.#from, fk.from, fk)
      push(this.#to, fk.to, fk)
    }
  }

  /** What the lock is on: the rows behind it, and who holds it already. */
  #reach(
    s: StatementFacts,
    lock: LockFact,
    held: ReadonlyMap<string, Held>,
    unsure: boolean,
    searchPath: readonly string[],
  ): TableReach {
    const ref = lockedRelation(lock.on)
    if (ref === null) {
      return {
        bytes: null,
        indexBytes: null,
        rows: null,
        held: null,
        heldSince: null,
        unsure,
        adopted: false,
      }
    }
    const tables = this.#tables
    const id = tables.id(ref, searchPath)
    // A lock on a table with partitions or heirs is one on each of them, and the other way round
    // whoever reads the table waits for the one of them that is locked.
    let mode: LockMode | null = null
    let since: TableReach['heldSince'] = null
    const below = tables.below(id)
    for (const [on, by] of held) {
      // Nobody else sees a new partition before COMMIT: its lock keeps nobody off its table.
      const part = below.has(on) && !tables.isNew(on)
      if (on !== id && !part && !tables.below(on).has(id)) continue
      mode = mode === null ? by.mode : stronger(LOCK_ORDER, mode, by.mode)
      if (by.since !== null && (since === null || by.since.statement < since.statement)) {
        since = by.since
      }
    }
    const index = s.details.createIndex !== undefined || s.details.buildsIndex === true
    return {
      ...tables.size(id, index && s.details.checksRows !== true),
      table: id,
      partitioned: tables.isPartitioned(id),
      held: mode,
      heldSince: since,
      empty: tables.isEmpty(id),
      // Whoever writes through a view waits for the tables behind it.
      unsure: unsure || (s.details.dataChange !== undefined && tables.isView(id)),
      adopted: tables.adopted(id),
    }
  }

  /**
   * PostgreSQL writes a table again for a new column whose type is a domain with a constraint,
   * also when the column stays null, and for one with a volatile default
   * (`row-work.int.test.ts`).
   */
  #withDomains(facts: StatementFacts, searchPath: readonly string[]): StatementFacts {
    let s = facts
    const among = (domains: ReadonlySet<string>, n: Name) =>
      this.#candidates(n, searchPath).some((c) => domains.has(lockName(c)))
    const made = s.details.domain
    if (made !== undefined) {
      // A domain that is renamed leaves its old name here: one name too many does no harm.
      const names = this.#candidates(made, searchPath).map(lockName)
      const from = made.from
      if (made.checked || (from !== null && among(this.#checked, from))) {
        const reached = new Set(names)
        for (const n of reached) for (const d of this.#derived.get(n) ?? []) reached.add(d)
        for (const n of reached) this.#checked.add(n)
      }
      if (from !== null) {
        // What is made from the old name of a renamed domain is reached through it.
        for (const base of this.#candidates(from, searchPath).map(lockName)) {
          const old = this.#derived.get(base) ?? []
          this.#derived.set(base, [...old, ...names])
          if (made.renamed === true) {
            for (const n of names) this.#derived.set(n, [...(this.#derived.get(n) ?? []), base])
          }
        }
      }
      if (made.computed ?? (from !== null && among(this.#computed, from))) {
        for (const n of names) this.#computed.add(n)
      }
    }
    const [own, ...others] = s.locks
    const added = s.details.addedColumnTypes ?? []
    const types = added.filter((t) => this.#kind(t, searchPath) !== 'plain')
    const rowTyped = [...types, ...(s.details.changedColumnTypes ?? [])]
      .filter((t) => this.#kind(t, searchPath) !== 'plain')
      .flatMap((t) => t.column ?? [])
    if (rowTyped.length > 0) s = { ...s, details: { ...s.details, rowTyped } }
    const checked = types.some((t) => among(this.#checked, t))
    const computed = types.some((t) => !t.hasDefault && among(this.#computed, t))
    const rewrite = { duration: 'rewrite', severity: 'critical' } as const
    if (own === undefined) return s
    if (!(checked || computed)) {
      const open = types.some((t) => this.#kind(t, searchPath) !== 'row')
      if (this.#domainsKnown || !open || s.rewrite === 'table') return s
      // The type may be a domain nobody here knows.
      return {
        ...s,
        rewrite: 'possible',
        details: {
          ...s.details,
          typeUnknown: true,
          ...(s.details.whenNotNullProven === undefined ? {} : { whenNotNullProven: rewrite }),
        },
        locks: [{ ...own, mode: 'ACCESS EXCLUSIVE', ...rewrite }, ...others],
      }
    }
    return {
      ...s,
      rewrite: 'table',
      compatibility: [...s.compatibility, 'data_rewrite'],
      details: {
        ...s.details,
        ...(checked ? { addsCheckedDomain: true } : {}),
        ...(computed ? { volatileDefault: true } : {}),
        ...(s.details.whenNotNullProven === undefined ? {} : { whenNotNullProven: rewrite }),
      },
      locks: [{ ...own, mode: 'ACCESS EXCLUSIVE', ...rewrite }, ...others],
    }
  }

  /** An index or key of `ONLY` a partitioned table is an entry in the catalog. */
  #withoutRows(s: StatementFacts, searchPath: readonly string[]): StatementFacts {
    const [own, ...others] = s.locks
    const { needsDistinctRows: key, ...details } = s.details
    if (own === undefined) return s
    const split = (n: Name) => this.#tables.isPartitioned(this.#resolve(n, searchPath))
    if (details.createIndex?.only === true && split(details.createIndex.table)) {
      const lock = { ...own, duration: 'brief', severity: 'medium' } as const
      return { ...s, details, locks: [lock, ...others] }
    }
    // PostgreSQL refuses the constraints that would read rows beside it.
    if (s.type === 'AlterTableStmt' && details.onlyItself && key !== undefined && split(key)) {
      const lock = { ...own, duration: 'brief', severity: 'high' } as const
      return {
        ...s,
        details: { ...details, buildsIndex: false, constraintValidated: false },
        locks: [lock, ...others],
      }
    }
    return s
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
    // The statement's own locks keep the name it wrote; the others are ids until here.
    const named = out.map((l, i) => (i < own.length ? l : { ...l, on: this.#tables.name(l.on) }))
    if (left > 0) named.push({ ...EXCLUSIVE, on: `${left} more locks on linked tables` })
    return named
  }

  #candidates(n: Name, searchPath: readonly string[]): Name[] {
    return n.schema !== null ? [n] : searchPath.map((schema) => ({ schema, name: n.name }))
  }

  /** The id of the relation a name means now ({@link LiveTables}). */
  #resolve(n: Name, searchPath: readonly string[]): string {
    return this.#tables.id(n, searchPath)
  }

  /** `pg_catalog` comes first in every search path that does not name it. */
  #kind(t: Name, searchPath: readonly string[]): 'plain' | 'row' | 'domain' | undefined {
    if ((t.schema ?? 'pg_catalog') === 'pg_catalog' && BUILT_IN_TYPES.has(t.name)) return 'plain'
    for (const c of this.#candidates(t, searchPath)) {
      const kind = this.#types.get(lockName(c))
      if (kind !== undefined) return kind
    }
    return undefined
  }

  #noteTypes(s: StatementFacts, searchPath: readonly string[]): void {
    const made = s.details.domain
    const known = made?.from == null ? undefined : this.#kind(made.from, searchPath)
    if (made !== undefined) {
      const [name] = this.#candidates(made, searchPath)
      const kind = made.renamed === true ? known : 'domain'
      if (name !== undefined && kind !== undefined) this.#types.set(lockName(name), kind)
    }
    const row = s.type === 'CompositeTypeStmt'
    if (!row && s.type !== 'CreateEnumStmt' && s.type !== 'CreateRangeStmt') return
    for (const o of s.objects) {
      const [name] = this.#candidates(o, searchPath)
      if (o.kind === 'type' && name !== undefined) {
        this.#types.set(lockName(name), row ? 'row' : 'plain')
      }
    }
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
    // A schema can be made with its views.
    if (uncertain(s) || s.type === 'CreateSchemaStmt') {
      this.#made = null
      return
    }
    const names: Name[] = s.objects.filter((o) => o.kind === 'view' && o.action === 'create')
    if (renamed !== undefined) names.push(renamed)
    for (const n of names) {
      for (const c of this.#candidates(n, searchPath)) this.#made.add(lockName(c))
    }
  }

  /** Whether every partition has the foreign keys the statement adds to their table. */
  #keysReady(s: StatementFacts, searchPath: readonly string[]): boolean {
    const { foreignKeys, checksRows, buildsIndex } = s.details
    const table = s.locks[0] === undefined ? null : lockedRelation(s.locks[0].on)
    if (foreignKeys === undefined || table === null) return false
    if (checksRows === true || buildsIndex === true || !this.#keysKnown) return false
    const partitions = this.#tables.partitions(this.#resolve(table, searchPath))
    return foreignKeys.every((added) => {
      const to = added.to === null ? null : this.#resolve(added.to, searchPath)
      const pairs = added.columns.map((c, i) => `${c}=${added.referenced?.[i]}`)
      return partitions.every((p) =>
        (this.#from.get(p) ?? []).some((fk) => {
          const has = fk.takenOver
          if (has === undefined || !has.valid || fk.to !== to || has.rule !== added.rule) {
            return false
          }
          if (has.pairs.length !== added.columns.length) return false
          return added.referenced === null
            ? has.primary && added.columns.every((c, i) => has.pairs[i]?.startsWith(`${c}=`))
            : pairs.every((pair) => has.pairs.includes(pair))
        }),
      )
    })
  }

  /** The table and everything that inherits from it, partitions too. */
  #tree(table: string): Set<string> {
    return new Set([table, ...this.#tables.below(table)])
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
        const of = this.#tables.parent(name(o))
        if (of !== undefined) {
          brief(of)
          const other = this.#tables.defaultPartition(of)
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
    // Every row is looked up in the referenced table; nobody waits for that.
    for (const c of s.details.validatesConstraints ?? []) {
      for (const fk of this.#from.get(name(c.table)) ?? []) {
        if (fk.name === c.name)
          out.push({ mode: 'ROW SHARE', on: fk.to, duration: 'scan', severity: 'none' })
      }
    }
    // PostgreSQL 18 reads both tables for a foreign key that is enforced from now on.
    const enforces = s.details.enforces
    if (enforces !== undefined && s.locks[0] !== undefined) {
      const table = lockedRelation(s.locks[0].on)
      for (const fk of table === null ? [] : (this.#from.get(name(table)) ?? [])) {
        if (fk.name !== enforces.name) continue
        out.push(
          enforces.on
            ? { ...NO_WRITES, on: fk.to, duration: 'scan', severity: 'high' }
            : { ...EXCLUSIVE, on: fk.to },
        )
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
          : [...this.#tree(name(table))]
              .slice(1)
              .filter((t) => this.#tables.parent(t) !== undefined)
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
    const other = this.#tables.defaultPartition(parent)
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
      if (tables.has(this.#tables.parent(fk.from) ?? '')) continue
      const light = change.bound || change.concurrent === true
      out.push({ ...(light ? NO_WRITES : EXCLUSIVE), on: fk.from })
    }
  }
}
