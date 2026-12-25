import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EXIT, exitFor } from '../src/cli/exit.ts'
import { applyScopeLines, applyScopesFor, needsManage } from '../src/commands/breakglass.ts'
import { FakeApi, ok, refusal, ulid } from './fake-api.ts'

/**
 * `exponetdb break-glass …` and `--break-glass` on rollback and resume
 * (maturation BG-UI): the activation through a browser-confirmed step-up,
 * the refusal codes and their exit codes, revocation (own, admin, all),
 * the lists and the availability read.
 */
const TARGET = ulid('tgt', 1)
const GRANT = 'bgl_01J00000000000000000000001'
const PLAN = ulid('pln', 2)
const STEP = ulid('stu', 3)
const T0 = '2026-10-26T12:00:00.000Z'
const LATER = '2026-10-26T12:30:00.000Z'
const REASON = 'Staging is down; the checkout hotfix cannot wait for it.'

function grant(over: Record<string, unknown> = {}) {
  return {
    grantId: GRANT,
    target: { targetId: TARGET, path: 'shop/app/production', tier: 'prod' },
    state: 'active',
    activatedBy: { identityId: ulid('idn', 4) },
    rules: ['migration.staging-evidence'],
    reason: REASON,
    createdAt: T0,
    expiresAt: LATER,
    maxUses: 1,
    uses: 0,
    revokedAt: null,
    review: null,
    reviewState: 'pending',
    ...over,
  }
}

const ACTIVATION = {
  activationId: 'bga_01J00000000000000000000005',
  riskTier: 'high',
  notificationMode: 'degraded_acknowledged',
  incidentRef: 'INC-4711',
  grants: [
    {
      grantId: GRANT,
      targetId: TARGET,
      rules: ['migration.staging-evidence'],
      reason: REASON,
      createdAt: T0,
      expiresAt: LATER,
      maxUses: 1,
      uses: 0,
      revokedAt: null,
      reviewedAt: null,
      notifications: { recorded: 2, sent: 0, failed: 0 },
    },
  ],
  notifications: { inProduct: 2, deliveriesQueued: 0 },
}

const STEP_UP = {
  id: STEP,
  action: 'breakglass.activate',
  state: 'pending',
  bindingDigest: `sha256:${'a'.repeat(64)}`,
  planHash: null,
  verificationUri: 'https://db.example.test/step-up#id=x',
  userCode: 'ABCD-EFGH',
  clientName: 'exponetdb CLI',
  expiresAt: '2026-10-26T12:10:00.000Z',
  receiptExpiresAt: null,
}

let api: FakeApi
beforeEach(async () => {
  api = new FakeApi()
  await api.open()
})
afterEach(async () => {
  await api.close()
})

const ACTIVATE = [
  'break-glass',
  'activate',
  '--target',
  'shop/app/production',
  '--rule',
  'migration.staging-evidence',
  '--reason',
  REASON,
  '--incident',
  'INC-4711',
  '--acknowledge-degraded',
]

