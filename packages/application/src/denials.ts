import { AuthError, type DenyReason } from '@exponetdb/auth'
import { actionDefinition, isActionId } from '@exponetdb/contracts'

/**
 * Structured details for a `PERMISSION_DENIED` (maturation AGT; error-model.md
 * §4.1). The concealment rule: the engine conceals a subject the caller may
 * not know about before it decides `PERMISSION_DENIED` (that answer is a
 * `*_NOT_FOUND`, carrying `concealed`), so only a refusal that already
 * reached this code gets details, and the details name only facts of the
 * public action catalog (the action, its permission and its subject kind)
 * and a coarse class of the caller's own refusal. Never the subject, a role
 * binding or another identity.
 */
const REASONS: Partial<Record<DenyReason, string>> = {
  human_only: 'human_only',
  client_kind: 'client_kind',
  scope_client: 'client_kind',
  resource: 'client_kind',
  no_permission: 'role',
  scope: 'role',
  not_self: 'role',
  restriction: 'grant_restriction',
  delegated_scope: 'grant_restriction',
  tier_unknown: 'tier_unknown',
}

export function explainedDenial(action: string, reason: DenyReason, error: AuthError): AuthError {
  if (
    error.code !== 'PERMISSION_DENIED' ||
    error.concealed !== undefined ||
    error.details !== undefined ||
    !isActionId(action)
  ) {
    return error
  }
  const definition = actionDefinition(action)
  return new AuthError('PERMISSION_DENIED', {
    details: {
      action,
      reason: REASONS[reason] ?? 'other',
      ...(definition.permission.kind === 'fixed'
        ? { permission: definition.permission.permission }
        : {}),
      subjectKind: definition.subject,
    },
    cause: error,
  })
}
