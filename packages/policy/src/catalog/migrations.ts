import { isJsonArray, isJsonObject, type JsonValue } from '@exponetdb/kernel'
import type { Rule, RuleEvaluation } from '../rules.ts'

/**
 * Migration rules of Wave 6 ([policy-engine.md §4](../../../../exponetdb-docs/02-control-plane/policy-engine.md),
 * "Migrations"; [staging-production-policy.md](../../../../exponetdb-docs/04-migrations/staging-production-policy.md)).
 *
 * They read `content.facts` of a `migration.apply` plan: what the planner
 * established from the stored bundles, the target and the evidence target,
 * live (C-11). A missing or malformed fact is `unknown`, which denies or
 * requires what failing requires. Structural refusals (identity, checksum
 * mismatch, missing or cyclic dependencies, ledger divergence, a stale
 * plan) are refusals of the planner and the kind, never rules a break-glass
 * grant could override (G6 order §35).
 *
 * There is no evidence bypass (C-15): a production target without an
 * evidence target has no evidence, and only a human-only break-glass grant
 * naming `migration.staging-evidence` lets such a plan proceed.
 */
export const MIGRATION_KINDS = ['migration.apply'] as const
/** Kinds that run reviewed bundle SQL on a target (apply, an explicit rollback, a resume). */
export const SQL_KINDS = ['migration.apply', 'migration.rollback', 'migration.resume'] as const
/** Kinds that run statements outside a transaction. */
export const AUTOCOMMIT_KINDS = ['migration.apply', 'migration.resume'] as const
/** Kinds whose verify.sql may run declared consumer code. */
export const VERIFYING_KINDS = ['migration.apply', 'migration.verify'] as const
/**
 * Kinds that read or change a production target with bundle SQL: the SQL
 * kinds and a verification run again, whose verify.sql (stored by the
 * caller, outside the apply checksum) answers a question about the data.
 */
export const AGENT_PRODUCTION_KINDS = [...SQL_KINDS, 'migration.verify'] as const

export type EvidenceFact =
  | 'present'
  | 'missing'
  | 'unverified'
  | 'other_verify_digest'
  | 'unreachable'
  | 'not_required'

export type LineageFact = 'match' | 'mismatch' | 'unknown' | 'not_required'

type OpenDrift = {
  readonly here: number
  readonly objects: readonly string[]
  readonly evidence: number
}

/** `content.facts` of a `migration.apply` plan. */
export interface MigrationFacts {
  readonly compatibility: string
  readonly lockSeverity: string
  readonly nontransactional: boolean
  readonly blockingFindings: number
  /** The lint rules whose findings block (maturation F-02); absent on older plans. */
  readonly blockingRules?: readonly string[]
  /** Findings a production plan of the same bundles would refuse (F-02); absent on older plans. */
  readonly productionBlockingFindings?: number
  readonly consumerCode: number
  readonly requirementsUnmet: readonly string[]
  readonly evidence: EvidenceFact
  readonly lineage: LineageFact
  /**
   * On a lineage mismatch (maturation F-12): the migrations the evidence target had applied
   * before this plan's first migration that the target lacks, and those only the target has.
   * Both empty: the difference is outside the ledgers. Absent on older plans.
   */
  readonly lineageDifference?: {
    readonly missingHere: readonly string[]
    readonly onlyHere: readonly string[]
    /** Open drift findings of both targets, and the first objects of this one; absent before. */
    readonly openDrift?: OpenDrift
  }
  readonly dependenciesVerified: boolean
  /** The failed dependencies the plan is a forward fix for (owner decision 2026-11-17); absent: none. */
  readonly forwardFixFor?: readonly string[]
  readonly legacyProject: boolean
  /** Execution roles of the plan that run under a declared BYPASSRLS exception (ADR-0034; Wave 9). */
  readonly executionRoleExceptions?: number
  /** Production: the evidence environment's execution roles compared with production's (ADR-0034 §4). */
  readonly executionRoleParity?: 'match' | 'mismatch' | 'unknown' | 'not_required'
  /**
   * Whether the SQL the plan runs is procedural (OD-55 (c)): `DO` blocks,
   * procedure calls, functions a top-level `SELECT` calls, routines or
   * triggers the bundle creates, dynamic SQL where the text shows it; a
   * statement list that is not known counts as procedural.
   */
  readonly procedural?: boolean
  /** Why, as fixed codes (`do_block`, `call`, `function_call`, `routine_created`, …). */
  readonly proceduralReasons?: readonly string[]
  /**
   * The target's mode (ADR-0039): `observed` is never written to (W10-4). Absent on plans made
   * before W10-4, which were made for managed targets only.
   */
  readonly targetMode?: 'managed' | 'observed'
  /**
   * The lock behind `lockSeverity` (maturation round 2, UXT-5 N8): the migration, the statement
   * (1-based), the lock mode, the relation as written, and what its duration depends on. Absent
   * when no statement takes a lock, and on plans made before.
   */
  readonly lockDetail?: LockDetail
}

export type LockDetail = {
  readonly migrationId: string
  readonly statement: number
  readonly mode: string
  readonly on: string
  readonly duration: 'brief' | 'scan' | 'rewrite' | 'query'
}

const DURATIONS = new Set(['brief', 'scan', 'rewrite', 'query'])

