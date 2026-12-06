import { Alert, AlertDescription, AlertTitle, cn } from '@exponetdb/ui'
import type { ReactNode } from 'react'

import { useLinkComponent } from '../seams/link.tsx'
import { UntrustedName } from '../untrusted/untrusted-name.tsx'
import { UntrustedText } from '../untrusted/untrusted-text.tsx'

/**
 * The structured part of a refusal, as the caller prepared it from the
 * server's schema-checked `details` (error-model.md §2): labeled facts whose
 * values are server text, shown as text and never as markup. A link carries
 * an address the caller built and checked itself (a plan or an operation of
 * this installation); the server's text is only its label.
 */
export type FailureValue =
  | { readonly kind: 'text'; readonly text: string; readonly mono?: boolean }
  | { readonly kind: 'link'; readonly text: string; readonly href: string }
  | {
      readonly kind: 'list'
      readonly items: readonly FailureValue[]
      /** How many further items the caller left out. */
      readonly more: number
    }
  | { readonly kind: 'record'; readonly facts: readonly FailureFact[] }

export interface FailureFact {
  /** Catalog text the caller chose for the field. */
  readonly label: string
  readonly value: FailureValue
}

/** What a dialog or a form shows when its request fails: a stable code and catalog text. */
export interface ActionFailure {
  readonly code: string
  readonly message: string
  /** The catalog's next step for the code, when it has one. */
  readonly remediation?: string
  /** The refusal's details, labeled; empty or absent when the code has none. */
  readonly facts?: readonly FailureFact[]
}

const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,63}$/
/** A value deeper than this is not drawn: details are flat by contract, so depth means a bug. */
const MAX_DEPTH = 3

/**
 * The failure to show for a rejection: an error with a stable code and a
 * message (the Web App's API errors carry catalog text) is shown as it is,
 * with its remediation and its prepared facts when it carries them;
 * anything else gets fixed text, never an exception message.
 */
export function actionFailureOf(error: unknown): ActionFailure {
  if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error) {
    const { code, message } = error
    if (typeof code === 'string' && ERROR_CODE.test(code) && typeof message === 'string') {
      if (message.trim().length > 0) {
        const remediation =
          'remediation' in error && typeof error.remediation === 'string'
            ? error.remediation.trim()
            : ''
        const facts = 'facts' in error && Array.isArray(error.facts) ? error.facts : []
        return {
          code,
          message,
          ...(remediation.length > 0 ? { remediation } : {}),
          ...(facts.length > 0 ? { facts: facts as readonly FailureFact[] } : {}),
        }
      }
    }
  }
  return {
    code: 'UNKNOWN',
    message: 'The request did not complete. Check the current state before you try again.',
  }
}

/**
 * A failed request as one alert: the catalog message, the labeled facts of
 * the refusal (what blocks, which binding changed, which scope is missing),
 * the next step the catalog names, and the stable code. Every value is
 * server text drawn by `UntrustedName`/`UntrustedText`, so a control,
 * direction or invisible character is shown by its code point and markup is
 * text. Used by every dialog of the confirmation ladder and by forms that
 * create a plan inline.
 */
export function FailureReport({
  failure,
  title = 'The request failed',
  className,
}: {
  readonly failure: ActionFailure
  readonly title?: string
  readonly className?: string
}): ReactNode {
  const facts = failure.facts ?? []
  return (
    <Alert variant="destructive" className={className} data-failure={failure.code}>
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        {/* Catalog text or fixed text, rendered as text. */}
        <p>{failure.message}</p>
        {facts.length === 0 ? null : <FailureFacts facts={facts} />}
        {failure.remediation === undefined ? null : (
          <p data-remediation="">
            <span className="font-medium text-foreground">Next step: </span>
            {failure.remediation}
          </p>
        )}
        <p>
          Error code <code className="font-mono">{failure.code}</code>
        </p>
      </AlertDescription>
    </Alert>
  )
}

/** The labeled facts of a refusal as a description list (label above value on a phone). */
export function FailureFacts({
  facts,
  className,
}: {
  readonly facts: readonly FailureFact[]
  readonly className?: string
}): ReactNode {
  return <FactList facts={facts} depth={0} className={className} />
}

function FactList({
  facts,
  depth,
  className,
}: {
  readonly facts: readonly FailureFact[]
  readonly depth: number
  readonly className?: string | undefined
}): ReactNode {
  const shown = facts.filter(isFact)
  if (shown.length === 0 || depth > MAX_DEPTH) return null
  return (
    <dl
      data-failure-facts=""
      className={cn(
        'm-0 grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-[minmax(8rem,max-content)_minmax(0,1fr)]',
        className,
      )}
    >
      {shown.map((fact, index) => (
        // Two fields may share a catalog label; the server's order is the identity.
        // biome-ignore lint/suspicious/noArrayIndexKey: the facts are drawn once per failure
        <div key={`${fact.label}-${index}`} className="contents">
          <dt className="text-foreground-light">{fact.label}</dt>
          <dd className="m-0 min-w-0 text-foreground">
            <Value value={fact.value} depth={depth} label={fact.label} />
          </dd>
        </div>
      ))}
    </dl>
  )
}

function Value({
  value,
  depth,
  label,
}: {
  readonly value: FailureValue
  readonly depth: number
  readonly label: string
}): ReactNode {
  const Link = useLinkComponent()
  switch (value.kind) {
    case 'text':
      // A line break or a long value is text too: UntrustedText cuts it with "Show all".
      return value.text.includes('\n') || value.text.length > 120 ? (
        <UntrustedText text={value.text} mono={value.mono === true} label={label} />
      ) : (
        <UntrustedName name={value.text} mono={value.mono === true} label={label} />
      )
    case 'link':
      return (
        <Link href={value.href} className="text-primary underline focus-ring">
          <UntrustedName name={value.text} mono expandable={false} />
        </Link>
      )
    case 'list':
      return (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {value.items.map((item, index) => (
            // Items have no identity of their own; their order is the server's.
            // biome-ignore lint/suspicious/noArrayIndexKey: the list is drawn once per failure
            <li key={index} className="min-w-0">
              <Value value={item} depth={depth + 1} label={label} />
            </li>
          ))}
          {value.more > 0 ? (
            <li className="text-foreground-light">{`and ${value.more} more`}</li>
          ) : null}
        </ul>
      )
    case 'record':
      return (
        <FactList
          facts={value.facts}
          depth={depth + 1}
          className="rounded-md bg-surface-200 px-2 py-1.5"
        />
      )
    default:
      return null
  }
}

function isFact(fact: unknown): fact is FailureFact {
  if (typeof fact !== 'object' || fact === null) return false
  const record = fact as { readonly label?: unknown; readonly value?: unknown }
  return (
    typeof record.label === 'string' &&
    typeof record.value === 'object' &&
    record.value !== null &&
    'kind' in record.value
  )
}
