import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EXIT } from '../src/cli/exit.ts'
import { healthStretches } from '../src/commands/database.ts'
import { FakeApi, ok, refusal, ulid } from './fake-api.ts'

/**
 * The commands for one database against a fake server whose answers are checked against the
 * contract: what they show, that a cut or incomplete answer says so, and what they send.
 */
const TGT = ulid('tgt', 6)
const T = '2026-10-26T11:59:00.000Z'
const FP = `fp1:17:${'a'.repeat(64)}`
const FND = ulid('fnd', 7)
const live = { targetId: TGT, source: 'live', observedAt: T }

let api: FakeApi
beforeEach(() => {
  api = new FakeApi()
  return api.open()
})
afterEach(() => api.close())

const show = async (...argv: string[]) => {
  const out = await api.cli(argv)
  expect(out.code, out.stderr).toBe(0)
  return out.stdout
}
const data = async (...argv: string[]) => JSON.parse(await show(...argv, '--output', 'json')).data

describe('lock list', () => {
  const wait = {
    waitingPid: 101,
    blockingPids: [77, 78],
    lockMode: 'AccessExclusiveLock',
    relation: 'public.leads',
    waitingSince: '2026-10-26T11:57:30.000Z',
    exponetdbOperationId: null,
  }

  it('shows who waits for whom and since when, and says when the list is cut', async () => {
    api.on('GET', `/targets/${TGT}/locks`, () =>
      ok('getLockGraph', { ...live, waits: [wait], truncated: true }),
    )
    const text = await show('lock', 'list', TGT)
    expect(text).toMatch(/101\s+77, 78\s+AccessExclusiveLock\s+public\.leads\s+1m 30s/)
    expect(text).toContain('not complete: the server listed only the first 1 waits')
    expect(text).toContain(`exponetdb session list ${TGT}`)
  })

  it('does not know how long a session waits when the server does not say', async () => {
    api.on('GET', `/targets/${TGT}/locks`, () =>
      ok('getLockGraph', { ...live, waits: [{ ...wait, waitingSince: null }], truncated: false }),
    )
    const text = await show('lock', 'list', TGT)
    expect(text).toContain('unknown')
    expect(text).not.toContain('not complete')
  })

  it('reports a failed read as an error, not as no locks', async () => {
    api.on('GET', `/targets/${TGT}/locks`, refusal(503, 'TARGET_UNREACHABLE'))
    const out = await api.cli(['lock', 'list', TGT])
    expect(out.code).not.toBe(0)
    expect(out.stdout).not.toContain('No session waits')
  })
})

describe('target settings', () => {
  const setting = (over: Record<string, unknown>) => ({
    name: 'work_mem',
    value: '4096',
    unit: 'kB',
    category: 'Resource Usage / Memory',
    context: 'user',
    source: 'default',
    resetValue: '4096',
    bootValue: '4096',
    pendingRestart: false,
    withheld: false,
    ...over,
  })
  const settings = [
    setting({}),
    setting({
      name: 'shared_buffers',
      value: '16384',
      unit: '8kB',
      context: 'postmaster',
      source: 'configuration file',
      pendingRestart: true,
    }),
    setting({
      name: 'archive_command',
      value: null,
      unit: null,
      category: 'Write-Ahead Log / Archiving',
      source: 'configuration file',
      resetValue: null,
      bootValue: null,
      withheld: true,
    }),
  ]
  beforeEach(() =>
    api.on('GET', `/targets/${TGT}/settings`, () =>
      ok('listTargetSettings', { ...live, settings, truncated: false, cap: 1000 }),
    ),
  )

  it('shows value, unit, source and a pending restart; a withheld value stays withheld', async () => {
    const text = await show('target', 'settings', TGT)
    expect(text).toMatch(/shared_buffers\s+16384 8kB\s+configuration file\s+postmaster\s+pending/)
    expect(text).toMatch(/archive_command\s+\(withheld\)/)
    expect(text).toContain('3 of 3')
  })

  it('narrows by text and to what was changed, and says of how many', async () => {
    expect(await show('target', 'settings', TGT, '--changed')).toContain('2 of 3')
    const names = async (...flags: string[]) =>
      (await data('target', 'settings', TGT, ...flags)).settings.map(
        (s: { name: string }) => s.name,
      )
    expect(await names('--search', 'MEMORY')).toEqual(['work_mem', 'shared_buffers'])
    expect(await names('--search', 'archiv', '--changed')).toEqual(['archive_command'])
  })
})

describe('target roles', () => {
  it('shows attributes, memberships and the password expiry', async () => {
    const role = {
      name: 'app_owner',
      login: true,
      superuser: false,
      inherit: false,
      createRole: false,
      createDb: true,
      replication: false,
      bypassRls: true,
      connectionLimit: -1,
      validUntil: null,
      predefined: false,
      memberOf: [
        { role: 'app_read', admin: false },
        { role: 'app_write', admin: true },
      ],
    }
    api.on('GET', `/targets/${TGT}/roles`, () =>
      ok('listTargetRoles', { ...live, roles: [role], truncated: true, cap: 1 }),
    )
    const text = await show('target', 'roles', TGT)
    expect(text).toMatch(
      /app_owner\s+yes\s+create database, bypass row security, no inherit\s+none\s+no expiry\s+app_read, app_write \(admin\)/,
    )
    expect(text).toContain('not complete: the server listed only the first 1 roles')
  })
})

