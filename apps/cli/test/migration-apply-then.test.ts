import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EXIT } from '../src/cli/exit.ts'
import { type Answer, FakeApi, ok, refusal, ulid } from './fake-api.ts'

/**
 * `migration apply --target A --then B`: the way from staging to the plan for production in one
 * command. Played against a fake API: what is sent in which order, and above all what is not sent.
 */
let api: FakeApi
let repo = ''
let bundle = ''
const T = '2026-10-26T12:10:00.000Z'
const HASH = `sha256:${'a'.repeat(64)}`
const STAGING = ulid('tgt', 1)
const PRODUCTION = ulid('tgt', 2)
const PLAN = { [STAGING]: ulid('pln', 1), [PRODUCTION]: ulid('pln', 2) } as Record<string, string>
const OP = { [STAGING]: ulid('op', 1), [PRODUCTION]: ulid('op', 2) } as Record<string, string>
const actor = { identityId: ulid('idn', 1), kind: 'human', via: 'cli' } as const
const subject = (target: string) => ({
  targetId: target,
  targetPath: null,
  clusterId: null,
  nodeId: null,
  tier: target === PRODUCTION ? ('prod' as const) : ('nonprod' as const),
})

const plan = (target: string, extra: Record<string, unknown> = {}): Answer =>
  ok('planMigrations', {
    id: PLAN[target],
    kind: 'migration.apply',
    kindVersion: 1,
    class: 'high',
    state: 'active',
    planHash: HASH,
    createdAt: T,
    expiresAt: T,
    actor,
    clientId: null,
    subject: subject(target),
    contentChecksum: HASH,
    decision: 'allow',
    requirements: [],
    overriddenRules: [],
    approvals: { required: 0, given: 0 },
    ...extra,
  })

const operation = (id: string, target: string, state: string): Answer =>
  ok(id, {
    id: OP[target],
    kind: 'migration.apply',
    planId: PLAN[target],
    state,
    applyOutcome: state === 'queued' ? 'not_started' : 'applied',
    verificationOutcome:
      state === 'succeeded' ? 'passed' : state === 'queued' ? 'pending' : 'failed',
    subject: subject(target),
    actor,
    createdAt: T,
    updatedAt: T,
    waitingFor: null,
    approvalUrl: null,
    errorCode: null,
    steps: [],
  })

const posts = () => api.requests.filter((r) => r.method === 'POST').map((r) => r.path)
const planned = (target: string) => `/targets/${target}/migrations/plans`
const applied = (target: string) => `/plans/${PLAN[target]}/apply`
const apply = (...more: string[]) =>
  api.cli(['migration', 'apply', '--target', STAGING, '--then', PRODUCTION, ...more], { cwd: repo })

beforeEach(async () => {
  api = new FakeApi()
  await api.open()
  repo = join(api.dir, 'repo')
  await mkdir(repo)
  await api.cli(['init', '--project', 'demo/platform'], { cwd: repo })
  const made = await api.cli(['migration', 'new', 'first', '--json'], { cwd: repo })
  bundle = JSON.parse(made.stdout).data.path
  for (const target of [STAGING, PRODUCTION]) {
    api.on('POST', planned(target), plan(target))
    api.on('POST', applied(target), operation('applyPlan', target, 'succeeded'))
  }
})

afterEach(() => api.close())

