import type { BackupOverview, Fleet, InstallationHealth } from '@exponetdb/sdk/operations'
import type { Readable } from '@exponetdb/ui-patterns'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { inlineName } from '../consent/inline-name.ts'
import { APPROVALS_PATH, FINDINGS_PATH, OPERATIONS_PATH } from './links.ts'
import { partStale } from './model.ts'

/**
 * The answer to "is everything all right?" as data (information-architecture.md, "Overview"): five
 * areas, each judged from its own read, and one sentence over all of them. Pure functions.
 *
 * "All right" is said only when every area was measured now and every one of them is good
 * (C-28). An area that failed to load, is not permitted, is old or was counted only in part is
 * `unknown`, never good. Nothing here decides anything:
 * the counts and states are the server's.
 */
export type Level = 'problem' | 'attention' | 'unknown' | 'loading' | 'ok'

const RANK: Readonly<Record<Level, number>> = {
  problem: 0,
  attention: 1,
  unknown: 2,
  loading: 3,
  ok: 4,
}

export const AREAS = ['databases', 'backups', 'changes', 'findings', 'exponetdb'] as const
export type Area = (typeof AREAS)[number]

/** One thing the page says about an area, with the page that shows it. */
export interface Line {
  readonly level: Level
  readonly text: string
  readonly href: string
  /** How many things the line speaks of; the headline adds them up. */
  readonly count: number
}

export interface Check {
  readonly area: Area
  /** The worst level of its lines. */
  readonly level: Level
  /** At least one, worst first. */
  readonly lines: readonly Line[]
  /** When the server observed what the lines say; `undefined` when nothing was read. */
  readonly observedAt: string | undefined
}

export const AREA_PATHS: Readonly<Record<Area, string>> = {
  databases: '/targets',
  backups: '/backups',
  changes: OPERATIONS_PATH,
  findings: FINDINGS_PATH,
  exponetdb: '/settings/installation',
}

export interface VerdictReads {
  readonly fleet: Readable<Fleet>
  readonly backups: Readable<BackupOverview>
  /**
   * Whether the person may read every kind of change of the whole installation. The server leaves
   * out what a person may not read without saying so, so a zero proves nothing without this.
   */
  readonly seesEveryChange: boolean
  /** `not_permitted`: the person may not read it, so nothing was asked. */
  readonly controlPlane: Readable<InstallationHealth> | 'not_permitted'
}

function check(area: Area, lines: readonly Line[], observedAt: string | undefined): Check {
  const sorted = [...lines].sort((a, b) => RANK[a.level] - RANK[b.level])
  return { area, level: sorted[0]?.level ?? 'unknown', lines: sorted, observedAt }
}

/** An area without a value: still loading, refused, or failed. */
function unread(area: Area, readable: Readable<unknown> | 'not_permitted'): Check {
  const href = AREA_PATHS[area]
  if (readable !== 'not_permitted' && readable.state === 'loading') {
    return check(
      area,
      [{ level: 'loading', text: t('verdict.loading'), href, count: 1 }],
      undefined,
    )
  }
  const refused =
    readable === 'not_permitted' ||
    (readable.state === 'failed' && readable.error.code === 'PERMISSION_DENIED')
  return check(
    area,
    [
      {
        level: 'unknown',
        text: t(refused ? 'verdict.notPermitted' : 'verdict.failed'),
        href,
        count: 1,
      },
    ],
    undefined,
  )
}

type Read<T> = Exclude<Readable<T>, { state: 'loading' } | { state: 'failed' }>

function wasRead<T>(readable: Readable<T>): readable is Read<T> {
  return readable.state !== 'loading' && readable.state !== 'failed'
}

/** The lines of a value that was read, plus what its age says: old numbers prove nothing now. */
function judged(
  area: Area,
  read: { readonly state: string; readonly observedAt: string },
  lines: readonly Line[],
  good: string,
  old = false,
): Check {
  const href = AREA_PATHS[area]
  const all: Line[] = [...lines]
  if (old || read.state === 'stale')
    all.push({ level: 'unknown', text: t('verdict.stale'), href, count: 1 })
  if (all.length === 0) all.push({ level: 'ok', text: good, href, count: 1 })
  return check(area, all, read.observedAt)
}

