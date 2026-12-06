import { type KeyValueItem, UntrustedName } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import type { AuditEvent } from './keys.ts'

/**
 * Who got what in an access change (audit.md §2, maturation F-3): the facts of
 * the event's `access` member, as extra rows of the details. Ids are code;
 * labels a person gave (a key's label, an account's name) are untrusted text.
 * An event without `access` adds nothing.
 */
const code = (value: string): ReactNode => <code className="font-mono text-xs">{value}</code>

export function accessFacts(event: AuditEvent): KeyValueItem[] {
  const a = event.access
  if (a === null || a === undefined) return []
  const lines: ReactNode[] = []
  if (a.executor !== null && a.executor !== undefined) {
    lines.push(t('audit.details.access.executor', { executor: a.executor }))
  }
  if (a.identityId !== null && a.identityId !== undefined) {
    lines.push(
      <span className="inline-flex flex-wrap items-baseline gap-x-2">
        {t('audit.details.access.subject')}
        {a.identityLabel === null || a.identityLabel === undefined ? null : (
          <span>{a.identityLabel}</span>
        )}
        {code(a.identityId)}
      </span>,
    )
  }
  if (a.roleId !== null && a.roleId !== undefined) {
    const scope =
      a.scopeId === null || a.scopeId === undefined
        ? (a.scopeKind ?? '')
        : `${a.scopeKind ?? ''} ${a.scopeId}`
    lines.push(t('audit.details.access.role', { role: a.roleId, scope }))
    lines.push(
      a.expiresAt === null || a.expiresAt === undefined
        ? t('audit.details.access.noEnd')
        : t('audit.details.access.ends', { time: a.expiresAt }),
    )
  }
  if (a.purpose === 'incident') lines.push(t('audit.details.access.incident'))
  if (a.apiKeyId !== null && a.apiKeyId !== undefined) {
    lines.push(
      <span className="inline-flex flex-wrap items-baseline gap-x-2">
        {t('audit.details.access.key')}
        {code(a.apiKeyId)}
      </span>,
    )
  }
  if (a.serviceAccountId !== null && a.serviceAccountId !== undefined) {
    lines.push(
      <span className="inline-flex flex-wrap items-baseline gap-x-2">
        {t('audit.details.access.account')}
        {a.serviceAccountLabel === null || a.serviceAccountLabel === undefined ? null : (
          <span>{a.serviceAccountLabel}</span>
        )}
        {code(a.serviceAccountId)}
      </span>,
    )
  }
  if (a.label !== null && a.label !== undefined) {
    lines.push(
      <span className="inline-flex flex-wrap items-baseline gap-x-2">
        {t('audit.details.access.label')}
        <UntrustedName name={a.label} label={t('audit.details.access.label')} />
      </span>,
    )
  }
  if (a.scopes !== null && a.scopes !== undefined && a.scopes.length > 0) {
    lines.push(
      <span className="inline-flex flex-wrap items-baseline gap-x-2">
        {t('audit.details.access.scopes')}
        {a.scopes.map((s) => (
          <code key={s} className="font-mono text-xs">
            {s}
          </code>
        ))}
      </span>,
    )
  }
  if (a.tiers !== null && a.tiers !== undefined && a.tiers.length > 0) {
    lines.push(t('audit.details.access.tiers', { tiers: a.tiers.join(', ') }))
  }
  if (a.ruleId !== null && a.ruleId !== undefined) {
    lines.push(
      t('audit.details.access.rule', { rule: a.ruleId, revision: String(a.revision ?? '') }),
    )
  }
  if (lines.length === 0) return []
  return [
    {
      id: 'access',
      label: t('audit.details.access'),
      value: (
        <span className="flex flex-col gap-0.5" data-slot="audit-access">
          {lines.map((line, index) => (
            // The lines are fixed in order for one event; the index is a stable key here.
            // biome-ignore lint/suspicious/noArrayIndexKey: static order per event
            <span key={index}>{line}</span>
          ))}
        </span>
      ),
    },
  ]
}