describe('schema list', () => {
  it('sends the filters and says when some objects are not visible', async () => {
    api.on('GET', `/targets/${TGT}/schema/objects`, () =>
      ok('listSchemaObjects', {
        items: [
          {
            kind: 'index',
            schema: 'public',
            name: 'leads_pkey',
            signature: null,
            parent: 'leads',
            key: ['public', 'leads_pkey'],
          },
        ],
        nextCursor: null,
        total: 1,
        fingerprint: FP,
        complete: false,
        source: 'cached',
        observedAt: T,
      }),
    )
    const text = await show(
      ...['schema', 'list', TGT, '--kinds', 'index,table', '--schema', 'public'],
      ...['--parent', 'leads', '--name', 'pkey'],
    )
    expect(text).toMatch(/index\s+public\s+leads_pkey\s+leads/)
    expect(text).toContain('no (some objects are not visible)')
    const query = api.requests.at(-1)?.query
    expect(query?.getAll('kinds')).toEqual(['index', 'table'])
    expect([query?.get('schema'), query?.get('parent'), query?.get('q')]).toEqual([
      'public',
      'leads',
      'pkey',
    ])
  })
})

describe('health history', () => {
  const counts = {
    healthy: 1,
    degraded: 0,
    unhealthy: 0,
    unreachable: 0,
    unknown: 0,
    suspended: 0,
  }
  const bucket = (minute: string, worst: string) => ({
    start: `2026-10-26T10:${minute}:00.000Z`,
    worst,
    samples: 2,
    counts,
  })

  it('joins neighbors of one state, and never across a time nobody looked', () => {
    const buckets = [
      bucket('00', 'healthy'),
      bucket('05', 'healthy'),
      bucket('20', 'healthy'),
      bucket('25', 'degraded'),
    ] as never
    expect(healthStretches({ bucketSeconds: 300, buckets })).toEqual([
      {
        from: '2026-10-26T10:00:00.000Z',
        to: '2026-10-26T10:10:00.000Z',
        worst: 'healthy',
        samples: 4,
      },
      {
        from: '2026-10-26T10:20:00.000Z',
        to: '2026-10-26T10:25:00.000Z',
        worst: 'healthy',
        samples: 2,
      },
      {
        from: '2026-10-26T10:25:00.000Z',
        to: '2026-10-26T10:30:00.000Z',
        worst: 'degraded',
        samples: 2,
      },
    ])
  })

  it('shows the stretches and the gaps with their cause, and sends the range', async () => {
    api.on('GET', `/targets/${TGT}/health/history`, () =>
      ok('getTargetHealthHistory', {
        ...live,
        from: '2026-10-26T10:00:00.000Z',
        to: '2026-10-26T11:00:00.000Z',
        bucketSeconds: 300,
        samplePeriodSeconds: 60,
        gapThresholdSeconds: 120,
        firstSampleAt: '2026-10-20T10:00:00.000Z',
        buckets: [bucket('00', 'healthy'), bucket('20', 'unreachable')],
        gaps: [
          {
            from: '2026-10-26T10:05:00.000Z',
            to: '2026-10-26T10:20:00.000Z',
            durationSeconds: 900,
            cause: 'control_plane_down',
            reason: 'no_live_worker',
          },
        ],
        gapsTruncated: true,
      }),
    )
    const text = await show('health', 'history', TGT, '--from', '2026-10-26T10:00:00Z')
    expect(text).toContain('unreachable')
    expect(text).toMatch(/15m 0s\s+control plane down \(no_live_worker\)/)
    expect(text).toContain('not complete: the server listed only the first 1 gaps')
    expect(api.requests.at(-1)?.query.get('from')).toBe('2026-10-26T10:00:00Z')
    expect(api.requests.at(-1)?.query.has('to')).toBe(false)
  })
})

describe('drift list and drift accept', () => {
  const check = (over: Record<string, unknown>) => ({
    id: ulid('smp', 8),
    targetId: TGT,
    status: 'clean',
    baselineFingerprint: FP,
    currentFingerprint: FP,
    counts: { drifted: 0, matched: 9, unmanaged: 0, opened: 0, updated: 0, resolved: 2 },
    errorCode: null,
    generation: 1,
    requestedBy: { kind: 'schedule' },
    startedAt: T,
    finishedAt: T,
    ...over,
  })

  it('shows past checks, and no counts for a check that compared nothing', async () => {
    api.on('GET', `/targets/${TGT}/drift-checks`, () =>
      ok('listDriftChecks', {
        items: [
          check({ status: 'failed', errorCode: 'TARGET_UNREACHABLE' }),
          check({ requestedBy: { kind: 'identity', identityId: ulid('idn', 3) } }),
        ],
        nextCursor: null,
      }),
    )
    const text = await show('drift', 'list', TGT)
    expect(text).toMatch(/schedule\s+failed\s+-\s+-\s+-\s+TARGET_UNREACHABLE/)
    expect(text).toMatch(new RegExp(`${ulid('idn', 3)}\\s+clean\\s+0\\s+0\\s+2`))
  })

  it('plans the acceptance and applies nothing by itself', async () => {
    api.on('POST', `/findings/${FND}/accept`, refusal(409, 'PLAN_STALE'))
    const out = await api.cli(['drift', 'accept', FND, '--reason', 'Index added by hand'])
    expect(out.code).not.toBe(EXIT.ok)
    expect(api.requests.map((r) => [r.method, r.path, r.body])).toEqual([
      ['POST', `/findings/${FND}/accept`, { reason: 'Index added by hand' }],
    ])
  })

  it('refuses a reason that is too short before anything is sent', async () => {
    const out = await api.cli(['drift', 'accept', FND, '--reason', 'ok'])
    expect(out.code).toBe(EXIT.usage)
    expect(api.requests).toEqual([])
  })
})
