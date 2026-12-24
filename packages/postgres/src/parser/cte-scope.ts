import type { JsonNode } from './parse.ts'

function isObject(value: unknown): value is JsonNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The body of a node that the tree holds with or without its type as a wrapper. */
function bodyOf(value: unknown, type: string): JsonNode | undefined {
  if (!isObject(value)) return undefined
  return isObject(value[type]) ? value[type] : value
}

/** The entries of one `WITH` that are known at a place: those before `known`, and an outer scope. */
interface Scope {
  readonly entries: ReadonlyMap<string, number>
  readonly known: number
  readonly outer: Scope | undefined
}

function knows(scope: Scope | undefined, name: string): boolean {
  for (let s = scope; s !== undefined; s = s.outer) {
    const at = s.entries.get(name)
    if (at !== undefined && at < s.known) return true
  }
  return false
}

/**
 * The `RangeVar` bodies of a tree that name a common table expression, by the scope rules of
 * PostgreSQL (`transformWithClause`, `scanNameSpaceForCTE`): a CTE is known in the statement its
 * `WITH` belongs to and in everything nested in it, never beside or above it. Without `RECURSIVE`
 * an entry knows only the entries before it, so its own name still means the relation; with it,
 * every entry knows all. A name with a schema is always a relation. What is not in the result is
 * a relation and is checked as one.
 */
export function cteReferences(root: unknown): ReadonlySet<JsonNode> {
  const found = new Set<JsonNode>()
  // An explicit stack: a long chain of operators nests as deep as it is long.
  const open: [value: unknown, scope: Scope | undefined][] = [[root, undefined]]
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    const [value, scope] = next
    if (Array.isArray(value)) {
      for (const item of value) open.push([item, scope])
      continue
    }
    if (!isObject(value)) continue
    const range = value['RangeVar']
    if (
      isObject(range) &&
      range['schemaname'] === undefined &&
      typeof range['relname'] === 'string' &&
      knows(scope, range['relname'])
    ) {
      found.add(range)
    }
    let inner = scope
    const withClause = bodyOf(value['withClause'], 'WithClause')
    if (withClause !== undefined) {
      const list = (Array.isArray(withClause['ctes']) ? withClause['ctes'] : []) as unknown[]
      const entries = new Map<string, number>()
      for (const [i, entry] of list.entries()) {
        const name = bodyOf(entry, 'CommonTableExpr')?.['ctename']
        // PostgreSQL refuses a name given twice; the first place would be the one to know it.
        if (typeof name === 'string' && !entries.has(name)) entries.set(name, i)
      }
      const all = withClause['recursive'] === true
      for (const [i, entry] of list.entries()) {
        open.push([entry, { entries, known: all ? list.length : i, outer: scope }])
      }
      inner = { entries, known: list.length, outer: scope }
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== 'withClause') open.push([child, inner])
    }
  }
  return found
}