/** A line for a count above zero; a count of zero says nothing. */
function counted(level: Level, key: MessageKey, count: number, href: string): readonly Line[] {
  return count > 0 ? [{ level, text: t(key, { count }), href, count }] : []
}

function databases(fleet: Readable<Fleet>, now: number): Check {
  if (!wasRead(fleet)) return unread('databases', fleet)
  const { targets } = fleet.value
  const by = targets.byHealth
  const at = (state: string) => `/targets?health=${state}`
  const good = t('verdict.databases.ok', { count: targets.total })
  return judged(
    'databases',
    { state: fleet.state, observedAt: targets.observedAt },
    [
      ...counted('problem', 'verdict.databases.unreachable', by.unreachable, at('unreachable')),
      ...counted('problem', 'verdict.databases.unhealthy', by.unhealthy, at('unhealthy')),
      ...counted('attention', 'verdict.databases.degraded', by.degraded, at('degraded')),
      // The count holds databases with an old sample and with none; the list has a filter for
      // each, so the link sorts instead: whichever they are, they are near the top.
      ...counted('unknown', 'verdict.databases.unknown', by.unknown, '/targets?sort=health'),
      // The list cannot tell a deliberate suspension from the system's own after a wrong identity,
      // and a suspended database takes no change either way.
      ...counted('attention', 'verdict.databases.suspended', by.suspended, at('suspended')),
      ...(targets.lowerBound
        ? [{ level: 'unknown' as const, text: t('verdict.partly'), href: '/targets', count: 1 }]
        : []),
    ],
    good,
    partStale(targets.observedAt, now),
  )
}

/** How much a backup protection state weighs, on the start page and beside one database. */
export const PROTECTION_LEVEL = {
  protected: 'ok',
  at_risk: 'attention',
  unprotected: 'problem',
  unproven: 'attention',
  unknown: 'unknown',
} as const satisfies Readonly<Record<string, Level>>

function backups(overview: Readable<BackupOverview>): Check {
  if (!wasRead(overview)) return unread('backups', overview)
  const { counts } = overview.value
  const at = (state: string) => `/backups?state=${state}`
  const total =
    counts.protected + counts.atRisk + counts.unprotected + counts.unproven + counts.unknown
  return judged(
    'backups',
    overview,
    [
      ...counted(
        PROTECTION_LEVEL.unprotected,
        'verdict.backups.unprotected',
        counts.unprotected,
        at('unprotected'),
      ),
      ...counted(PROTECTION_LEVEL.at_risk, 'verdict.backups.atRisk', counts.atRisk, at('at_risk')),
      ...counted(
        PROTECTION_LEVEL.unproven,
        'verdict.backups.unproven',
        counts.unproven,
        at('unproven'),
      ),
      ...counted(
        PROTECTION_LEVEL.unknown,
        'verdict.backups.unknown',
        counts.unknown,
        at('unknown'),
      ),
      ...(total === 0
        ? [
            {
              level: 'unknown' as const,
              text: t('verdict.backups.none'),
              href: '/backups',
              count: 1,
            },
          ]
        : []),
    ],
    t('verdict.backups.ok', { count: total }),
  )
}

function changes(fleet: Readable<Fleet>, seesEveryChange: boolean, now: number): Check {
  if (!wasRead(fleet)) return unread('changes', fleet)
  const { operations } = fleet.value
  if (!operations.available) return unavailable('changes', operations.reason, fleet.observedAt)
  const at = (state: string) => `${OPERATIONS_PATH}?state=${state}`
  const lines: Line[] = [
    ...counted(
      'problem',
      'verdict.changes.stopped',
      operations.needs_attention,
      at('needs_attention'),
    ),
    ...counted(
      'attention',
      'verdict.changes.unproven',
      operations.verification_failed_recently,
      at('verification_failed'),
    ),
    ...counted('attention', 'verdict.changes.failed', operations.failed_recently, at('failed')),
    ...counted('attention', 'verdict.changes.slow', operations.slow, OPERATIONS_PATH),
    ...counted(
      'attention',
      'verdict.changes.unsettled',
      operations.needs_reconciliation,
      at('needs_reconciliation'),
    ),
    ...counted(
      'attention',
      'verdict.changes.approval',
      operations.awaiting_approval,
      APPROVALS_PATH,
    ),
  ]
  if (operations.lowerBound) {
    lines.push({ level: 'unknown', text: t('verdict.partly'), href: OPERATIONS_PATH, count: 1 })
  }
  if (!seesEveryChange) {
    lines.push({
      level: 'unknown',
      text: t('verdict.changes.hidden'),
      href: OPERATIONS_PATH,
      count: 1,
    })
  }
  return judged(
    'changes',
    { state: fleet.state, observedAt: operations.observedAt },
    lines,
    operations.running > 0
      ? t('verdict.changes.running', { count: operations.running })
      : t('verdict.changes.ok'),
    partStale(operations.observedAt, now),
  )
}

