import type { PlanView } from '@exponetdb/sdk'
import { wholeFacts } from './format.ts'
import type { Block } from './model.ts'
import { reveal, revealCell } from './text.ts'

/**
 * The change of an access plan (`access.*`), as the server stored it: who gets or loses which role
 * where, what a rule says before and after. Nothing here is cut: a person applies or approves the
 * plan by it. A change the server did not send is said, never passed over.
 */
type Json = unknown
type Fact = readonly [string, string | null]

const rec = (v: Json): Record<string, Json> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, Json>) : {}
const items = (v: Json): Json[] => (Array.isArray(v) ? v : [])
/** A value the server names; one it does not send is never passed over. */
const word = (v: Json): string =>
  typeof v === 'string'
    ? revealCell(v)
    : v === undefined || v === null
      ? 'not named by the server'
      : JSON.stringify(v)

function where(kind: Json, id: Json): string {
  if (kind === 'global') return 'everything'
  return `${word(kind)} ${word(id)}`
}

const heldRole = (v: Json): string => {
  const b = rec(v)
  const ends = b['expiresAt']
  return `${word(b['roleId'])} on ${where(b['scopeKind'], b['scopeId'])}${typeof ends === 'string' ? ` until ${ends}` : ''}`
}

const roles = (label: string, all: Json): Fact[] => {
  const held = items(all).map(heldRole)
  return held.length === 0
    ? [[label, 'none']]
    : held.map((r, i): Fact => [i === 0 ? label : `${label} (${i + 1})`, r])
}

const production = (v: Json): string =>
  v === true
    ? 'yes, now or later'
    : v === false
      ? 'no'
      : 'the server could not tell; take it as yes'

function escalation(v: Json): string | null {
  if (v === 'unknown') return 'the server could not tell'
  const more = items(v).map(word)
  return more.length === 0 ? null : more.join(', ')
}

function roleGiven(content: Record<string, Json>, analysis: Record<string, Json>): Fact[] {
  const scope = rec(content['scope'])
  const id = scope['productId'] ?? scope['projectId'] ?? scope['environmentId'] ?? scope['targetId']
  const ends = content['expiresAt']
  return [
    ['Who', word(content['identityId'])],
    ['Gets the role', word(content['roleId'])],
    ['Applies to', where(scope['kind'], id)],
    [
      'Access ends',
      typeof ends === 'string' ? `${ends}, also if the plan waits` : 'no end (stays until removed)',
    ],
    ['Incident access', content['purpose'] === 'incident' ? 'yes' : null],
    ['Reason', content['reason'] === undefined ? null : word(content['reason'])],
    ['Covers production', production(analysis['coversProduction'])],
    ['Allows', items(analysis['permissionsGranted']).map(word).join(', ') || word(undefined)],
    ['More than you hold', escalation(analysis['escalation'])],
    ...roles('Roles now', analysis['before']),
    ...roles('Roles after', analysis['after']),
  ]
}

function roleRemoved(content: Record<string, Json>, analysis: Record<string, Json>): Fact[] {
  const gone = items(analysis['before']).find((b) => rec(b)['bindingId'] === content['bindingId'])
  return [
    ['Who', word(content['identityId'])],
    ['Loses the role', gone === undefined ? word(undefined) : heldRole(gone)],
    ['Binding', word(content['bindingId'])],
    ['Covers production', production(analysis['coversProduction'])],
    ['Owner', analysis['ownerImpact'] === 'removes_owner' ? 'this removes an owner' : null],
    ...roles('Roles after', analysis['after']),
  ]
}

const ERASURE: readonly Fact[] = [
  [
    'Removed for good',
    'name, e-mail address, profile picture, sign-in factors, sessions, invitation and recovery links, role bindings',
  ],
  [
    'Revoked with it',
    'every active grant and API key; the OAuth client of a service account is disabled',
  ],
  ['Stays', 'audit events, plans and operations, with the ID and the pseudonymous label'],
]

/** One line for each parameter that differs, then those that stay. */
function setting(content: Record<string, Json>, analysis: Record<string, Json>): Fact[] {
  const before = rec(analysis['before'])
  const after = rec(analysis['after'])
  const text = (v: Json) =>
    v === undefined ? 'not set' : reveal(JSON.stringify(v)).lines.join(' ')
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
  const changed = names.filter((n) => text(before[n]) !== text(after[n]))
  return [
    ['Rule', word(content['ruleId'])],
    [
      'Applies to',
      content['scopeKind'] === 'installation'
        ? 'the installation'
        : where(content['scopeKind'], content['scopeId']),
    ],
    ...changed.flatMap((n): Fact[] => [
      [`${revealCell(n)} now`, text(before[n])],
      [`${revealCell(n)} after`, text(after[n])],
    ]),
    ['Changes', changed.length === 0 ? 'nothing in effect' : null],
    ...names
      .filter((n) => !changed.includes(n))
      .map((n): Fact => [`${revealCell(n)} stays`, text(after[n])]),
  ]
}

function facts(p: PlanView, content: Record<string, Json>, analysis: Record<string, Json>) {
  switch (p.kind) {
    case 'access.role_binding.create':
      return roleGiven(content, analysis)
    case 'access.role_binding.delete':
      return roleRemoved(content, analysis)
    case 'access.identity.enable':
      return [
        ['Who', word(content['identityId'])],
        ['State now', word(analysis['identityState'])],
        [
          'After',
          'can sign in again with the factors it has; the roles it still holds count again',
        ],
      ] satisfies Fact[]
    case 'access.identity.erase':
      return [
        ['Who', word(content['identityId'])],
        ['State now', word(analysis['identityState'])],
        ...ERASURE,
      ] satisfies Fact[]
    case 'access.policy_settings.update':
      return setting(content, analysis)
    default:
      return undefined
  }
}

/**
 * A channel plan: the server names what it stored (name, host, state) with what applying needs,
 * in the full read of a plan alone.
 */
function channelFacts(p: PlanView): Fact[] | undefined {
  const summary = rec(rec((p as { confirmation?: Json }).confirmation)['summary'])
  const known = items(summary['facts']).map(rec)
  if (known.length === 0) return undefined
  return known.map((f): Fact => [word(f['label']), word(f['value'])])
}

export function accessChangeBlocks(p: PlanView): Block[] {
  const channel = p.kind.startsWith('notify.')
  if (!channel && !p.kind.startsWith('access.')) return []
  const rows = channel
    ? channelFacts(p)
    : p.change === undefined
      ? undefined
      : facts(p, rec(p.change.content), rec(p.change.analysis))
  if (rows !== undefined) return [wholeFacts(rows)]
  return [
    {
      kind: 'text',
      tone: 'warn',
      lines: [
        `What this plan changes was not sent. Read it before you apply it: exponetdb plan show ${p.id}`,
      ],
    },
  ]
}