describe('break-glass activate', () => {
  it('asks for a step-up confirmed in the browser and repeats the activation once with the receipt', async () => {
    let calls = 0
    api.on('POST', '/break-glass-activations', (req) => {
      calls += 1
      if (req.headers['exponetdb-step-up'] === undefined) return refusal(403, 'REAUTH_REQUIRED')
      return ok('activateBreakGlassOnTargets', ACTIVATION)
    })
    api.on('POST', '/step-ups', (req) => {
      expect(req.body).toEqual({
        action: 'breakglass.activate',
        activation: {
          targets: ['shop/app/production'],
          request: {
            rules: ['migration.staging-evidence'],
            reason: REASON,
            incidentRef: 'INC-4711',
            acknowledgeDegradedNotification: true,
          },
        },
      })
      return ok('requestStepUp', STEP_UP)
    })
    api.on(
      'GET',
      `/step-ups/${STEP}`,
      ok('getStepUp', { ...STEP_UP, state: 'confirmed', userCode: null }),
    )
    api.on(
      'GET',
      '/me/break-glass-grants',
      ok('listMyBreakGlassGrants', {
        items: [grant()],
        nextCursor: null,
        source: 'live',
        observedAt: T0,
      }),
    )
    const opened: string[] = []
    const out = await api.cli(ACTIVATE, { openBrowser: (url: string) => void opened.push(url) })
    expect(out.code, out.stderr).toBe(EXIT.ok)
    expect(calls).toBe(2)
    const posts = api.requests.filter((r) => r.path === '/break-glass-activations')
    expect(posts[0]?.body).toEqual({
      targets: ['shop/app/production'],
      rules: ['migration.staging-evidence'],
      reason: REASON,
      incidentRef: 'INC-4711',
      acknowledgeDegradedNotification: true,
    })
    expect(posts[1]?.headers['exponetdb-step-up']).toBe(STEP)
    // One idempotency key for the request and its repeat.
    expect(posts[0]?.headers['idempotency-key']).toBe(posts[1]?.headers['idempotency-key'])
    expect(opened).toEqual([STEP_UP.verificationUri])
    expect(out.stderr).toContain('Code: ABCD-EFGH')
    expect(out.stdout).toContain(GRANT)
    expect(out.stdout).toContain('in-product only (degraded mode was accepted)')
    expect(out.stdout).toContain(`--break-glass ${GRANT}`)
    // The tiers come from the person's own active grants: production needs the :prod apply scope.
    expect(out.stdout).toContain('Applying the plan needs migrations.apply:prod.')
    // An API-key profile: the scope set to keep is not known here, so no login line replaces it.
    expect(out.stdout).toContain('Check your scopes with: exponetdb auth scopes')
    expect(out.stdout).not.toContain('login --scope migrations.apply:prod')
  })

  it('asks for the apply scope together with every scope already granted (REV-BGUI R3-3)', () => {
    const granted = ['openid', 'targets.read', 'migrations.plan', 'breakglass.activate']
    const [line] = applyScopeLines(granted, ' --server https://db.example.test')
    expect(line).toContain('Your sign-in lacks it')
    const login = /exponetdb login --server https:\/\/db\.example\.test --scope "([^"]+)"/.exec(
      line ?? '',
    )
    expect(login, line).not.toBeNull()
    const asked = (login?.[1] ?? '').split(' ')
    // The responder keeps what their own revoke and the re-plan need, and gains the apply.
    for (const scope of [
      'targets.read',
      'migrations.plan',
      'breakglass.activate',
      'migrations.apply:prod',
    ]) {
      expect(asked).toContain(scope)
    }
    // Already granted: only the sentence, no sign-in.
    expect(applyScopeLines([...granted, 'migrations.apply:prod'], '')).toEqual([
      'Applying the plan needs migrations.apply:prod.',
    ])
  })

  it('asks for the apply scope of the activated targets’ tiers (REV-BGUI R4-2)', () => {
    expect(applyScopesFor(['nonprod'])).toEqual(['migrations.apply:nonprod'])
    expect(applyScopesFor(['prod'])).toEqual(['migrations.apply:prod'])
    expect(applyScopesFor(['nonprod', 'prod'])).toEqual([
      'migrations.apply:prod',
      'migrations.apply:nonprod',
    ])
    // A tier that is not exactly nonprod is treated as production; unknown tiers need both.
    expect(applyScopesFor(['staging-ish'])).toEqual(['migrations.apply:prod'])
    expect(applyScopesFor(undefined)).toEqual(['migrations.apply:prod', 'migrations.apply:nonprod'])
    const granted = ['targets.read', 'migrations.plan', 'breakglass.activate']
    const [nonprod] = applyScopeLines(granted, '', ['migrations.apply:nonprod'])
    expect(nonprod).toContain('Applying the plan needs migrations.apply:nonprod.')
    expect(nonprod).toContain('migrations.apply:nonprod')
    expect(nonprod).not.toContain('migrations.apply:prod')
  })

  it('never opens a browser with --no-input and ends with exit 3', async () => {
    api.on('POST', '/break-glass-activations', refusal(403, 'REAUTH_REQUIRED'))
    const out = await api.cli([...ACTIVATE, '--no-input'])
    expect(out.code).toBe(EXIT.auth)
    expect(api.requests.some((r) => r.path === '/step-ups')).toBe(false)
  })

  it('names --acknowledge-degraded when no external channel is enabled (exit 4)', async () => {
    api.on(
      'POST',
      '/break-glass-activations',
      refusal(409, 'BREAK_GLASS_NOTIFICATION_DEGRADED', {
        details: { enabledChannels: 0, degradedAllowed: true },
      }),
    )
    const out = await api.cli(ACTIVATE.filter((a) => a !== '--acknowledge-degraded'))
    expect(out.code).toBe(EXIT.blocked)
    expect(out.stderr).toContain('--acknowledge-degraded')
    // The degraded limits are the server's parameters: the CLI states no number of its own.
    expect(out.stderr).not.toMatch(/30 minutes|3 uses/)
  })

  it.each([
    'BREAK_GLASS_ALREADY_ACTIVE',
    'BREAK_GLASS_LIMIT_REACHED',
    'BREAK_GLASS_REVIEW_OVERDUE',
    'BREAK_GLASS_RULE_NOT_APPLICABLE',
    'BREAK_GLASS_UNAVAILABLE',
  ])('exits 4 (blocked) on %s', async (code) => {
    api.on('POST', '/break-glass-activations', refusal(409, code))
    const out = await api.cli(ACTIVATE)
    expect(out.code).toBe(EXIT.blocked)
    expect(out.stderr).toContain(code)
  })

  it('refuses a reason shorter than 20 characters and more than 5 targets before any request', async () => {
    const short = await api.cli([
      'break-glass',
      'activate',
      '--target',
      'a/b/c',
      '--rule',
      'migration.staging-evidence',
      '--reason',
      'too short',
    ])
    expect(short.code).toBe(EXIT.usage)
    const many = [
      'break-glass',
      'activate',
      '--rule',
      'migration.staging-evidence',
      '--reason',
      REASON,
    ]
    for (let i = 0; i < 6; i += 1) many.push('--target', `p/q/e${i}`)
    expect((await api.cli(many)).code).toBe(EXIT.usage)
    expect(api.requests.filter((r) => r.method === 'POST')).toEqual([])
  })
})

