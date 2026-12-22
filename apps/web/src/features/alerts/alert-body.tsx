import { UntrustedText } from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'

/** The words of an alert of the self-watch, as the server composed them. */
export interface AlertWords {
  readonly title: string
  readonly cause: string
  readonly consequence: string
  readonly nextStep: string
}

/**
 * An alert in words (self-observability.md §8): what is wrong, what was seen,
 * what it means and what to do next. The texts hold names people chose for
 * servers and clusters, so they are rendered as untrusted data.
 */
export function AlertBody({ alert }: { readonly alert: AlertWords }): ReactNode {
  return (
    <span className="flex min-w-0 flex-col gap-1" data-alert-body="">
      <UntrustedText text={alert.title} className="font-medium text-foreground" />
      <UntrustedText text={alert.cause} className="text-foreground-light" />
      <UntrustedText text={alert.consequence} className="text-foreground-light" />
      <span className="flex min-w-0 flex-col">
        <span className="text-xs text-foreground-lighter">{t('alerts.nextStep')}</span>
        <UntrustedText text={alert.nextStep} />
      </span>
    </span>
  )
}