function lockDetailOf(v: JsonValue | undefined): LockDetail | null {
  if (!isJsonObject(v)) return null
  const { migrationId, statement, mode, on, duration } = v
  return typeof migrationId === 'string' &&
    typeof statement === 'number' &&
    typeof mode === 'string' &&
    typeof on === 'string' &&
    typeof duration === 'string' &&
    DURATIONS.has(duration)
    ? {
        migrationId: migrationId.slice(0, 210),
        statement,
        mode: mode.slice(0, 40),
        on: on.slice(0, 130),
        duration: duration as LockDetail['duration'],
      }
    : null
}

/** Why the lock has its severity, in words (round-2 UXT-5 N8). */
function lockWords(d: LockDetail): string {
  const how =
    d.duration === 'brief'
      ? 'brief: a catalog change, no rewrite or scan'
      : d.duration === 'scan'
        ? 'held while the table is scanned'
        : d.duration === 'rewrite'
          ? 'held while the table is rewritten'
          : 'held for the statement'
  const queue =
    d.mode === 'ACCESS EXCLUSIVE'
      ? " Even a brief ACCESS EXCLUSIVE lock waits behind open transactions and blocks every read and write of the table while it waits, up to the bundle's lockTimeout."
      : ''
  return `statement ${d.statement} of ${d.migrationId} takes ${d.mode} on ${d.on} (${how}).${queue}`
}

const EVIDENCE = new Set([
  'present',
  'missing',
  'unverified',
  'other_verify_digest',
  'unreachable',
  'not_required',
])
const LINEAGE = new Set(['match', 'mismatch', 'unknown', 'not_required'])
const TARGET_MODES = new Set(['managed', 'observed'])

export function migrationFacts(content: JsonValue | undefined): MigrationFacts | undefined {
  const facts = isJsonObject(content) ? content['facts'] : undefined
  if (!isJsonObject(facts)) return undefined
  const f = facts
  if (
    typeof f['compatibility'] !== 'string' ||
    typeof f['lockSeverity'] !== 'string' ||
    typeof f['nontransactional'] !== 'boolean' ||
    typeof f['blockingFindings'] !== 'number' ||
    typeof f['consumerCode'] !== 'number' ||
    !isJsonArray(f['requirementsUnmet']) ||
    !f['requirementsUnmet'].every((r) => typeof r === 'string') ||
    typeof f['evidence'] !== 'string' ||
    !EVIDENCE.has(f['evidence']) ||
    typeof f['lineage'] !== 'string' ||
    !LINEAGE.has(f['lineage']) ||
    typeof f['dependenciesVerified'] !== 'boolean' ||
    typeof f['legacyProject'] !== 'boolean' ||
    (f['targetMode'] !== undefined &&
      (typeof f['targetMode'] !== 'string' || !TARGET_MODES.has(f['targetMode']))) ||
    (f['forwardFixFor'] !== undefined &&
      (!isJsonArray(f['forwardFixFor']) ||
        !f['forwardFixFor'].every((r) => typeof r === 'string'))) ||
    (f['blockingRules'] !== undefined &&
      (!isJsonArray(f['blockingRules']) ||
        !f['blockingRules'].every((r) => typeof r === 'string'))) ||
    (f['productionBlockingFindings'] !== undefined &&
      typeof f['productionBlockingFindings'] !== 'number') ||
    (f['lineageDifference'] !== undefined && lineageDifferenceOf(f['lineageDifference']) === null)
  ) {
    return undefined
  }
  return {
    ...(f['targetMode'] === undefined
      ? {}
      : { targetMode: f['targetMode'] as 'managed' | 'observed' }),
    ...(f['forwardFixFor'] === undefined ? {} : { forwardFixFor: f['forwardFixFor'] as string[] }),
    ...(f['blockingRules'] === undefined ? {} : { blockingRules: f['blockingRules'] as string[] }),
    ...((d) => (d === null ? {} : { lineageDifference: d }))(
      lineageDifferenceOf(f['lineageDifference']),
    ),
    ...(typeof f['productionBlockingFindings'] === 'number'
      ? { productionBlockingFindings: f['productionBlockingFindings'] }
      : {}),
    ...((d) => (d === null ? {} : { lockDetail: d }))(lockDetailOf(f['lockDetail'])),
    compatibility: f['compatibility'],
    lockSeverity: f['lockSeverity'],
    nontransactional: f['nontransactional'],
    blockingFindings: f['blockingFindings'],
    consumerCode: f['consumerCode'],
    requirementsUnmet: f['requirementsUnmet'] as string[],
    evidence: f['evidence'] as EvidenceFact,
    lineage: f['lineage'] as LineageFact,
    dependenciesVerified: f['dependenciesVerified'],
    legacyProject: f['legacyProject'],
  }
}

function openDriftOf(v: JsonValue | undefined): OpenDrift | null {
  if (!isJsonObject(v)) return null
  const { here, evidence, objects } = v
  if (typeof here !== 'number' || typeof evidence !== 'number') return null
  if (!isJsonArray(objects) || !objects.every((x) => typeof x === 'string')) return null
  return { here, evidence, objects: objects as string[] }
}

