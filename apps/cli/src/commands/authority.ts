import type { ApiKey, Grant } from '@exponetdb/sdk'
import { ago, dash, toneOf, until, wholeFacts } from '../output/format.ts'
import type { Block } from '../output/model.ts'
import { revealCell } from '../output/text.ts'

/**
 * What a program may do for somebody: a grant (a person's consent or a machine grant) and an API
 * key, each whole. A person decides by it what to end, so no scope and no database is ever cut.
 */
const DAY_MS = 86_400_000
/** As the Web App's overview of API keys warns. */
const EXPIRES_SOON_DAYS = 14
const UNUSED_DAYS = 30

type Restrictions = Grant['restrictions']

const TIERS = { prod: 'production', nonprod: 'non-production' } as const

function reach(r: Restrictions): (readonly [string, string])[] {
  return [
    ['Tiers', r.tiers.map((tier) => TIERS[tier]).join(', ')],
    [
      'Databases',
      r.targets.kind === 'all' ? 'all its roles reach' : `only ${r.targets.targetIds.join(', ')}`,
    ],
  ]
}

const ends = (iso: string, now: number): string => `${iso} (${until(iso, now, 'passed')})`

export function grantBlocks(g: Grant, now: number): Block[] {
  return [
    {
      kind: 'status',
      word: g.state,
      tone: toneOf(g.state === 'expired' ? 'warning' : g.state),
      text: g.id,
    },
    wholeFacts([
      [
        'Client',
        `${revealCell(g.client.name)}${g.client.firstParty ? '' : ' (name not verified)'}`,
      ],
      ['Client ID', `${revealCell(g.client.clientId)} (${g.client.id}, ${g.client.state})`],
      ['Acts for', g.identityId],
      ['Kind', g.kind === 'machine' ? 'machine grant' : 'consent of a person'],
      ['Interface', g.resource === 'mcp' ? 'MCP' : 'REST API'],
      ['Scopes', g.scopes.join(', ')],
      ...reach(g.restrictions),
      ['Given', g.consentAt ?? g.createdAt],
      ['Expires', ends(g.expiresAt, now)],
      [
        'Revoked',
        g.revokedAt === null
          ? null
          : `${g.revokedAt} (${dash(g.revokeReason).replaceAll('_', ' ')})`,
      ],
      [
        'Last used',
        g.lastUsedAt === undefined
          ? 'not reported by this server'
          : g.lastUsedAt === null
            ? 'no use recorded; that does not prove it was never used'
            : `${g.lastUsedAt}${g.lastUseClass === null || g.lastUseClass === undefined ? '' : ` (${g.lastUseClass})`}`,
      ],
    ]),
  ]
}

/** What the dates of an active key say: a reading of them, never a decision. */
function keyWarnings(k: ApiKey, now: number): string[] {
  if (k.state !== 'active') return []
  const left = Date.parse(k.expiresAt) - now
  const idle = now - Date.parse(k.lastUsedAt ?? k.createdAt)
  return [
    ...(left < EXPIRES_SOON_DAYS * DAY_MS ? [`expires in under ${EXPIRES_SOON_DAYS} days`] : []),
    ...(idle >= UNUSED_DAYS * DAY_MS ? [`not used for ${UNUSED_DAYS} days`] : []),
  ]
}

export function apiKeyBlocks(k: ApiKey, now: number): Block[] {
  const warnings = keyWarnings(k, now)
  return [
    {
      kind: 'status',
      word: k.state,
      tone: warnings.length > 0 ? 'warn' : toneOf(k.state === 'expired' ? 'warning' : k.state),
      text: [k.id, ...warnings].join(', '),
    },
    wholeFacts([
      ['Label', k.label === null ? null : revealCell(k.label)],
      ['Service account', k.serviceAccountId],
      ['Scopes', k.scopes.join(', ')],
      ...reach(k.restrictions),
      ['Created', `${k.createdAt} by ${k.createdBy}`],
      ['Expires', ends(k.expiresAt, now)],
      ['Revoked', k.revokedAt],
      ['Last used', k.lastUsedAt === null ? 'never' : ago(k.lastUsedAt, now)],
    ]),
  ]
}
