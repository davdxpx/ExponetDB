import type { ApiClient } from './client.ts'
import { ApiError, canceledError } from './errors.ts'

/**
 * Re-authentication around an action (ADR-0026, identity.md §8): when the
 * server answers `REAUTH_REQUIRED`, the page asks the person for a fresh
 * passkey or authenticator proof (`confirmIdentity`, the dialog), with every other
 * request paused (`RequestGate.exclusive`), then runs the action **once**
 * more. A canceled confirmation is `REAUTH_CANCELED` ("Canceled. Nothing
 * was changed."). The window is decided and checked by the server only.
 */
/**
 * What a proof is made for, when the server binds it to content: a break-glass activation
 * (`breakGlassActivation` of `POST /auth/reauth/passkey|totp`, the exact targets and body the
 * activation then sends; a proof for other content is refused).
 */
export interface ProofBinding {
  readonly breakGlassActivation: {
    readonly targets: readonly string[]
    readonly request: Readonly<Record<string, unknown>>
  }
}

export type ConfirmIdentity = (client: ApiClient, binding?: ProofBinding) => Promise<boolean>

export async function withReauth<T>(
  client: ApiClient,
  confirmIdentity: ConfirmIdentity,
  action: () => Promise<T>,
  binding?: ProofBinding,
): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'REAUTH_REQUIRED') {
      throw error
    }
  }
  const confirmed = await client.gate.exclusive(() => confirmIdentity(client, binding))
  if (!confirmed) {
    throw canceledError()
  }
  return action()
}