function lineageDifferenceOf(
  v: JsonValue | undefined,
): NonNullable<MigrationFacts['lineageDifference']> | null {
  if (!isJsonObject(v)) return null
  const missing = v['missingHere']
  const only = v['onlyHere']
  if (!isJsonArray(missing) || !missing.every((x) => typeof x === 'string')) return null
  if (!isJsonArray(only) || !only.every((x) => typeof x === 'string')) return null
  const openDrift = openDriftOf(v['openDrift'])
  return {
    missingHere: missing as string[],
    onlyHere: only as string[],
    ...(openDrift === null ? {} : { openDrift }),
  }
}

/** The names that fit into `room` characters, and how many more there are. */
function listed(names: readonly string[], total: number, room: number): string {
  let text = ''
  let shown = 0
  for (const name of names) {
    if (text.length + name.length + 2 > room) break
    text += shown === 0 ? name : `, ${name}`
    shown += 1
  }
  return total > shown ? `${text} and ${total - shown} more` : text
}

/** The facts hold at most this many ids of each ledger: a full list can have been longer. */
const LEDGER_NAMES = 32

function listedIds(ids: readonly string[], room: number): string {
  const text = listed(ids, ids.length, room)
  if (ids.length < LEDGER_NAMES) return text
  return / and \d+ more$/.test(text)
    ? text.replace(/ and (\d+ more)$/, ' and at least $1')
    : `${text}, possibly more`
}

/** What the last drift checks know about it, as sentences; empty when they know nothing. */
function driftText(d: OpenDrift | undefined, room: number): string {
  if (d === undefined) return ''
  const findings = (n: number) => `${n} open drift finding${n === 1 ? '' : 's'}`
  const named = d.objects.length === 0 ? '' : `: ${listed(d.objects, d.here, room)}`
  return [
    ...(d.here > 0 ? [` At its last drift check production had ${findings(d.here)}${named}.`] : []),
    ...(d.evidence > 0
      ? [` The evidence target had ${findings(d.evidence)} at its last check.`]
      : []),
  ].join('')
}

/** The lineage mismatch in words (maturation F-12): what production lacks or has extra. */
function lineageMessage(d: MigrationFacts['lineageDifference']): {
  message: string
  remediation: string
} {
  const base = 'Production and the evidence target diverged before this migration'
  if (d === undefined) {
    return {
      message: `${base}.`,
      remediation:
        'Compare the two ledgers (migration status of both targets) and run a drift check on production.',
    }
  }
  // A message has 1,024 characters; the lists share what the sentences leave.
  const lists = [d.missingHere, d.onlyHere, d.openDrift?.objects ?? []]
  const room = Math.floor(640 / Math.max(1, lists.filter((l) => l.length > 0).length))
  const parts: string[] = []
  if (d.missingHere.length > 0) {
    parts.push(
      `applied on the evidence target but not on production: ${listedIds(d.missingHere, room)}`,
    )
  }
  if (d.onlyHere.length > 0) {
    parts.push(`applied on production only: ${listedIds(d.onlyHere, room)}`)
  }
  const drift = driftText(d.openDrift, room)
  if (parts.length === 0) {
    return {
      message: `${base}: up to there both had applied the same migrations, so something changed outside of migrations (drift).${drift}`,
      remediation: `${
        drift === ''
          ? 'Run a drift check on both targets: open findings name the objects (accepted drift is not listed).'
          : 'Look at the drift findings; a drift check brings them up to date.'
      } Reconcile the change into a migration, or approve the plan knowingly.`,
    }
  }
  return {
    message: `${base}; ${parts.join('; ')}.${drift}`,
    remediation:
      'Promote the missing migrations to production first (or include them in this plan), or discard the ones that will never reach production; otherwise an approver accepts the difference.',
  }
}

const UNKNOWN: RuleEvaluation = {
  result: 'unknown',
  message: 'The plan carries no readable migration facts.',
}

function approvals(params: Readonly<Record<string, JsonValue>>, extra: 'reauth' | null = null) {
  const count = params['approvals']
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 10) {
    return []
  }
  const within = params['reauthWithinSeconds']
  const reauth =
    extra === 'reauth' &&
    typeof within === 'number' &&
    Number.isSafeInteger(within) &&
    within >= 1 &&
    within <= 900
      ? [{ kind: 'reauth' as const, withinSeconds: within }]
      : []
  if (extra === 'reauth' && reauth.length === 0) return []
  return [{ kind: 'approval' as const, count, permission: 'plans.approve' as const }, ...reauth]
}

function prodOnly(
  tier: 'prod' | 'nonprod' | undefined,
  evaluate: () => RuleEvaluation,
): RuleEvaluation {
  if (tier === 'nonprod') {
    return { result: 'not_applicable', message: 'The target is not production.' }
  }
  if (tier === undefined) {
    return { result: 'unknown', message: 'The tier of the target is not known.' }
  }
  return evaluate()
}

