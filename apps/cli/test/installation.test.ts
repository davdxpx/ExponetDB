import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EXIT } from '../src/cli/exit.ts'
import { FakeApi, ok, refusal, ulid } from './fake-api.ts'

/**
 * The reads of the whole installation against a fake server whose answers are checked against the
 * contract, on a terminal of 80 columns: what could not be read or counted in full is said, never
 * reads as zero or healthy, and nothing that matters is cut away.
 */
const T = '2026-10-26T11:59:00.000Z'
const NODE = ulid('nod', 3)
const SRV = ulid('srv', 4)
const CLS = ulid('cls', 5)
const HASH = `sha256:${'a'.repeat(64)}`
const CHAIN_HASH = `sha256:ac1:${'b'.repeat(64)}`

let api: FakeApi
beforeEach(() => {
  api = new FakeApi()
  return api.open()
})
afterEach(() => api.close())

const show = async (...argv: string[]) => {
  const out = await api.cli(argv, { tty: true, columns: 80, env: { NO_COLOR: '1' } })
  expect(out.code, out.stderr).toBe(0)
  return out.stdout
}

describe('overview', () => {
  const counted = { source: 'live', observedAt: T, lowerBound: false, lowerBoundReason: null }
  const fleet = {
    targets: {
      total: 4,
      decommissioned: 0,
      byTier: { prod: 1, nonprod: 3 },
      byHealth: {
        healthy: 2,
        degraded: 0,
        unhealthy: 0,
        unreachable: 1,
        unknown: 1,
        suspended: 0,
      },
      bySource: { sampled: 3, cached: 0, inferred: 1 },
      oldestSampleAt: T,
      ...counted,
    },
    findings: {
      available: true,
      open: 3,
      bySeverity: { info: 0, warning: 2, critical: 1 },
      ...counted,
    },
    operations: {
      available: true,
      running: 0,
      needs_attention: 1,
      awaiting_approval: 2,
      needs_reconciliation: 0,
      slow: 0,
      failed_recently: 0,
      verification_failed_recently: 0,
      ...counted,
    },
    asOf: T,
  }

  it('shows databases, findings and operations in numbers', async () => {
    api.on('GET', '/fleet', () => ok('getFleet', fleet))
    const text = await show('overview')
    for (const line of [
      /all:\s+4/,
      /production:\s+1/,
      /healthy:\s+2/,
      /unreachable:\s+1/,
      /unknown:\s+1/,
      /critical:\s+1/,
      /warning:\s+2/,
      /needs attention:\s+1/,
      /awaiting approval:\s+2/,
      /read:\s+live, 1m ago/,
    ]) {
      expect(text).toMatch(line)
    }
    expect(text).not.toMatch(/degraded|running/)
    expect(text).not.toContain('at least')
  })

  it('never shows a part it may not read, or did not count in full, as a plain number', async () => {
    api.on('GET', '/fleet', () =>
      ok('getFleet', {
        ...fleet,
        findings: { available: false, reason: 'permission_denied' },
        operations: {
          ...fleet.operations,
          needs_attention: 0,
          awaiting_approval: 0,
          lowerBound: true,
          lowerBoundReason: 'scan_limit',
        },
        targets: { ...fleet.targets, lowerBound: true, lowerBoundReason: 'scan_limit' },
      }),
    )
    const text = await show('overview')
    expect(text).toMatch(/Open findings:\s+not shown:\s+permission denied/)
    expect(text).toMatch(/Operations:\s+none:\s+as far as counted; the count is not complete/)
    expect(text).toMatch(/all:\s+at least 4/)
  })
})

describe('installation health', () => {
  it('names the parts nobody observed apart from the state', async () => {
    api.on('GET', '/installation/health', () =>
      ok('getInstallationHealth', {
        state: 'degraded',
        components: [
          { component: 'control_store', state: 'operational', source: 'live', observedAt: T },
          {
            component: 'audit_chain',
            state: 'degraded',
            source: 'live',
            observedAt: T,
            reasons: ['export_unconfigured'],
          },
        ],
        unobserved: [{ component: 'gateway', reason: 'not_applicable' }],
        observedAt: T,
      }),
    )
    const text = await show('installation', 'health')
    expect(text).toContain('the worst state of the parts that were observed')
    expect(text).toMatch(/Audit log\s+degraded\s+live, 1m ago/)
    expect(text).toContain('Audit log: export unconfigured')
    expect(text).toContain('Not observed, so nothing is known about:')
    expect(text).toContain('Connection to the agents (not applicable)')
  })

  it('reports a refused read as an error', async () => {
    api.on('GET', '/installation/health', refusal(403, 'PERMISSION_DENIED'))
    const out = await api.cli(['installation', 'health'])
    expect(out.code).not.toBe(0)
    expect(out.stdout).not.toContain('operational')
  })
})

