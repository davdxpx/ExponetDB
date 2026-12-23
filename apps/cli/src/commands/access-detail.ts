import type { AccessReview, Identity, OAuthClient, ServiceAccount } from '@exponetdb/sdk'
import { arg, fieldListCommand, flag, listCommand, showCommand } from '../cli/reads.ts'
import type { CommandSpec, FlagSpec } from '../cli/types.ts'
import { dash, toneOf, until, wholeFacts } from '../output/format.ts'
import type { Block, Tone } from '../output/model.ts'
import { revealCell } from '../output/text.ts'
import { apiKeyBlocks, grantBlocks } from './authority.ts'

/**
 * Who may do what, as the Web App's Access pages show it: one person or service account, the access
 * review, grants, API keys and one OAuth client. Names come from people and from clients, so what
 * cannot be seen in them is shown.
 */
const ACCESS = ['access.read']
/** The most keys and the most grants the server puts into one service account. */
const PARTS_MAX = 100

const line = (tone: Tone, ...lines: string[]): Block => ({ kind: 'text', tone, lines })
const name = (value: string | null | undefined): string =>
  value === null || value === undefined ? '-' : revealCell(value)

const IDENTITY_FLAG: FlagSpec = {
  name: 'identity',
  type: 'string',
  placeholder: 'idn_…',
  description: 'Only this person or service account.',
}
const STATE_FLAG: FlagSpec = {
  name: 'state',
  type: 'enum',
  values: ['active', 'revoked', 'expired'],
  description: 'Only this state.',
}

function identity(i: Identity): Block[] {
  const human = i.kind === 'human'
  return [
    { kind: 'status', word: i.state, tone: toneOf(i.state), text: i.id },
    wholeFacts([
      ['Name', name(i.displayName)],
      [
        'Name in the profile',
        typeof i.profileDisplayName === 'string' ? name(i.profileDisplayName) : null,
      ],
      ['Kind', human ? 'person' : 'service account'],
      ['Name in the audit log', i.label],
      ['E-mail', i.email === null ? null : revealCell(i.email)],
      ['Created', i.createdAt],
      ['Activated', dash(i.activatedAt)],
      ...(human
        ? ([
            ['Passkeys', String(i.factors.passkeys)],
            ['Password', i.factors.password ? 'set' : 'none'],
            ['Authenticator app', i.factors.totp ? 'set up' : 'none'],
            ['Recovery codes left', String(i.factors.recoveryCodesRemaining)],
          ] as const)
        : []),
    ]),
    ...(i.recoveryRequired
      ? [line('warn', 'Recovery required: this person must set up their sign-in again.')]
      : []),
  ]
}

const FLAGS: Readonly<Record<string, string>> = {
  no_end: 'no end',
  global_scope: 'everything',
  owner_role: 'owner',
  service_account: 'service account',
}

function reviewed(r: AccessReview['items'][number], now: number): Block[] {
  const { binding: b, productionTargets: covers } = r
  const ends = b.expiresAt ?? null
  return [
    {
      kind: 'status',
      word: b.roleId,
      tone: r.flags.length > 0 ? 'warn' : 'info',
      text: `${name(r.identity.displayName ?? r.identity.label)}${r.flags.length === 0 ? '' : ` (${r.flags.map((f) => FLAGS[f] ?? f).join(', ')})`}`,
    },
    wholeFacts([
      ['Who', `${r.identity.id} (${r.identity.state})`],
      ['Where', r.scopeName === null ? 'everything' : revealCell(r.scopeName)],
      [
        'Production targets',
        covers.count === 0
          ? 'none now'
          : `${covers.count}: ${covers.paths.join(', ')}${covers.count > covers.paths.length ? `, and ${covers.count - covers.paths.length} more` : ''}`,
      ],
      [
        'Granted by',
        r.grantedBy.label === null
          ? 'first-owner setup'
          : name(r.grantedBy.displayName ?? r.grantedBy.label),
      ],
      ['Since', b.createdAt],
      ['Until', ends === null ? 'no end' : `${ends} (${until(ends, now, 'passed')})`],
      ['Last used', 'not recorded'],
      ['Binding', b.id],
    ]),
  ]
}

