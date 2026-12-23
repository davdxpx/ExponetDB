import { type ExplainNode, parseExplainPlan } from '@exponetdb/ui-data'

/**
 * A query plan as the few facts a person needs before they run a read: how
 * much work it is, how the rows of each table are found, whether they are
 * sorted, and about how many there are. Everything comes from the plan the
 * database made; nothing here runs or guesses at the statement. The names of
 * tables and indexes are untrusted text and are returned as names, never
 * inside a sentence.
 */

/**
 * How a table is read. `every`: from start to end. `start`: from the start until enough rows
 * are found. `index`: only the rows an index points to; `index_checked`: those, and each is then
 * held against conditions the index does not know. `order` and `every_order`: along an index
 * without a condition on it, until enough rows are found or to the end. `other`: another way, or
 * the plan does not say how far.
 */
export type TableReadHow =
  | 'every'
  | 'start'
  | 'index'
  | 'index_checked'
  | 'order'
  | 'every_order'
  | 'other'

export interface TableRead {
  readonly table: string
  readonly how: TableReadHow
  readonly indexes: readonly string[]
}

export type CostWeight = 'light' | 'noticeable' | 'heavy'

export interface PlanWords {
  readonly weight: CostWeight
  readonly totalCost: number
  /** The rows the statement returns, as estimated. */
  readonly rows: number | null
  /** The rows that match before a `LIMIT` cuts them, when the plan ends in one. */
  readonly matching: number | null
  readonly reads: readonly TableRead[]
  readonly sorts: boolean
}

/**
 * The planner's cost counts one page read in order as 1. Below 1,000 a read touches at most
 * a few megabytes; from 100,000 on it is the work of reading most of a gigabyte.
 */
export const NOTICEABLE_COST = 1_000
export const HEAVY_COST = 100_000

export function costWeight(totalCost: number): CostWeight {
  if (totalCost >= HEAVY_COST) return 'heavy'
  return totalCost >= NOTICEABLE_COST ? 'noticeable' : 'light'
}

/** Nodes that take in all of their rows before they give one on, so a LIMIT above does not end the scan below. */
const TAKES_ALL: ReadonlySet<string> = new Set([
  'Sort',
  'Aggregate',
  'Hash',
  'SetOp',
  'Recursive Union',
])
const JOINS: ReadonlySet<string> = new Set(['Nested Loop', 'Hash Join'])

/** Whether the rows below a node are all read, only until there are enough, or the plan does not say. */
type Extent = 'all' | 'enough' | 'unknown'

/** An aggregate over sorted input gives a group on as soon as it is complete. */
function takesAll(node: ExplainNode): boolean {
  if (node.nodeType === 'Aggregate' && node.strategy === 'Sorted') return false
  return TAKES_ALL.has(node.nodeType ?? '')
}

/** The children that feed a node its rows; the others are subqueries and CTEs, listed among them. */
function inputs(node: ExplainNode): readonly ExplainNode[] {
  return node.children.filter((child) => child.subplanName === null)
}

function extentBelow(node: ExplainNode, child: ExplainNode, extent: Extent): Extent {
  // How often and how far a subquery is read depends on what asks for it.
  if (child.subplanName !== null) return 'unknown'
  if (takesAll(node)) return 'all'
  if (node.nodeType === 'Limit') {
    // Fewer rows are expected than the LIMIT asks for, or an OFFSET runs up to the last one (then
    // the LIMIT saves nothing): the search only ends with the table.
    const short =
      (node.planRows !== null && child.planRows !== null && child.planRows <= node.planRows) ||
      (node.totalCost !== null && node.totalCost === child.totalCost)
    return short ? extent : 'enough'
  }
  if (JOINS.has(node.nodeType ?? '') && inputs(node).indexOf(child) > 0) {
    // The inner side is read for every outer row; EXISTS and NOT EXISTS stop at the first match.
    return node.joinType === 'Semi' || node.joinType === 'Anti' ? 'unknown' : 'all'
  }
  // Ends when either side does, and the plan does not say which.
  if (node.nodeType === 'Merge Join') return 'unknown'
  // A window over a sorted input may need one row more, one group more or all of them.
  if (node.nodeType === 'WindowAgg' && extent === 'enough') return 'unknown'
  return extent
}

function indexesBelow(node: ExplainNode): string[] {
  const own = node.indexName === null ? [] : [node.indexName]
  return [...own, ...node.children.flatMap(indexesBelow)]
}

function howRead(node: ExplainNode, extent: Extent): TableReadHow {
  const has = (label: string): boolean => node.details.some((detail) => detail.label === label)
  const byIndex = has('Filter') ? 'index_checked' : 'index'
  switch (node.nodeType) {
    case 'Seq Scan':
      return extent === 'all' ? 'every' : extent === 'enough' ? 'start' : 'other'
    case 'Bitmap Heap Scan':
      return byIndex
    case 'Index Scan':
    case 'Index Only Scan':
      if (has('Index condition')) return byIndex
      return extent === 'all' ? 'every_order' : extent === 'enough' ? 'order' : 'other'
    default:
      return 'other'
  }
}

/** The plan in facts, or `undefined` for a plan that cannot be read. */
export function planWords(input: unknown): PlanWords | undefined {
  const parsed = parseExplainPlan(input)
  if (!parsed.ok) return undefined
  const { root } = parsed.plan
  if (root.totalCost === null) return undefined

  const reads = new Map<string, TableRead>()
  let sorts = false
  const walk = (node: ExplainNode, extent: Extent): void => {
    if (node.nodeType === 'Sort' || node.nodeType === 'Incremental Sort') sorts = true
    if (node.relationName !== null) {
      const read: TableRead = {
        table: node.relationName,
        how: howRead(node, extent),
        indexes: [...new Set(indexesBelow(node))],
      }
      reads.set(JSON.stringify(read), read)
    }
    for (const child of node.children) walk(child, extentBelow(node, child, extent))
  }
  walk(root, 'all')

  const inner = root.nodeType === 'Limit' ? inputs(root)[0] : undefined
  return {
    weight: costWeight(root.totalCost),
    totalCost: root.totalCost,
    rows: root.planRows,
    matching: inner?.planRows ?? null,
    reads: [...reads.values()],
    sorts,
  }
}