export const migrationLintErrors: Rule = {
  id: 'migration.lint-errors',
  version: 1,
  description: 'Blocking lint findings and refused verify.sql checks deny the plan.',
  appliesTo: SQL_KINDS,
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: [],
  defaults: {},
  requirements: () => [],
  evaluate({ request }) {
    const f = migrationFacts(request.content)
    if (f === undefined) return UNKNOWN
    const rules = f.blockingRules ?? []
    if (f.blockingFindings === 0) {
      const later = f.productionBlockingFindings ?? 0
      // Maturation F-02: a staging plan says what the production plan will refuse.
      return later > 0 && request.subject.tier !== 'prod'
        ? {
            result: 'pass',
            message: `No blocking finding on this target; ${later} finding${later === 1 ? '' : 's'} will block the production plan of these bundles (see the lint findings marked blocksProduction).`,
            facts: { productionBlockingFindings: later },
            remediation:
              'Fix them in the same bundle before it is applied anywhere: plan a new revision (same migration id) with the corrected files.',
          }
        : { result: 'pass', message: 'No blocking finding.' }
    }
    return {
      result: 'fail',
      message:
        rules.length === 0
          ? `The bundles have ${f.blockingFindings} blocking finding${f.blockingFindings === 1 ? '' : 's'}.`
          : `The bundles have ${f.blockingFindings} blocking finding${f.blockingFindings === 1 ? '' : 's'}: ${rules.join(', ')}.`,
      facts: {
        blockingFindings: f.blockingFindings,
        ...(rules.length === 0 ? {} : { rules: [...rules] }),
      },
      remediation:
        'Read each finding in the plan analysis (change.analysis.perMigration[].lint: rule, message, file, line, remediation). Fix it in the same bundle: a bundle applied nowhere yet is revised under the same migration id (the next revision); a bundle already applied elsewhere needs a later bundle that depends on it, planned together with it, or the bundle is discarded and replaced.',
    }
  },
}

function requirementRule(
  id: string,
  requirement: string,
  description: string,
  message: string,
  kinds: readonly string[] = MIGRATION_KINDS,
): Rule {
  return {
    id,
    version: 1,
    description,
    appliesTo: kinds,
    severity: 'deny',
    overridableByBreakGlass: false,
    facts: [],
    defaults: {},
    requirements: () => [],
    evaluate({ request }) {
      const f = migrationFacts(request.content)
      if (f === undefined) return UNKNOWN
      return f.requirementsUnmet.includes(requirement)
        ? { result: 'fail', message, facts: { requirement } }
        : { result: 'pass', message: 'Met.' }
    },
  }
}

export const migrationPgVersion = requirementRule(
  'migration.pg-version',
  'postgres',
  'requires.postgres is satisfied by the target server version.',
  'The target server version does not satisfy requires.postgres.',
)

export const migrationExtensions = requirementRule(
  'migration.extensions',
  'extensions',
  'requires.extensions are installed in the required versions.',
  'A required extension is missing or has another version; install it with a node operation first.',
)

export const migrationExecutionRole = requirementRule(
  'migration.execution-role',
  'execution_role',
  'Every execution role alias maps to a usable NOLOGIN owner the migrator may SET ROLE into.',
  'An execution role is not mapped in the registry or not usable (NOLOGIN, SET-only membership, nothing protected reachable).',
  SQL_KINDS,
)

export const migrationStagingEvidence: Rule = {
  id: 'migration.staging-evidence',
  version: 1,
  description:
    'Production applies a checksum only after it was applied and verified on the configured evidence target (C-15); no evidence override exists.',
  appliesTo: MIGRATION_KINDS,
  severity: 'deny',
  overridableByBreakGlass: true,
  breakGlass: { risk: 'high', tiers: ['prod'] },
  facts: [],
  defaults: {},
  requirements: () => [],
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => {
      const f = migrationFacts(request.content)
      if (f === undefined) return UNKNOWN
      if (f.evidence === 'present' || f.evidence === 'other_verify_digest') {
        return {
          result: 'pass',
          message: 'The evidence target applied and verified this checksum.',
        }
      }
      return {
        result: f.evidence === 'unreachable' ? 'unknown' : 'fail',
        message:
          f.evidence === 'unreachable'
            ? 'The evidence target could not be read; evidence is not assumed.'
            : 'The evidence target has not applied and verified this checksum.',
        facts: { evidence: f.evidence },
        remediation: 'Apply and verify the same bundles on the evidence target first.',
      }
    })
  },
}

export const migrationStagingVerifyDigest: Rule = {
  id: 'migration.staging-verify-digest',
  version: 1,
  description: 'The evidence target verified with the same verify.sql digest production will use.',
  appliesTo: MIGRATION_KINDS,
  severity: 'require',
  overridableByBreakGlass: true,
  breakGlass: { risk: 'elevated', tiers: ['prod'] },
  facts: [],
  defaults: {},
  requirements: () => [{ kind: 'break_glass', rules: ['migration.staging-verify-digest'] }],
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => {
      const f = migrationFacts(request.content)
      if (f === undefined) return UNKNOWN
      return f.evidence === 'other_verify_digest'
        ? {
            result: 'fail',
            message: 'The evidence target verified another verify.sql.',
            remediation: 'Run migration.verify on the evidence target with this revision.',
          }
        : { result: 'pass', message: 'Same verify digest.' }
    })
  },
}

