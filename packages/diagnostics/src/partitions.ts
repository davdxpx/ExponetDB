import { canonicalize, type JsonObject, type JsonValue } from '@exponetdb/kernel'
import {
  type CanonicalDocument,
  type CanonicalEntry,
  type DocumentDiff,
  entryId,
} from '@exponetdb/postgres'
import { displayIdent } from './objects.ts'

/**
 * New partitions that are no deviation
 * ([drift-detection.md §7](../../../exponetdb-docs/03-database-model/drift-detection.md#7-wave-4-implementation-kind-c)).
 *
 * Applications add partitions themselves, one a month for example. A new
 * partition is expected when it is proven to be one more of the same: its
 * parent is expected and unchanged, and it is built exactly like a partition of
 * that parent that is expected and unchanged too. "Exactly" covers columns,
 * constraints, indexes, triggers, policies, rules, owner, rights, row
 * security and storage, and the foreign keys of other tables that PostgreSQL
 * repeats for each partition. Only the bound may differ, and the names
 * PostgreSQL makes for indexes and constraints. Whatever is not proven stays
 * a deviation. Who created it is not known and not claimed.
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

const CHILDREN: ReadonlySet<string> = new Set(['column', 'constraint', 'trigger', 'policy', 'rule'])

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

/** The one parent of a partition that is a plain table and not the default partition. */
function parentOf(entry: CanonicalEntry): RelationName | undefined {
  const { partitionBound: bound, partitioned, parents } = entry.attributes
  if (entry.class !== 'table' || partitioned === true) return undefined
  if (typeof bound !== 'string' || !bound.startsWith('FOR VALUES ')) return undefined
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
  return without(text, ' ON ', qualified(relation), ' ')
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
  }
  if (entry.class === 'index' || entry.class === 'trigger' || entry.class === 'rule') {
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
  unsure: readonly Pick<CanonicalEntry, 'class' | 'key'>[] = [],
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
  // Tables with a deviation of their own. A foreign key PostgreSQL repeated for a candidate is
  // judged with that candidate; what was added to a candidate is what is compared below.
  const touched = new Set<string>()
  const touch = (entry: CanonicalEntry) => {
    const relation = relationOf(entry)
    if (relation !== undefined) touched.add(idOf(relation))
  }
  for (const entry of diff.added) {
    const relation = relationOf(entry)
    if (relation !== undefined && !candidates.has(idOf(relation)) && !toCandidate(entry)) {
      touch(entry)
    }
  }
  for (const entry of diff.removed) touch(entry)
  for (const change of diff.changed) {
    touch(change.before)
    touch(change.after)
  }
  if (unsure.length > 0) {
    // An index names its table only in the schemas; without that nothing is proven.
    const ids = new Set(unsure.map(entryId))
    const seen = new Set<string>()
    for (const entry of [...expected.entries, ...current.entries]) {
      if (!ids.has(entryId(entry))) continue
      seen.add(entryId(entry))
      touch(entry)
    }
    if (seen.size < ids.size) return []
  }

  const parents = new Set([...candidates.values()].map((c) => idOf(c.parent)))
  const partitioned = new Set<string>()
  const siblings = new Map<string, RelationName[]>()
  for (const entry of expected.entries) {
    if (entry.class !== 'table') continue
    const relation = relationOf(entry)
    if (relation === undefined || touched.has(idOf(relation))) continue
    if (entry.attributes['partitioned'] === true) partitioned.add(idOf(relation))
    const parent = parentOf(entry)
    if (parent === undefined || !parents.has(idOf(parent))) continue
    siblings.set(idOf(parent), [...(siblings.get(idOf(parent)) ?? []), relation])
  }

  const own = new Map<string, CanonicalEntry[]>()
  const pointing = new Map<string, CanonicalEntry[]>()
  const compared = new Set([...candidates.keys(), ...[...siblings.values()].flat().map(idOf)])
  const put = (map: Map<string, CanonicalEntry[]>, key: string, entry: CanonicalEntry) => {
    const list = map.get(key)
    if (list === undefined) map.set(key, [entry])
    else list.push(entry)
  }
  for (const entry of current.entries) {
    const target = referenced(entry)
    if (target !== undefined && compared.has(idOf(target))) put(pointing, idOf(target), entry)
    const relation = relationOf(entry)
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
        parts === undefined || keys === undefined ? undefined : JSON.stringify([parts, keys]),
      )
    }
    return shapes.get(id)
  }

  const added = new Set(diff.added.map(entryId))
  const proven: NewPartition[] = []
  for (const [id, { table, parent }] of candidates) {
    if (touched.has(id) || touched.has(idOf(parent)) || !partitioned.has(idOf(parent))) continue
    const shape = shapeOf(relationOf(table) as RelationName)
    if (shape === undefined) continue
    const sibling = siblings.get(idOf(parent))?.find((s) => shapeOf(s) === shape)
    if (sibling === undefined) continue
    const covers = [...(own.get(id) ?? []), ...(pointing.get(id) ?? [])].map(entryId)
    proven.push({ table, parent, sibling, covers: new Set(covers.filter((e) => added.has(e))) })
  }
  return proven
}
