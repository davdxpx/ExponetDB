import { type ErrorCode, errorDefinition } from '@exponetdb/contracts'
import type { JsonObject } from '@exponetdb/kernel'

/**
 * Operation errors use the stable codes of the error catalog
 * ([error-model.md](../../../exponetdb-docs/02-control-plane/error-model.md));
 * the message is the catalog's fixed text. Internal refusals that no
 * interface shows (a lost lease, a transition the state machine forbids)
 * have their own lower-case codes.
 */
export type InternalOperationCode =
  | 'operation_transition_invalid'
  | 'operation_state_changed'
  | 'operation_lease_lost'
  | 'operation_kind_unknown'
  | 'idempotency_in_progress'

export interface ChangedBinding {
  readonly binding: string
  readonly expected?: string | number | boolean | null
  readonly actual?: string | number | boolean | null
  /**
   * Set when the binding could not be read, so whether it changed is not known: the refusal then
   * names this cause instead of `PLAN_STALE` (operations-engine.md §3.2). Never shown itself.
   */
  readonly unread?: UnreadCause
}

/** Why a binding could not be read; codes without required details only. */
export type UnreadCause =
  | 'TARGET_UNAVAILABLE'
  | 'TARGET_TLS_FAILED'
  | 'TARGET_CREDENTIAL_INVALID'
  | 'STAGING_EVIDENCE_UNREACHABLE'

const UNREAD_CAUSES: ReadonlyMap<unknown, UnreadCause> = new Map([
  ['TARGET_UNAVAILABLE', 'TARGET_UNAVAILABLE'],
  ['TARGET_TLS_FAILED', 'TARGET_TLS_FAILED'],
  ['TARGET_CREDENTIAL_INVALID', 'TARGET_CREDENTIAL_INVALID'],
  // A read that ran out of its time, as the check's own deadline does.
  ['QUERY_TIMEOUT', 'TARGET_UNAVAILABLE'],
])

/**
 * The binding of a target a check could not read. The start is refused either way; a cause a
 * person can act on is named, and any other error (another database behind the address, a
 * failure of ExponetDB itself) stays a stale binding with the error's code, never a guess.
 */
export function unreadBinding(
  error: unknown,
  binding: 'target' | 'evidence' = 'target',
): ChangedBinding {
  const failure = error as { readonly code?: unknown; readonly behind?: unknown } | null | undefined
  // An open circuit breaker did not try again: the failure behind it is the cause.
  const code = failure?.behind ?? failure?.code
  const cause = UNREAD_CAUSES.get(code)
  if (cause !== undefined) {
    return {
      binding,
      actual: 'unreachable',
      unread: binding === 'evidence' ? 'STAGING_EVIDENCE_UNREACHABLE' : cause,
    }
  }
  return {
    binding,
    actual:
      typeof code === 'string' && /^[a-z][a-z0-9_]{1,63}$/i.test(code)
        ? code.toLowerCase()
        : 'unreadable',
  }
}

/**
 * What a non-empty binding check found: the bindings that did change (the plan is stale), or,
 * when none did, why the check could not be made.
 */
export function refusalOf(
  found: readonly ChangedBinding[],
): { readonly changed: readonly ChangedBinding[] } | { readonly unread: UnreadCause } {
  const changed = found.filter((b) => b.unread === undefined)
  const unread = found.find((b) => b.unread !== undefined)?.unread
  return changed.length > 0 || unread === undefined ? { changed } : { unread }
}

const INTERNAL_MESSAGES: Readonly<Record<InternalOperationCode, string>> = {
  operation_transition_invalid: 'The operation state machine does not allow this transition.',
  operation_state_changed: 'The operation changed state concurrently.',
  operation_lease_lost: 'The worker no longer holds the lease of this operation.',
  operation_kind_unknown: 'No operation kind is registered under this name.',
  idempotency_in_progress: 'A request with this idempotency key is still in progress.',
}

function isInternal(code: string): code is InternalOperationCode {
  return Object.hasOwn(INTERNAL_MESSAGES, code)
}

export class OperationError extends Error {
  override readonly name = 'OperationError'
  readonly code: ErrorCode | InternalOperationCode
  readonly changedBindings: readonly ChangedBinding[]
  readonly blockingOperationId: string | undefined
  /** The members the code's catalog details require (`BACKUP_REQUIRED`: `newerThan`), VC-066. */
  readonly details: JsonObject | undefined

  constructor(
    code: ErrorCode | InternalOperationCode,
    options: {
      changedBindings?: readonly ChangedBinding[]
      blockingOperationId?: string
      details?: JsonObject
      cause?: unknown
    } = {},
  ) {
    super(
      isInternal(code) ? INTERNAL_MESSAGES[code] : errorDefinition(code).message,
      options.cause === undefined ? undefined : { cause: options.cause },
    )
    this.code = code
    this.changedBindings = options.changedBindings ?? []
    this.blockingOperationId = options.blockingOperationId
    this.details = options.details
  }
}
