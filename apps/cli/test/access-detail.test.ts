import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EXIT } from '../src/cli/exit.ts'
import { FakeApi, ok, refusal, ulid } from './fake-api.ts'

/**
 * Who may do what, the rules, the notifications and the authorization windows, against a fake
 * server whose answers are checked against the contract, on a terminal of 80 columns: nothing a
 * person decides by is cut, and what the server did not send in full or did not record says so.
 */
const NOW = Date.parse('2026-10-26T12:00:00.000Z')
const at = (days: number) => new Date(NOW + days * 86_400_000).toISOString()
const DANA = ulid('idn', 1)
const BOT = ulid('idn', 2)
const CLIENT = ulid('cli', 3)
const GRANT = ulid('grt', 4)
const KEY = ulid('key', 5)
const TARGETS = Array.from({ length: 6 }, (_, n) => ulid('tgt', n + 10))
const HASH = `sha256:${'a'.repeat(64)}`
const OTHER = `sha256:${'b'.repeat(64)}`
const HIDDEN = 'Deploy\u202Ebot'
const SCOPES = [
  'targets.read',
  'schema.read',
  'diagnostics.read',
  'migrations.read',
  'migrations.plan',
  'migrations.apply:nonprod',
  'migrations.apply:prod',
]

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

const summary = {
  id: CLIENT,
  clientId: 'exponetdb-cli',
  kind: 'ci',
  name: HIDDEN,
  registration: 'pre_registered',
  state: 'active',
  firstParty: false,
}
const grant = {
  id: GRANT,
  kind: 'machine',
  identityId: BOT,
  client: summary,
  resource: 'api',
  resourceUri: 'https://db.example.test/api',
  scopes: SCOPES,
  restrictions: { tiers: ['prod', 'nonprod'], targets: { kind: 'list', targetIds: TARGETS } },
  createdAt: at(-40),
  consentAt: null,
  expiresAt: at(20),
  state: 'active',
  revokedAt: null,
  revokeReason: null,
  lastTokenAt: null,
  lastUsedAt: null,
  lastUseClass: null,
}
const key = {
  id: KEY,
  serviceAccountId: BOT,
  label: 'nightly',
  scopes: SCOPES,
  restrictions: { tiers: ['nonprod'], targets: { kind: 'all' } },
  createdAt: at(-40),
  createdBy: DANA,
  expiresAt: at(3),
  lastUsedAt: null,
  revokedAt: null,
  state: 'active',
  lastUse: { precisionSeconds: 300, clientRecorded: false },
}
const client = {
  ...summary,
  redirectUris: [],
  grantTypes: ['client_credentials'],
  tokenEndpointAuthMethod: 'private_key_jwt',
  applicationType: null,
  metadataFingerprint: HASH,
  approvedFingerprint: HASH,
  approvedAt: at(-40),
  approvedBy: DANA,
  serviceAccountId: BOT,
  keys: [{ kid: 'key-1', kty: 'EC', alg: 'ES256', thumbprint: 'c'.repeat(43) }],
  clientUri: null,
  softwareId: null,
  softwareVersion: null,
  requesterHash: null,
  createdAt: at(-40),
  stateChangedAt: at(-40),
  pendingExpiresAt: null,
  metadataFetchedAt: null,
  metadataExpiresAt: null,
}
const account = {
  id: BOT,
  label: 'service #2',
  displayName: HIDDEN,
  state: 'active',
  responsibleIdentityId: DANA,
  createdBy: DANA,
  createdAt: at(-40),
  client,
  apiKeys: [key],
  grants: [grant],
}
const page = (items: readonly unknown[]) => ({ items, nextCursor: null })

describe('one identity', () => {
  const person = {
    id: DANA,
    kind: 'human',
    state: 'active',
    label: 'human #1',
    displayName: 'Dana',
    email: 'dana@example.test',
    createdAt: at(-90),
    activatedAt: at(-89),
    recoveryRequired: false,
    factors: { passkeys: 2, password: true, totp: false, recoveryCodesRemaining: 7 },
  }

  it('shows how a person signs in and what to read next', async () => {
    api.on('GET', `/identities/${DANA}`, () => ok('getIdentity', person))
    const text = await show('access', 'identity', DANA)
    expect(text).toMatch(/Passkeys:\s+2/)
    expect(text).toMatch(/Authenticator app:\s+none/)
    expect(text).toMatch(/Recovery codes left:\s+7/)
    expect(text).not.toContain('Recovery required')
    expect(text).toContain(`access grants --identity ${DANA}`)
  })

  it('says that a person must set up their sign-in again, and asks no factors of a program', async () => {
    api.on('GET', `/identities/${DANA}`, () =>
      ok('getIdentity', { ...person, recoveryRequired: true }),
    )
    expect(await show('access', 'identity', DANA)).toContain('Recovery required')
    api.on('GET', `/identities/${BOT}`, () =>
      ok('getIdentity', { ...person, id: BOT, kind: 'service', email: null }),
    )
    const bot = await show('access', 'identity', BOT)
    expect(bot).not.toContain('Passkeys')
    expect(bot).toContain(`access service-account ${BOT}`)
  })
})

