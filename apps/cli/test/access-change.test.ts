import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EXIT } from '../src/cli/exit.ts'
import { FakeApi, ok, refusal, ulid } from './fake-api.ts'

/**
 * Changes to who may do what, to the rules and to the notification channels, against a fake server
 * whose answers are checked against the contract, on a terminal of 80 columns: what is sent, that
 * nothing is applied, that no secret can stand on the command line, and that the plan shows whole
 * what it changes.
 */
const T = '2026-10-26T12:10:00.000Z'
const DANA = ulid('idn', 1)
const TARGET = ulid('tgt', 2)
const PROJECT = ulid('prj', 3)
const PRODUCT = ulid('prd', 4)
const ENVIRONMENT = ulid('env', 5)
const BINDING = ulid('rlb', 6)
const CHANNEL = ulid('nch', 7)
const PLAN = ulid('pln', 8)
const HASH = `sha256:${'b'.repeat(64)}`
const ENDPOINT = 'https://hooks.example.test/services/T0/B0/token'
const SECRET = 'n'.repeat(40)

type PlanOperation =
  | 'planRoleBinding'
  | 'planRoleBindingRemoval'
  | 'planIdentityEnable'
  | 'planIdentityErasure'
  | 'planPolicySettings'
  | 'planNotificationChannel'
  | 'planNotificationChannelChange'

const plan = (operation: PlanOperation, kind: string, content?: object, analysis: object = {}) =>
  ok(operation, {
    id: PLAN,
    kind,
    kindVersion: 1,
    class: 'high',
    state: 'active',
    planHash: HASH,
    createdAt: T,
    expiresAt: T,
    actor: { identityId: DANA, kind: 'human', via: 'cli' },
    clientId: null,
    subject: { targetId: null, targetPath: null, clusterId: null, nodeId: null, tier: null },
    contentChecksum: `sha256:${'a'.repeat(64)}`,
    decision: 'allow',
    requirements: [],
    overriddenRules: [],
    approvals: { required: 0, given: 0 },
    ...(content === undefined ? {} : { change: { content, analysis } }),
  })

/** The full read of a channel plan, as the server answers it. */
const stored = (host: string, state: string): [number, unknown] => {
  const [, body] = plan('planNotificationChannel', 'notify.channel.create')
  const facts = [
    { name: 'endpointHost', label: 'Endpoint host', value: host, data: true },
    { name: 'state', label: 'State', value: state, data: true },
  ]
  return [
    200,
    {
      ...(body as object),
      confirmation: {
        proof: { required: true, withinSeconds: 300, sources: ['action'] },
        typed: 'none',
        approvals: 0,
        coolingSeconds: null,
        humanOnly: true,
        selfApproveInOneStep: false,
        why: ['kind_requires_proof'],
        ruleIds: [],
        subject: {
          kind: 'installation',
          label: 'installation',
          typedName: 'the installation',
          production: 'no',
        },
        approve: null,
        summary: { sentence: 'Add.', facts },
      },
    },
  ]
}

let api: FakeApi
beforeEach(async () => {
  api = new FakeApi()
  await api.open()
  api.on(
    'GET',
    `/identities/${DANA}`,
    ok('getIdentity', {
      id: DANA,
      label: 'human #1',
      kind: 'human',
      displayName: 'Dana\u202E Doe',
      email: null,
      state: 'active',
      createdAt: T,
      activatedAt: T,
      recoveryRequired: false,
      factors: { passkeys: 1, password: false, totp: false, recoveryCodesRemaining: 0 },
    }),
  )
})
afterEach(() => api.close())

const run = (argv: string[], options: object = {}) =>
  api.cli(argv, { tty: true, columns: 80, env: { NO_COLOR: '1' }, ...options })
const posts = () => api.requests.filter((q) => q.method !== 'GET')
/** The text with its line breaks and frame taken out: a wrapped value still counts as whole. */
const flat = (text: string) => text.replace(/\s+/g, ' ').replace(/: /g, ' ')

