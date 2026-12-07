import type { ActionFailure, FailureFact, FailureValue } from '@exponetdb/ui-patterns'
import { actionFailureOf } from '@exponetdb/ui-patterns'
import { ApiError, type ApiResolution, CLIENT_CODES } from '../../lib/api/errors.ts'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { refusalMessages } from '../../lib/i18n/messages/refusals.ts'
import { grantPath } from '../break-glass/model.ts'
import { operationPath } from '../target-ops/ids.ts'
import { planPath } from './plan-model.ts'

/**
 * A server refusal as the dialogs and inline forms show it: the catalog
 * message and code, the catalog's remediation, and the schema-checked
 * `details` turned into labeled facts (`refusalFacts`). The facts travel on
 * the error, so every dialog of the confirmation ladder draws them without
 * knowing the code (`FailureReport` in `@exponetdb/ui-patterns`).
 */
export class ExplainedApiError extends ApiError {
  readonly facts: readonly FailureFact[]

  constructor(error: ApiError, facts: readonly FailureFact[]) {
    super(
      error.code,
      error.status,
      error.message,
      error.retryAfterSeconds,
      error.details,
      error.remediation,
      error.resolution,
    )
    this.facts = facts
  }
}

/**
 * The error a confirmation dialog of the ladder shows when its action fails:
 * the dialog prints the message and the stable code, so the message must be
 * catalog text or fixed text, never an exception message. A server problem
 * keeps its catalog message, its remediation and its details as labeled
 * facts; the browser's own failures (network, a canceled re-authentication,
 * an unreadable answer, a closed passkey prompt) and a rate limit with its
 * retry time get the fixed texts of the message catalog.
 */
export function actionError(error: unknown): ApiError {
  if (error instanceof ApiError) {
    switch (error.code) {
      case CLIENT_CODES.NETWORK:
        return new ApiError(error.code, error.status, t('error.network'))
      case CLIENT_CODES.REAUTH_CANCELED:
        return new ApiError(error.code, error.status, t('reauth.canceled'))
      case CLIENT_CODES.RESPONSE_INVALID:
        return new ApiError(error.code, error.status, t('error.responseInvalid'))
      case CLIENT_CODES.UNKNOWN:
        return new ApiError(error.code, error.status, t('error.unknown'))
      case 'RATE_LIMITED':
        if (error.retryAfterSeconds !== undefined) {
          return new ApiError(
            error.code,
            error.status,
            t('error.rateLimited', { seconds: Math.ceil(error.retryAfterSeconds) }),
          )
        }
        return error
      default:
        return error instanceof ExplainedApiError
          ? error
          : new ExplainedApiError(error, [
              ...refusalFacts(error.details),
              ...resolutionFacts(error.resolution),
            ])
    }
  }
  if (error instanceof Error && error.name === 'PasskeyCanceled') {
    return new ApiError('PASSKEY_CANCELED', 0, t('passkey.canceled'))
  }
  return new ApiError(CLIENT_CODES.UNKNOWN, 0, t('error.unknown'))
}

/**
 * What an inline form shows for a failed request: the same failure a dialog
 * shows (`FailureReport`), from any thrown value.
 */
export function failureOf(error: unknown): ActionFailure {
  return actionFailureOf(actionError(error))
}

/** Items of one list drawn before "and N more". */
const LIST_LIMIT = 20
/** Fields nested deeper are left out: the catalog's details are at most three levels deep. */
const MAX_DEPTH = 3

/** Fields whose value is a machine word of a closed set: drawn as words ("dependents applied"). */
const WORD_FIELDS: ReadonlySet<string> = new Set([
  'applyOutcome',
  'current',
  'kind',
  'layer',
  'level',
  'reason',
  'result',
  'severity',
  'state',
  'status',
])

/** Fields whose value is an identifier, a checksum or a setting: drawn in monospace. */
const MONO_FIELDS: ReadonlySet<string> = new Set([
  'address',
  'binding',
  'capability',
  'checksumDiffers',
  'code',
  'construct',
  'cycle',
  'database',
  'extension',
  'file',
  'id',
  'itemId',
  'keyId',
  'knownChecksum',
  'migrationId',
  'missing',
  'observed',
  'observedOid',
  'path',
  'pinned',
  'recordedOid',
  'requiredScope',
  'role',
  'rule',
  'rules',
  'scopes',
  'setting',
  'sqlstate',
  'targetId',
  'unrecorded',
])

/** Fields that name a plan or an operation of this installation: drawn as a link to its page. */
const LINK_FIELDS: Readonly<Record<string, (id: unknown) => string | undefined>> = {
  planId: planPath,
  blockingOperationId: operationPath,
  // The grant a refusal names (BREAK_GLASS_GRANT_ENDED, UXT-4 N3) opens its page.
  grantId: (id) => (typeof id === 'string' ? grantPath(id) : undefined),
}

