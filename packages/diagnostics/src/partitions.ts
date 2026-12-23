import { canonicalize, type JsonObject, type JsonValue } from '@exponetdb/kernel'
import {
  type CanonicalDocument,
  type CanonicalEntry,
  compareEntries,
  type DocumentDiff,
  diffDocuments,
  entryId,
} from '@exponetdb/postgres'
import { displayIdent } from './objects.ts'

/**
 * New partitions that are no deviation
 * ([drift-detection.md §7](../../../exponetdb-docs/03-database-model/drift-detection.md#7-wave-4-implementation-kind-c)).
 *
 * Applications add partitions themselves, one a month for example. A new
 * partition is expected when it is proven to be one more of the same: its
 * parent is expected and unchanged, and it is built like a partition of that
 * parent in the same schema that is expected and unchanged too. Compared are
 * columns, constraints, indexes, extended statistics, triggers, policies,
 * rules, owner, rights, row security, storage options, listing in publications,
 * and the foreign keys of other tables that PostgreSQL repeats for each
 * partition. Only the bound may differ, and the names of indexes, constraints
 * and statistics. When the expected partitions of the parent do not agree about
 * owner, rights, row security and policies, nobody can say which of them is the
 * rule: nothing is proven. Whatever is not proven stays a deviation. Who created
 * it is not known and not claimed.
 */
export interface NewPartition {
  /** The partition's own table entry. */
  readonly table: CanonicalEntry
  readonly parent: RelationName
  /** The expected partition it is built like. */
  readonly sibling: RelationName
  /** The added entries ({@link entryId}) that belong to it. */
  readonly covers: ReadonlySet<string>
}

export type RelationName = readonly [schema: string, name: string]

/** An object of a schema document; an index with its attributes names its table. */
export type ObjectRef = Pick<CanonicalEntry, 'class' | 'key'> &
  Partial<Pick<CanonicalEntry, 'attributes'>>

const CHILDREN: ReadonlySet<string> = new Set(['column', 'constraint', 'trigger', 'policy', 'rule'])

/** Classes whose entry holds a definition that names the table. */
const DEFINED: ReadonlySet<string> = new Set(['index', 'trigger', 'rule', 'statistics'])

const idOf = (relation: RelationName) => JSON.stringify(relation)

function pairOf(value: JsonValue | undefined): RelationName | undefined {
  return Array.isArray(value) && typeof value[0] === 'string' && typeof value[1] === 'string'
    ? [value[0], value[1]]
    : undefined
}

/** The table an entry is, or belongs to. */
function relationOf(entry: CanonicalEntry): RelationName | undefined {
  if (entry.class === 'index') return pairOf(entry.attributes['table'])
  return entry.class === 'table' || CHILDREN.has(entry.class) ? pairOf([...entry.key]) : undefined
}

