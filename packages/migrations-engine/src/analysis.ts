import { type BundleReport, type LintFinding, onNewTable } from '@exponetdb/migrations/lint'
import type {
  ConsumerCode,
  LedgerRecord,
  RelationSize,
  VerifyResolution,
} from '@exponetdb/postgres'
import {
  COMPATIBILITY_ORDER,
  type CompatibilityClass,
  cutLockName,
  LOCK_ORDER,
  type LockFact,
  type LockMode,
  type LockSeverity,
  lockedRelation,
  mostSevere,
  outranks,
  type StatementFacts,
  stronger,
  type VerifyCheckSpec,
  worstSeverity,
} from '@exponetdb/postgres/parser'

/**
 * The plan's per-migration analysis ([planning-and-apply.md §2](../../../../exponetdb-docs/04-migrations/planning-and-apply.md#2-plan-content),
 * [analysis.md](../../../../exponetdb-docs/04-migrations/analysis.md)) from
 * the linter's report on the stored bytes, the live relation sizes and the
 * verify.sql catalog resolution. Statement text is never repeated here; the
 * analysis references statement indexes.
 */
function worst(flags: readonly CompatibilityClass[]): CompatibilityClass {
  if (flags.length === 0) return 'unknown'
  return mostSevere(flags)
}

function key(schema: string | null, name: string): string {
  return schema === null ? name : `${schema}.${name}`
}

/**
 * What a statement drops, as the plan names it: `table public.accounts`,
 * `column public.accounts.email`. A part of a table carries the table's name; `column
 * public.email` would name nothing that exists.
 */
export function droppedObjects(statements: readonly StatementFacts[]): string[] {
  return statements
    .flatMap((s) => s.objects.filter((o) => o.action === 'drop'))
    .map((o) => {
      const name = o.table === undefined ? o.name : `${o.table.name}.${o.name}`
      return `${o.kind} ${key(o.schema, name)}`.slice(0, 300)
    })
}

/** The longest `kind` the contract of a plan's analysis takes. */
const KIND_LENGTH = 64
/** The end of a kind that does not say everything. */
const MORE = ' AND MORE'

/**
 * The readable kind, with what a person must not miss and the bare kind does not say: that a drop
 * takes everything along that depends on it, that a compound statement deletes or overwrites rows
 * its verb does not name, that a partition leaves, that the owner or the security of an object
 * changes, that triggers or rules no longer run. What does not fit is never dropped unseen: the
 * kind then ends in `AND MORE`.
 */
export function statementKind(s: StatementFacts): string {
  const security = (on: boolean) =>
    s.expectations.flatMap((e) => {
      if (e.kind !== 'row_security') return []
      if (e.enabled === on) return [`ROW SECURITY ${on ? 'ON' : 'OFF'}`]
      return e.forced === on ? [`${on ? '' : 'NO '}FORCE ROW SECURITY`] : []
    })
  const switched = (what: 'trigger' | 'rule', on: boolean) =>
    s.details.switches?.some((x) => x.what === what && x.on === on) === true
      ? [`${what.toUpperCase()} ${on ? 'ON' : 'OFF'}`]
      : []
  const words = new Set([
    ...(s.cascade ? ['CASCADE'] : []),
    ...(s.details.alsoChanges === 'delete' ? ['WITH DELETE'] : []),
    ...(s.details.detachesPartition === true ? ['DETACH PARTITION'] : []),
    ...switched('trigger', false),
    ...switched('rule', false),
    ...security(false),
    ...(s.details.ownerChange === true ? ['OWNER'] : []),
    ...(s.details.securityDefiner === true ? ['SECURITY DEFINER'] : []),
    ...(s.details.viewSecurity === true ? ['VIEW SECURITY'] : []),
    ...(s.details.alsoChanges === 'update' ? ['WITH UPDATE'] : []),
    ...(s.details.callsFunctions === true ? ['WITH FUNCTION CALL'] : []),
    // What only adds protection or work comes last.
    ...security(true),
    ...switched('trigger', true),
    ...switched('rule', true),
  ])
  const whole = [s.kind, ...words].join(' ')
  if (whole.length <= KIND_LENGTH) return whole
  // The most important words come first; one that does not fit is left out, never cut in half.
  let kind = s.kind.slice(0, KIND_LENGTH - MORE.length)
  for (const word of words) {
    if (kind.length + 1 + word.length + MORE.length <= KIND_LENGTH) kind += ` ${word}`
  }
  return `${kind}${MORE}`
}