export const migrationDependenciesVerified: Rule = {
  id: 'migration.dependencies-verified',
  // Version 2 (Part A follow-up 4): the target's baseline counts as a dependency of every plan.
  // Version 3 (owner decision 2026-11-17): a declared forward fix passes for the failed
  // dependency it names directly; the planner checked the claim (forwardFixProblems).
  version: 3,
  description:
    "Dependencies, and the target's baseline of an imported history, are verified on the production target, not only applied.",
  appliesTo: MIGRATION_KINDS,
  severity: 'require',
  overridableByBreakGlass: true,
  breakGlass: { risk: 'high', tiers: ['prod'] },
  facts: [],
  defaults: {},
  requirements: () => [{ kind: 'break_glass', rules: ['migration.dependencies-verified'] }],
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => {
      const f = migrationFacts(request.content)
      if (f === undefined) return UNKNOWN
      const fixes = f.forwardFixFor ?? []
      if (f.dependenciesVerified && fixes.length > 0) {
        return {
          result: 'pass',
          message: `Forward fix for ${fixes.join(', ')}: its verification failed and this plan names it directly; every other applied dependency passed. Run migration.verify for it after the apply.`,
        }
      }
      return f.dependenciesVerified
        ? { result: 'pass', message: 'Every applied dependency passed its verification.' }
        : {
            result: 'fail',
            message:
              "An applied dependency, or the target's baseline, has no passing verification on this target.",
            remediation:
              'Run migration.verify for the dependency, or for the baseline (baseline:<slug>), first.',
          }
    })
  },
}

export const migrationFingerprintLineage: Rule = {
  id: 'migration.fingerprint-lineage',
  version: 1,
  description:
    "Production's current fingerprint equals the evidence target's fingerprint before the migration (OD-14 (a)); a mismatch needs an approval.",
  appliesTo: MIGRATION_KINDS,
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1 },
  requirements: (params) => approvals(params),
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => {
      const f = migrationFacts(request.content)
      if (f === undefined) return UNKNOWN
      if (f.legacyProject || f.lineage === 'match' || f.lineage === 'not_required') {
        return { result: 'not_applicable', message: 'Lineage matches or is shown as a warning.' }
      }
      if (f.lineage === 'unknown') {
        return {
          result: 'unknown',
          message:
            'No fingerprint of the evidence target before this migration is known to compare with.',
          facts: { lineage: f.lineage },
        }
      }
      const d = f.lineageDifference
      return {
        result: 'fail',
        ...lineageMessage(d),
        facts: {
          lineage: f.lineage,
          ...(d === undefined
            ? {}
            : { missingHere: [...d.missingHere], onlyHere: [...d.onlyHere] }),
        },
      }
    })
  },
}

export const migrationFingerprintLineageLegacy: Rule = {
  id: 'migration.fingerprint-lineage-legacy',
  version: 1,
  description:
    'For an imported legacy project, a lineage mismatch is shown as a warning until it is reconciled (OD-14 (a)).',
  appliesTo: MIGRATION_KINDS,
  severity: 'warn',
  overridableByBreakGlass: false,
  facts: [],
  defaults: {},
  requirements: () => [],
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => {
      const f = migrationFacts(request.content)
      if (f === undefined) return UNKNOWN
      if (!f.legacyProject || f.lineage === 'match' || f.lineage === 'not_required') {
        return { result: 'not_applicable', message: 'Not a legacy lineage difference.' }
      }
      return {
        result: 'fail',
        message: 'Production and the evidence target diverged (imported legacy history).',
        facts: { lineage: f.lineage },
      }
    })
  },
}

const NON_ADDITIVE = new Set(['potentially_breaking', 'data_rewrite', 'destructive', 'unknown'])

export const migrationCompatibility: Rule = {
  id: 'migration.compatibility',
  version: 1,
  description:
    'A production migration that is not additive needs a human approval (with the compatibility attestation of the running build).',
  appliesTo: MIGRATION_KINDS,
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1 },
  requirements: (params) => approvals(params),
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => {
      const f = migrationFacts(request.content)
      if (f === undefined) return UNKNOWN
      return NON_ADDITIVE.has(f.compatibility)
        ? {
            result: 'fail',
            message: `The observed compatibility class is ${f.compatibility}.`,
            facts: { compatibility: f.compatibility },
          }
        : { result: 'pass', message: 'Additive.' }
    })
  },
}

export const migrationDestructiveBackup: Rule = {
  id: 'migration.destructive-backup',
  version: 1,
  description:
    'A destructive, data-rewriting or unclassified production migration needs a verified backup newer than 24 hours (Wave 9); until then it is blocked or needs break-glass.',
  appliesTo: SQL_KINDS,
  severity: 'require',
  overridableByBreakGlass: true,
  breakGlass: { risk: 'critical', tiers: ['prod'] },
  facts: [],
  defaults: {},
  requirements: () => [{ kind: 'backup', newerThan: 'PT24H', verified: true }],
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => {
      const f = migrationFacts(request.content)
      if (f === undefined) return UNKNOWN
      return ['destructive', 'data_rewrite', 'unknown'].includes(f.compatibility)
        ? {
            result: 'fail',
            message: 'A verified recent backup is required before this change.',
            facts: { compatibility: f.compatibility },
          }
        : { result: 'not_applicable', message: 'Not destructive.' }
    })
  },
}