/** A bound without an end takes every row beyond the others, like a default partition. */
const ENDLESS = /(?:FROM|TO) \((?:MINVALUE|MAXVALUE|'-?infinity')/

/** The one parent of a partition that is a plain table and takes the rows of a named range or list. */
function parentOf(entry: CanonicalEntry): RelationName | undefined {
  const { partitionBound: bound, partitioned, parents } = entry.attributes
  if (entry.class !== 'table' || partitioned === true) return undefined
  if (typeof bound !== 'string' || !bound.startsWith('FOR VALUES ') || ENDLESS.test(bound)) {
    return undefined
  }
  return Array.isArray(parents) && parents.length === 1 ? pairOf(parents[0]) : undefined
}

/** The table a foreign key points at. */
function referenced(entry: CanonicalEntry): RelationName | undefined {
  return entry.class === 'constraint' ? pairOf(entry.attributes['references']) : undefined
}

/** How PostgreSQL may write a name: bare, or quoted (a keyword is quoted although it is simple). */
function spellings(name: string): readonly string[] {
  const quoted = `"${name.replace(/"/g, '""')}"`
  return displayIdent(name) === name ? [name, quoted] : [quoted]
}

const qualified = ([schema, name]: RelationName): readonly string[] =>
  spellings(schema).flatMap((s) => spellings(name).map((n) => `${s}.${n}`))

/** `text` without the first of `parts` found between `before` and `after`; undefined when none is there. */
function without(
  text: string,
  before: string,
  parts: readonly string[],
  after: string,
): string | undefined {
  let found: { readonly at: number; readonly length: number } | undefined
  for (const part of parts) {
    const at = text.indexOf(`${before}${part}${after}`)
    if (at >= 0 && (found === undefined || at < found.at)) found = { at, length: part.length }
  }
  if (found === undefined) return undefined
  const start = found.at + before.length
  return text.slice(0, start) + text.slice(start + found.length)
}

/** The definition of an index, trigger or rule without the name of its table (and of the index). */
function definitionOf(entry: CanonicalEntry, relation: RelationName): string | undefined {
  const text = entry.attributes['definition']
  if (typeof text !== 'string') return undefined
  const name = entry.key.at(-1) ?? ''
  if (entry.class === 'index') {
    const unnamed = without(text, ' INDEX ', spellings(name), ' ON ')
    return unnamed === undefined
      ? undefined
      : without(unnamed, ' INDEX  ON ', qualified(relation), ' USING ')
  }
  if (entry.class === 'statistics') {
    const unnamed = without(
      text,
      'CREATE STATISTICS ',
      qualified(pairOf([...entry.key]) ?? relation),
      ' ',
    )
    return unnamed === undefined
      ? undefined
      : without(`${unnamed};`, ' FROM ', qualified(relation), ';')
  }
  return entry.class === 'rule'
    ? (without(text, ' TO ', qualified(relation), ' DO ') ??
        without(text, ' TO ', qualified(relation), '\n'))
    : without(text, ' ON ', qualified(relation), ' ')
}

/** What must be the same in two partitions, as text; undefined when an entry cannot be compared. */
function signature(entry: CanonicalEntry, relation: RelationName): string | undefined {
  const attributes: Record<string, JsonValue> = { ...(entry.attributes as JsonObject) }
  let name: string | null = entry.key.at(-1) ?? ''
  switch (entry.class) {
    case 'table':
      delete attributes['partitionBound']
      name = null
      break
    case 'index':
      delete attributes['table']
      name = null
      break
    case 'constraint':
      name = null
      break
    case 'statistics':
      name = entry.key[0] ?? ''
      break
  }
  if (DEFINED.has(entry.class)) {
    const definition = definitionOf(entry, relation)
    if (definition === undefined) return undefined
    attributes['definition'] = definition
  }
  return textOf([entry.class, name, attributes])
}

/** A foreign key that points at `target`, without the target's name. */
function pointer(entry: CanonicalEntry, target: RelationName): string | undefined {
  const text = entry.attributes['definition']
  if (typeof text !== 'string') return undefined
  const definition = without(text, ' REFERENCES ', qualified(target), '(')
  if (definition === undefined) return undefined
  const { references: _, ...rest } = entry.attributes as Record<string, JsonValue>
  return textOf([entry.key.slice(0, 2) as string[], { ...rest, definition }])
}

function textOf(value: JsonValue): string | undefined {
  const text = canonicalize(value)
  return text.ok ? text.value : undefined
}

/** Which of `relations` each extended statistics object belongs to, by its {@link entryId}. */
function statisticsOf(
  entries: readonly CanonicalEntry[],
  relations: readonly RelationName[],
): ReadonlyMap<string, RelationName> {
  const named = new Map(relations.flatMap((r) => qualified(r).map((name) => [name, r] as const)))
  const found = new Map<string, RelationName>()
  for (const entry of entries) {
    const text = entry.attributes['definition']
    if (entry.class !== 'statistics' || typeof text !== 'string') continue
    for (let at = text.indexOf(' FROM '); at >= 0; at = text.indexOf(' FROM ', at + 1)) {
      const relation = named.get(text.slice(at + ' FROM '.length))
      if (relation !== undefined) found.set(entryId(entry), relation)
    }
  }
  return found
}

/** How publications list each table by name: the publication, row filter and columns, as texts. */
function publishedOf(entries: readonly CanonicalEntry[]): ReadonlyMap<string, readonly string[]> {
  const found = new Map<string, string[]>()
  for (const entry of entries) {
    const tables = entry.class === 'publication' ? entry.attributes['tables'] : undefined
    if (!Array.isArray(tables)) continue
    for (const table of tables as readonly JsonValue[]) {
      if (table === null || typeof table !== 'object' || Array.isArray(table)) continue
      const { schema, name, ...how } = table as Record<string, JsonValue>
      const relation = pairOf([schema ?? null, name ?? null])
      if (relation === undefined) continue
      const text = JSON.stringify([entry.key[0] ?? '', textOf(how) ?? ''])
      found.set(idOf(relation), [...(found.get(idOf(relation)) ?? []), text])
    }
  }
  return found
}

/** Who may do what with a table: owner, rights, row security and policies; undefined for the rest. */
function access(entry: CanonicalEntry): string | undefined {
  const { owner, acl, rowSecurity, rowSecurityForced } = entry.attributes
  if (entry.class === 'policy')
    return textOf(['policy', entry.key.at(-1) ?? '', entry.attributes as JsonObject])
  if (entry.class === 'column') {
    return acl === undefined ? undefined : textOf(['column', entry.key.at(-1) ?? '', acl])
  }
  if (entry.class !== 'table') return undefined
  return textOf([owner ?? null, acl ?? null, rowSecurity ?? null, rowSecurityForced ?? null])
}

/** All of the texts in one, whatever their order; undefined when one is missing. */
function together(texts: readonly (string | undefined)[]): string | undefined {
  return texts.includes(undefined) ? undefined : [...texts].sort().join('\n')
}

/**
 * The added partitions of `current` that are proven to be one more of the
 * same. `unsure` holds objects whose expected form is not known.
 */
export function newPartitions(
  expected: CanonicalDocument,
  current: CanonicalDocument,
  diff: DocumentDiff,
  unsure: readonly ObjectRef[] = [],
  /** Expected tables that are no pattern ({@link suspectTables}). */
  suspects: ReadonlySet<string> = new Set(),
): NewPartition[] {
  const candidates = new Map<string, { table: CanonicalEntry; parent: RelationName }>()
  for (const table of diff.added) {
    const parent = parentOf(table)
    const relation = relationOf(table)
    if (parent !== undefined && relation !== undefined) {
      candidates.set(idOf(relation), { table, parent })
    }
  }
  if (candidates.size === 0) return []

  const toCandidate = (entry: CanonicalEntry): boolean => {
    const target = referenced(entry)
    return target !== undefined && candidates.has(idOf(target))
  }
  const parents = new Map([...candidates.values()].map((c) => [idOf(c.parent), c.parent]))
  const siblings = new Map<string, RelationName[]>()
  for (const entry of expected.entries) {
    const parent = parentOf(entry)
    const relation = relationOf(entry)
    if (parent === undefined || relation === undefined || !parents.has(idOf(parent))) continue
    const list = siblings.get(idOf(parent))
    if (list === undefined) siblings.set(idOf(parent), [relation])
    else list.push(relation)
  }
  // Whoever asks what the rule for rights is asks every partition, also the default one.
  const children = new Map<string, RelationName[]>()
  for (const entry of expected.entries) {
    const relation = relationOf(entry)
    const above = entry.attributes['parents']
    if (entry.class !== 'table' || relation === undefined || !Array.isArray(above)) continue
    for (const parent of above.map((p) => pairOf(p))) {
      if (parent === undefined || !parents.has(idOf(parent))) continue
      const list = children.get(idOf(parent))
      if (list === undefined) children.set(idOf(parent), [relation])
      else list.push(relation)
    }
  }
  const relatives = [...parents.values(), ...[...siblings.values()].flat()]

  // Tables with a deviation of their own, and those a deviating foreign key points at. A foreign
  // key PostgreSQL repeated for a candidate is judged with that candidate; what was added to a
  // candidate is what is compared below.
  const touched = new Set<string>()
  const touch = (entries: readonly CanonicalEntry[]) => {
    const statistics = statisticsOf(entries, relatives)
    for (const entry of entries) {
      for (const relation of [
        relationOf(entry),
        referenced(entry),
        statistics.get(entryId(entry)),
      ]) {
        if (relation !== undefined) touched.add(idOf(relation))
      }
    }
  }
  touch(
    diff.added.filter((entry) => {
      const relation = relationOf(entry)
      return !(relation !== undefined && candidates.has(idOf(relation))) && !toCandidate(entry)
    }),
  )
  touch(diff.removed)
  touch(diff.changed.flatMap((change) => [change.before, change.after]))
  if (unsure.length > 0) {
    const ids = new Set(unsure.map(entryId))
    const seen = [...expected.entries, ...current.entries].filter((e) => ids.has(entryId(e)))
    // Also the table each one was on itself: another table can have an object of that name now.
    const own = unsure.map((entry) => ({ attributes: {}, ...entry }) as CanonicalEntry)
    touch([...seen, ...own])
    const there = new Set(seen.map(entryId))
    for (const entry of own) {
      // Its key does not name the table, and nothing else does any more.
      const placed = entry.class === 'index' ? relationOf(entry) !== undefined : false
      const nameless = entry.class === 'index' || entry.class === 'statistics'
      if (nameless && !placed && !there.has(entryId(entry))) return []
    }
  }
  const partitioned = new Set(
    expected.entries
      .filter((e) => e.class === 'table' && e.attributes['partitioned'] === true)
      .map((e) => idOf(relationOf(e) as RelationName)),
  )

  const own = new Map<string, CanonicalEntry[]>()
  const pointing = new Map<string, CanonicalEntry[]>()
  const compared = new Set([...candidates.keys(), ...relatives.map(idOf)])
  const put = (map: Map<string, CanonicalEntry[]>, key: string, entry: CanonicalEntry) => {
    const list = map.get(key)
    if (list === undefined) map.set(key, [entry])
    else list.push(entry)
  }
  const statistics = statisticsOf(current.entries, [
    ...[...candidates.values()].map((c) => relationOf(c.table) as RelationName),
    ...relatives,
  ])
  const published = publishedOf(current.entries)
  for (const entry of current.entries) {
    const target = referenced(entry)
    if (target !== undefined && compared.has(idOf(target))) put(pointing, idOf(target), entry)
    const relation = statistics.get(entryId(entry)) ?? relationOf(entry)
    if (relation !== undefined && compared.has(idOf(relation)) && !toCandidate(entry)) {
      put(own, idOf(relation), entry)
    }
  }
  const shapes = new Map<string, string | undefined>()
  const shapeOf = (relation: RelationName): string | undefined => {
    const id = idOf(relation)
    if (!shapes.has(id)) {
      const parts = together((own.get(id) ?? []).map((e) => signature(e, relation)))
      const keys = together((pointing.get(id) ?? []).map((e) => pointer(e, relation)))
      shapes.set(
        id,
        parts === undefined || keys === undefined
          ? undefined
          : JSON.stringify([relation[0], parts, keys, [...(published.get(id) ?? [])].sort()]),
      )
    }
    return shapes.get(id)
  }

  // One lax partition among strict ones is no pattern to follow. Asked of the expected schema:
  // what somebody does to the strict one must not make the lax one the rule.
  const rights = new Map<string, string[]>()
  for (const entry of expected.entries) {
    const relation = relationOf(entry)
    const text = relation === undefined ? undefined : access(entry)
    if (relation === undefined || text === undefined) continue
    const list = rights.get(idOf(relation))
    if (list === undefined) rights.set(idOf(relation), [text])
    else list.push(text)
  }
  const agree = new Set(
    [...parents.keys()].filter((id) => {
      const each = (children.get(id) ?? []).map((s) => together(rights.get(idOf(s)) ?? []))
      return new Set(each).size === 1
    }),
  )

  // The first sibling of each shape, by parent.
  const patterns = new Map<string, Map<string, RelationName>>()
  for (const [parent, list] of siblings) {
    const first = new Map<string, RelationName>()
    for (const sibling of list) {
      const shape =
        touched.has(idOf(sibling)) || suspects.has(idOf(sibling)) ? undefined : shapeOf(sibling)
      if (shape !== undefined && !first.has(shape)) first.set(shape, sibling)
    }
    patterns.set(parent, first)
  }

  const added = new Set(diff.added.map(entryId))
  const proven: NewPartition[] = []
  for (const [id, { table, parent }] of candidates) {
    if (touched.has(id) || touched.has(idOf(parent)) || !partitioned.has(idOf(parent))) continue
    if (suspects.has(idOf(parent))) continue
    if (!agree.has(idOf(parent))) continue
    const shape = shapeOf(relationOf(table) as RelationName)
    if (shape === undefined) continue
    const sibling = patterns.get(idOf(parent))?.get(shape)
    if (sibling === undefined) continue
    const covers = [...(own.get(id) ?? []), ...(pointing.get(id) ?? [])].map(entryId)
    proven.push({ table, parent, sibling, covers: new Set(covers.filter((e) => added.has(e))) })
  }
  return proven
}

/** `document` with the new partitions of `seen` that are proven, and which they are. */
export function withPartitions(
  document: CanonicalDocument,
  seen: CanonicalDocument,
  unsure: readonly ObjectRef[],
  suspects: ReadonlySet<string>,
): { readonly document: CanonicalDocument; readonly partitions: readonly RelationName[] } {
  const proven = newPartitions(document, seen, diffDocuments(document, seen), unsure, suspects)
  if (proven.length === 0) return { document, partitions: [] }
  const covers = new Set(proven.flatMap((p) => [...p.covers]))
  const entries = [...document.entries, ...seen.entries.filter((e) => covers.has(entryId(e)))]
  return {
    document: { header: document.header, entries: entries.sort(compareEntries) },
    partitions: proven.map((p) => relationOf(p.table) as RelationName),
  }
}

/**
 * `document` without `partitions` ({@link withPartitions}). They never become
 * expected by a migration: each check proves them anew against what the
 * migration made of their siblings. One that the migration did not treat like
 * them, a right revoked by name for example, is then a deviation.
 */
export function withoutPartitions(
  document: CanonicalDocument,
  partitions: readonly RelationName[],
): CanonicalDocument {
  if (partitions.length === 0) return document
  const ids = new Set(partitions.map(idOf))
  const statistics = statisticsOf(document.entries, partitions)
  return {
    header: document.header,
    entries: document.entries.filter(
      (entry) =>
        !statistics.has(entryId(entry)) &&
        ![relationOf(entry), referenced(entry)].some((r) => r !== undefined && ids.has(idOf(r))),
    ),
  }
}

/** The partitions of any kind of `seen` that `document` does not hold. */
export function unknownPartitions(
  document: CanonicalDocument,
  seen: CanonicalDocument,
): readonly RelationName[] {
  const known = new Set(document.entries.map(entryId))
  return seen.entries
    .filter(
      (e) =>
        e.class === 'table' &&
        typeof e.attributes['partitionBound'] === 'string' &&
        !known.has(entryId(e)),
    )
    .map((e) => relationOf(e) as RelationName)
}

/** What tells one partitioned table or partition from another besides its name. */
const placeOf = (entry: CanonicalEntry): string =>
  JSON.stringify([
    entry.key,
    entry.attributes['partitionBound'] ?? null,
    entry.attributes['partitioned'] ?? null,
    textOf((entry.attributes['parents'] ?? null) as JsonValue) ?? null,
  ])

/** Everything that belongs to each table, by the table's name as text: columns, indexes and the rest. */
function contentsOf(document: CanonicalDocument): ReadonlyMap<string, string> {
  const tables = document.entries.filter((e) => e.class === 'table')
  const statistics = statisticsOf(
    document.entries,
    tables.map((e) => relationOf(e) as RelationName),
  )
  const parts = new Map<string, string[]>()
  for (const entry of document.entries) {
    const relation = statistics.get(entryId(entry)) ?? relationOf(entry)
    if (relation === undefined) continue
    const text = `${entryId(entry)} ${entry.hash}`
    const list = parts.get(idOf(relation))
    if (list === undefined) parts.set(idOf(relation), [text])
    else list.push(text)
  }
  return new Map([...parts].map(([id, texts]) => [id, texts.sort().join('\n')]))
}

/**
 * Tables that may hold a change made by hand although they are expected: a
 * migration can rename such a table, move it to another place or copy it, and
 * the names do not show it. So while any table was not as expected before a run of migrations
 * (or was `suspect` before it), every table that is new or in another place after it is
 * suspect; and when one of those tables left its place, every table the run changed. A
 * suspect partition is no pattern for a new one. The names are {@link RelationName}s as text.
 */
export function suspectTables(
  document: CanonicalDocument,
  before: CanonicalDocument,
  after: CanonicalDocument,
  unsure: readonly ObjectRef[],
  suspects: ReadonlySet<string>,
): ReadonlySet<string> {
  const tables = (d: CanonicalDocument) => d.entries.filter((e) => e.class === 'table')
  const nameOf = (e: CanonicalEntry) => idOf(relationOf(e) as RelationName)
  const diff = diffDocuments(document, before)
  const odd = [
    ...diff.added,
    ...diff.removed,
    ...diff.changed.flatMap((c) => [c.before, c.after]),
    ...unsure.map((entry) => ({ attributes: {}, ...entry }) as CanonicalEntry),
  ]
  const was = tables(before)
  const statistics = odd.some((e) => e.class === 'statistics')
    ? statisticsOf(
        odd,
        was.map((e) => relationOf(e) as RelationName),
      )
    : new Map<string, RelationName>()
  const byHand = new Set([
    ...suspects,
    ...odd
      .flatMap((e) => [relationOf(e), referenced(e), statistics.get(entryId(e))])
      .flatMap((r) => (r === undefined ? [] : [idOf(r)])),
  ])
  const handled = was.filter((e) => byHand.has(nameOf(e)))
  if (handled.length === 0) return suspects
  const old = new Set(was.map(placeOf))
  const now = tables(after)
  const places = new Set(now.map(placeOf))
  const left = handled.some((e) => !places.has(placeOf(e)))
  const held = left ? contentsOf(before) : undefined
  const holds = left ? contentsOf(after) : undefined
  const more = now.filter(
    (e) => !old.has(placeOf(e)) || held?.get(nameOf(e)) !== holds?.get(nameOf(e)),
  )
  return new Set([...suspects, ...more.map(nameOf)])
}

/** The table that the definition of extended statistics names, as text. */
export function statisticsTable(entry: CanonicalEntry): string | null {
  const text = entry.attributes['definition']
  return typeof text === 'string' ? text.slice(text.lastIndexOf(' FROM ') + ' FROM '.length) : null
}

/** Whether `text` names `relation`, as {@link statisticsTable} gives it. */
export const namesTable = (text: string, relation: RelationName): boolean =>
  qualified(relation).includes(text)