describe('a grant in its objection window (OD-75 (b))', () => {
  const OPENS = '2026-10-26T12:10:00.000Z'
  const waiting = { opensAt: OPENS, waiting: true, release: null }

  it('activate says from when the grant can be used, how others object, and proposes no plan yet', async () => {
    api.on(
      'POST',
      '/break-glass-activations',
      ok('activateBreakGlassOnTargets', {
        ...ACTIVATION,
        riskTier: 'critical',
        grants: ACTIVATION.grants.map((g) => ({ ...g, objectionWindow: waiting })),
      }),
    )
    const out = await api.cli(ACTIVATE)
    expect(out.code, out.stderr).toBe(EXIT.ok)
    expect(out.stdout).toContain('break-glass waiting')
    expect(out.stdout).toMatch(new RegExp(`Usable from:\\s+${OPENS}`))
    expect(out.stdout).toContain('You cannot release it yourself.')
    expect(out.stdout).toContain(`exponetdb break-glass revoke ${GRANT}`)
    expect(out.stdout).not.toContain(`--break-glass ${GRANT}`)
  })

  it('list marks a waiting grant, and show says how to object or who released it', async () => {
    const list = (over: Record<string, unknown>) =>
      ok('listBreakGlassGrants', {
        items: [grant(over)],
        nextCursor: null,
        source: 'live',
        observedAt: T0,
      })
    api.on('GET', '/break-glass-grants', list({ objectionWindow: waiting }))
    expect((await api.cli(['break-glass', 'list'])).stdout).toContain(
      `active (waiting until ${waiting.opensAt})`,
    )
    const detail = (over: Record<string, unknown>) =>
      ok('getBreakGlassGrant', {
        grant: grant(over),
        siblings: [],
        plans: [],
        uses: [],
        deliveries: [],
        acknowledgements: [],
        timeline: [],
        observedAt: T0,
      })
    api.on('GET', `/break-glass-grants/${GRANT}`, detail({ objectionWindow: waiting }))
    const shown = await api.cli(['break-glass', 'show', GRANT])
    expect(shown.stdout).toContain(`not usable before ${OPENS}`)
    expect(shown.stdout).toContain(`exponetdb break-glass revoke ${GRANT} --admin`)
    api.on(
      'GET',
      `/break-glass-grants/${GRANT}`,
      detail({
        objectionWindow: {
          opensAt: OPENS,
          waiting: false,
          release: {
            releasedBy: { identityId: ulid('idn', 6), label: 'human #2' },
            releasedAt: T0,
          },
        },
      }),
    )
    const released = await api.cli(['break-glass', 'show', GRANT])
    expect(released.stdout.replace(/\s+/g, ' ')).toContain(`released by human #2 at ${T0}`)
  })

  it('availability names the wait and the waiting grant, and proposes nothing to run', async () => {
    api.on(
      'GET',
      '/me/break-glass-availability',
      ok('getMyBreakGlassAvailability', {
        target: { targetId: TARGET, path: 'shop/app/production', tier: 'prod' },
        permitted: true,
        rules: [
          {
            id: 'migration.destructive-backup',
            overridable: true,
            applicable: true,
            riskTier: 'critical',
          },
        ],
        riskTier: 'critical',
        notification: { enabledChannels: 1, degradedAllowed: true },
        modes: {
          external: { possible: true, refusals: [] },
          degraded: { possible: true, refusals: [] },
        },
        caps: { maxMinutes: 30, maxUses: 3, degradedMaxMinutes: 30, degradedMaxUses: 3 },
        usableGrant: null,
        waitingGrant: { grantId: GRANT, opensAt: OPENS, expiresAt: LATER },
        objectionWindow: { minutes: 10, riskTiers: ['critical'] },
        replan: null,
        activateUrl: 'https://db.example.test/settings/break-glass?target=x',
        observedAt: T0,
      }),
    )
    const out = await api.cli(['break-glass', 'availability', '--target', TARGET])
    expect(out.code, out.stderr).toBe(0)
    const text = out.stdout.replace(/\s+/g, ' ')
    expect(text).toContain(`grant ${GRANT} is usable from ${OPENS}`)
    expect(text).toContain('10 min with a critical rule')
    expect(text).not.toContain('break-glass activate')
  })
})

