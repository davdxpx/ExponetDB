import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { ownKindWords } from '../fleet/operation-words.ts'

/**
 * What an audited action is called, where it is not a kind of change with words of its own. Some
 * are never an event of their own, only what a refused request asked for (`denial.action`).
 * `migration.apply` is written when the change is applied and before it is verified, so the words
 * say no more than that; `migration.verification` is an event of its own.
 */
const ACTIONS: Readonly<Record<string, MessageKey>> = {
  'migration.apply': 'audit.action.migration.apply',
  'migration.failed': 'audit.action.migration.failed',
  'migration.verification': 'audit.action.migration.verification',
  'authz.denied': 'audit.action.authz.denied',
  'plan.withdrawn': 'audit.action.plan.withdrawn',
  'plan.expired': 'audit.action.plan.expired',
  'plan.invalidated': 'audit.action.plan.invalidated',
  'auth.login.failures': 'audit.action.auth.login.failures',
  'auth.reauth.failures': 'audit.action.auth.reauth.failures',
  'plan.created': 'audit.action.plan.created',
  'plan.withdraw': 'audit.action.plan.withdraw',
  'plan.apply': 'audit.action.plan.apply',
  'operation.accepted': 'audit.action.operation.accepted',
  'operation.state_changed': 'audit.action.operation.state_changed',
  'operation.cancel': 'audit.action.operation.cancel',
  'operation.retry_verification': 'audit.action.operation.retry_verification',
  'approval.approve': 'audit.action.approval.approve',
  'approval.reject': 'audit.action.approval.reject',
  'approval.approve_batch': 'audit.action.approval.approve_batch',
  'approval.self_approval': 'audit.action.approval.self_approval',
  'approval.released': 'audit.action.approval.released',
  'authorization_window.create': 'audit.action.authorization_window.create',
  'authorization_window.revoke': 'audit.action.authorization_window.revoke',
  'authorization_window.used': 'audit.action.authorization_window.used',
  'auth.login': 'audit.action.auth.login',
  'auth.logout': 'audit.action.auth.logout',
  'auth.reauth': 'audit.action.auth.reauth',
  'auth.session.revoke': 'audit.action.auth.session.revoke',
  'auth.out_of_band_recovery_used': 'audit.action.auth.out_of_band_recovery_used',
  'step_up.requested': 'audit.action.step_up.requested',
  'step_up.confirmed': 'audit.action.step_up.confirmed',
  'step_up.refused': 'audit.action.step_up.refused',
  'step_up.redeemed': 'audit.action.step_up.redeemed',
  'access.identity.invite': 'audit.action.access.identity.invite',
  'access.invitation.reissue': 'audit.action.access.invitation.reissue',
  'access.identity.disable': 'audit.action.access.identity.disable',
  'access.role_binding.expired': 'audit.action.access.role_binding.expired',
  'api_key.create': 'audit.action.api_key.create',
  'api_key.revoke': 'audit.action.api_key.revoke',
  'service_account.create': 'audit.action.service_account.create',
  'service_account.ended': 'audit.action.service_account.ended',
  'oauth.client.approve': 'audit.action.oauth.client.approve',
  'oauth.client.reject': 'audit.action.oauth.client.reject',
  'oauth.client.disable': 'audit.action.oauth.client.disable',
  'oauth.grant_created': 'audit.action.oauth.grant_created',
  'oauth.grant_revoked': 'audit.action.oauth.grant_revoked',
  'breakglass.activate': 'audit.action.breakglass.activate',
  'breakglass.activated': 'audit.action.breakglass.activated',
  'breakglass.activation_refused': 'audit.action.breakglass.activation_refused',
  'breakglass.used': 'audit.action.breakglass.used',
  'breakglass.revoked': 'audit.action.breakglass.revoked',
  'breakglass.reviewed': 'audit.action.breakglass.reviewed',
  'query.run': 'audit.action.query.run',
  'query.explain': 'audit.action.query.explain',
  'query.cancel': 'audit.action.query.cancel',
  'data.read': 'audit.action.data.read',
  'migration.plan': 'audit.action.migration.plan',
  'migration.given_up': 'audit.action.migration.given_up',
  'migration.bundle.ingested': 'audit.action.migration.bundle.ingested',
  'migration.bundle.discarded': 'audit.action.migration.bundle.discarded',
  'drift.check': 'audit.action.drift.check',
  'audit.export': 'audit.action.audit.export',
  'node.enrollment_token.revealed': 'audit.action.node.enrollment_token.revealed',
  'backup.runbook.downloaded': 'audit.action.backup.runbook.downloaded',
}

const PLAN = '.plan'

/**
 * An audited action in words, or nothing for one without words: the page then shows the action as
 * the server named it. The words name what was asked for, never its outcome, which stands beside.
 */
export function actionWords(action: string): string | undefined {
  const own = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined
  if (own !== undefined) return t(own)
  const kind = ownKindWords(action)
  if (kind !== undefined) return kind
  const planned = action.endsWith(PLAN) ? ownKindWords(action.slice(0, -PLAN.length)) : undefined
  return planned === undefined ? undefined : t('audit.action.plan', { change: planned })
}
