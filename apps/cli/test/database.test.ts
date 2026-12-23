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
    expect(text).toContain('not complete: there are more than the server lists')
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
  const serve = (list: unknown[], truncated = false) =>
    api.on('GET', `/targets/${TGT}/settings`, () =>
      ok('listTargetSettings', { ...live, settings: list, truncated, cap: 1000 }),
    )
  beforeEach(() => serve(settings))

  it('shows value, unit, source and a pending restart; a withheld value stays withheld', async () => {
    const text = await show('target', 'settings', TGT)
    expect(text).toMatch(
      /shared_buffers\s+128 MB \(16384 x 8kB\)\s+configuration file\s+postmaster\s+pending/,
    )
    expect(text).toMatch(/archive_command\s+\(withheld\)/)
    expect(text).toContain('3 of 3')
    expect(text).toMatch(/work_mem\s+4 MB \(4096 kB\)/)
    expect(text).not.toContain('not complete')
  })

  it.each([
    ['0', 'kB', '0 kB'],
    ['1000', 'kB', '1000 kB'],
    ['-1', 'kB', '-1'],
    ['60', 's', '60 s'],
    [null, 'kB', '-'],
  ])('shows %s with the unit %s as %s', async (value, unit, shown) => {
    serve([setting({ name: 'one', value, unit })])
    expect(await show('target', 'settings', TGT)).toMatch(new RegExp(`one +${shown} +default`))
  })

  it('does not pass off a value of ExponetDB’s own session as the cluster’s, and shows it last', async () => {
    serve([
      setting({ name: 'statement_timeout', value: '5000', unit: 'ms', source: 'read_session' }),
      setting({ name: 'work_mem' }),
    ])
    const text = await show('target', 'settings', TGT)
    expect(text).toMatch(/work_mem[\s\S]*statement_timeout\s+\(not visible\)\s+read session/)
    expect(text).not.toContain('5000')
  })

  it('counts neither a default nor a computed value as changed, but keeps what it cannot see', async () => {
    serve(
      ['default', 'override', 'read_session', 'database'].map((source) =>
        setting({ name: `from_${source}`, source }),
      ),
    )
    const all = await data('target', 'settings', TGT, '--changed')
    expect(all.settings.map((x: { name: string }) => x.name)).toEqual([
      'from_database',
      'from_read_session',
    ])
    expect(all.filtered).toEqual({ shown: 2, of: 4 })
    expect(await data('target', 'settings', TGT)).not.toHaveProperty('filtered')
  })

  it('says when the server cut the list, and reports a failed read as an error', async () => {
    serve(settings, true)
    expect(await show('target', 'settings', TGT)).toContain('not complete')
    api.on('GET', `/targets/${TGT}/settings`, refusal(503, 'TARGET_UNREACHABLE'))
    const out = await api.cli(['target', 'settings', TGT])
    expect(out.code).not.toBe(0)
    expect(out.stdout).not.toContain('No setting matches')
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
    expect(text).toContain('not complete: there are more than the server lists')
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

  it('takes a value that begins with a dash after "=", as the offered command writes it', async () => {
    await api.cli(['schema', 'list', TGT, '--name=-old'])
    expect(api.requests.at(-1)?.query.get('q')).toBe('-old')
    const count = api.requests.length
    expect((await api.cli(['schema', 'list', TGT, '--name', '-old'])).code).toBe(EXIT.usage)
    expect(api.requests).toHaveLength(count)
  })

  it('refuses an empty list of kinds, which the server would take as every kind', async () => {
    const out = await api.cli(['schema', 'list', TGT, '--kinds', ''])
    expect(out.code).toBe(EXIT.usage)
    expect(api.requests).toEqual([])
  })

  it('ends with an error when the server repeats the cursor it was given', async () => {
    api.on('GET', `/targets/${TGT}/schema/objects`, () =>
      ok('listSchemaObjects', {
        items: [],
        nextCursor: 'same',
        total: 1,
        fingerprint: FP,
        complete: true,
        source: 'cached',
        observedAt: T,
      }),
    )
    const out = await api.cli(['schema', 'list', TGT, '--cursor', 'same'])
    expect(out.code).not.toBe(EXIT.ok)
    expect(api.requests).toHaveLength(1)
  })

  it('goes on behind the last object shown, with the same filters', async () => {
    const all = Array.from({ length: 450 }, (_, n) => ({
      kind: 'table',
      schema: 'public',
      name: `t${n}`,
      signature: null,
      parent: null,
      key: ['public', `t${n}`],
    }))
    api.on('GET', `/targets/${TGT}/schema/objects`, (req) => {
      const from = Number(req.query.get('cursor') ?? 0)
      const to = from + Number(req.query.get('limit'))
      return ok('listSchemaObjects', {
        items: all.slice(from, to),
        nextCursor: to < all.length ? String(to) : null,
        total: all.length,
        fingerprint: FP,
        complete: true,
        source: 'cached',
        observedAt: T,
      })
    })
    const page = async (...flags: string[]) =>
      JSON.parse(
        await show(
          ...['schema', 'list', TGT, '--kinds', 'table,view', '--name', "it's $x"],
          ...['--limit', '250', ...flags, '--output', 'json'],
        ),
      )
    const first = await page()
    expect(first.data.items).toHaveLength(250)
    expect(first.next).toEqual([
      `exponetdb schema list ${TGT} --kinds=table,view --name='it'\\''s $x' --limit=250 --cursor 250`,
    ])
    const second = await page('--cursor', '250')
    expect(second.data.items.map((o: { name: string }) => o.name)).toEqual(
      all.slice(250).map((o) => o.name),
    )
    expect(second.next).toBeUndefined()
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

  const at = (time: string) => `2026-10-26T10:${time}.000Z`
  const history = (over: Record<string, unknown>) =>
    healthStretches({
      from: at('00:00'),
      to: at('30:00'),
      firstSampleAt: '2026-10-20T10:00:00.000Z',
      bucketSeconds: 300,
      buckets: [bucket('00', 'healthy'), bucket('05', 'healthy'), bucket('10', 'healthy')],
      gaps: [],
      gapsTruncated: false,
      ...over,
    } as never).map((x) => [
      x.from.slice(14, 19),
      x.to.slice(14, 19),
      x.single ? `${x.worst}, single` : x.worst,
    ])
  const gap = (from: string, to: string) => ({ from: at(from), to: at(to) })

  it('joins neighbors of one state, and never across a bucket without samples', () => {
    const buckets = [
      bucket('00', 'healthy'),
      bucket('05', 'healthy'),
      bucket('20', 'healthy'),
      bucket('25', 'degraded'),
    ]
    expect(history({ buckets })).toEqual([
      ['00:00', '10:00', 'healthy'],
      ['20:00', '25:00', 'healthy'],
      ['25:00', '30:00', 'degraded'],
    ])
  })

  it('leaves out a gap inside a bucket and across two', () => {
    expect(history({ gaps: [gap('01:00', '03:00'), gap('09:00', '11:00')] })).toEqual([
      ['00:00', '01:00', 'healthy'],
      ['03:00', '09:00', 'healthy'],
      ['11:00', '15:00', 'healthy'],
    ])
  })

  it('stays inside the range the server served', () => {
    expect(history({ from: at('02:00'), to: at('12:30') })).toEqual([['02:00', '12:30', 'healthy']])
  })

  it('says nothing about the time before the first sample', () => {
    expect(history({ firstSampleAt: at('04:00') })).toEqual([['04:00', '15:00', 'healthy']])
  })

  it('keeps a sample that lies alone between two gaps, and marks it', () => {
    expect(
      history({
        buckets: [bucket('00', 'healthy'), bucket('05', 'unreachable')],
        gaps: [gap('05:00', '07:00'), gap('07:00', '12:00')],
      }),
    ).toEqual([
      ['00:00', '05:00', 'healthy'],
      ['05:00', '10:00', 'unreachable, single'],
    ])
  })

  it('ends where the server cut the list of gaps', () => {
    expect(history({ gaps: [gap('03:00', '07:00')], gapsTruncated: true })).toEqual([
      ['00:00', '03:00', 'healthy'],
    ])
  })

  it('says that a range without samples has none', async () => {
    api.on('GET', `/targets/${TGT}/health/history`, () =>
      ok('getTargetHealthHistory', {
        ...live,
        from: at('00:00'),
        to: at('30:00'),
        bucketSeconds: 300,
        samplePeriodSeconds: 60,
        gapThresholdSeconds: 120,
        firstSampleAt: null,
        buckets: [],
        gaps: [],
        gapsTruncated: false,
      }),
    )
    expect(await show('health', 'history', TGT)).toContain('No samples in this range.')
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
    expect(text).not.toContain('unreachable')
    expect(text).toContain('in steps of 5m 0s')
    expect(text).toMatch(/15m 0s\s+control plane down \(no_live_worker\)/)
    expect(text).toContain('nothing is shown after 2026-10-26T10:20:00.000Z')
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
    counts: { drifted: 0, matched: 9, unmanaged: 3, opened: 0, updated: 0, resolved: 2 },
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
    expect(text).toMatch(/schedule\s+1\s+failed\s+-\s+-\s+-\s+-\s+TARGET_UNREACHABLE/)
    expect(text).toMatch(new RegExp(`${ulid('idn', 3)}\\s+1\\s+clean\\s+0\\s+3\\s+0\\s+2`))
  })

  const HASH = `sha256:${'a'.repeat(64)}`
  const plan = (over: Record<string, unknown> = {}) =>
    ok('planDriftAcceptance', {
      id: ulid('pln', 8),
      kind: 'drift.accept',
      kindVersion: 1,
      class: 'high',
      state: 'active',
      planHash: HASH,
      createdAt: T,
      expiresAt: '2026-10-26T12:15:00.000Z',
      actor: { identityId: ulid('idn', 7), kind: 'human', via: 'cli' },
      clientId: null,
      subject: {
        targetId: TGT,
        targetPath: 'acme/shop/staging',
        clusterId: null,
        nodeId: null,
        tier: 'nonprod',
      },
      contentChecksum: HASH,
      decision: 'allow',
      requirements: [],
      overriddenRules: [],
      approvals: { required: 0, given: 0 },
      change: { content: { covered: [FND, ulid('fnd', 9)] }, analysis: null },
      ...over,
    })
  const sent = () => api.requests.map((q) => [q.method, q.path, q.body])

  it('plans the acceptance, says how many findings it settles, and applies nothing by itself', async () => {
    api.on('POST', `/findings/${FND}/accept`, plan())
    const text = await show('drift', 'accept', FND, '--reason', '  Index added by hand ')
    expect(text).toMatch(/Accepts:?\s+2 open drift findings/)
    expect(text).toContain(`exponetdb plan apply ${ulid('pln', 8)}`)
    expect(sent()).toEqual([['POST', `/findings/${FND}/accept`, { reason: 'Index added by hand' }]])
  })

  it('applies no plan that policy denies, also with --apply', async () => {
    api.on('POST', `/findings/${FND}/accept`, plan({ decision: 'deny' }))
    const out = await api.cli(['drift', 'accept', FND, '--apply'])
    expect(out.code).not.toBe(EXIT.ok)
    expect(sent()).toEqual([['POST', `/findings/${FND}/accept`, {}]])
  })

  it('passes a refusal of the server on', async () => {
    api.on('POST', `/findings/${FND}/accept`, refusal(422, 'VALIDATION_FAILED'))
    const out = await api.cli(['drift', 'accept', FND])
    expect(out.code).not.toBe(EXIT.ok)
    expect(out.stderr + out.stdout).toContain('VALIDATION_FAILED')
  })

  it('refuses a reason that is too short before anything is sent', async () => {
    const out = await api.cli(['drift', 'accept', FND, '--reason', ' ok         '])
    expect(out.code).toBe(EXIT.usage)
    expect(api.requests).toEqual([])
  })
})