export const migrationLockRisk: Rule = {
  id: 'migration.lock-risk',
  version: 1,
  description: 'A production migration with a high or unknown lock severity needs an approval.',
  appliesTo: SQL_KINDS,
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1 },
  requirements: (params) => approvals(params),
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => {
      const f = migrationFacts(request.content)
      if (f === undefined) return UNKNOWN
      return f.lockSeverity === 'high' ||
        f.lockSeverity === 'critical' ||
        f.lockSeverity === 'unknown'
        ? {
            result: 'fail',
            // Round-2 UXT-5 N8: which statement, which lock, and why it needs an approval.
            message:
              f.lockDetail === undefined
                ? `Lock severity ${f.lockSeverity}.`
                : `Lock severity ${f.lockSeverity}: ${lockWords(f.lockDetail)}`,
            facts: { lock: f.lockSeverity },
          }
        : { result: 'pass', message: 'Lock severity below high.' }
    })
  },
}

export const migrationNontransactional: Rule = {
  id: 'migration.nontransactional',
  version: 1,
  description:
    'A non-transactional production migration (or its resume) needs an approval and a fresh re-authentication.',
  appliesTo: AUTOCOMMIT_KINDS,
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1, reauthWithinSeconds: 300 },
  requirements: (params) => approvals(params, 'reauth'),
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => {
      const f = migrationFacts(request.content)
      if (f === undefined) return UNKNOWN
      return f.nontransactional
        ? { result: 'fail', message: 'Statements run outside a transaction.' }
        : { result: 'not_applicable', message: 'Transactional.' }
    })
  },
}

export const migrationAgentProduction: Rule = {
  id: 'migration.agent-production',
  // 2 (Wave 7): also a verification run again (`migration.verify`).
  version: 2,
  description:
    'A production migration or verification run an AI agent client initiates needs a human approval (OD-9: the human may approve the plan the agent proposed).',
  appliesTo: AGENT_PRODUCTION_KINDS,
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1 },
  requirements: (params) => approvals(params),
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () =>
      request.principal.client === 'mcp' || request.principal.kind !== 'human'
        ? {
            result: 'fail',
            message: 'Not initiated by a person through a first-party client.',
            facts: { client: request.principal.client, kind: request.principal.kind },
          }
        : { result: 'pass', message: 'A person initiated it.' },
    )
  },
}

export const migrationVerifyConsumerCode: Rule = {
  id: 'migration.verify-consumer-code',
  version: 1,
  description:
    'verify.sql checks that call a consumer function or read a consumer view need an explicit approval on every tier.',
  appliesTo: VERIFYING_KINDS,
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1 },
  requirements: (params) => approvals(params),
  evaluate({ request }) {
    const f = migrationFacts(request.content)
    if (f === undefined) return UNKNOWN
    return f.consumerCode > 0
      ? {
          result: 'fail',
          message: 'verify.sql runs declared consumer code; a person accepts it by approving.',
          facts: { consumerCode: f.consumerCode },
        }
      : { result: 'not_applicable', message: 'No consumer code.' }
  },
}

export const migrationVerifySupersedesProduction: Rule = {
  id: 'migration.verify-supersedes-production',
  version: 1,
  description:
    'A production verification run that closes a stuck operation (it names it) needs an approval and a fresh re-authentication, as a resume does (verification campaign D0-01).',
  appliesTo: ['migration.verify'],
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1, reauthWithinSeconds: 300 },
  requirements: (params) => approvals(params, 'reauth'),
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => {
      const named = isJsonObject(request.content) ? request.content['supersedes'] : undefined
      return typeof named === 'string'
        ? {
            result: 'fail',
            message: 'It closes the operation it names.',
            facts: { supersedes: named },
          }
        : { result: 'not_applicable', message: 'It closes no operation.' }
    })
  },
}

export const migrationRollbackProduction: Rule = {
  id: 'migration.rollback-production',
  version: 1,
  description:
    'Running down.sql on production needs a human approval and a fresh re-authentication (an explicit rollback plan, never automatic).',
  appliesTo: ['migration.rollback'],
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1, reauthWithinSeconds: 300 },
  requirements: (params) => approvals(params, 'reauth'),
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => ({
      result: 'fail',
      message: 'A production rollback runs only after a human approval.',
    }))
  },
}

export const migrationGiveUpProduction: Rule = {
  id: 'migration.give-up-production',
  version: 1,
  description:
    'Giving up a non-transactional migration that stopped part-way on production leaves what finished and drops the invalid index: a human approval and a fresh re-authentication.',
  appliesTo: ['migration.give_up'],
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1, reauthWithinSeconds: 300 },
  requirements: (params) => approvals(params, 'reauth'),
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => ({
      result: 'fail',
      message: 'On production a migration is given up only after a human approval.',
    }))
  },
}

export const migrationBaselineProduction: Rule = {
  id: 'migration.baseline-production',
  version: 1,
  description:
    'Baselining a production target records reviewed legacy history as applied: a human approval and a fresh re-authentication.',
  appliesTo: ['migration.baseline'],
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1, reauthWithinSeconds: 300 },
  requirements: (params) => approvals(params, 'reauth'),
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => ({
      result: 'fail',
      message: 'A production baseline is recorded only after a human approval.',
    }))
  },
}

/**
 * `migration.ledger-reconcile-production` (TC-007, MIG-03): `ledger.reconcile` adopts the target's
 * ledger as the truth (ledger.md §5), after a restore or a hand change, and so unblocks schema
 * plans on a ledger ExponetDB did not write. It reads only the tier the planner resolved (the
 * plan carries no migration facts): on production, a human approval and a fresh re-authentication;
 * an unknown tier requires the same, and no break-glass grant overrides it.
 */