describe('certificate list', () => {
  const answer = {
    authorities: [
      {
        role: 'root_ca',
        subjectCommonName: 'agents\u200b',
        notBefore: '2026-01-01T00:00:00.000Z',
        notAfter: '2026-10-28T15:00:00.000Z',
        fingerprint: HASH,
      },
      {
        role: 'issuing_ca',
        subjectCommonName: 'later',
        notBefore: '2026-10-27T12:00:00.000Z',
        notAfter: '2027-10-28T15:00:00.000Z',
        fingerprint: HASH,
      },
    ],
    notRecorded: [{ role: 'postgres_ca', reason: 'not_initialized' }],
    nodes: [
      {
        nodeId: NODE,
        serverId: SRV,
        state: 'active',
        certificateExpiresAt: '2026-10-26T10:00:00.000Z',
        serverCertificates: [
          { localName: 'main', expiresAt: '2026-10-27T12:00:00.000Z' },
          { localName: 'old', expiresAt: '2026-10-25T12:00:00.000Z' },
        ],
      },
      {
        nodeId: ulid('nod', 9),
        serverId: SRV,
        state: 'active',
        certificateExpiresAt: '2026-10-26T14:00:00.000Z',
        serverCertificates: [],
      },
    ],
    nodesTruncated: true,
    notKnown: [{ subject: 'gateway_leaf', reason: 'in_memory_only' }],
    source: 'live',
    observedAt: T,
  }

  it('says when each certificate expires, what has expired and what is not known', async () => {
    api.on('GET', '/nodes/certificates', () => ok('listNodeCertificates', answer))
    const text = await show('certificate', 'list')
    expect(text).toMatch(/Agent root CA\s+in 2d 3h\s+agents⟨U\+200B⟩/)
    expect(text).toContain('PostgreSQL CA: not initialized yet.')
    expect(text).toContain('EXPIRED 2h ago')
    expect(text).toContain(`a renewal was missed:\n  ${ulid('nod', 9)}`)
    expect(text).toContain('NOT VALID YET, in 1d 0h')
    expect(text).toMatch(/in 1d 0h\s+(CERTIFICATE:\s+)?PostgreSQL main/)
    expect(text).toMatch(/EXPIRED 1d ago\s+(CERTIFICATE:\s+)?PostgreSQL old/)
    expect(text).toContain(`Agent root CA: ${HASH}`)
    expect(text).toContain('Only the first 2 nodes are listed.')
    expect(text).toContain('recorded nowhere')
  })
})

describe('node jobs', () => {
  it('marks an outcome whose signature did not verify', async () => {
    const job = {
      id: ulid('job', 1),
      nodeId: NODE,
      operationId: ulid('op', 1),
      capability: 'host.inspect',
      capabilityMajor: 1,
      state: 'completed',
      createdAt: T,
      startedAt: T,
      finishedAt: T,
      outcome: 'succeeded',
      resultVerified: false,
    }
    api.on('GET', `/nodes/${NODE}/jobs`, () =>
      ok('listNodeJobs', {
        items: [
          job,
          { ...job, id: ulid('job', 2), resultVerified: null },
          { ...job, id: ulid('job', 3), state: 'running', outcome: null, resultVerified: null },
          { ...job, id: ulid('job', 4), state: 'expired', outcome: null, resultVerified: null },
        ],
        nextCursor: null,
      }),
    )
    const { stdout: text } = await api.cli(['node', 'jobs', NODE], {
      tty: true,
      columns: 200,
      env: { NO_COLOR: '1' },
    })
    expect(text).toMatch(/host\.inspect@1\s+completed\s+succeeded\s+DID NOT VERIFY/)
    expect(text).toMatch(/completed\s+succeeded\s+not judged yet/)
    expect(text).toMatch(/running\s+no result yet\s+-/)
    expect(text).toMatch(/expired\s+not known\s+-/)
  })
})