function findings(fleet: Readable<Fleet>, now: number): Check {
  if (!wasRead(fleet)) return unread('findings', fleet)
  const part = fleet.value.findings
  if (!part.available) return unavailable('findings', part.reason, fleet.observedAt)
  const { critical, warning, info } = part.bySeverity
  const at = (severity: string) => `${FINDINGS_PATH}?severity=${severity}`
  return judged(
    'findings',
    { state: fleet.state, observedAt: part.observedAt },
    [
      ...counted('problem', 'verdict.findings.critical', critical, at('critical')),
      ...counted('attention', 'verdict.findings.warning', warning, at('warning')),
      ...(part.lowerBound
        ? [{ level: 'unknown' as const, text: t('verdict.partly'), href: FINDINGS_PATH, count: 1 }]
        : []),
    ],
    info > 0 ? t('verdict.findings.info', { count: info }) : t('verdict.findings.ok'),
    partStale(part.observedAt, now),
  )
}

/** A part the server did not count, with its reason: never zero, never good. */
function unavailable(area: Area, reason: string, observedAt: string): Check {
  return check(
    area,
    [
      {
        level: 'unknown',
        text: t(reason === 'permission_denied' ? 'verdict.notPermitted' : 'verdict.failed'),
        href: AREA_PATHS[area],
        count: 1,
      },
    ],
    observedAt,
  )
}

const COMPONENTS: Readonly<Record<string, MessageKey>> = {
  control_store: 'component.control_store',
  workers: 'component.workers',
  maintenance: 'component.maintenance',
  samplers: 'component.samplers',
  data_reads: 'component.data_reads',
  gateway: 'component.gateway',
  keyring: 'component.keyring',
  audit_chain: 'component.audit_chain',
  control_store_volume: 'component.control_store_volume',
}

const REASONS: Readonly<Record<string, MessageKey>> = {
  no_live_worker: 'component.reason.no_live_worker',
  tasks_failing: 'component.reason.tasks_failing',
  tasks_overdue: 'component.reason.tasks_overdue',
  sampler_lagging: 'component.reason.sampler_lagging',
  sampler_failing: 'component.reason.sampler_failing',
  no_live_data_read_worker: 'component.reason.no_live_data_read_worker',
  no_nodes_enrolled: 'component.reason.no_nodes_enrolled',
  gateway_not_live: 'component.reason.gateway_not_live',
  no_agent_connected: 'component.reason.no_agent_connected',
  node_identity_duplicated: 'component.reason.node_identity_duplicated',
  keyring_mismatch: 'component.reason.keyring_mismatch',
  keyring_missing_key: 'component.reason.keyring_missing_key',
  no_checkpoint: 'component.reason.no_checkpoint',
  checkpoint_stale: 'component.reason.checkpoint_stale',
  export_unconfigured: 'component.reason.export_unconfigured',
  export_failing: 'component.reason.export_failing',
  export_lagging: 'component.reason.export_lagging',
  export_not_recorded: 'component.reason.export_not_recorded',
  full_verification_failed: 'component.reason.verification_failed',
  incremental_verification_failed: 'component.reason.verification_failed',
  full_verification_not_recorded: 'component.reason.verification_not_recorded',
  incremental_verification_not_recorded: 'component.reason.verification_not_recorded',
  volume_above_80_percent: 'component.reason.volume_above_80_percent',
  volume_above_90_percent: 'component.reason.volume_above_90_percent',
  ingest_refused: 'component.reason.ingest_refused',
  volume_size_not_configured: 'component.reason.volume_size_not_configured',
  not_applicable: 'component.reason.not_applicable',
  verification_unfinished: 'component.reason.verification_unfinished',
  not_recorded: 'component.reason.not_recorded',
  export_skipped: 'component.reason.export_skipped',
  schema: 'component.reason.schema',
  schema_pending: 'component.reason.schema_pending',
  schema_unverified: 'component.reason.schema',
  schema_newer: 'component.reason.schema_newer',
  schema_mismatch: 'component.reason.schema',
  role_credential: 'component.reason.role_credential',
  wrong_login: 'component.reason.role_credential',
  login_unverified: 'component.reason.role_credential',
  installation: 'component.reason.installation',
  installation_missing: 'component.reason.installation',
  installation_mismatch: 'component.reason.installation',
  checkpoint_copies_unreadable: 'component.reason.checkpoint_copies_unreadable',
  anchor_missing: 'component.reason.chain_broken',
  checkpoint_mismatch: 'component.reason.chain_broken',
  sequence_gap: 'component.reason.chain_broken',
  prev_hash_mismatch: 'component.reason.chain_broken',
  not_canonical: 'component.reason.chain_broken',
  invalid_event: 'component.reason.chain_broken',
  columns_mismatch: 'component.reason.chain_broken',
  hash_mismatch: 'component.reason.chain_broken',
  checkpoint_copy_missing: 'component.reason.chain_broken',
  check_timeout: 'component.reason.check_unanswered',
  check_error: 'component.reason.check_failed',
  not_evaluated: 'component.reason.not_checked_yet',
  lease_lost: 'component.reason.task_interrupted',
  task_failed: 'component.reason.task_interrupted',
  never_registered: 'component.reason.never_registered',
}