export const migrationLedgerReconcileProduction: Rule = {
  id: 'migration.ledger-reconcile-production',
  version: 1,
  description:
    'Adopting a production target ledger as the truth (after a restore or a hand change) needs a human approval and a fresh re-authentication.',
  appliesTo: ['ledger.reconcile'],
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1, reauthWithinSeconds: 300 },
  requirements: (params) => approvals(params, 'reauth'),
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => ({
      result: 'fail',
      message: 'A production ledger is adopted as the truth only after a human approval.',
    }))
  },
}

/** The execution role facts a legacy replay plan binds (`content.executionRoleCheck`). */
function replayRoleCheck(
  content: JsonValue | undefined,
): { readonly role: string; readonly problem: string | null } | undefined {
  const check = isJsonObject(content) ? content['executionRoleCheck'] : undefined
  if (!isJsonObject(check) || typeof check['role'] !== 'string') return undefined
  const problem = check['problem']
  if (problem !== null && typeof problem !== 'string') return undefined
  return { role: check['role'], problem }
}

export const migrationImportExecutionRole: Rule = {
  id: 'migration.import-execution-role',
  version: 1,
  description:
    'A legacy replay runs as an execution role the migrator may SET ROLE into, checked like an apply (Wave 9 order A3); no override.',
  appliesTo: ['migration.import.replay'],
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: [],
  defaults: {},
  requirements: () => [],
  evaluate({ request }) {
    const check = replayRoleCheck(request.content)
    if (check === undefined) {
      return { result: 'unknown', message: 'The plan carries no execution role check.' }
    }
    return check.problem === null || check.problem === 'declared_exception'
      ? { result: 'pass', message: 'The execution role is usable on the scratch target.' }
      : {
          result: 'fail',
          message: `The execution role is not usable on the scratch target: ${check.problem}.`,
          facts: { role: check.role, problem: check.problem },
          remediation:
            'Map the alias to a NOLOGIN owner without privileged attributes and grant it to exponetdb_migrator WITH INHERIT FALSE, SET TRUE.',
        }
  },
}

/** Kinds that run SQL as an execution role (ADR-0034): the SQL kinds and the legacy replay. */
const EXECUTION_ROLE_KINDS = [...SQL_KINDS, 'migration.import.replay'] as const

export const migrationExecutionRoleException: Rule = {
  id: 'migration.execution-role-exception',
  version: 1,
  description:
    'A plan whose execution role carries BYPASSRLS under a declared exception (ADR-0034) shows it in every plan; it never blocks by itself.',
  appliesTo: EXECUTION_ROLE_KINDS,
  severity: 'warn',
  overridableByBreakGlass: false,
  facts: [],
  defaults: {},
  requirements: () => [],
  evaluate({ request }) {
    const content = request.content
    const facts = isJsonObject(content) ? content['facts'] : undefined
    const count = isJsonObject(facts) ? facts['executionRoleExceptions'] : undefined
    const replay = replayRoleCheck(content)
    const used =
      (typeof count === 'number' && count > 0) || replay?.problem === 'declared_exception'
    return used
      ? {
          result: 'fail',
          message:
            'The execution role runs with BYPASSRLS under a declared exception: row security does not apply to what the migration reads.',
          facts: { roles: typeof count === 'number' ? count : 1 },
          remediation:
            'Move SECURITY DEFINER functions to a dedicated definer role so the execution role can drop BYPASSRLS, then revoke the exception.',
        }
      : { result: 'not_applicable', message: 'No declared exception is used.' }
  },
}

export const migrationExecutionRoleParity: Rule = {
  id: 'migration.execution-role-parity',
  version: 1,
  description:
    "Production: the evidence environment's execution roles have the attributes and the exception status of production's (ADR-0034 §4); a warning otherwise.",
  appliesTo: MIGRATION_KINDS,
  severity: 'warn',
  overridableByBreakGlass: false,
  facts: [],
  defaults: {},
  requirements: () => [],
  evaluate({ request }) {
    return prodOnly(request.subject.tier, () => {
      const content = request.content
      const facts = isJsonObject(content) ? content['facts'] : undefined
      const parity = isJsonObject(facts) ? facts['executionRoleParity'] : undefined
      if (parity === 'match' || parity === 'not_required') {
        return { result: 'pass', message: 'The evidence ran under equal execution roles.' }
      }
      return {
        result: 'fail',
        message:
          parity === 'mismatch'
            ? "The evidence environment's execution roles differ in attributes or exception status: its verification proves less about production."
            : 'Whether the evidence ran under equal execution roles is not known.',
        facts: { parity: typeof parity === 'string' ? parity : 'unknown' },
      }
    })
  },
}

/** Kinds an agent can plan whose SQL may be procedural: the SQL kinds and the legacy replay. */
const PROCEDURAL_KINDS = [...SQL_KINDS, 'migration.import.replay'] as const

/**
 * The procedural classification a plan carries (`content.facts.procedural`):
 * `true` or `false`, or `unclassified` when the plan carries none or a
 * malformed one, which counts as procedural (OD-55 (c): fail closed).
 */