function serviceAccount(s: ServiceAccount, now: number): Block[] {
  const part = (title: string, items: readonly Block[][], none: string): Block[] => [
    line('info', items.length === 0 ? `${title}: ${none}` : `${title}:`),
    ...items.flat(),
    ...(items.length >= PARTS_MAX
      ? [line('warn', `Only the newest ${PARTS_MAX} are shown; there may be more.`)]
      : []),
  ]
  return [
    { kind: 'status', word: s.state, tone: toneOf(s.state), text: s.id },
    wholeFacts([
      ['Name', name(s.displayName)],
      ['Name in the audit log', s.label],
      ['Responsible person', s.responsibleIdentityId],
      ['Created', `${s.createdAt} by ${s.createdBy}`],
      ['Client', s.client === null ? 'none yet' : `${s.client.id} (${s.client.state})`],
      ...publicKeys(s.client),
    ]),
    ...part(
      'Machine grants',
      s.grants.map((g) => grantBlocks(g, now)),
      'none yet',
    ),
    ...part(
      'API keys',
      s.apiKeys.map((k) => apiKeyBlocks(k, now)),
      'none yet',
    ),
  ]
}

function publicKeys(c: OAuthClient | null): (readonly [string, string])[] {
  return (c?.keys ?? []).map((k) => [
    'Public key',
    `${revealCell(k.kid)} (${k.alg ?? k.kty}), ${k.thumbprint}`,
  ])
}

/** Whether the metadata a person approved is what the client has now. */
function approval(c: OAuthClient): string {
  if (c.firstParty) return 'not needed: part of ExponetDB'
  if (c.approvedAt === null) return 'not approved'
  const by = c.approvedBy === null ? 'automatically, under open registration' : `by ${c.approvedBy}`
  const same = c.approvedFingerprint === c.metadataFingerprint
  return `${c.approvedAt} ${by}${same ? '' : `, for other metadata: ${dash(c.approvedFingerprint)}`}`
}

export function oauthClient(c: OAuthClient): Block[] {
  return [
    { kind: 'status', word: c.state, tone: toneOf(c.state), text: c.id },
    wholeFacts([
      ['Name', revealCell(c.name)],
      [
        'Name chosen by',
        c.firstParty ? 'ExponetDB' : 'whoever registered it; anybody can use any name',
      ],
      ['Client ID', revealCell(c.clientId)],
      ['Kind', `${c.registration.replaceAll('_', ' ')}, ${c.kind}`],
      [
        'Signs in with',
        c.tokenEndpointAuthMethod === 'none' ? 'no secret (public client)' : 'a private key (JWT)',
      ],
      ...(c.redirectUris.length === 0
        ? [['Redirect URI', 'none'] as const]
        : c.redirectUris.map((uri) => ['Redirect URI', revealCell(uri)] as const)),
      ['Web page', c.clientUri === null ? null : revealCell(c.clientUri)],
      [
        'Software',
        c.softwareId === null
          ? null
          : `${revealCell(c.softwareId)} ${c.softwareVersion === null ? '' : revealCell(c.softwareVersion)}`.trimEnd(),
      ],
      ['Service account', c.serviceAccountId],
      ...publicKeys(c),
      ['Metadata', c.metadataFingerprint],
      ['Metadata read', c.metadataFetchedAt],
      ['Approved', approval(c)],
      ['Ends unless approved', c.pendingExpiresAt],
      ['Registered', c.createdAt],
      ['State since', c.stateChangedAt],
      [
        'Active grants',
        c.activeGrantCount === undefined
          ? 'not reported by this server'
          : String(c.activeGrantCount),
      ],
      [
        'Last used',
        c.lastUsedAt === undefined
          ? 'not reported by this server'
          : (c.lastUsedAt ?? 'no use recorded; that does not prove it was never used'),
      ],
    ]),
  ]
}

