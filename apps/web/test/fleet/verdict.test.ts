import type { BackupOverview, Fleet, InstallationHealth } from '@exponetdb/sdk/operations'
import type { Readable } from '@exponetdb/ui-patterns'
import { describe, expect, it } from 'vitest'
import { PART_STALE_AFTER_MS } from '../../src/features/fleet/keys.ts'
import {
  type Area,
  type Check,
  checks,
  componentName,
  reasonText,
  type VerdictReads,
  verdictOf,
} from '../../src/features/fleet/verdict.ts'
import { BIDI, fleetFixture, healthFixture, iso } from './support.tsx'

const NOW = Date.now()

function ready<T>(value: T, observedAt = iso()): Readable<T> {
  return { state: 'ready', value, source: 'live', observedAt }
}
const FAILED = { state: 'failed', error: { code: 'INTERNAL', message: 'Down.' } } as const
const REFUSED = { state: 'failed', error: { code: 'PERMISSION_DENIED', message: 'No.' } } as const

const byHealth = (over: Partial<Fleet['targets']['byHealth']> = {}) => ({
  healthy: 0,
  degraded: 0,
  unhealthy: 0,
  unreachable: 0,
  unknown: 0,
  suspended: 0,
  ...over,
})

type Operations = Extract<Fleet['operations'], { available: true }>
type Findings = Extract<Fleet['findings'], { available: true }>

function goodFleet(
  over: {
    targets?: Partial<Fleet['targets']>
    operations?: Partial<Operations>
    findings?: Partial<Findings>
  } = {},
): Fleet {
  const base = fleetFixture()
  return fleetFixture({
    targets: { ...base.targets, total: 3, byHealth: byHealth({ healthy: 3 }), ...over.targets },
    operations: {
      ...(base.operations as Operations),
      awaiting_approval: 0,
      running: 0,
      needs_attention: 0,
      needs_reconciliation: 0,
      slow: 0,
      failed_recently: 0,
      verification_failed_recently: 0,
      ...over.operations,
    },
    findings: {
      ...(base.findings as Findings),
      open: 0,
      bySeverity: { critical: 0, warning: 0, info: 0 },
      ...over.findings,
    },
  })
}

function backups(over: Partial<BackupOverview['counts']> = {}): BackupOverview {
  return {
    clusters: [],
    counts: { protected: 2, atRisk: 0, unprotected: 0, unproven: 0, unknown: 0, ...over },
    nextCursor: null,
    observedAt: iso(),
    source: 'inferred',
  }
}

function reads(over: Partial<VerdictReads> = {}): VerdictReads {
  return {
    fleet: ready(goodFleet()),
    backups: ready(backups()),
    seesEveryChange: true,
    controlPlane: ready(healthFixture()),
    ...over,
  }
}

const answer = (over: Partial<VerdictReads> = {}) => verdictOf(checks(reads(over), NOW))
function area(name: Area, over: Partial<VerdictReads> = {}): Check {
  const found = checks(reads(over), NOW).find((check) => check.area === name)
  if (found === undefined) throw new Error(`no area ${name}`)
  return found
}

