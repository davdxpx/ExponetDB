import { renamesColumns } from './admission.ts'
import {
  joinedColumn,
  lastField,
  nonAsciiName,
  type Ranges,
  rangesOf,
  readsWholeRow,
} from './column-refs.ts'
import { cteReferences } from './cte-scope.ts'
import type { SupportedMajor } from './majors.ts'
import { type JsonNode, nodeType, parseWith, walk } from './parse.ts'

/**
 * Masking guards the output; this guards the rest of the statement
 * (sql-execution-security.md §2.4). When a read touches a relation with a
 * masked column, the column may appear only as a bare column of the top
 * level target list of a plain `SELECT`, where its value is masked by its
 * origin. Anywhere else (a predicate, an ordering, a join, a grouping, an
 * expression, a subquery, a CTE, a set operation) it would answer a
 * question about the value through the rows returned, their order, their
 * count or an error. A whole-row reference (also as `t.f`, the call `f(t)`),
 * a `*` outside the top level,
 * a `USING` list naming the column, a `NATURAL` join, `DISTINCT`,
 * positional `ORDER BY`/`GROUP BY` and a column alias list (which renames a
 * column by position, so a check by name cannot follow it) are refused for
 * the same reason.
 *
 * `columns` are the names of the masked columns of the relations read;
 * the check is by name, so a column of another relation with the same
 * name is refused too (conservative). Returns the offending construct, or
 * `undefined` when the statement only outputs the columns.
 */
export function sensitiveReference(
  major: SupportedMajor,
  text: string,
  columns: ReadonlySet<string>,
): string | undefined {
  if (columns.size === 0) return undefined
  const parsed = parseWith(major, text)
  // An unparsable or multi-statement text never got this far (admission refused it).
  if (!parsed.ok || parsed.statements.length !== 1) return 'statement'
  const stmt = parsed.statements[0]
  if (stmt === undefined) return 'statement'
  let select: JsonNode | undefined
  if (stmt.type === 'SelectStmt') {
    select = stmt.node
  } else if (stmt.type === 'ExplainStmt') {
    const inner = nodeType(stmt.node['query'])
    if (inner?.type !== 'SelectStmt') return 'statement'
    // The plan of an EXPLAIN shows no row; its row counts (ANALYZE) can still answer a predicate.
    return offending(major, { SelectStmt: inner.body }, columns, new Set(), rangesIn(inner.body))
  } else {
    // SHOW reads no relation.
    return undefined
  }
  const plain = select['op'] === undefined || select['op'] === 'SETOP_NONE'
  const allowed = new Set<unknown>()
  // The output name of a masked column or a whole row (`password AS p`, `t AS x`, `t.f`) refers to
  // it in ORDER BY and GROUP BY.
  const masked = new Set(columns)
  const relations = rangesIn(select)
  if (plain && Array.isArray(select['targetList'])) {
    for (const item of select['targetList']) {
      const target = nodeType(item)
      const value = target?.type === 'ResTarget' ? nodeType(target.body['val']) : undefined
      if (value?.type !== 'ColumnRef') continue
      allowed.add(target?.body['val'])
      const { name } = lastField(value.body)
      if (name === undefined) continue
      if (columns.has(name) || readsWholeRow(major, value.body, relations)) {
        const alias = target?.body['name']
        masked.add(typeof alias === 'string' ? alias : name)
      }
    }
  }
  if (Array.isArray(select['distinctClause'])) return 'DISTINCT'
  return offending(major, { SelectStmt: select }, masked, allowed, relations)
}

function rangesIn(select: JsonNode): Ranges {
  const root = { SelectStmt: select }
  return rangesOf(root, cteReferences(root))
}

function offending(
  major: SupportedMajor,
  root: unknown,
  columns: ReadonlySet<string>,
  allowed: ReadonlySet<unknown>,
  relations: Ranges,
): string | undefined {
  let found: string | undefined
  walk(root, (type, body) => {
    if (found !== undefined) return false
    // A column alias list renames a masked column by position; the checks below go by name
    // (REV-SEC R-01, the same class as the role-settings bypass).
    if (renamesColumns(body)) {
      found = 'column alias list'
      return false
    }
    if (type === 'ResTarget' && allowed.has(body['val'])) {
      // A bare top-level output column: masked by its origin. Its own name is not a reference.
      return false
    }
    if (type === 'ColumnRef') {
      const { name, star } = lastField(body)
      if (star) {
        found = '*'
      } else if (
        name !== undefined &&
        (columns.has(name) || readsWholeRow(major, body, relations))
      ) {
        found = name
      }
      return false
    }
    if (type === 'JoinExpr') {
      found = joinedColumn(body, columns)
      if (found !== undefined) return false
    }
    if (type === 'SortBy') {
      // Positional ORDER BY 1 / GROUP BY 1 can name a masked output column.
      const node = nodeType(body['node'])
      if (node?.type === 'A_Const') {
        found = 'position'
        return false
      }
    }
    if (type === 'SelectStmt' && Array.isArray(body['groupClause'])) {
      if (groupsByPosition(body['groupClause'])) {
        found = 'position'
        return false
      }
    }
    return true
  })
  return found
}

/** `GROUP BY 1`, also inside `ROLLUP`, `CUBE` and `GROUPING SETS`. */
function groupsByPosition(items: unknown): boolean {
  if (!Array.isArray(items)) return false
  return items.some((item) => {
    const n = nodeType(item)
    if (n?.type === 'A_Const') return true
    // Nested sets and the lists of a set: `GROUPING SETS ((1, 2), ROLLUP (1))`.
    if (n?.type === 'GroupingSet') return groupsByPosition(n.body['content'])
    if (n?.type === 'RowExpr') return groupsByPosition(n.body['args'])
    return n?.type === 'List' && groupsByPosition(n.body['items'])
  })
}

/**
 * The name for which the parser and a target whose database is not in UTF-8 may disagree
 * ({@link nonAsciiName}); masking goes by name, so such a statement is refused there.
 */
export function ambiguousName(major: SupportedMajor, text: string): string | undefined {
  const parsed = parseWith(major, text)
  if (!parsed.ok) return 'statement'
  return nonAsciiName(parsed.statements.map((s) => s.node))
}