export const accessDetailCommands: readonly CommandSpec[] = [
  showCommand({
    path: ['access', 'identity'],
    summary: 'One person or service account: state, sign-in factors, dates.',
    group: 'access',
    args: [{ name: 'identity', description: 'The identity id (idn_…).', required: true }],
    action: 'identity.get',
    scopes: ACCESS,
    output: 'Identity',
    title: 'identity',
    operation: 'getIdentity',
    params: (i) => ({ identityId: arg(i, 'identity') }),
    view: identity,
    next: (i) => [
      `exponetdb access bindings --identity ${i.id}`,
      i.kind === 'service'
        ? `exponetdb access service-account ${i.id}`
        : `exponetdb access grants --identity ${i.id}`,
    ],
  }),
  fieldListCommand({
    path: ['access', 'review'],
    summary:
      'Access review: every live role binding that reaches production, those without an end first.',
    group: 'access',
    flags: [
      {
        name: 'reach',
        type: 'enum',
        values: ['production', 'all'],
        description: 'production (the default), or all for every live binding.',
      },
    ],
    action: 'access_review.list',
    scopes: ACCESS,
    output: 'AccessReview',
    title: 'access review',
    operation: 'listAccessReview',
    field: 'items',
    noun: 'binding',
    pageMax: 500,
    query: (i) => (flag(i, 'reach') === undefined ? {} : { reach: flag(i, 'reach') }),
    facts: (first) => [line('muted', `Read at ${first.observedAt}.`)],
    detail: reviewed,
    empty: 'No live role binding matches.',
  }),
  listCommand({
    path: ['access', 'grants'],
    summary: 'What programs may do for a person or a service account, newest first.',
    group: 'access',
    flags: [IDENTITY_FLAG, STATE_FLAG],
    action: 'oauth.grant.list',
    scopes: ACCESS,
    output: 'GrantList',
    title: 'grants',
    operation: 'listGrants',
    noun: 'grant',
    query: (i) => ({
      ...(flag(i, 'identity') === undefined ? {} : { identity: flag(i, 'identity') }),
      ...(flag(i, 'state') === undefined ? {} : { state: flag(i, 'state') }),
    }),
    detail: grantBlocks,
    empty: 'No grants match.',
  }),
  listCommand({
    path: ['access', 'service-accounts'],
    summary: 'Service accounts (identities for programs), newest first.',
    group: 'access',
    action: 'service_account.list',
    scopes: ACCESS,
    output: 'ServiceAccountList',
    title: 'service accounts',
    operation: 'listServiceAccounts',
    noun: 'service account',
    columns: [
      { title: 'SERVICE ACCOUNT' },
      { title: 'STATE' },
      { title: 'ACTIVE KEYS' },
      { title: 'ACTIVE GRANTS' },
      { title: 'NAME', flexible: true },
    ],
    row: (s) => [
      s.id,
      s.state,
      activeOf(s.apiKeys),
      activeOf(s.grants),
      name(s.displayName ?? s.label),
    ],
    empty: 'No service accounts yet.',
  }),
  showCommand({
    path: ['access', 'service-account'],
    summary: 'One service account with its client, machine grants and API keys.',
    group: 'access',
    args: [{ name: 'account', description: 'The service account id (idn_…).', required: true }],
    action: 'service_account.get',
    scopes: ACCESS,
    output: 'ServiceAccount',
    title: 'service account',
    operation: 'getServiceAccount',
    params: (i) => ({ identityId: arg(i, 'account') }),
    view: serviceAccount,
    next: (s) => [`exponetdb access bindings --identity ${s.id}`],
  }),
  listCommand({
    path: ['access', 'api-keys'],
    summary: 'API keys of service accounts, newest first (never the key itself).',
    group: 'access',
    flags: [
      {
        name: 'service-account',
        type: 'string',
        placeholder: 'idn_…',
        description: 'Only keys of this service account.',
      },
      STATE_FLAG,
    ],
    action: 'api_key.list',
    scopes: ACCESS,
    output: 'ApiKeyList',
    title: 'API keys',
    operation: 'listApiKeys',
    noun: 'API key',
    query: (i) =>
      flag(i, 'service-account') === undefined
        ? {}
        : { serviceAccount: flag(i, 'service-account') },
    keep: (k, i) => flag(i, 'state') === undefined || k.state === flag(i, 'state'),
    detail: apiKeyBlocks,
    empty: 'No API keys match.',
  }),
  showCommand({
    path: ['access', 'oauth-client'],
    summary: 'One OAuth client: where it may send people, its metadata and its approval.',
    group: 'access',
    args: [{ name: 'client', description: 'The client id (cli_…).', required: true }],
    action: 'oauth.client.get',
    scopes: ACCESS,
    output: 'OAuthClient',
    title: 'oauth client',
    operation: 'getOAuthClient',
    params: (i) => ({ oauthClientId: arg(i, 'client') }),
    view: oauthClient,
  }),
]

/** How many are active; "at least" when the server may hold more than it sent. */
function activeOf(parts: readonly { readonly state: string }[]): string {
  const active = parts.filter((p) => p.state === 'active').length
  return parts.length >= PARTS_MAX ? `at least ${active}` : String(active)
}