describe('audit chain', () => {
  const run = {
    outcome: 'succeeded',
    reason: null,
    finishedAt: T,
    consecutiveFailures: 0,
    nextRunAt: T,
  }
  const chain = (over: Record<string, unknown> = {}, full: unknown = run) => ({
    head: { seq: 90, occurredAt: T, hash: CHAIN_HASH },
    checkpoints: [{ seq: 80, hash: CHAIN_HASH, createdAt: T, reason: 'scheduled' }],
    exports: { sinks: [], task: null },
    verification: {
      status: 'verified',
      scope: 'from_checkpoint',
      anchorCheckpointSeq: 80,
      fromSeq: 80,
      throughSeq: 90,
      verifiedEvents: 11,
      verifiedAt: T,
    },
    workerVerification: {
      runsIn: 'worker',
      resultPersisted: false,
      incremental: null as unknown,
      full,
    },
    source: 'live',
    observedAt: T,
    ...over,
  })
  const read = async (body: unknown) => {
    api.on('GET', '/audit-events/chain', () => ok('getAuditChain', body))
    return api.cli(['audit', 'chain'], { tty: true, columns: 80, env: { NO_COLOR: '1' } })
  }

  it('says what was checked and that nothing is exported', async () => {
    const out = await read(chain())
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('from the latest checkpoint, 11 events, sequence 80 through 90')
    expect(out.stdout).toMatch(/Incremental check \(hourly\):\s+not run yet/)
    expect(out.stdout).toContain('No exporter ever recorded an export.')
  })

  it('ends with a failure when the chain does not hold', async () => {
    const out = await read(
      chain({
        verification: {
          status: 'broken',
          scope: 'from_checkpoint',
          anchorCheckpointSeq: 80,
          failingSeq: 85,
          reason: 'hash_mismatch',
          verifiedEvents: 4,
          verifiedAt: T,
        },
      }),
    )
    expect(out.code).toBe(EXIT.failure)
    expect(out.stdout).toContain('does not hold at sequence 85: hash mismatch')
  })

  it('does not let a good read from the checkpoint hide a break the worker found', async () => {
    const out = await read(chain({}, { ...run, outcome: 'failed', reason: 'sequence_gap' }))
    expect(out.code).toBe(EXIT.failure)
    expect(out.stdout).toContain('broken')
    expect(out.stdout).toContain('failed (sequence gap)')
    const hourly = chain()
    hourly.workerVerification.incremental = { ...run, outcome: 'failed', reason: 'hash_mismatch' }
    expect((await read(hourly)).code).toBe(EXIT.failure)
  })

  it('names missing copies and a failed check as what they are, not as a broken chain', async () => {
    const copies = await read(
      chain({}, { ...run, outcome: 'failed', reason: 'checkpoint_copy_missing' }),
    )
    expect(copies.code).toBe(EXIT.failure)
    expect(copies.stdout).toMatch(/copies missing/)
    const lost = { ...run, outcome: 'failed', reason: 'lease_lost', consecutiveFailures: 12 }
    const cut = await read(chain({}, lost))
    expect(cut.code).toBe(EXIT.failure)
    expect(cut.stdout).toMatch(/not proven/)
    expect(cut.stdout).toContain('failed (lease lost), 12 times in a row, 1m ago, next due 1m ago')
    for (const out of [copies, cut]) {
      expect(out.stdout).not.toContain('does not hold')
      expect(out.stdout).toContain('Checked now: verified')
    }
  })

  it('calls an unchecked chain neither whole nor broken', async () => {
    const out = await read(
      chain({
        verification: {
          status: 'not_verified',
          reason: 'too_many_events',
          anchorCheckpointSeq: 80,
          eventsSinceAnchor: 60_000,
          limit: 50_000,
        },
      }),
    )
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('not verified')
    expect(out.stdout).toContain('60000 events since the latest checkpoint')
  })
})

describe('remove-check', () => {
  const preflight = {
    subject: { kind: 'cluster', id: CLS, state: 'active' },
    verdict: 'blocked',
    blockers: [
      {
        kind: 'database',
        total: 2,
        items: [
          {
            kind: 'database',
            id: ulid('dbs', 1),
            state: 'registered',
            label: 'app\u200b',
            targetId: ulid('tgt', 8),
          },
        ],
      },
      {
        kind: 'operation',
        total: 1,
        items: [
          { kind: 'operation', id: ulid('op', 1), state: 'running', label: null, targetId: null },
        ],
      },
    ],
    retiredWith: [{ kind: 'endpoint', total: 1, items: [] }],
    kept: { retiredChildren: 3 },
    providers: [
      {
        provider: 'backups',
        state: 'blocking',
        dependencies: [{ kind: 'wal_chain', id: null, state: 'needed', reason: 'still_needed' }],
      },
    ],
    source: 'live',
    observedAt: T,
  }

  it('lists what blocks, first things first, and offers no plan', async () => {
    api.on('GET', `/clusters/${CLS}/retirement`, () => ok('getClusterRetirement', preflight))
    const text = await show('cluster', 'remove-check', CLS)
    expect(text.indexOf('1 operation:')).toBeLessThan(text.indexOf('2 databases:'))
    expect(text).toContain('app⟨U+200B⟩')
    expect(text).toContain(ulid('tgt', 8))
    expect(text).toContain('And 1 more not listed here.')
    expect(text).toMatch(/wal chain\s+-\s+needed\s+still needed/)
    expect(text).toMatch(/Retired with it: 1 endpoint/)
    expect(text).not.toContain('exponetdb cluster remove cls_')
  })

  it('says when it is already removed', async () => {
    api.on('GET', `/clusters/${CLS}/retirement`, () =>
      ok('getClusterRetirement', {
        ...preflight,
        subject: { kind: 'cluster', id: CLS, state: 'retired' },
        verdict: 'retired',
        blockers: [],
      }),
    )
    const text = await show('cluster', 'remove-check', CLS)
    expect(text).toContain('this cluster is already removed from ExponetDB')
    expect(text).not.toContain('Next:')
  })

  it('offers the plan when nothing blocks, and says that it checks again', async () => {
    api.on('GET', `/servers/${SRV}/retirement`, () =>
      ok('getServerRetirement', {
        ...preflight,
        subject: { kind: 'server', id: SRV, state: 'active' },
        verdict: 'can_plan',
        blockers: [],
        retiredWith: [],
        providers: [{ provider: 'backups', state: 'none' }],
      }),
    )
    const text = await show('server', 'remove-check', SRV)
    expect(text).toContain('nothing blocks')
    expect(text).toContain('the plan and its apply check again')
    expect(text).toContain(`exponetdb server remove ${SRV}`)
  })
})