describe('access bind-role', () => {
  const before = { roleId: 'viewer', scopeKind: 'project', scopeId: PROJECT, expiresAt: null }
  const binding = (kind: string, scope: object) =>
    plan(
      'planRoleBinding',
      'access.role_binding.create',
      { identityId: DANA, roleId: 'operator', scope: { kind, ...scope }, expiresAt: T },
      {
        coversProduction: true,
        permissionsGranted: ['targets.read', 'migrations.apply:prod'],
        escalation: ['migrations.apply:prod'],
        before: [before],
        after: [before, { ...before, roleId: 'operator', expiresAt: T }],
      },
    )

  it('plans, says whom the id names, and shows roles before and after without cutting', async () => {
    api.on('POST', '/role-bindings', binding('project', { projectId: PROJECT }))
    const r = await run([
      ...['access', 'bind-role', DANA, '--role', 'operator', '--project', PROJECT],
      ...['--ends-in', '30d'],
    ])
    expect(r.code, r.stderr).toBe(0)
    expect(posts().map((q) => q.body)).toEqual([
      {
        identityId: DANA,
        roleId: 'operator',
        scope: { kind: 'project', projectId: PROJECT },
        validForMinutes: 43_200,
      },
    ])
    expect(r.stderr).toContain('U+202E')
    expect(r.stderr).not.toContain('\u202E')
    const text = flat(r.stdout)
    expect(text).toContain(`operator on project ${PROJECT} until ${T}`)
    expect(text).toContain('Covers production yes, now or later')
    expect(text).toContain('More than you hold migrations.apply:prod')
    expect(text).toContain(`viewer on project ${PROJECT}`)
    expect(r.stdout.slice(r.stdout.indexOf('Who:'))).not.toContain('…')
  })

  it('takes exactly one place', async () => {
    for (const where of [[], ['--everywhere', '--target', TARGET]]) {
      const r = await run(['access', 'bind-role', DANA, '--role', 'viewer', ...where])
      expect(r.code).toBe(EXIT.usage)
    }
    expect(posts()).toEqual([])
    api.on('POST', '/role-bindings', binding('environment', {}))
    const r = await run([
      ...['access', 'bind-role', DANA, '--role', 'viewer', '--environment', ENVIRONMENT],
    ])
    expect(r.code, r.stderr).toBe(0)
    expect(posts()[0]?.body).toMatchObject({
      scope: { kind: 'environment', environmentId: ENVIRONMENT },
    })
    const all = await run(['access', 'bind-role', DANA, '--role', 'viewer', '--everywhere'])
    expect(all.code, all.stderr).toBe(0)
    expect(posts()[1]?.body).toMatchObject({ scope: { kind: 'global' } })
    const one = await run(['access', 'bind-role', DANA, '--role', 'viewer', '--product', PRODUCT])
    expect(one.code, one.stderr).toBe(0)
    expect(posts()[2]?.body).toMatchObject({ scope: { kind: 'product', productId: PRODUCT } })
  })

  it('refuses a time it cannot read before anything is planned', async () => {
    const r = await run([
      ...['access', 'bind-role', DANA, '--role', 'viewer', '--everywhere', '--ends-in', '2w'],
    ])
    expect(r.code).toBe(EXIT.usage)
    expect(r.stderr).toContain('30m, 4h or 30d')
    expect(posts()).toEqual([])
  })

  it('says so when the server could not tell what a role reaches', async () => {
    api.on(
      'POST',
      '/role-bindings',
      plan(
        'planRoleBinding',
        'access.role_binding.create',
        { identityId: DANA, roleId: 'viewer', scope: { kind: 'global' } },
        { coversProduction: 'unknown', escalation: 'unknown', before: [], after: [] },
      ),
    )
    const text = flat(
      (await run(['access', 'bind-role', DANA, '--role', 'viewer', '--everywhere'])).stdout,
    )
    expect(text).toContain('the server could not tell; take it as yes')
    expect(text).toContain('Allows not named by the server')
    expect(text).toContain('Roles now none')
  })
})

it('no command here offers --apply or --file: the plan is read first', async () => {
  for (const command of [
    ['access', 'bind-role', DANA, '--role', 'viewer', '--everywhere'],
    ['access', 'remove-role', BINDING],
    ['access', 'enable-identity', DANA],
    ['access', 'erase-identity', DANA],
    ['policy', 'change', 'data.read', '--set', 'mode=disabled'],
    ['notification', 'change-channel', CHANNEL, '--state', 'disabled'],
  ]) {
    for (const extra of [['--apply'], ['--file', 'x.json']])
      expect((await run([...command, ...extra])).code, command.join(' ')).toBe(EXIT.usage)
  }
  expect(api.requests).toEqual([])
})

it('fetches a client by its address, and says that a person reviews it', async () => {
  const client = {
    id: ulid('cli', 9),
    clientId: 'https://tool.example.test/client.json',
    kind: 'mcp',
    name: 'Tool',
    registration: 'cimd',
    state: 'pending',
    firstParty: false,
    redirectUris: ['https://tool.example.test/callback'],
    grantTypes: ['authorization_code'],
    tokenEndpointAuthMethod: 'none',
    applicationType: 'web',
    metadataFingerprint: `sha256:${'c'.repeat(64)}`,
    approvedFingerprint: null,
    approvedAt: null,
    approvedBy: null,
    serviceAccountId: null,
    keys: [],
    clientUri: null,
    softwareId: null,
    softwareVersion: null,
    requesterHash: null,
    createdAt: T,
    stateChangedAt: T,
    pendingExpiresAt: null,
    metadataFetchedAt: T,
    metadataExpiresAt: null,
  }
  api.on('POST', '/oauth-clients/cimd', ok('registerCimdClient', client))
  api.on(
    'POST',
    `/oauth-clients/${client.id}/refresh-metadata`,
    ok('refreshOAuthClientMetadata', client),
  )
  for (const argv of [
    ['add-oauth-client', client.clientId],
    ['refresh-oauth-client', client.id],
  ]) {
    const r = await run(['access', ...argv])
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toContain('It waits for review.')
    expect(r.stdout).toContain('https://tool.example.test/callback')
  }
  expect(posts()[0]?.body).toEqual({ clientId: client.clientId })
  expect((await run(['access', 'add-oauth-client', 'http://tool.example.test/x'])).code).toBe(
    EXIT.usage,
  )
})