export function statementAnalysis(
  s: StatementFacts,
  /** Whether a lock is on a table the same transactional bundle created (maturation F-12). */
  isNew: (index: number, lock: LockFact) => boolean = () => false,
) {
  const lock = s.locks.length === 0 ? null : s.locks
  return {
    index: s.index,
    line: s.line,
    kind: statementKind(s),
    transactional: !s.autocommitOnly,
    compatibility: worst(s.compatibility),
    lock:
      lock === null
        ? null
        : {
            mode: lock.reduce((best, l) => (outranks(l, best) ? l : best)).mode.slice(0, 40),
            severity: worstSeverity(lock.map((l) => l.severity)),
            objects: [...new Set(lock.map((l) => cutLockName(l.on, 300)))],
            onNewTable: lock.every((l) => isNew(s.index, l)),
          },
    rewrite: s.rewrite,
    coverage: s.coverage,
    conditional: s.conditional || s.conditionalForm,
  }
}

export function lintEntry(f: LintFinding): LintEntry {
  return {
    rule: f.rule,
    level: f.level,
    blocking: f.blocking,
    message: f.message.slice(0, 1024),
    file: f.file,
    statementIndex: f.statementIndex,
    line: f.line,
    remediation: f.remediation === '' ? null : f.remediation.slice(0, 512),
    ...(f.code === undefined ? {} : { code: f.code }),
    ...(f.column === null ? {} : { column: f.column }),
    blocksProduction: f.blocksProduction,
    ...(f.escalatedFrom === null || f.escalatedFrom === 'error'
      ? {}
      : { escalatedFrom: f.escalatedFrom }),
  }
}

export interface LintEntry {
  readonly rule: string
  readonly level: 'error' | 'warn' | 'info'
  readonly blocking: boolean
  readonly message: string
  readonly file: 'migration.yaml' | 'up.sql' | 'verify.sql' | 'down.sql' | null
  readonly statementIndex: number | null
  readonly line: number | null
  /** The catalog code of a `verify.sql` refusal (verification.md §4.2); absent otherwise. */
  readonly code?: 'MIGRATION_STATEMENT_FORBIDDEN' | 'VERIFY_CONSTRUCT_UNSUPPORTED'
  readonly remediation: string | null
  /** The column of `line`, when the parser gave one (maturation F-02). */
  readonly column?: number
  /**
   * The finding blocks a production plan of this bundle (maturation F-02); on a production plan
   * equal to `blocking`. Absent on findings the planner adds itself, which block on every tier.
   */
  readonly blocksProduction?: boolean
  /** The rule's configured level when this tier escalated the finding to `error` (F-02). */
  readonly escalatedFrom?: 'warn' | 'info'
}

/** One migration's analysis (wire shape: `MigrationAnalysis`). */
export interface MigrationAnalysis {
  readonly migrationId: string
  readonly statements: readonly ReturnType<typeof statementAnalysis>[]
  readonly compatibility: {
    readonly declared: CompatibilityClass
    readonly observed: CompatibilityClass
    readonly agreement: boolean
  }
  readonly destructive: readonly string[]
  readonly lockSeverity: LockSeverity
  readonly rewriteRisk: readonly {
    readonly relation: string
    readonly bytes: number | null
    readonly rows: number | null
    readonly estimate: true
  }[]
  readonly rowWork: RowWork
  /** On production: the measured run of the same bundle on the evidence target. */
  readonly evidenceRun?: EvidenceRun
  readonly rollback: { readonly available: boolean; readonly declaredSafety: string | null }
  readonly conditionalDdl: boolean
  readonly structuralExpectations: number
  readonly underivedStatements: number
  readonly verify: {
    readonly present: boolean
    readonly checks: readonly {
      readonly index: number
      readonly name: string
      readonly class: 'builtin' | 'consumer_code'
      readonly covers: readonly string[]
      readonly consumer: {
        readonly kind: 'function' | 'view'
        readonly identity: string
        readonly definitionDigest: string
        readonly securityDefiner: boolean
      } | null
    }[]
  }
  readonly lint: readonly LintEntry[]
}

/** What the statements do with the rows that are there (wire shape: `RowWork`). */
export interface RowWork {
  readonly items: readonly RowWorkItem[]
  /** How many more there are than `items` holds. */
  readonly more: number
}

export interface RowWorkItem {
  /** 1-based, like every statement number a person reads. */
  readonly statement: number
  readonly relation: string
  readonly work: 'read' | 'index' | 'rewrite' | 'possible_rewrite' | 'change'
  readonly bytes: number | null
  readonly rows: number | null
  /** Space the work needs beside what is there, until COMMIT; null when nothing tells it. */
  readonly extraBytes: number | null
  /** Who waits for the table while the work runs, with the locks held from statements before. */
  readonly blocks: 'everything' | 'writes' | 'changed_rows' | 'nothing' | 'unknown'
}