function proceduralOf(content: JsonValue | undefined): {
  readonly procedural: boolean | 'unclassified'
  readonly reasons: readonly string[]
} {
  const facts = isJsonObject(content) ? content['facts'] : undefined
  const value = isJsonObject(facts) ? facts['procedural'] : undefined
  const reasons = isJsonObject(facts) ? facts['proceduralReasons'] : undefined
  const list =
    isJsonArray(reasons) && reasons.every((r) => typeof r === 'string')
      ? (reasons as string[]).slice(0, 8)
      : []
  return typeof value === 'boolean'
    ? { procedural: value, reasons: list }
    : { procedural: 'unclassified', reasons: ['unclassified'] }
}

export const migrationAgentProcedural: Rule = {
  id: 'migration.agent-procedural',
  version: 1,
  description:
    'A migration plan an AI agent client initiates whose SQL is procedural (DO blocks, called or created routines, triggers, dynamic SQL; unclassified counts as procedural) needs a human approval on every tier (OD-55 (c)).',
  appliesTo: PROCEDURAL_KINDS,
  severity: 'require',
  overridableByBreakGlass: false,
  facts: [],
  defaults: { approvals: 1 },
  requirements: (params) => approvals(params),
  evaluate({ request }) {
    const p = request.principal
    if (p.kind === 'human' && (p.client === 'web' || p.client === 'cli')) {
      return { result: 'not_applicable', message: 'A person initiated it.' }
    }
    const { procedural, reasons } = proceduralOf(request.content)
    return procedural === false
      ? { result: 'pass', message: 'No procedural statement.' }
      : {
          result: 'fail',
          message:
            procedural === true
              ? 'The SQL is procedural: code it runs can act as any role the migrator holds; a person approves it.'
              : 'The plan carries no procedural classification; it counts as procedural.',
          facts: { client: p.client, kind: p.kind, reasons: [...reasons] },
          remediation: 'Ask a person to review and approve the plan.',
        }
  },
}

export const migrationProceduralNontransactional: Rule = {
  id: 'migration.procedural-nontransactional',
  version: 1,
  description:
    'Procedural SQL in a non-transactional bundle is refused for every principal: its statements commit one by one, so the ledger guard cannot roll back what they do (OD-55 (d)).',
  appliesTo: AUTOCOMMIT_KINDS,
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: [],
  defaults: {},
  requirements: () => [],
  evaluate({ request }) {
    const f = migrationFacts(request.content)
    if (f === undefined) return UNKNOWN
    if (!f.nontransactional) {
      return { result: 'not_applicable', message: 'Transactional: the ledger guard applies.' }
    }
    const { procedural, reasons } = proceduralOf(request.content)
    return procedural === false
      ? { result: 'pass', message: 'No procedural statement.' }
      : {
          result: 'fail',
          message:
            'A non-transactional bundle runs procedural SQL the ledger guard cannot roll back.',
          facts: { reasons: [...reasons] },
          remediation:
            'Move the procedural statements into a transactional bundle; keep only the statement that needs autocommit here.',
        }
  },
}

/**
 * W10-4 (ADR-0039 §3, amended 2026-11-04): a `migration.apply` plan for an observed target is
 * built for real, so production's plan, evidence and binding can be shown, and denied here. No
 * operation and no approval can exist for it. It declares no parameter (a setting can change
 * nothing) and no break-glass grant overrides it; the kind refuses such a plan a second time.
 */
export const migrationObservedTarget: Rule = {
  id: 'migration.observed-target',
  version: 1,
  description:
    'A migration plan for an observed target (ADR-0039) is shown and denied: ExponetDB never writes to an observed target; no grant and no setting overrides it.',
  appliesTo: MIGRATION_KINDS,
  severity: 'deny',
  overridableByBreakGlass: false,
  facts: [],
  defaults: {},
  requirements: () => [],
  evaluate({ request }) {
    const f = migrationFacts(request.content)
    if (f === undefined) return UNKNOWN
    // The plan's own target binding counts too: a plan path that forgot the fact stays denied.
    const target = isJsonObject(request.content) ? request.content['target'] : undefined
    const mode = isJsonObject(target) ? target['mode'] : undefined
    return f.targetMode === 'observed' || mode === 'observed'
      ? {
          result: 'fail',
          message: 'The target is observed: ExponetDB never applies a migration to it.',
          facts: { targetMode: 'observed' },
          remediation:
            'Apply on the managed target that replaces it (Wave 11); until then the plan only shows what is pending and the evidence.',
        }
      : { result: 'not_applicable', message: 'The target is managed.' }
  },
}

export const MIGRATION_RULES: readonly Rule[] = [
  migrationObservedTarget,
  migrationLintErrors,
  migrationPgVersion,
  migrationExtensions,
  migrationExecutionRole,
  migrationStagingEvidence,
  migrationStagingVerifyDigest,
  migrationDependenciesVerified,
  migrationFingerprintLineage,
  migrationFingerprintLineageLegacy,
  migrationCompatibility,
  migrationDestructiveBackup,
  migrationLockRisk,
  migrationNontransactional,
  migrationAgentProduction,
  migrationVerifyConsumerCode,
  migrationVerifySupersedesProduction,
  migrationRollbackProduction,
  migrationBaselineProduction,
  migrationGiveUpProduction,
  migrationLedgerReconcileProduction,
  migrationImportExecutionRole,
  migrationExecutionRoleException,
  migrationExecutionRoleParity,
  migrationAgentProcedural,
  migrationProceduralNontransactional,
]