/**
 * Reasons that mean something is broken although the server calls the part `degraded`: no change
 * can run, a key or the audit log cannot be trusted, or new migrations are refused.
 */
const BROKEN: ReadonlySet<string> = new Set([
  'no_live_worker',
  'keyring_mismatch',
  'keyring_missing_key',
  'full_verification_failed',
  'incremental_verification_failed',
  'ingest_refused',
])

/** With one of these a check of the audit log did not finish; it did not find anything. */
const UNFINISHED: ReadonlySet<string> = new Set([
  'checkpoint_copies_unreadable',
  'lease_lost',
  'task_failed',
])
/** Reasons of the audit log that say nothing about what a check found. */
const NOT_A_RESULT = /^(no_checkpoint|checkpoint_stale|export_\w+|\w+_verification_not_recorded)$/

/**
 * The reasons of a part, with a check that did not finish named so instead of failed. The server
 * sends the reasons of both checks in one list, so this holds only where every failed check has
 * such a reason and no other reason is there: one that may be a finding keeps the word "failed".
 */
export function honestReasons(reasons: readonly string[]): readonly string[] {
  const failed = reasons.filter((reason) => reason.endsWith('_verification_failed'))
  const rest = reasons.filter(
    (reason) => !reason.endsWith('_verification_failed') && !NOT_A_RESULT.test(reason),
  )
  const unfinished =
    failed.length > 0 &&
    rest.length >= failed.length &&
    rest.every((reason) => UNFINISHED.has(reason))
  return unfinished
    ? reasons.map((reason) => (failed.includes(reason) ? 'verification_unfinished' : reason))
    : reasons
}

function isBroken(component: string, state: string, reasons: readonly string[]): boolean {
  return (
    state === 'down' ||
    // Every check behind this part is critical for the server.
    component === 'control_store' ||
    reasons.some((reason) => BROKEN.has(reason))
  )
}

/** A word of the server the page has no text for: marked, cut, never guessed at. */
const raw = (word: string): string => inlineName(word, 80) ?? ''

/** What a part of ExponetDB is, in words; a part the page does not know keeps its own name. */
export function componentName(component: string): string {
  const key = Object.hasOwn(COMPONENTS, component) ? COMPONENTS[component] : undefined
  return key === undefined ? raw(component) : t(key)
}

/** Why a part is in its state, in words; a reason the page does not know is shown as it came. */
export function reasonText(reason: string): string {
  const key = Object.hasOwn(REASONS, reason) ? REASONS[reason] : undefined
  return key === undefined ? raw(reason) : t(key)
}

/** Each reason in words, once. */
export function reasonTexts(reasons: readonly string[]): readonly string[] {
  return [...new Set(reasons.map(reasonText))]
}

/** A part nobody needs here (a gateway without an agent) is not missing. */
export function expectedUnobserved(
  health: InstallationHealth,
): readonly { readonly component: string; readonly reason: string }[] {
  return (health.unobserved ?? []).filter((part) => part.reason !== 'not_applicable')
}