const MACHINE_WORD = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/

/**
 * The schema-checked `details` of a refusal as labeled facts: each field
 * under its catalog label (a field the catalog does not know yet under its
 * name spelled out), a machine word as words, a number as a number, a list
 * as a list (at most 20 items, then "and N more"), a nested object as its
 * own facts. Values stay server text, drawn as text by `FailureReport`; a
 * plan or operation id becomes a link only when it is one by the contract's
 * grammar. Anything that is not a plain object gives no facts.
 */
/** The words of each resolution kind; an unknown kind reads as "a person must continue". */
const RESOLUTION_TEXT: Readonly<Record<string, () => string>> = {
  retry: () => t('refusal.next.retry'),
  wait: () => t('refusal.next.wait'),
  replan: () => t('refusal.next.replan'),
  fix_input: () => t('refusal.next.fixInput'),
  ask_human: () => t('refusal.next.askHuman'),
  ask_admin: () => t('refusal.next.askAdmin'),
}

/**
 * The server's next step of a refusal (`Problem.resolution`) as one labeled fact, for every code
 * (UXT-4 round 2 N4): its kind in words, the wait when it names one, and its reason as server
 * text. `none` adds nothing.
 */
export function resolutionFacts(resolution: ApiResolution | undefined): readonly FailureFact[] {
  if (resolution === undefined || resolution.kind === 'none') return []
  const kind = Object.hasOwn(RESOLUTION_TEXT, resolution.kind) ? resolution.kind : 'ask_human'
  const words = [
    (RESOLUTION_TEXT[kind] as () => string)(),
    resolution.pollAfterSeconds === undefined
      ? ''
      : t('refusal.next.after', { seconds: resolution.pollAfterSeconds }),
    resolution.reason ?? '',
  ]
    .filter((part) => part !== '')
    .join(' ')
  return [{ label: t('refusal.next.label'), value: { kind: 'text', text: words } }]
}

export function refusalFacts(details: unknown): readonly FailureFact[] {
  return isRecord(details) ? factsOf(details, 0) : []
}

/** A field name the page may spell out as a label: a plain identifier, nothing else (REV-WEB1 P3). */
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

function factsOf(record: Readonly<Record<string, unknown>>, depth: number): FailureFact[] {
  if (depth > MAX_DEPTH) return []
  const facts: FailureFact[] = []
  for (const [field, raw] of Object.entries(record)) {
    // A key is server text too: one that is not a plain identifier is not drawn as a label.
    if (raw === undefined || !FIELD_NAME.test(field)) continue
    const value = factValueOf(field, raw, depth)
    if (value !== undefined) facts.push({ label: labelOf(field), value })
  }
  return facts
}

function factValueOf(field: string, raw: unknown, depth: number): FailureValue | undefined {
  if (raw === null) return { kind: 'text', text: t('refusal.none') }
  if (typeof raw === 'boolean') {
    return { kind: 'text', text: raw ? t('refusal.yes') : t('refusal.no') }
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? { kind: 'text', text: NUMBER.format(raw) } : undefined
  }
  if (typeof raw === 'string') {
    const link = LINK_FIELDS[field]?.(raw)
    if (link !== undefined) return { kind: 'link', text: raw, href: link }
    if (WORD_FIELDS.has(field) && MACHINE_WORD.test(raw)) {
      const reasonKey = `refusal.reason.${raw}`
      if (field === 'reason' && isMessageKey(reasonKey)) return { kind: 'text', text: t(reasonKey) }
      return { kind: 'text', text: wordsOf(raw) }
    }
    return { kind: 'text', text: raw, mono: MONO_FIELDS.has(field) }
  }
  if (Array.isArray(raw)) {
    const items = raw
      .slice(0, LIST_LIMIT)
      .map((item) => factValueOf(field, item, depth + 1))
      .filter((item): item is FailureValue => item !== undefined)
    if (items.length === 0 && raw.length === 0) return { kind: 'text', text: t('refusal.none') }
    return { kind: 'list', items, more: Math.max(0, raw.length - LIST_LIMIT) }
  }
  if (isRecord(raw)) {
    const facts = factsOf(raw, depth + 1)
    return facts.length === 0 ? undefined : { kind: 'record', facts }
  }
  return undefined
}

const NUMBER = new Intl.NumberFormat('en-US')

/** `dependents_applied` → "Dependents applied". */
function wordsOf(word: string): string {
  const spaced = word.replaceAll('_', ' ')
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

/** The catalog label of a field, or its camel-case name spelled out ("usedBytes" → "Used bytes"). */
function labelOf(field: string): string {
  const key = `refusal.field.${field}`
  if (isMessageKey(key)) return t(key)
  const spaced = field
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .toLowerCase()
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

/** A label key of the catalog's refusal module (a later catalog has the same keys). */
function isMessageKey(key: string): key is MessageKey {
  return Object.hasOwn(refusalMessages, key)
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