describe('break-glass revoke, list, show, availability', () => {
  it('revokes your own grant without a step-up, another one with --admin, and all with a reason', async () => {
    api.on(
      'POST',
      `/me/break-glass-grants/${GRANT}/revoke`,
      ok('revokeMyBreakGlassGrant', grant({ state: 'revoked', revokedAt: LATER })),
    )
    api.on(
      'POST',
      `/break-glass-grants/${GRANT}/revoke`,
      ok('revokeBreakGlassGrant', grant({ state: 'revoked', revokedAt: LATER })),
    )
    api.on(
      'POST',
      '/break-glass-grants/revoke-all',
      ok('revokeAllBreakGlassGrants', {
        revoked: [GRANT],
        plansInvalidated: 1,
        operationsStopped: 0,
        observedAt: T0,
      }),
    )
    const own = await api.cli(['break-glass', 'revoke', GRANT, '--reason', 'Incident over.'])
    expect(own.code, own.stderr).toBe(0)
    expect(own.stdout).toContain('revoked')
    expect(api.requests.at(-1)?.body).toEqual({ reason: 'Incident over.' })
    // Revocations send an Idempotency-Key (the server replays a repeated revoke).
    expect(api.requests.at(-1)?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/)
    expect((await api.cli(['break-glass', 'revoke', GRANT, '--admin'])).code).toBe(0)
    expect(api.requests.at(-1)?.path).toBe(`/break-glass-grants/${GRANT}/revoke`)
    expect((await api.cli(['break-glass', 'revoke', '--all'])).code).toBe(EXIT.usage)
    const all = await api.cli([
      'break-glass',
      'revoke',
      '--all',
      '--reason',
      'Compromised account.',
    ])
    expect(all.code, all.stderr).toBe(0)
    expect(all.stdout).toContain('Plans invalidated')
    expect(api.requests.some((r) => r.path.includes('/step-ups'))).toBe(false)
  })

  it('lists every grant (owners and admins) or your own with --mine, never printing the reason', async () => {
    const page = { items: [grant()], nextCursor: null, source: 'live', observedAt: T0 }
    api.on('GET', '/break-glass-grants', ok('listBreakGlassGrants', page))
    api.on('GET', '/me/break-glass-grants', ok('listMyBreakGlassGrants', page))
    const all = await api.cli(['break-glass', 'list', '--review', 'due'])
    expect(all.code, all.stderr).toBe(0)
    expect(all.stdout).toContain(GRANT)
    expect(all.stdout).not.toContain('checkout hotfix')
    expect(api.requests.at(-1)?.query.get('reviewState')).toBe('due')
    const mine = await api.cli(['break-glass', 'list', '--mine'])
    expect(mine.code, mine.stderr).toBe(0)
    expect(api.requests.at(-1)?.path).toBe('/me/break-glass-grants')
  })

  it('shows one grant with its timeline', async () => {
    api.on(
      'GET',
      `/break-glass-grants/${GRANT}`,
      ok('getBreakGlassGrant', {
        grant: grant(),
        siblings: [],
        plans: [],
        uses: [],
        deliveries: [],
        acknowledgements: [],
        timeline: [
          { at: T0, kind: 'activated', actor: null, planId: null, operationId: null, detail: {} },
        ],
        observedAt: T0,
      }),
    )
    const out = await api.cli(['break-glass', 'show', GRANT])
    expect(out.code, out.stderr).toBe(0)
    expect(out.stdout).toContain('activated')
    expect(out.stdout).toContain('shop/app/production (prod)')
  })

  it('names people by the audit label in list and show, and a grant not revoked as not revoked (UXT-4 N6, N12)', async () => {
    const who = ulid('idn', 4)
    const labeled = grant({
      state: 'used_up',
      activatedBy: { identityId: who, label: 'human #1' },
      reviewState: 'due',
      revocation: null,
    })
    api.on(
      'GET',
      '/break-glass-grants',
      ok('listBreakGlassGrants', {
        items: [labeled],
        nextCursor: null,
        source: 'live',
        observedAt: T0,
      }),
    )
    const list = await api.cli(['break-glass', 'list'])
    expect(list.code, list.stderr).toBe(0)
    expect(list.stdout).toContain('human #1')
    expect(list.stdout).not.toContain(who)
    api.on(
      'GET',
      `/break-glass-grants/${GRANT}`,
      ok('getBreakGlassGrant', {
        grant: labeled,
        siblings: [],
        plans: [],
        uses: [],
        deliveries: [],
        acknowledgements: [],
        timeline: [
          {
            at: T0,
            kind: 'activated',
            actor: { identityId: who, label: 'human #1' },
            planId: null,
            operationId: null,
            detail: {},
          },
        ],
        observedAt: T0,
      }),
    )
    const show = await api.cli(['break-glass', 'show', GRANT])
    expect(show.code, show.stderr).toBe(0)
    expect(show.stdout).toMatch(/Activated by:\s+human #1 \(idn_/)
    expect(show.stdout).toMatch(/Revoked:\s+no/)
    expect(show.stdout).toMatch(/Reviewed by:\s+not yet/)
    expect(show.stdout).not.toMatch(/Revoked:\s+unknown/)
  })

  it('reads the availability and says what to run next', async () => {
    api.on(
      'GET',
      '/me/break-glass-availability',
      ok('getMyBreakGlassAvailability', {
        target: { targetId: TARGET, path: 'shop/app/production', tier: 'prod' },
        permitted: true,
        rules: [
          {
            id: 'migration.staging-evidence',
            overridable: true,
            applicable: true,
            riskTier: 'high',
          },
        ],
        riskTier: 'high',
        notification: { enabledChannels: 0, degradedAllowed: true },
        modes: {
          external: { possible: false, refusals: [{ code: 'BREAK_GLASS_NOTIFICATION_DEGRADED' }] },
          degraded: { possible: true, refusals: [] },
        },
        caps: { maxMinutes: 60, maxUses: 5, degradedMaxMinutes: 30, degradedMaxUses: 3 },
        usableGrant: null,
        replan: null,
        activateUrl: 'https://db.example.test/settings/break-glass?target=x',
        observedAt: T0,
      }),
    )
    const out = await api.cli(['break-glass', 'availability', '--plan', PLAN])
    expect(out.code, out.stderr).toBe(0)
    expect(api.requests.at(-1)?.query.get('plan')).toBe(PLAN)
    expect(out.stdout).toContain('can activate in degraded mode')
    expect(out.stdout).toContain('--acknowledge-degraded')
    expect((await api.cli(['break-glass', 'availability'])).code).toBe(EXIT.usage)
  })

  it('says before the activation which rule makes the grant wait, and that it can be left out', async () => {
    const rule = (id: string, riskTier: string) => ({
      id,
      overridable: true,
      applicable: true,
      riskTier,
    })
    api.on(
      'GET',
      '/me/break-glass-availability',
      ok('getMyBreakGlassAvailability', {
        target: { targetId: TARGET, path: 'shop/app/production', tier: 'prod' },
        permitted: true,
        rules: [
          rule('migration.staging-evidence', 'high'),
          rule('migration.destructive-backup', 'critical'),
        ],
        riskTier: 'critical',
        notification: { enabledChannels: 1, degradedAllowed: true },
        modes: {
          external: { possible: true, refusals: [] },
          degraded: { possible: true, refusals: [] },
        },
        caps: { maxMinutes: 30, maxUses: 1, degradedMaxMinutes: 30, degradedMaxUses: 3 },
        usableGrant: null,
        objectionWindow: { minutes: 10, riskTiers: ['critical'] },
        replan: null,
        activateUrl: 'https://db.example.test/settings/break-glass?target=x',
        observedAt: T0,
      }),
    )
    const out = await api.cli(['break-glass', 'availability', '--target', TARGET])
    expect(out.code, out.stderr).toBe(0)
    expect(out.stdout).toContain('10 min with a critical rule; leave it out if not needed')
    expect(out.stdout).toContain(
      '--rule migration.staging-evidence,migration.destructive-backup --reason',
    )
  })
})

describe('plans under a grant', () => {
  it('sends the grant with a rollback and a resume plan', async () => {
    const mid = '01J00000000000000000000006'
    const answer = (req: { body: unknown }) => {
      expect((req.body as { breakGlassGrantId?: string }).breakGlassGrantId).toBe(GRANT)
      return refusal(409, 'BREAK_GLASS_GRANT_ENDED', {
        details: { grantId: GRANT, state: 'expired' },
      })
    }
    api.on('POST', `/targets/${TARGET}/migrations/${mid}/rollback-plans`, answer)
    api.on('POST', `/targets/${TARGET}/migrations/${mid}/resume-plans`, answer)
    for (const verb of ['rollback', 'resume']) {
      const out = await api.cli([
        'migration',
        verb,
        mid,
        '--target',
        TARGET,
        '--break-glass',
        GRANT,
      ])
      expect(out.code, `${verb}: ${out.stderr}`).toBe(EXIT.blocked)
    }
    expect(exitFor('BREAK_GLASS_REVIEW_NOT_INDEPENDENT')).toBe(EXIT.blocked)
  })

  it('names policy.manage for a scope refusal of revoke --admin or --all that names no scope', () => {
    const refused = {
      ok: false as const,
      error: { code: 'INSUFFICIENT_SCOPE', status: 403, message: 'Refused.' },
    }
    const named = needsManage(refused as never)
    expect(named.ok).toBe(false)
    expect(!named.ok && (named.error.details as { requiredScope?: string }).requiredScope).toBe(
      'policy.manage',
    )
    const other = needsManage({
      ok: false,
      error: {
        code: 'INSUFFICIENT_SCOPE',
        status: 403,
        message: 'x',
        details: { requiredScope: 'audit.read' },
      },
    } as never)
    expect(!other.ok && (other.error.details as { requiredScope?: string }).requiredScope).toBe(
      'audit.read',
    )
  })
})