function exponetdb(health: VerdictReads['controlPlane']): Check {
  if (health === 'not_permitted' || !wasRead(health)) return unread('exponetdb', health)
  const href = AREA_PATHS.exponetdb
  const { components, state } = health.value
  const sentence = (component: string, reasons: readonly string[], fallback: MessageKey) =>
    t('verdict.exponetdb.part', {
      part: componentName(component),
      reason: reasons.length === 0 ? t(fallback) : reasonTexts(reasons).join(' '),
    })
  const lines: Line[] = [
    ...components
      .filter((component) => component.state !== 'operational')
      .map((component) => {
        const reasons = honestReasons(component.reasons ?? [])
        return {
          level: isBroken(component.component, component.state, reasons)
            ? ('problem' as const)
            : ('attention' as const),
          count: 1,
          text: sentence(
            component.component,
            reasons,
            component.state === 'down' ? 'verdict.exponetdb.down' : 'verdict.exponetdb.degraded',
          ),
          href,
        }
      }),
    ...expectedUnobserved(health.value).map((part) => ({
      level: 'unknown' as const,
      text: sentence(part.component, [part.reason], 'verdict.exponetdb.unobserved'),
      href,
      count: 1,
    })),
  ]
  // Not a fault of a part, but nobody answers for what these accounts do.
  const leftBehind = health.value.accountsLeftBehind
  if (leftBehind === undefined) {
    lines.push({ level: 'unknown', text: t('verdict.exponetdb.accountsUnknown'), href, count: 1 })
  } else {
    lines.push(
      ...counted('attention', 'verdict.exponetdb.accountsLeftBehind', leftBehind, '/access/review'),
    )
  }
  // The server's own overall word is never better than what the page says.
  if (state !== 'operational' && lines.every((line) => line.level === 'unknown')) {
    lines.push({
      level: state === 'down' ? 'problem' : 'attention',
      text: t(state === 'down' ? 'verdict.exponetdb.down' : 'verdict.exponetdb.degraded'),
      href,
      count: 1,
    })
  }
  if (components.length === 0) {
    lines.push({ level: 'unknown', text: t('fleet.cp.none'), href, count: 1 })
  }
  return judged('exponetdb', health, lines, t('verdict.exponetdb.ok'))
}

export function checks(reads: VerdictReads, now: number): readonly Check[] {
  return [
    databases(reads.fleet, now),
    backups(reads.backups),
    changes(reads.fleet, reads.seesEveryChange, now),
    findings(reads.fleet, now),
    exponetdb(reads.controlPlane),
  ]
}

export interface Verdict {
  readonly level: Level
  readonly title: string
  /** The oldest of the observations the answer rests on; `undefined` when an area has none. */
  readonly observedAt: string | undefined
}

/**
 * One sentence over the areas. A problem is said as soon as it is known, even while other areas
 * still load; anything better waits for all of them.
 */
export function verdictOf(areas: readonly Check[]): Verdict {
  const lines = areas.flatMap((area) => area.lines)
  const of = (level: Level) => lines.filter((line) => line.level === level)
  const times = areas.map((area) => area.observedAt)
  const observedAt = times.some((time) => time === undefined)
    ? undefined
    : (times as readonly string[]).reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b))
  const sum = (level: Level) => of(level).reduce((total, line) => total + line.count, 0)
  const problems = of('problem')
  if (problems.length > 0) {
    const [only] = problems
    return {
      level: 'problem',
      title:
        problems.length === 1 && only !== undefined
          ? only.text
          : t('verdict.title.problems', { count: sum('problem') }),
      observedAt,
    }
  }
  if (lines.length === 0 || of('loading').length > 0) {
    return { level: 'loading', title: t('verdict.title.loading'), observedAt }
  }
  const unknown = of('unknown').length > 0
  const attention = sum('attention')
  if (attention > 0) {
    return {
      level: 'attention',
      title: t(unknown ? 'verdict.title.attentionUnknown' : 'verdict.title.attention', {
        count: attention,
      }),
      observedAt,
    }
  }
  if (unknown) return { level: 'unknown', title: t('verdict.title.unknown'), observedAt }
  return { level: 'ok', title: t('verdict.title.ok'), observedAt }
}
