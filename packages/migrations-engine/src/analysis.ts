import { type BundleReport, type LintFinding, onNewTable } from '@exponetdb/migrations/lint'
import type { ConsumerCode, RelationSize, VerifyResolution } from '@exponetdb/postgres'
import {
  COMPATIBILITY_ORDER,
  type CompatibilityClass,
  cutLockName,
  type LockFact,
  type LockSeverity,
  lockedRelation,
  mostSevere,
  type StatementFacts,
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

/**
 * The readable kind, with what a person must not miss and the bare kind does not say: that a drop
 * takes everything along that depends on it, that a compound statement deletes or overwrites rows
 * its verb does not name, that a partition leaves, that the owner or the security of an object
 * changes.
 */
export function statementKind(s: StatementFacts): string {
  const security = s.expectations.flatMap((e) => {
    if (e.kind !== 'row_security') return []
    if (e.enabled !== undefined) return [`ROW SECURITY ${e.enabled ? 'ON' : 'OFF'}`]
    return e.forced === undefined ? [] : [`${e.forced ? '' : 'NO '}FORCE ROW SECURITY`]
  })
  const words = [
    ...(s.cascade ? ['CASCADE'] : []),
    ...(s.details.alsoChanges === 'delete' ? ['WITH DELETE'] : []),
    ...(s.details.detachesPartition === true ? ['DETACH PARTITION'] : []),
    ...security,
    ...(s.details.ownerChange === true ? ['OWNER'] : []),
    ...(s.details.securityDefiner === true ? ['SECURITY DEFINER'] : []),
    ...(s.details.viewSecurity === true ? ['VIEW SECURITY'] : []),
    ...(s.details.alsoChanges === 'update' ? ['WITH UPDATE'] : []),
    ...(s.details.callsFunctions === true ? ['WITH FUNCTION CALL'] : []),
  ]
  // The most important words come first; one that does not fit is left out, never cut in half.
  let kind = s.kind.slice(0, KIND_LENGTH)
  for (const word of words) {
    if (kind.length + 1 + word.length <= KIND_LENGTH) kind += ` ${word}`
  }
  return kind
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
            mode: (
              lock.find((l) => l.severity === worstSeverity(lock.map((x) => x.severity)))?.mode ??
              lock[0]?.mode ??
              ''
            ).slice(0, 40),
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
  sizes: ReadonlyMap<string, RelationSize>,
  searchPath: readonly string[],
  extraFindings: readonly LintEntry[] = [],
): MigrationAnalysis {
  const statements = report.statements
  const consumer = verify.resolution?.ok === true ? verify.resolution.consumer : []
  const consumerOf = (index: number): ConsumerCode | undefined =>
    consumer.find((c) => c.check === index)
  const rewriteRisk: {
    relation: string
    bytes: number | null
    rows: number | null
    estimate: true
  }[] = []
  for (const s of statements) {
    if (s.rewrite !== 'table' && s.rewrite !== 'possible') continue
    for (const l of s.locks) {
      // A table that is only locked along is not rewritten.
      if (l.duration !== 'rewrite') continue
      const { schema, name } = lockedRelation(l.on) ?? { schema: null, name: l.on }
      const facts =
        schema !== null
          ? sizes.get(`${schema}.${name}`)
          : searchPath.map((p) => sizes.get(`${p}.${name}`)).find((f) => f !== undefined)
      rewriteRisk.push({
        relation: cutLockName(l.on, 300),
        bytes: facts?.bytes ?? null,
        rows: facts?.rows ?? null,
        estimate: true,
      })
    }
  }
  // An invalid bundle has no declaration; it never reaches a plan (it is a blocking finding).
  const declared = report.compatibility.declared ?? 'destructive'
  const observed = report.compatibility.observed
  const order: readonly string[] = [...COMPATIBILITY_ORDER, 'unknown']
  return {
    migrationId: report.migrationId ?? '',
    statements: statements.map((s) =>
      statementAnalysis(s, (index, lock) =>
        report.transactional === true ? onNewTable(statements, searchPath, index, lock) : false,
      ),
    ),
    compatibility: {
      declared,
      observed,
      agreement: observed !== 'unknown' && order.indexOf(declared) >= order.indexOf(observed),
    },
    destructive: droppedObjects(statements),
    lockSeverity: report.lockSeverity,
    rewriteRisk,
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