export interface EvidenceRun {
  readonly appliedAt: string
  readonly durationMs: number
  /** The size today of the tables of `rowWork` on the evidence target; null when not known. */
  readonly bytes: number | null
}

/** What the evidence target measured, for a plan to compare: its tables are often smaller. */
export function evidenceRun(
  row: Pick<LedgerRecord, 'appliedAt' | 'applyDurationMs'> | undefined,
  work: RowWork,
  sizes: ReadonlyMap<string, RelationSize> | undefined,
  searchPath: readonly string[],
): EvidenceRun | null {
  const durationMs = row?.applyDurationMs ?? null
  if (row === undefined || durationMs === null || durationMs < 0) return null
  const bytes = new Map(
    work.items.map((w) => {
      const name = tableName(w.relation, sizes ?? new Map(), searchPath)
      return [name, sizes?.get(name)?.bytes ?? null]
    }),
  )
  const known = [...bytes.values()].filter((b) => b !== null)
  return {
    appliedAt: new Date(row.appliedAt).toISOString(),
    durationMs,
    bytes:
      work.more > 0 || bytes.size === 0 || known.length < bytes.size
        ? null
        : known.reduce((sum, b) => sum + b, 0),
  }
}

/** The table a lock names, as `sizes` writes it. */
function tableName(
  on: string,
  sizes: ReadonlyMap<string, unknown>,
  searchPath: readonly string[],
): string {
  const named = lockedRelation(on)
  if (named === null) return on
  const names = (named.schema === null ? searchPath : [named.schema]).map(
    (p) => `${p}.${named.name}`,
  )
  return names.find((n) => sizes.has(n)) ?? names[0] ?? on
}

const MAX_ROW_WORK = 100

function blocksOf(mode: LockMode): RowWorkItem['blocks'] {
  if (mode === 'ACCESS EXCLUSIVE') return 'everything'
  if (mode === 'EXCLUSIVE' || mode === 'SHARE ROW EXCLUSIVE' || mode === 'SHARE') return 'writes'
  return 'nothing'
}

/** The work one lock stands for; null when it reads no rows, or when nobody can tell. */
function workOf(s: StatementFacts, lock: LockFact, own: boolean): RowWorkItem['work'] | null {
  if (lock.duration === 'rewrite') return s.rewrite === 'possible' ? 'possible_rewrite' : 'rewrite'
  if (lock.duration === 'scan') return own && buildsIndex(s) ? 'index' : 'read'
  if (lock.duration !== 'query' || !own) return null
  if (s.type === 'RefreshMatViewStmt') return 'rewrite'
  const change = s.details.dataChange
  return change === 'update' || change === 'delete' || change === 'merge' ? 'change' : null
}

const buildsIndex = (s: StatementFacts) =>
  s.details.createIndex !== undefined || s.details.buildsIndex === true

/**
 * What the statements read, build and write again of the rows that are there, with the size of the
 * tables (analysis.md §3), which `LinkedLocks` found. A size that is not known stays null, and so
 * does the size of an index that is not built yet; there is never a time.
 */
export function rowWork(
  statements: readonly StatementFacts[],
  transactional: boolean,
  isNew: (index: number, lock: LockFact) => boolean = () => false,
): RowWork {
  const items: RowWorkItem[] = []
  for (const s of statements) {
    for (const [i, lock] of s.locks.entries()) {
      const work = workOf(s, lock, i === 0)
      const table = s.reach?.[i]
      if (work === null || (isNew(s.index, lock) && table?.adopted !== true)) continue
      const bytes = table?.bytes ?? null
      const indexBytes = table?.indexBytes ?? null
      const on = lockedRelation(lock.on)
      const part = s.details.partitionOf?.attached
      const attached =
        part !== undefined && on !== null && on.schema === part.schema && on.name === part.name
      const written = work === 'rewrite' || work === 'possible_rewrite'
      const held = transactional ? (table?.held ?? null) : null
      const blocks = blocksOf(held === null ? lock.mode : stronger(LOCK_ORDER, held, lock.mode))
      const unsure = transactional && table?.unsure !== false
      items.push({
        statement: s.index + 1,
        relation: cutLockName(lock.on, 300),
        work,
        bytes,
        rows: table?.rows ?? null,
        extraBytes:
          // An attached table gets the indexes it lacks; what a query returns nobody knows.
          work === 'read' && !attached
            ? 0
            : written &&
                !buildsIndex(s) &&
                s.type !== 'RefreshMatViewStmt' &&
                bytes !== null &&
                indexBytes !== null
              ? bytes + indexBytes
              : null,
        blocks:
          unsure && blocks !== 'everything'
            ? 'unknown'
            : work === 'change' && blocks === 'nothing'
              ? 'changed_rows'
              : blocks,
      })
    }
  }
  return { items: items.slice(0, MAX_ROW_WORK), more: Math.max(0, items.length - MAX_ROW_WORK) }
}

