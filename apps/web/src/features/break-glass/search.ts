/**
 * The query of `/settings/break-glass` (kept apart from the page so the
 * route's validator does not pull the page into the entry bundle). Every
 * value is matched against an exact grammar; anything else is dropped. The
 * server's `activateUrl` is `/settings/break-glass?target=<tgt_…>&plan=<pln_…>`.
 */
export interface BreakGlassSearch {
  readonly target?: string | undefined
  readonly plan?: string | undefined
  readonly state?: 'active' | 'ended' | undefined
  readonly review?: 'due' | 'overdue' | 'open' | 'done' | undefined
}

const ULID = '[0-9A-HJKMNP-TV-Z]{26}'
const TARGET = new RegExp(`^tgt_${ULID}$`)
const TARGET_PATH = /^[a-z][a-z0-9-]{0,38}\/[a-z][a-z0-9-]{0,38}\/[a-z][a-z0-9-]{0,38}$/
const PLAN = new RegExp(`^pln_${ULID}$`)

function pick<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined
}

export function breakGlassSearch(search: Readonly<Record<string, unknown>>): BreakGlassSearch {
  const target = search['target']
  const plan = search['plan']
  return {
    target:
      typeof target === 'string' && (TARGET.test(target) || TARGET_PATH.test(target))
        ? target
        : undefined,
    plan: typeof plan === 'string' && PLAN.test(plan) ? plan : undefined,
    state: pick(search['state'], ['active', 'ended'] as const),
    review: pick(search['review'], ['due', 'overdue', 'open', 'done'] as const),
  }
}

export interface InboxSearch {
  readonly show?: 'all' | undefined
}

export function inboxSearch(search: Readonly<Record<string, unknown>>): InboxSearch {
  return { show: search['show'] === 'all' ? 'all' : undefined }
}
