import { isWholeRowCallable } from './allowlist.ts'
import type { SupportedMajor } from './majors.ts'
import { type JsonNode, nodeType, walk } from './parse.ts'

/** The names a statement gives its FROM items. */
export interface Ranges {
  /** Every one of them. */
  readonly all: ReadonlySet<string>
  /**
   * The ones that only ever name a subquery or a CTE. Such a row holds nothing but what the
   * statement selected into it, and that was checked there.
   */
  readonly derived: ReadonlySet<string>
}

/** The names of a statement's FROM items; `ctes` are its {@link cteReferences}. */
export function rangesOf(root: unknown, ctes: ReadonlySet<JsonNode>): Ranges {
  const derived = new Set<string>()
  const stored = new Set<string>()
  walk(root, (type, body) => {
    const alias =
      typeof body['alias'] === 'object' && body['alias'] !== null
        ? (body['alias'] as JsonNode)['aliasname']
        : undefined
    if (type === 'CommonTableExpr' && typeof body['ctename'] === 'string') {
      derived.add(body['ctename'])
    } else if (type === 'RangeVar') {
      const name = typeof alias === 'string' ? alias : body['relname']
      if (typeof name === 'string') (ctes.has(body) ? derived : stored).add(name)
    } else if (typeof alias === 'string') {
      ;(type === 'RangeSubselect' ? derived : stored).add(alias)
    }
    const merged = type === 'JoinExpr' ? joinUsingAlias(body) : undefined
    if (merged !== undefined) stored.add(merged)
    return true
  })
  return {
    all: new Set([...derived, ...stored]),
    derived: new Set([...derived].filter((name) => !stored.has(name))),
  }
}

/** The last part of a column reference: a name, `*`, or neither (never in a tree PostgreSQL accepts). */
export function lastField(ref: JsonNode): { readonly name?: string; readonly star: boolean } {
  const fields = Array.isArray(ref['fields']) ? ref['fields'] : []
  const last = nodeType(fields[fields.length - 1])
  const name = last?.type === 'String' ? last.body['sval'] : undefined
  return { ...(typeof name === 'string' ? { name } : {}), star: last?.type === 'A_Star' }
}

/**
 * Whether a column reference stands for a whole row, every column of it: `t.*`, the bare name of a
 * FROM item, or `t.f`, which PostgreSQL reads as the call `f(t)` when `t` has no column
 * `f` and `f` takes a row. A real column that has the name of such a function counts as well, since
 * the text does not tell the two apart, except on a row of a subquery or a CTE. A rule that goes by the name of a column has to refuse a
 * whole row too.
 */
export function readsWholeRow(major: SupportedMajor, ref: JsonNode, ranges: Ranges): boolean {
  const { name, star } = lastField(ref)
  if (star) return true
  if (name === undefined) return false
  const fields = Array.isArray(ref['fields']) ? ref['fields'] : []
  if (fields.length === 1) return ranges.all.has(name)
  const first = nodeType(fields[0])
  const qualifier = first?.type === 'String' ? first.body['sval'] : undefined
  if (fields.length === 2 && typeof qualifier === 'string' && ranges.derived.has(qualifier)) {
    return false
  }
  return isWholeRowCallable(major, name)
}

/** The names a join gives its merged columns: `JOIN … USING (…) AS name`. */
export function joinUsingAlias(join: JsonNode): string | undefined {
  const alias = join['join_using_alias']
  const name =
    typeof alias === 'object' && alias !== null ? (alias as JsonNode)['aliasname'] : undefined
  return typeof name === 'string' ? name : undefined
}

/**
 * What a join compares without a column reference: `NATURAL JOIN` (every column both sides have),
 * or the first name of its `USING` list that is one of `columns`. `undefined` when it is neither.
 */
export function joinedColumn(join: JsonNode, columns: ReadonlySet<string>): string | undefined {
  if (join['isNatural'] === true) return 'NATURAL JOIN'
  for (const item of Array.isArray(join['usingClause']) ? join['usingClause'] : []) {
    const n = nodeType(item)
    const name = n?.type === 'String' ? n.body['sval'] : undefined
    if (typeof name === 'string' && columns.has(name)) return name
  }
  return undefined
}

/**
 * The first name in a statement that is not plain ASCII, constants aside. The parser reads UTF-8 and
 * cuts a name at 63 bytes; a database in another encoding counts, cuts and folds such a name by its
 * own bytes, so the name in the tree need not be the name the server looks up.
 */
export function nonAsciiName(root: unknown): string | undefined {
  // An explicit stack: a long chain of operators nests as deep as it is long.
  const open: unknown[] = [root]
  while (open.length > 0) {
    const value = open.pop()
    if (typeof value === 'string') {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the range is ASCII itself
      if (!/^[\x00-\x7f]*$/.test(value)) return value
      continue
    }
    if (typeof value !== 'object' || value === null) continue
    for (const [key, child] of Object.entries(value)) {
      if (key !== 'A_Const') open.push(child)
    }
  }
  return undefined
}