describe('"everything is all right"', () => {
  it('is said when all five areas were read now and are good', () => {
    expect(answer()).toMatchObject({ level: 'ok', title: 'Everything is all right.' })
    expect(checks(reads(), NOW).map((check) => check.level)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok'])
  })

  it('is never said while anything was not read, not permitted, old or counted only in part', () => {
    const old = iso(PART_STALE_AFTER_MS + 5_000)
    const cases: Record<string, Partial<VerdictReads>> = {
      'fleet failed': { fleet: FAILED },
      'fleet stale': {
        fleet: { state: 'stale', value: goodFleet(), source: 'live', observedAt: iso() },
      },
      'targets counted long ago': { fleet: ready(goodFleet({ targets: { observedAt: old } })) },
      'targets with an unreadable time': {
        fleet: ready(goodFleet({ targets: { observedAt: 'yesterday' } })),
      },
      'operations counted long ago': {
        fleet: ready(goodFleet({ operations: { observedAt: old } })),
      },
      'findings counted long ago': { fleet: ready(goodFleet({ findings: { observedAt: old } })) },
      'targets floor': { fleet: ready(goodFleet({ targets: { lowerBound: true } })) },
      'operations floor': { fleet: ready(goodFleet({ operations: { lowerBound: true } })) },
      'findings floor': { fleet: ready(goodFleet({ findings: { lowerBound: true } })) },
      'operations unavailable': {
        fleet: ready({ ...goodFleet(), operations: { available: false, reason: 'x' } }),
      },
      'findings refused': {
        fleet: ready({
          ...goodFleet(),
          findings: { available: false, reason: 'permission_denied' },
        }),
      },
      'a database without a recent sample': {
        fleet: ready(goodFleet({ targets: { byHealth: byHealth({ healthy: 2, unknown: 1 }) } })),
      },
      'backups failed': { backups: FAILED },
      'backups refused': { backups: REFUSED },
      'backups stale': {
        backups: { state: 'stale', value: backups(), source: 'inferred', observedAt: iso() },
      },
      'backups unknown': { backups: ready(backups({ unknown: 1 })) },
      'no cluster visible': { backups: ready(backups({ protected: 0 })) },
      'changes the person may not see': { seesEveryChange: false },
      'health not permitted': { controlPlane: 'not_permitted' },
      'health failed': { controlPlane: FAILED },
      'health without components': { controlPlane: ready(healthFixture({ components: [] })) },
      'a component not observed': {
        controlPlane: ready(
          healthFixture({ unobserved: [{ component: 'workers', reason: 'never_registered' }] }),
        ),
      },
    }
    for (const [name, over] of Object.entries(cases)) {
      expect(answer(over), name).toMatchObject({
        level: 'unknown',
        title: 'No problem found, but not everything could be checked.',
      })
    }
  })

  it('waits for every area', () => {
    for (const key of ['fleet', 'backups', 'controlPlane'] as const) {
      expect(answer({ [key]: { state: 'loading' } }), key).toMatchObject({ level: 'loading' })
    }
  })

  it('names no time while an area has none, and else the oldest', () => {
    expect(answer({ backups: FAILED }).observedAt).toBeUndefined()
    const older = iso(40_000)
    expect(answer({ backups: ready(backups(), older) }).observedAt).toBe(older)
  })
})

describe('what needs a person', () => {
  it('says one problem in its own words, and counts several', () => {
    const one = ready(
      goodFleet({ targets: { byHealth: byHealth({ healthy: 2, unreachable: 1 }) } }),
    )
    expect(answer({ fleet: one })).toMatchObject({
      level: 'problem',
      title: '1 database does not answer.',
    })
    expect(answer({ fleet: one, backups: ready(backups({ unprotected: 2 })) })).toMatchObject({
      level: 'problem',
      title: '3 things need you now.',
    })
  })

  it('says a problem even while other areas load or failed', () => {
    const broken = ready(goodFleet({ operations: { needs_attention: 1 } }))
    for (const other of [{ state: 'loading' } as const, FAILED]) {
      expect(answer({ fleet: broken, backups: other, controlPlane: other }).level).toBe('problem')
    }
  })

  it('calls what is open or did not work "worth a look", and never says that nothing is broken', () => {
    const cases: Partial<VerdictReads>[] = [
      { fleet: ready(goodFleet({ targets: { byHealth: byHealth({ healthy: 2, degraded: 1 }) } })) },
      { fleet: ready(goodFleet({ operations: { awaiting_approval: 1 } })) },
      {
        fleet: ready(goodFleet({ findings: { bySeverity: { critical: 0, warning: 1, info: 0 } } })),
      },
      { backups: ready(backups({ atRisk: 1 })) },
      { backups: ready(backups({ unproven: 1 })) },
      { fleet: ready(goodFleet({ operations: { failed_recently: 1 } })) },
      { fleet: ready(goodFleet({ operations: { slow: 1 } })) },
      { fleet: ready(goodFleet({ operations: { verification_failed_recently: 1 } })) },
      { fleet: ready(goodFleet({ operations: { needs_reconciliation: 1 } })) },
    ]
    for (const over of cases) {
      expect(answer(over)).toMatchObject({
        level: 'attention',
        title: 'One thing is worth a look.',
      })
    }
  })

  it('says both when something is worth a look and something could not be checked', () => {
    expect(
      answer({ fleet: ready(goodFleet({ operations: { failed_recently: 2 } })), backups: FAILED }),
    ).toMatchObject({
      level: 'attention',
      title: '2 things are worth a look, and not everything could be checked.',
    })
  })

  it('does not call a suspended database good: the system suspends one by itself too', () => {
    const fleet = ready(
      goodFleet({ targets: { byHealth: byHealth({ healthy: 2, suspended: 1 }) } }),
    )
    expect(answer({ fleet })).toMatchObject({ level: 'attention' })
    expect(area('databases', { fleet }).lines[0]?.text).toBe(
      '1 database is suspended and takes no changes.',
    )
  })

  it('leads each line to the list that explains it', () => {
    const fleet = ready(
      goodFleet({
        targets: { byHealth: byHealth({ unhealthy: 1, degraded: 1, unknown: 1 }) },
        operations: { needs_attention: 1, awaiting_approval: 1 },
        findings: { bySeverity: { critical: 1, warning: 1, info: 0 } },
      }),
    )
    const hrefs = (name: Area) => area(name, { fleet }).lines.map((line) => line.href)
    expect(hrefs('databases')).toEqual([
      '/targets?health=unhealthy',
      '/targets?health=degraded',
      '/targets?sort=health',
    ])
    expect(hrefs('changes')).toEqual(['/changes/operations?state=needs_attention', '/approvals'])
    expect(hrefs('findings')).toEqual(['/findings?severity=critical', '/findings?severity=warning'])
  })

  it('does not call a running change or a note a problem', () => {
    const fleet = ready(
      goodFleet({
        operations: { running: 1 },
        findings: { bySeverity: { critical: 0, warning: 0, info: 2 } },
      }),
    )
    expect(answer({ fleet }).level).toBe('ok')
    expect(area('changes', { fleet }).lines[0]?.text).toBe('1 change is running. Nothing is stuck.')
    expect(area('findings', { fleet }).lines[0]?.text).toBe('No warning is open, only 2 notes.')
  })
})

describe('ExponetDB itself', () => {
  const component = (name: string, state: string, reasons: string[] = []) =>
    ({ component: name, state, reasons, source: 'live', observedAt: iso() }) as never

  const health = (over: Partial<InstallationHealth>) => ready(healthFixture(over))

  it('names each part that is not well, with its reason in words', () => {
    const controlPlane = health({
      state: 'down',
      components: [
        component('audit_chain', 'degraded', ['export_unconfigured']),
        component('workers', 'down', ['no_live_worker']),
        component('keyring', 'operational'),
      ],
    })
    expect(
      area('exponetdb', { controlPlane }).lines.map((line) => [line.level, line.text]),
    ).toEqual([
      ['problem', 'Workers that carry out changes: No worker is running, so no change can run.'],
      ['attention', 'Audit log: No copy is kept in a second place.'],
    ])
  })

  it('calls broken what is broken, although the server calls the part degraded', () => {
    for (const [name, reason] of [
      ['workers', 'no_live_worker'],
      ['audit_chain', 'full_verification_failed'],
      ['audit_chain', 'incremental_verification_failed'],
      ['keyring', 'keyring_missing_key'],
      ['control_store_volume', 'ingest_refused'],
      ['control_store', 'schema_mismatch'],
    ] as const) {
      const controlPlane = health({
        state: 'degraded',
        components: [component(name, 'degraded', [reason])],
      })
      expect(answer({ controlPlane }).level, reason).toBe('problem')
    }
  })

  it('does not speak of tampering when the check of the audit log did not finish', () => {
    const controlPlane = health({
      state: 'degraded',
      components: [
        component('audit_chain', 'degraded', ['full_verification_failed', 'lease_lost']),
      ],
    })
    expect(area('exponetdb', { controlPlane }).lines).toMatchObject([
      {
        level: 'attention',
        text: 'Audit log: It could not be checked for tampering. The task did not finish.',
      },
    ])
  })

  it('keeps a proven break of the audit log red, whatever else its checks report', () => {
    const level = (...reasons: string[]) =>
      area('exponetdb', {
        controlPlane: health({
          state: 'degraded',
          components: [component('audit_chain', 'degraded', reasons)],
        }),
      }).level
    const [full, incremental] = ['full_verification_failed', 'incremental_verification_failed']
    expect(level(full, 'hash_mismatch')).toBe('problem')
    expect(level(full, 'hash_mismatch', incremental, 'lease_lost')).toBe('problem')
    expect(level(full, 'a_reason_of_a_newer_server', incremental, 'lease_lost')).toBe('problem')
    // Two failed checks and one reason: the other may have found something.
    expect(level(full, incremental, 'lease_lost')).toBe('problem')
    expect(level(full, incremental, 'lease_lost', 'task_failed', 'export_failing')).toBe(
      'attention',
    )
  })

  it('never says better than the overall state of the server', () => {
    for (const [state, level] of [
      ['degraded', 'attention'],
      ['down', 'problem'],
    ] as const) {
      expect(area('exponetdb', { controlPlane: health({ state }) }).level).toBe(level)
    }
  })

  it('does not miss a part that does not apply here', () => {
    const unobserved = [{ component: 'gateway', reason: 'not_applicable' }]
    expect(area('exponetdb', { controlPlane: health({ unobserved }) }).level).toBe('ok')
  })

  it('is not all right while somebody left a service account behind', () => {
    const controlPlane = health({ accountsLeftBehind: 2 })
    expect(answer({ controlPlane }).level).toBe('attention')
    expect(area('exponetdb', { controlPlane }).lines).toMatchObject([
      { level: 'attention', count: 2, href: '/access/review' },
    ])
    expect(area('exponetdb', { controlPlane: health({ accountsLeftBehind: 0 }) }).level).toBe('ok')
    // A server that does not report the number is not the same as none.
    const { accountsLeftBehind: _, ...older } = healthFixture({})
    expect(area('exponetdb', { controlPlane: ready(older) }).level).toBe('unknown')
  })

  it('shows a word it does not know as it came, marked, never as a property of Object', () => {
    expect(componentName('new_part')).toBe('new_part')
    expect(reasonText(`odd${BIDI}`)).toContain('⟨U+202E⟩')
    expect(componentName('constructor')).toBe('constructor')
    expect(reasonText('toString')).toBe('toString')
  })
})