describe('migration apply --then', () => {
  it('applies on the first target, then shows the production plan without applying it', async () => {
    const r = await apply('--json')
    expect(r.code, r.stderr).toBe(0)
    expect(posts()).toEqual([planned(STAGING), applied(STAGING), planned(PRODUCTION)])
    const [first, , second] = api.requests.filter((q) => q.method === 'POST')
    expect(second?.body).toEqual(first?.body)
    const out = JSON.parse(r.stdout)
    expect(out.planId).toBe(PLAN[PRODUCTION])
    expect(out.operationId).toBe(OP[STAGING])
    expect(out.next.join('\n')).toContain(`plan apply ${PLAN[PRODUCTION]}`)
  })

  it.each(['prod', 'nonprod'])(
    'applies nothing on a second target of tier %s, also with --yes',
    async (tier) => {
      api.on(
        'POST',
        planned(PRODUCTION),
        plan(PRODUCTION, { subject: { ...subject(PRODUCTION), tier } }),
      )
      const r = await apply('--yes')
      expect(r.code, r.stderr).toBe(0)
      expect(posts()).toEqual([planned(STAGING), applied(STAGING), planned(PRODUCTION)])
    },
  )

  it.each(['failed', 'verification_failed', 'needs_attention', 'awaiting_approval', 'canceled'])(
    'never plans the second target when the first ended %s, also with --yes',
    async (state) => {
      api.on('POST', applied(STAGING), operation('applyPlan', STAGING, state))
      const r = await apply('--yes', '--no-input')
      expect(r.code).not.toBe(0)
      expect(posts()).toEqual([planned(STAGING), applied(STAGING)])
    },
  )

  it('stops at a denied plan of either target', async () => {
    api.on('POST', planned(PRODUCTION), plan(PRODUCTION, { decision: 'deny' }))
    const second = await apply('--yes')
    expect(second.code).toBe(EXIT.blocked)
    expect(posts()).not.toContain(applied(PRODUCTION))
    api.requests.length = 0
    api.on('POST', planned(STAGING), plan(STAGING, { decision: 'deny' }))
    expect((await apply('--yes')).code).toBe(EXIT.blocked)
    expect(posts()).toEqual([planned(STAGING)])
  })

  it('goes on when the first target already has the migrations, and on no other refusal', async () => {
    api.on('POST', planned(STAGING), refusal(409, 'MIGRATION_ALREADY_APPLIED'))
    const r = await apply()
    expect(r.code, r.stderr).toBe(0)
    expect(r.stderr).toContain('already has these migrations')
    expect(posts()).toEqual([planned(STAGING), planned(PRODUCTION)])
    api.requests.length = 0
    api.on('POST', planned(STAGING), refusal(409, 'MIGRATION_CHECKSUM_MISMATCH'))
    expect((await apply()).code).not.toBe(0)
    expect(posts()).toEqual([planned(STAGING)])
  })

  it('keeps the outcome of the first target when the second is refused or has everything', async () => {
    api.on('POST', planned(PRODUCTION), refusal(409, 'MIGRATION_CHECKSUM_MISMATCH'))
    const refused = await apply('--json')
    expect(refused.code).not.toBe(0)
    expect(JSON.parse(refused.stdout)).toMatchObject({
      operationId: OP[STAGING],
      error: { code: 'MIGRATION_CHECKSUM_MISMATCH' },
    })
    api.on('POST', planned(PRODUCTION), refusal(409, 'MIGRATION_ALREADY_APPLIED'))
    const done = await apply()
    expect(done.code, done.stderr).toBe(0)
    expect(done.stdout).toContain('already has these migrations')
  })

  it.each([
    ['is planned', () => planned(STAGING), () => plan(STAGING), 1],
    [
      'turns out to have everything',
      () => planned(STAGING),
      () => refusal(409, 'MIGRATION_ALREADY_APPLIED'),
      1,
    ],
    ['is applied', () => applied(STAGING), () => operation('applyPlan', STAGING, 'succeeded'), 2],
  ])('goes no further after Ctrl-C while the first target %s', async (_, at, answer, sent) => {
    const stop = new AbortController()
    api.on('POST', at(), () => {
      stop.abort()
      return answer()
    })
    const r = await api.cli(
      ['migration', 'apply', '--target', STAGING, '--then', PRODUCTION, '--yes'],
      { cwd: repo, signal: stop.signal },
    )
    expect(r.code).toBe(EXIT.interrupted)
    expect(posts()).toHaveLength(sent)
  })

  it('sends the second target what the first one got, whatever changed on disk meanwhile', async () => {
    let more: Promise<unknown> = Promise.resolve()
    api.on('POST', planned(STAGING), () => {
      more = writeFile(join(bundle, 'up.sql'), 'SELECT 2;\n')
      return plan(STAGING)
    })
    expect((await apply()).code).toBe(0)
    await more
    const [first, , second] = api.requests.filter((q) => q.method === 'POST')
    expect(second?.body).toEqual(first?.body)
  })

  it('refuses what belongs to one plan, and the same target twice, before sending anything', async () => {
    for (const more of [
      ['--no-wait'],
      ['--step-up', ulid('stu', 1)],
      ['--break-glass', ulid('bgl', 1)],
      ['--forward-fix-for', 'x'],
    ]) {
      expect((await apply(...more)).code, more.join(' ')).toBe(EXIT.usage)
    }
    for (const then of ['', '..', 'demo/platform', 'nonsense', ' ']) {
      const wrong = ['migration', 'apply', '--target', STAGING, '--then', then]
      expect((await api.cli(wrong, { cwd: repo })).code, then).toBe(EXIT.usage)
    }
    const same = await api.cli(['migration', 'apply', '--target', STAGING, '--then', STAGING], {
      cwd: repo,
    })
    expect(same.code).toBe(EXIT.usage)
    expect(posts()).toEqual([])
  })
})
