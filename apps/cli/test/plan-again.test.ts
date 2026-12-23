import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EXIT } from '../src/cli/exit.ts'
import { type Answer, FakeApi, ok, ulid } from './fake-api.ts'

/** `plan again`: a new plan of the same stored migrations, against a fake server. */
let api: FakeApi
const T = '2026-12-23T12:10:00.000Z'
const HASH = `sha256:${'a'.repeat(64)}`
const [OLD, NEW, TGT, OP] = [ulid('pln', 1), ulid('pln', 2), ulid('tgt', 1), ulid('op', 1)]
const MIGRATION = '01MAH87Q2JKX0156FZZGN353N3'
const actor = { identityId: ulid('idn', 1), kind: 'human', via: 'cli' } as const
const subject = { targetId: TGT, targetPath: null, clusterId: null, nodeId: null, tier: 'nonprod' }

const plan = (name: string, id: string, extra: Record<string, unknown> = {}): Answer =>
  ok(name, {
    id,
    kind: 'migration.apply',
    kindVersion: 1,
    class: 'high',
    state: 'active',
    planHash: HASH,
    createdAt: T,
    expiresAt: T,
    actor,
    clientId: null,
    subject,
    contentChecksum: HASH,
    decision: 'allow',
    requirements: [],
    overriddenRules: [],
    approvals: { required: 0, given: 0 },
    change: {
      content: {
        migrations: [{ migrationId: MIGRATION }],
        facts: { forwardFixFor: [MIGRATION] },
        execution: { lockWaitSeconds: 90 },
      },
      analysis: {},
    },
    ...extra,
  })
const operation = (nextAction: string, applyOutcome = 'not_started'): Answer =>
  ok('getOperation', {
    id: OP,
    kind: 'migration.apply',
    planId: OLD,
    state: 'canceled',
    applyOutcome,
    verificationOutcome: 'not_applicable',
    subject,
    actor,
    createdAt: T,
    updatedAt: T,
    waitingFor: null,
    approvalUrl: null,
    errorCode: 'APPROVAL_EXPIRED',
    steps: [],
    nextAction,
  })
const old = (extra: Record<string, unknown>) =>
  api.on('GET', `/plans/${OLD}`, plan('getPlan', OLD, extra))
const sent = () => api.requests.filter((r) => r.method === 'POST')
const again = () => api.cli(['plan', 'again', OLD, '--json'])

beforeEach(async () => {
  api = new FakeApi()
  await api.open()
  api.on('POST', `/targets/${TGT}/migrations/plans`, plan('planMigrations', NEW))
})
afterEach(() => api.close())

describe('plan again', () => {
  it.each(['expired', 'invalidated', 'denied', 'withdrawn'])(
    'plans the migrations of a plan that is %s, and applies nothing',
    async (state) => {
      old({ state })
      const r = await again()
      expect(r.code, r.stderr).toBe(0)
      expect(sent()).toMatchObject([
        { body: { migrationIds: [MIGRATION], forwardFixFor: [MIGRATION], lockWaitSeconds: 90 } },
      ])
      expect(JSON.parse(r.stdout).planId).toBe(NEW)
    },
  )

  it('plans a used one only when the server says that nothing ran', async () => {
    old({ state: 'consumed', operationId: OP })
    api.on('GET', `/operations/${OP}`, operation('resume'))
    const refused = await again()
    expect(refused.code).toBe(EXIT.usage)
    expect(refused.stdout + refused.stderr).toContain(`operation show ${OP}`)
    expect(sent()).toEqual([])
    // The first of its migrations ran, or a statement ran and failed.
    for (const outcome of ['partially_applied', 'not_applied']) {
      api.on('GET', `/operations/${OP}`, operation('replan', outcome))
      expect((await again()).code).toBe(EXIT.usage)
    }
    api.on('GET', `/operations/${OP}`, operation('replan'))
    expect((await again()).code).toBe(0)
    expect(sent()).toHaveLength(1)
  })

  it('refuses an active plan and other kinds', async () => {
    for (const extra of [{ state: 'active' }, { state: 'expired', kind: 'migration.resume' }]) {
      old(extra)
      expect((await again()).code).toBe(EXIT.usage)
    }
    expect(sent()).toEqual([])
  })
})
