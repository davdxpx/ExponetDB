/**
 * Errors the Web App shows. A server error is an RFC 9457 problem whose
 * `code` is stable and whose `message` and `remediation` come from the
 * server's error catalog, so they are shown as they are with the code; its
 * schema-checked `details` are kept for the page to label and show as text
 * (`features/plans/failure.ts`). Errors the browser itself produces carry
 * fixed client codes and fixed text; exception text is never shown.
 */
export const CLIENT_CODES = {
  NETWORK: 'NETWORK',
  UNKNOWN: 'UNKNOWN',
  REAUTH_CANCELED: 'REAUTH_CANCELED',
  RESPONSE_INVALID: 'RESPONSE_INVALID',
} as const

export class ApiError extends Error {
  override readonly name = 'ApiError'
  readonly code: string
  readonly status: number
  readonly retryAfterSeconds: number | undefined
  readonly details: unknown
  /** The catalog's next step for the code (`Problem.remediation`), when the server sent one. */
  readonly remediation: string | undefined
  /** The server's machine-readable next step (`Problem.resolution`), when it sent one. */
  readonly resolution: ApiResolution | undefined

  constructor(
    code: string,
    status: number,
    message: string,
    retryAfterSeconds?: number,
    details?: unknown,
    remediation?: string,
    resolution?: ApiResolution,
  ) {
    super(message)
    this.code = code
    this.status = status
    this.retryAfterSeconds = retryAfterSeconds
    this.details = details
    this.remediation = remediation
    this.resolution = resolution
  }
}

/** `Problem.resolution` (contracts `ResolutionSchema`): the next step, its kind an open set. */
export interface ApiResolution {
  readonly kind: string
  readonly pollAfterSeconds?: number
  /** Server text, at most 512 characters. */
  readonly reason?: string
}

function resolutionOf(value: unknown): ApiResolution | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const r = value as Record<string, unknown>
  if (typeof r['kind'] !== 'string' || !/^[a-z_]{1,32}$/.test(r['kind'])) return undefined
  const seconds = r['pollAfterSeconds']
  const reason = r['reason']
  return {
    kind: r['kind'],
    ...(typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600
      ? { pollAfterSeconds: seconds }
      : {}),
    ...(typeof reason === 'string' && reason.trim() !== '' && reason.length <= 512
      ? { reason }
      : {}),
  }
}

export const networkError = (): ApiError =>
  new ApiError(CLIENT_CODES.NETWORK, 0, 'The server could not be reached.')

export const canceledError = (): ApiError =>
  new ApiError(CLIENT_CODES.REAUTH_CANCELED, 0, 'Canceled. Nothing was changed.')

/** The page's person is no longer the signed-in one: the session of this page is over. */
export const personChanged = (): ApiError =>
  new ApiError('SESSION_EXPIRED', 0, 'Somebody else is signed in in this browser now.')

/** An RFC 9457 problem body turned into an `ApiError`; anything else is a fixed failure. */
export function problemOf(status: number, body: unknown, retryAfter: string | null): ApiError {
  const record = typeof body === 'object' && body !== null ? body : {}
  const code =
    'code' in record &&
    typeof record.code === 'string' &&
    /^[A-Z][A-Z0-9_]{1,63}$/.test(record.code)
      ? record.code
      : CLIENT_CODES.UNKNOWN
  const message =
    code !== CLIENT_CODES.UNKNOWN && 'message' in record && typeof record.message === 'string'
      ? record.message
      : 'The request failed.'
  // Catalog text like the message, bounded like the contract's (1,024 characters).
  const remediation =
    code !== CLIENT_CODES.UNKNOWN &&
    'remediation' in record &&
    typeof record.remediation === 'string' &&
    record.remediation.trim().length > 0 &&
    record.remediation.length <= 1024
      ? record.remediation
      : undefined
  const seconds = retryAfter === null ? Number.NaN : Number(retryAfter)
  return new ApiError(
    code,
    status,
    message,
    Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined,
    'details' in record && code !== CLIENT_CODES.UNKNOWN ? record.details : undefined,
    remediation,
    code !== CLIENT_CODES.UNKNOWN && 'resolution' in record
      ? resolutionOf(record.resolution)
      : undefined,
  )
}

/** Whether an error means the session is gone and the person must sign in again. */
export function isSessionGone(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === 'SESSION_EXPIRED' || error.code === 'UNAUTHENTICATED')
  )
}