it('access remove-role names the role that goes and the last owner', async () => {
  const gone = { bindingId: BINDING, roleId: 'owner', scopeKind: 'global', scopeId: null }
  api.on(
    'DELETE',
    `/role-bindings/${BINDING}`,
    plan(
      'planRoleBindingRemoval',
      'access.role_binding.delete',
      { bindingId: BINDING, identityId: DANA },
      { before: [gone], after: [], coversProduction: true, ownerImpact: 'removes_owner' },
    ),
  )
  const r = await run(['access', 'remove-role', BINDING])
  expect(r.code, r.stderr).toBe(0)
  const text = flat(r.stdout)
  expect(text).toContain('Loses the role owner on everything')
  expect(text).toContain('this removes an owner')
  expect(text).toContain('Roles after none')
})

it('access enable-identity names the roles that count again', async () => {
  api.on(
    'POST',
    `/identities/${DANA}/enable-plans`,
    plan(
      'planIdentityEnable',
      'access.identity.enable',
      { identityId: DANA },
      { identityState: 'disabled' },
    ),
  )
  api.on(
    'GET',
    '/role-bindings',
    ok('listRoleBindings', {
      items: [
        {
          id: BINDING,
          identityId: DANA,
          roleId: 'owner',
          scope: { kind: 'global' },
          state: 'active',
          createdAt: T,
          createdByOperationId: null,
          revokedAt: null,
          expiresAt: null,
        },
      ],
      nextCursor: null,
    }),
  )
  const r = await run(['access', 'enable-identity', DANA])
  expect(r.code, r.stderr).toBe(0)
  expect(r.stderr).toContain('Roles that count again: owner.')
  expect(flat(r.stdout)).toContain('the roles it still holds count again')
})

it('refuses a typed endpoint that is no address, without repeating it', async () => {
  const same = await run(['notification', 'add-channel', 'On call'], { secret: SECRET })
  // The fake terminal types the same text everywhere, so the endpoint is no address here.
  expect(same.code).not.toBe(0)
  expect(same.stdout + same.stderr).not.toContain(SECRET)
  expect(posts()).toEqual([])
})

it('access erase-identity names whom it erases and what goes for good', async () => {
  api.on(
    'POST',
    `/identities/${DANA}/erasure-plans`,
    plan(
      'planIdentityErasure',
      'access.identity.erase',
      { identityId: DANA },
      { identityState: 'disabled' },
    ),
  )
  const r = await run(['access', 'erase-identity', DANA])
  expect(r.code, r.stderr).toBe(0)
  expect(r.stderr).toContain('Doe')
  const text = flat(r.stdout)
  expect(text).toContain('State now disabled')
  expect(text).toMatch(/Removed for good name, e-mail address.* role bindings/)
  expect(text).toMatch(/every active grant and API key/)
})

describe('policy change', () => {
  const setting = (before: object, after: object) =>
    plan(
      'planPolicySettings',
      'access.policy_settings.update',
      { ruleId: 'data.read', scopeKind: 'target', scopeId: TARGET, params: after },
      { before, after },
    )

  it('sends only the named parameters and shows each value now and after', async () => {
    api.on(
      'POST',
      '/policy-settings/plans',
      setting(
        { mode: 'by_tier', sensitiveColumns: [] },
        { mode: 'by_tier', sensitiveColumns: ['public.customers.email', 'public.cust\u202E.x'] },
      ),
    )
    const r = await run([
      ...['policy', 'change', 'data.read', '--target', TARGET],
      ...['--set', 'sensitiveColumns=["public.customers.email"]', '--set', 'mode=by_tier'],
    ])
    expect(r.code, r.stderr).toBe(0)
    expect(posts()[0]?.body).toEqual({
      ruleId: 'data.read',
      scopeKind: 'target',
      scopeId: TARGET,
      params: { sensitiveColumns: ['public.customers.email'], mode: 'by_tier' },
    })
    const text = flat(r.stdout)
    expect(text).toContain('sensitiveColumns now []')
    expect(text).toContain('sensitiveColumns after ["public.customers.email"')
    expect(text).toContain('mode stays "by_tier"')
    expect(r.stdout).not.toContain('\u202E')
  })

  it('refuses a value that is no JSON and a parameter named twice', async () => {
    for (const set of [
      ['--set', 'sensitiveColumns=[public.customers.email]'],
      ['--set', 'mode=disabled', '--set', 'mode=by_tier'],
    ])
      expect((await run(['policy', 'change', 'data.read', ...set])).code).toBe(EXIT.usage)
    expect(posts()).toEqual([])
  })
})