describe('access review', () => {
  const binding = {
    id: ulid('rlb', 6),
    identityId: DANA,
    roleId: 'owner',
    scope: { kind: 'global' },
    state: 'active',
    createdAt: at(-90),
    createdByOperationId: null,
    expiresAt: null,
    endReason: null,
    revokedAt: null,
  }
  const item = {
    binding,
    identity: { id: DANA, kind: 'human', label: 'human #1', displayName: HIDDEN, state: 'active' },
    scopeName: null,
    grantedBy: { identityId: null, label: null },
    productionTargets: {
      count: 60,
      paths: Array.from({ length: 50 }, (_, n) => `acme/application-${n}/production`),
    },
    lastUsedAt: null,
    lastUseRecorded: false,
    flags: ['no_end', 'global_scope', 'owner_role'],
  }

  it('shows every binding whole: who, where, until when, and that no use is recorded', async () => {
    api.on('GET', '/access-review', () =>
      ok('listAccessReview', { items: [item], nextCursor: null, observedAt: at(0) }),
    )
    const text = await show('access', 'review')
    expect(text).toContain('Deploy⟨U+202E⟩bot (no end, everything, owner)')
    expect(text).toMatch(/Where:\s+everything/)
    expect(text).toMatch(/Granted by:\s+first-owner setup/)
    expect(text).toMatch(/Until:\s+no end/)
    expect(text).toMatch(/Last used:\s+not recorded/)
    expect(text).toContain('acme/application-49/production, and 10 more')
    expect(text).toContain('1 binding')
  })

  it('asks for every live binding with --reach all and names the next page', async () => {
    const asked: string[] = []
    api.on('GET', '/access-review', (r) => {
      asked.push(String(r.query.get('reach')))
      return ok('listAccessReview', { items: [item], nextCursor: 'next', observedAt: at(0) })
    })
    const text = await show('access', 'review', '--reach', 'all', '--limit', '1')
    expect(asked).toEqual(['all'])
    expect(text).toContain('access review --reach=all --limit=1 --cursor next')
  })
})

describe('grants, service accounts and API keys', () => {
  it('cuts no scope and no database of a grant, and never reads "no use recorded" as unused', async () => {
    api.on('GET', '/grants', () => ok('listGrants', page([grant])))
    const text = await show('access', 'grants', '--state', 'active')
    expect(text).toContain(SCOPES.join(', '))
    expect(text).toContain(TARGETS.join(', '))
    expect(text).toContain('Deploy⟨U+202E⟩bot')
    // A name anybody can choose never stands alone.
    expect(text).toContain('Deploy⟨U+202E⟩bot (name not verified)')
    expect(text).toMatch(/Client ID:\s+exponetdb-cli /)
    expect(text).toMatch(/Tiers:\s+production, non-production/)
    expect(text).toContain('that does not prove it was never used')
  })

  it('warns of a key that expires soon or lies unused, and filters by state', async () => {
    const revoked = { ...key, id: ulid('key', 7), state: 'revoked', revokedAt: at(-1) }
    api.on('GET', '/api-keys', () => ok('listApiKeys', page([key, revoked])))
    const text = await show('access', 'api-keys', '--state', 'active')
    expect(text).toContain(`${KEY}, expires in under 14 days, not used for 30 days`)
    expect(text).not.toContain(revoked.id)
    expect(text).toContain('1 API key')
    // A key that no longer works is not worth a warning.
    const ended = await show('access', 'api-keys', '--state', 'revoked')
    expect(ended).not.toContain('expires in under')
  })

  it('lists service accounts and shows one with everything it may do', async () => {
    api.on('GET', '/service-accounts', () => ok('listServiceAccounts', page([account])))
    api.on('GET', `/service-accounts/${BOT}`, () => ok('getServiceAccount', account))
    expect(await show('access', 'service-accounts')).toContain(BOT)
    const text = await show('access', 'service-account', BOT)
    expect(text).toContain(`key-1 (ES256), ${'c'.repeat(43)}`)
    expect(text).toMatch(new RegExp(`Responsible person:\\s+${DANA}`))
    expect(text).toContain(GRANT)
    expect(text).toContain(KEY)
    expect(text).not.toContain('there may be more')
  })

  it('says "at least" and "there may be more" where the server stops at 100 parts', async () => {
    const many = Array.from({ length: 100 }, (_, n) => ({ ...key, id: ulid('key', n + 100) }))
    const full = { ...account, apiKeys: many }
    api.on('GET', '/service-accounts', () => ok('listServiceAccounts', page([full])))
    api.on('GET', `/service-accounts/${BOT}`, () => ok('getServiceAccount', full))
    expect(await show('access', 'service-accounts')).toContain('at least 100')
    expect(await show('access', 'service-account', BOT)).toContain(
      'Only the newest 100 are shown; there may be more.',
    )
  })

  it('a refused read is the refusal, never an empty list', async () => {
    api.on('GET', '/grants', () => refusal(403, 'PERMISSION_DENIED'))
    const out = await api.cli(['access', 'grants'])
    expect(out.code).not.toBe(EXIT.ok)
    expect(out.stdout).not.toMatch(/No grants/)
    expect(out.stderr).toContain('PERMISSION_DENIED')
  })
})