/** The tables that are written again, with their estimated size. */
export function rewrittenTables(
  statements: readonly StatementFacts[],
): { relation: string; bytes: number | null; rows: number | null; estimate: true }[] {
  return statements
    .filter((s) => s.rewrite === 'table' || s.rewrite === 'possible')
    .flatMap((s) =>
      // A table that is only locked along is not rewritten.
      s.locks.flatMap((l, i) =>
        l.duration !== 'rewrite'
          ? []
          : [
              {
                relation: cutLockName(l.on, 300),
                bytes: s.reach?.[i]?.bytes ?? null,
                rows: s.reach?.[i]?.rows ?? null,
                estimate: true as const,
              },
            ],
      ),
    )
}

export interface VerifyAnalysis {
  readonly checks: readonly VerifyCheckSpec[]
  readonly resolution: VerifyResolution | null
}

/** A refusal of the verify.sql catalog resolution, as a blocking finding of the plan. */
export function resolutionFinding(resolution: VerifyResolution): LintEntry | null {
  if (resolution.ok) return null
  return {
    rule: 'verify_admission',
    level: 'error' as const,
    blocking: true,
    message: `verify.sql${resolution.check === null ? '' : ` check ${resolution.check}`}: ${resolution.reason} (${resolution.construct.slice(0, 256)}).`,
    file: 'verify.sql' as const,
    statementIndex: resolution.check,
    line: null,
    remediation:
      'Use allowlisted built-ins on tables, or declare the consumer function or view (-- calls:, -- reads-view:) exactly.',
    // A function, view or relation the catalog resolves differently than the check assumes.
    code: 'VERIFY_CONSTRUCT_UNSUPPORTED' as const,
  }
}

export function migrationAnalysis(
  report: BundleReport,
  verify: VerifyAnalysis,
  searchPath: readonly string[],
  extraFindings: readonly LintEntry[] = [],
): MigrationAnalysis {
  const statements = report.statements
  const consumer = verify.resolution?.ok === true ? verify.resolution.consumer : []
  const consumerOf = (index: number): ConsumerCode | undefined =>
    consumer.find((c) => c.check === index)
  // An invalid bundle has no declaration; it never reaches a plan (it is a blocking finding).
  const declared = report.compatibility.declared ?? 'destructive'
  const observed = report.compatibility.observed
  const order: readonly string[] = [...COMPATIBILITY_ORDER, 'unknown']
  const isNew = (index: number, lock: LockFact) =>
    report.transactional === true ? onNewTable(statements, searchPath, index, lock) : false
  return {
    migrationId: report.migrationId ?? '',
    statements: statements.map((s) => statementAnalysis(s, isNew)),
    compatibility: {
      declared,
      observed,
      agreement: observed !== 'unknown' && order.indexOf(declared) >= order.indexOf(observed),
    },
    destructive: droppedObjects(statements),
    lockSeverity: report.lockSeverity,
    rewriteRisk: rewrittenTables(statements),
    rowWork: rowWork(statements, report.transactional === true, isNew),
    rollback: {
      available: report.rollbackStatements.length > 0,
      declaredSafety:
        (report.manifest?.rollback?.script === 'down.sql'
          ? report.manifest.rollback.safety
          : null) ?? null,
    },
    conditionalDdl: statements.some((s) => s.conditional),
    structuralExpectations: statements.reduce((n, s) => n + s.expectations.length, 0),
    underivedStatements: statements.filter((s) => s.coverage === 'underived').length,
    verify: {
      present: report.verify.present,
      checks: verify.checks.map((c) => {
        const code = consumerOf(c.index)
        return {
          index: c.index,
          name: c.name.slice(0, 128),
          class: code === undefined ? ('builtin' as const) : ('consumer_code' as const),
          covers: c.covers.map((v) => v.slice(0, 128)),
          consumer:
            code === undefined
              ? null
              : {
                  kind: code.kind,
                  identity: code.declared.slice(0, 400),
                  definitionDigest: code.digest,
                  securityDefiner: false,
                },
        }
      }),
    },
    lint: [...report.findings.map(lintEntry), ...extraFindings],
  }
}

export type { LockSeverity }
