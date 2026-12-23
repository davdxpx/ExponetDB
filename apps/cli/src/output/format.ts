import type { Block, Tone } from './model.ts'

/**
 * Small, pure formatting rules shared by the views: relative times, dashes
 * for absent values and the tone of a state word. Color is never the only
 * carrier of a state: the word is always printed.
 */
export function ago(iso: string | null | undefined, now: number): string {
  if (iso === null || iso === undefined) return '-'
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return '-'
  const s = Math.round((now - t) / 1000)
  if (s < 0) return 'just now'
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86_400)}d ago`
}

/** How long until a time: "in 2d 3h", or that it has passed. */
export function until(iso: string, now: number, passed = 'EXPIRED'): string {
  const s = Math.floor((Date.parse(iso) - now) / 1000)
  if (Number.isNaN(s)) return '-'
  return s > 0 ? `in ${seconds(s)}` : `${passed} ${ago(iso, now)}`
}

export const dash = (v: string | number | boolean | null | undefined): string =>
  v === null || v === undefined || v === '' ? '-' : String(v)

const OK = new Set([
  'ok',
  'healthy',
  'active',
  'succeeded',
  'passed',
  'applied',
  'allow',
  'online',
  'confirmed',
  'resolved',
])
const WARN = new Set([
  'degraded',
  'pending',
  'pending_binding',
  'awaiting_approval',
  'queued',
  'running',
  'verifying',
  'require',
  'suspended',
  'stale',
  'needs_reconciliation',
  'warning',
  'offline',
  'unknown',
])
const ERROR = new Set([
  'failed',
  'verification_failed',
  'needs_attention',
  'deny',
  'denied',
  'revoked',
  'critical',
  'unhealthy',
  'down',
  'partially_applied',
  'error',
])

export function toneOf(state: string): Tone {
  if (OK.has(state)) return 'ok'
  if (ERROR.has(state)) return 'error'
  if (WARN.has(state)) return 'warn'
  return 'info'
}

/** The compact header of a remote view: title and the safe context line. */
export function header(
  title: string,
  context: {
    readonly server?: string
    readonly profile?: string
    readonly installationId?: string
  },
  extra: readonly (readonly [string, string])[] = [],
): Block {
  return {
    kind: 'header',
    title,
    context: [
      ...(context.profile === undefined ? [] : [['Profile', context.profile] as const]),
      ...(context.server === undefined ? [] : [['Server', context.server] as const]),
      ...(context.installationId === undefined
        ? []
        : [['Installation', context.installationId] as const]),
      ...extra,
    ],
  }
}

/** A count line under a list: "2 targets", or what is known about a partial list. */
export function plural(noun: string): string {
  if (/[^aeiou]y$/.test(noun)) return `${noun.slice(0, -1)}ies`
  return /(s|x|z|ch|sh)$/.test(noun) ? `${noun}es` : `${noun}s`
}

export function countLine(n: number, noun: string, partial: boolean): Block {
  const plural_ = n === 1 ? noun : plural(noun)
  return {
    kind: 'text',
    tone: partial ? 'warn' : 'muted',
    lines: [
      partial
        ? `${n} ${plural_} shown; the list is incomplete (see the error).`
        : `${n} ${plural_}`,
    ],
  }
}

/** A duration in seconds as a person reads it (`-` when unknown). */
export function seconds(s: number | null | undefined): string {
  if (s === null || s === undefined) return '-'
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  if (s < 86_400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
  return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h`
}

/**
 * Facts that must be read whole: `fields` rows are cut at the width of the terminal, these lines
 * are not. A fact without a value (null) is left out.
 */
export function wholeFacts(rows: readonly (readonly [string, string | null])[]): Block {
  const shown = rows.flatMap(([label, value]) => (value === null ? [] : [[label, value] as const]))
  const width = Math.max(0, ...shown.map(([label]) => label.length))
  return {
    kind: 'text',
    lines: shown.map(([label, value]) => `  ${`${label}:`.padEnd(width + 2)}${value}`),
  }
}