describe('one OAuth client', () => {
  const mcp = {
    ...client,
    kind: 'mcp',
    registration: 'dcr',
    tokenEndpointAuthMethod: 'none',
    grantTypes: ['authorization_code'],
    serviceAccountId: null,
    keys: [],
    redirectUris: [`https://client.example.test/${'x'.repeat(90)}/callback`],
  }

  it('shows every redirect address whole and that anybody can choose the name', async () => {
    api.on('GET', `/oauth-clients/${CLIENT}`, () => ok('getOAuthClient', mcp))
    const text = await show('access', 'oauth-client', CLIENT)
    expect(text).toContain(`${'x'.repeat(90)}/callback`)
    expect(text).toContain('anybody can use any name')
    expect(text).toContain(HASH)
    expect(text).not.toContain('for other metadata')
    expect(text).toMatch(/Active grants:\s+not reported by this server/)
  })

  it('says when the approval was for other metadata', async () => {
    api.on('GET', `/oauth-clients/${CLIENT}`, () =>
      ok('getOAuthClient', { ...mcp, state: 'pending', approvedFingerprint: OTHER }),
    )
    expect(await show('access', 'oauth-client', CLIENT)).toContain(`for other metadata: ${OTHER}`)
  })
})

describe('policies', () => {
  const setting = (revision: number, scopeKind: string, scopeId: string, params: object) => ({
    revision,
    scopeKind,
    scopeId,
    params,
    createdAt: at(-revision),
    operationId: null,
  })
  const columns = Array.from({ length: 12 }, (_, n) => `public.customers.secret_${n}`)
  const settings = {
    rules: [
      {
        id: 'data.read',
        version: 2,
        description: 'Who reads rows.',
        severity: 'deny',
        appliesTo: ['data.read'],
        defaults: { mode: 'by_tier', sensitiveColumns: [] },
        settings: [
          setting(1, 'installation', 'installation', { mode: 'enabled' }),
          setting(3, 'installation', 'installation', { sensitiveColumns: columns }),
          setting(2, 'target', TARGETS[0] ?? '', { mode: 'disabled' }),
        ],
      },
      {
        id: 'approval.production',
        version: 1,
        description: 'Asks for an approval.',
        severity: 'require',
        appliesTo: ['migration.apply'],
        defaults: {},
        settings: [],
      },
    ],
    approvals: {
      approvers: { humanOnly: true, permission: 'plans.approve', roles: ['owner', 'admin'] },
      changeBy: {
        callerIsOwner: true,
        loosen: 'owner',
        planKind: 'access.policy_settings.update',
        tighten: 'policy.manage',
      },
      requirements: [
        {
          ruleId: 'approval.production',
          description: 'Asks for an approval.',
          appliesTo: ['migration.apply'],
          approvals: 1,
          source: 'default',
          targetOverrides: 2,
        },
        {
          ruleId: 'migration.destructive-backup',
          description: 'Needs a backup.',
          appliesTo: ['migration.apply'],
          approvals: 0,
          source: 'default',
          targetOverrides: 0,
        },
      ],
      selfApproval: {
        allowed: false,
        criticalCoolingSeconds: 900,
        revision: null,
        ruleId: 'approval.self-approval',
        source: 'default',
      },
    },
  }

  it('lists what each rule does and who approves', async () => {
    api.on('GET', '/policy-settings', () => ok('getPolicySettings', settings))
    const text = await show('policy', 'list')
    expect(text).toMatch(/data\.read\s+refuses\s+changed, 1 narrower setting/)
    expect(text).toMatch(/approval\.production\s+requires\s+default/)
    expect(text).toContain('not allowed: another person must approve (default)')
    expect(text).toContain('approval.production: Asks for an approval. (default; 2 targets with')
    // It requires a backup, no approval.
    expect(text).not.toContain('migration.destructive-backup')
    expect(text).toContain('agents and service accounts never')
  })

  it('shows what is in effect: the defaults under the latest revision, each value whole', async () => {
    api.on('GET', '/policy-settings', () => ok('getPolicySettings', settings))
    const text = await show('policy', 'show', 'data.read')
    // The latest revision replaces the one before it: `enabled` is no longer in effect.
    expect(text).toMatch(/In effect for the installation \(revision 3 .*\n\s+mode: "by_tier"/)
    expect(text).not.toContain('"enabled"')
    expect(text).toContain(JSON.stringify(columns))
    expect(text).toContain(`Set for target ${TARGETS[0]} (revision 2`)
    expect(text).toContain('mode: "disabled"')
    expect(text).toContain('production: people only; on non-production: people and agents.')
    expect(text).toContain('production: nobody; on non-production: nobody.')
  })

  it('fails for a rule the server does not have', async () => {
    api.on('GET', '/policy-settings', () => ok('getPolicySettings', settings))
    const out = await api.cli(['policy', 'show', 'nope'])
    expect(out.code).toBe(EXIT.failure)
    expect(out.stderr).toContain('NOT_FOUND')
  })
})

describe('notifications', () => {
  const ID = ulid('ntf', 8)
  const note = {
    notificationId: ID,
    kind: 'breakglass.activated',
    createdAt: at(-1),
    acknowledgedAt: null as string | null,
    subject: {
      grantId: ulid('bgl', 9),
      activationId: null,
      targetId: TARGETS[0],
      targetPath: 'acme/shop/production',
      tier: 'prod',
      rules: [],
      riskTier: null,
      notificationMode: null,
      expiresAt: null,
      activatedBy: { identityId: DANA, label: 'human #1' },
    },
  }

  it('lists the open ones and acknowledges one', async () => {
    api.on('GET', '/me/notifications', () =>
      ok('listMyNotifications', {
        items: [note],
        nextCursor: null,
        unacknowledged: 3,
        observedAt: at(0),
        source: 'live',
      }),
    )
    api.on('POST', `/me/notifications/${ID}/acknowledge`, () =>
      ok('acknowledgeMyNotification', { ...note, acknowledgedAt: at(0) }),
    )
    const text = await show('notification', 'list')
    expect(text).toContain('3 not acknowledged')
    expect(text).toContain(
      'Break-glass was activated on acme/shop/production. Activated by: human #1.',
    )
    const done = await show('notification', 'acknowledge', ID)
    expect(done).toMatch(/acknowledged/)
    expect(done).not.toContain('not acknowledged')
  })

  it('says what it means when no channel outside ExponetDB is enabled', async () => {
    api.on('GET', '/notification-channels', () =>
      ok('listNotificationChannels', {
        items: [],
        enabledExternal: 0,
        observedAt: at(0),
        source: 'live',
      }),
    )
    expect(await show('notification', 'channels')).toContain('degraded mode')
  })

  it('names a channel that only the configuration of the server holds', async () => {
    api.on('GET', '/notification-channels', () =>
      ok('listNotificationChannels', {
        items: [],
        enabledExternal: 1,
        observedAt: at(0),
        source: 'live',
      }),
    )
    const text = await show('notification', 'channels')
    expect(text).toContain('1 enabled, 1 of them set in the configuration of the server')
    expect(text).not.toContain('degraded')
  })
})

describe('authorization windows', () => {
  const ID = ulid('awn', 9)
  const window = {
    id: ID,
    client: 'cli',
    actions: ['plan.apply'],
    createdAt: at(0),
    expiresAt: new Date(NOW + 600_000).toISOString(),
    digest: HASH,
    maxClass: 'standard',
    maxUses: 2,
    uses: 1,
    tiers: ['nonprod'],
    state: 'active',
    revokedAt: null as string | null,
    plans: [
      { planId: ulid('pln', 1), planHash: `sha256:${'d'.repeat(64)}`, usedAt: at(0) },
      { planId: ulid('pln', 2), planHash: `sha256:${'e'.repeat(64)}`, usedAt: null },
    ],
  }

  it('lists them with the plans still open and ends one', async () => {
    api.on('GET', '/authorization-windows', () =>
      ok('listAuthorizationWindows', { items: [window] }),
    )
    api.on('POST', `/authorization-windows/${ID}/revoke`, () =>
      ok('revokeAuthorizationWindow', { ...window, state: 'revoked', revokedAt: at(0) }),
    )
    const text = await show('plan', 'authorizations')
    expect(text).toContain(`${ID}, 1 of 2 plans applied`)
    expect(text).toMatch(new RegExp(`${ulid('pln', 2)}, not applied`))
    expect(text).toContain(`plan revoke-authorization ${ID}`)
    expect(await show('plan', 'revoke-authorization', ID)).toMatch(/revoked/)
  })
})