describe('notification channels', () => {
  const added = () => {
    api.on('GET', `/plans/${PLAN}`, stored('hooks.example.test', 'enabled'))
    api.on(
      'POST',
      '/notification-channels',
      plan('planNotificationChannel', 'notify.channel.create'),
    )
  }

  it('reads endpoint and secret from stdin and never shows them', async () => {
    added()
    const r = await run(['notification', 'add-channel', 'On call', '--stdin'], {
      stdin: `${ENDPOINT}\n${SECRET}\n`,
    })
    expect(r.code, r.stderr).toBe(0)
    expect(posts()[0]?.body).toEqual({
      kind: 'webhook',
      name: 'On call',
      webhookEndpoint: ENDPOINT,
      secret: SECRET,
    })
    expect(flat(r.stdout)).toContain('Endpoint host hooks.example.test')
    for (const hidden of ['/services/', SECRET]) expect(r.stdout + r.stderr).not.toContain(hidden)
  })

  it('still shows the plan it made when reading it again fails', async () => {
    added()
    api.on('GET', `/plans/${PLAN}`, refusal(404, 'PLAN_NOT_FOUND'))
    const r = await run(['notification', 'add-channel', 'On call', '--stdin'], {
      stdin: `${ENDPOINT}\n${SECRET}\n`,
    })
    expect(r.code, r.stderr).toBe(0)
    expect(r.stderr).toContain(`Plan ${PLAN} was made`)
    expect(r.stdout).toContain('What this plan changes was not sent.')
    expect(r.stdout).toContain(`plan show ${PLAN}`)
  })

  it('takes neither from the command line, and asks for nothing without a terminal', async () => {
    added()
    for (const argv of [
      ['--secret', SECRET],
      ['--endpoint', ENDPOINT],
    ])
      expect((await run(['notification', 'add-channel', 'On call', ...argv])).code).toBe(EXIT.usage)
    const piped = await run(['notification', 'add-channel', 'On call'], { tty: false })
    expect(piped.code).toBe(EXIT.usage)
    expect(piped.stderr).toContain('--stdin')
    expect(posts()).toEqual([])
  })

  it('refuses a short secret here, without repeating what was typed', async () => {
    const r = await run(['notification', 'add-channel', 'On call', '--stdin'], {
      stdin: `${ENDPOINT}\nshort-secret\n`,
    })
    expect(r.code).not.toBe(0)
    expect(r.stdout + r.stderr).not.toContain('short-secret')
    expect(r.stdout + r.stderr).not.toContain('/services/')
    expect(posts()).toEqual([])
  })

  it('changes the state alone, and names the channel first', async () => {
    api.on(
      'GET',
      '/notification-channels',
      ok('listNotificationChannels', {
        items: [
          {
            channelId: CHANNEL,
            kind: 'webhook',
            name: 'On call',
            endpointHost: 'hooks.example.test',
            state: 'enabled',
            revision: 1,
            changedByOperationId: ulid('op', 9),
            changedAt: T,
            lastDelivery: null,
          },
        ],
        enabledExternal: 1,
        source: 'live',
        observedAt: T,
      }),
    )
    api.on(
      'POST',
      `/notification-channels/${CHANNEL}/change-plans`,
      plan('planNotificationChannelChange', 'notify.channel.change'),
    )
    api.on('GET', `/plans/${PLAN}`, stored('hooks.example.test', 'disabled'))
    const r = await run(['notification', 'change-channel', CHANNEL, '--state', 'disabled'])
    expect(r.code, r.stderr).toBe(0)
    expect(flat(r.stdout)).toContain('State disabled')
    expect(posts()[0]?.body).toEqual({ state: 'disabled' })
    expect(r.stderr).toContain(`${CHANNEL} is On call (enabled).`)
    const moved = await run(
      ['notification', 'change-channel', CHANNEL, '--new-endpoint', '--stdin'],
      { stdin: `${ENDPOINT}\n${SECRET}\n` },
    )
    expect(moved.code, moved.stderr).toBe(0)
    expect(posts()[1]?.body).toEqual({ webhookEndpoint: ENDPOINT, secret: SECRET })
    expect((await run(['notification', 'change-channel', CHANNEL])).code).toBe(EXIT.usage)
  })
})
