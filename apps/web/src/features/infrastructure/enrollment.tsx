import type { EnrollmentTokenReveal } from '@exponetdb/sdk/operations'
import { Button, copyToClipboard, toast } from '@exponetdb/ui'
import {
  type ActionFailure,
  Admonition,
  FailureReport,
  ObservedTime,
  ReadableView,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useRef, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { withReauth } from '../../lib/api/reauth.ts'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { errorTextKey, operationPath, STATE_TEXT } from '../changes/model.ts'
import { failureOf } from '../plans/failure.ts'
import { operationQuery } from '../plans/keys.ts'
import { isOperationId } from '../plans/plan-model.ts'
import { usePlanRequest } from './actions.ts'
import { enrollmentPlansQuery } from './keys.ts'
import { ENROLL_COMMANDS, type EnrollmentToken, enrollmentTokensOf, serverPath } from './model.ts'
import { ObjectLink } from './parts.tsx'

/**
 * Enrolling a node agent (control-plane.md §4, node-runbook.md §3) in two
 * steps, so the token secret never sits in a plan, an operation or a log:
 *
 * 1. "Plan enrollment" asks for the plan `node.enroll` of a server
 *    (`POST /servers/{id}/nodes/enroll`) and opens its review page, where it
 *    is applied with a fresh proof; the operation creates the token record,
 *    without a secret.
 * 2. "Reveal token" (`POST /enrollment-tokens/{id}/reveal`, a fresh proof,
 *    only the person who applied the plan, within 30 minutes, once) answers
 *    with the token. The page shows it once: it lives only in this
 *    component's state, never in the query cache, the address, history or
 *    browser storage, never in a toast or a log. Hiding it, leaving the page
 *    or reloading it ends it for good, and the server never reveals it again.
 */
export function EnrollNodeButton({ serverId }: { readonly serverId: string }): ReactNode {
  const request = usePlanRequest()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<ActionFailure | undefined>(undefined)
  const plan = (): void => {
    if (busy) return
    setBusy(true)
    setFailure(undefined)
    request((client) => client.operation('planNodeEnrollment', { params: { serverId }, body: {} }))
      .catch((error: unknown) => setFailure(failureOf(error)))
      .finally(() => setBusy(false))
  }
  return (
    <div className="flex flex-col items-start gap-2">
      <p className="text-sm text-foreground-light">{t('infra.enroll.planHint')}</p>
      <Button
        type="button"
        id="enroll-plan"
        variant="primary"
        size="small"
        loading={busy}
        onClick={plan}
      >
        {t('infra.enroll.plan')}
      </Button>
      {failure === undefined ? null : <FailureReport failure={failure} />}
    </div>
  )
}

interface Revealed {
  readonly tokenId: string
  readonly reveal: EnrollmentTokenReveal
}

/**
 * The tokens the person's applied enrollment plans created, each with
 * "Reveal token". `serverId` narrows the list to one server.
 */
export function EnrollmentTokens({ serverId }: { readonly serverId?: string }): ReactNode {
  const { client, confirmIdentity } = useApi()
  const plans = useQuery(enrollmentPlansQuery(client))
  const [revealed, setRevealed] = useState<Revealed | null>(null)
  // Ids of tokens revealed in this page (an id is not a secret); the server refuses a second reveal anyway.
  const [shown, setShown] = useState<readonly string[]>([])
  const [failure, setFailure] = useState<ActionFailure | undefined>(undefined)
  const [busy, setBusy] = useState<string | null>(null)
  const inFlight = useRef(false)

  const reveal = (token: EnrollmentToken): void => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(token.tokenId)
    setFailure(undefined)
    withReauth(client, confirmIdentity, () =>
      client.operation('revealEnrollmentToken', { params: { tokenId: token.tokenId }, body: {} }),
    )
      .then(
        (answer) => {
          setRevealed({ tokenId: token.tokenId, reveal: answer })
          setShown((earlier) => [...earlier, token.tokenId])
        },
        (error: unknown) => setFailure(failureOf(error)),
      )
      .finally(() => {
        inFlight.current = false
        setBusy(null)
      })
  }

  return (
    <div className="flex flex-col gap-3">
      {revealed === null ? null : (
        <RevealedToken revealed={revealed.reveal} onHide={() => setRevealed(null)} />
      )}
      <ReadableView
        readable={toReadable(plans, {
          missing: (value) =>
            value.nextCursor === null ? undefined : [t('infra.enroll.tokens.more')],
        })}
        what={t('infra.enroll.tokens.what')}
        onRetry={() => void plans.refetch()}
        onRefresh={() => void plans.refetch()}
        busy={plans.isFetching}
        headingLevel={3}
        empty={{
          isEmpty: (value) =>
            enrollmentTokensOf(value.items).filter(
              (token) => serverId === undefined || token.serverId === serverId,
            ).length === 0,
          content: <p className="text-sm text-foreground-light">{t('infra.enroll.tokens.none')}</p>,
        }}
        ready={(value) => (
          <ul className="flex flex-col gap-2" aria-label={t('infra.enroll.tokens.what')}>
            {enrollmentTokensOf(value.items)
              .filter((token) => serverId === undefined || token.serverId === serverId)
              .map((token) => (
                <li
                  key={token.tokenId}
                  data-token={token.tokenId}
                  className="flex flex-wrap items-center gap-3 rounded-md border border-default p-3 text-sm"
                >
                  <span className="flex flex-col gap-0.5">
                    <span>
                      {t('infra.enroll.tokens.server')}{' '}
                      <ObjectLink
                        href={serverPath(token.serverId)}
                        text={token.serverId}
                        label={t('infra.enroll.tokens.server')}
                      />
                    </span>
                    <span className="text-xs text-foreground-light">
                      {t('infra.enroll.tokens.planned')}{' '}
                      <ObservedTime observedAt={token.createdAt} withDate />
                    </span>
                  </span>
                  <TokenOutcome
                    token={token}
                    shown={shown.includes(token.tokenId)}
                    busy={busy === token.tokenId}
                    onReveal={() => reveal(token)}
                  />
                </li>
              ))}
          </ul>
        )}
      />
      <p className="text-xs text-foreground-light">{t('infra.enroll.tokens.window')}</p>
      {failure === undefined ? null : <FailureReport failure={failure} />}
    </div>
  )
}

/** A reveal is possible this long after the enrollment was applied (the server's window). */
const REVEAL_WINDOW_MS = 30 * 60 * 1000

const AT_WORK: ReadonlySet<string> = new Set([
  'awaiting_approval',
  'queued',
  'running',
  'verifying',
])

/**
 * What can be done with one applied enrollment (UXT-2 F2): the plan being
 * consumed does not mean a token exists. Its operation is read; "Reveal token"
 * is offered only when the operation succeeded and the 30 minutes have not
 * passed. A failed enrollment shows its error code and catalog text instead,
 * with a link to the operation; an unreadable outcome offers nothing but a
 * new read.
 */
function TokenOutcome(props: {
  readonly token: EnrollmentToken
  readonly shown: boolean
  readonly busy: boolean
  readonly onReveal: () => void
}): ReactNode {
  const { client } = useApi()
  const operationId = props.token.operationId ?? ''
  const read = useQuery(operationQuery(client, operationId))
  if (props.shown) {
    return (
      <span className="text-xs text-foreground-light">{t('infra.enroll.tokens.revealed')}</span>
    )
  }
  const revealButton = (
    <Button
      type="button"
      variant="default"
      size="small"
      loading={props.busy}
      onClick={props.onReveal}
    >
      {t('infra.enroll.reveal')}
    </Button>
  )
  // A plan without an operation id: nothing to read, the server decides.
  if (!isOperationId(operationId)) return revealButton
  const operationLink = (
    <span className="text-xs">
      {t('nodeEnrollment.outcome.operation')}{' '}
      <ObjectLink
        href={operationPath(operationId)}
        text={operationId}
        label={t('nodeEnrollment.outcome.operation')}
      />
    </span>
  )
  if (read.isError) {
    return (
      <span className="flex flex-col items-start gap-1" data-enrollment-outcome="unknown">
        <span className="text-xs text-foreground-light">
          {t('nodeEnrollment.outcome.readFailed', { reason: describeError(read.error) })}
        </span>
        <Button type="button" variant="default" size="tiny" onClick={() => void read.refetch()}>
          {t('nodeEnrollment.outcome.retry')}
        </Button>
      </span>
    )
  }
  const operation = read.data
  if (operation === undefined) {
    return (
      <span className="text-xs text-foreground-light" data-enrollment-outcome="reading">
        {t('nodeEnrollment.outcome.reading')}
      </span>
    )
  }
  const state = t(STATE_TEXT[operation.state] ?? 'changes.state.failed')
  if (AT_WORK.has(operation.state)) {
    return (
      <span className="flex flex-col items-start gap-1" data-enrollment-outcome="running">
        <span className="text-xs text-foreground-light">
          {t('nodeEnrollment.outcome.running', { state })}
        </span>
        {operationLink}
      </span>
    )
  }
  if (operation.state !== 'succeeded') {
    const code = operation.errorCode
    const key = code === null ? undefined : errorTextKey(code)
    return (
      <span className="flex w-full flex-col items-start gap-2" data-enrollment-outcome="failed">
        <span className="text-xs text-foreground-light">
          {t('nodeEnrollment.outcome.failed', { state })}
        </span>
        {/* A past outcome read on load, not a refusal just now: plain text, never an alert per
            row, so a list of failed enrollments is not announced all at once (REV-WEB1 R2-4). */}
        <span className="flex flex-col gap-0.5 text-sm" data-failure={code ?? 'UNKNOWN'}>
          <span>{key === undefined ? t('nodeEnrollment.outcome.unknownCode') : t(key)}</span>
          <span className="text-xs text-foreground-light">
            {t('nodeEnrollment.outcome.code')}{' '}
            <code className="font-mono">{code ?? 'UNKNOWN'}</code>
          </span>
        </span>
        {operationLink}
      </span>
    )
  }
  const closesAt = Date.parse(operation.createdAt) + REVEAL_WINDOW_MS
  if (Number.isFinite(closesAt) && Date.now() > closesAt) {
    return (
      <span className="text-xs text-foreground-light" data-enrollment-outcome="closed">
        {t('nodeEnrollment.outcome.closed')}
      </span>
    )
  }
  return revealButton
}

function RevealedToken({
  revealed,
  onHide,
}: {
  readonly revealed: EnrollmentTokenReveal
  readonly onHide: () => void
}): ReactNode {
  const copy = async (): Promise<void> => {
    if (await copyToClipboard(revealed.token)) {
      toast.success(t('infra.enroll.token.copied'))
    } else {
      toast.error(t('infra.enroll.token.copyFailed'))
    }
  }
  return (
    <section
      aria-label={t('infra.enroll.token.region')}
      className="secret flex flex-col gap-3 rounded-md border border-warning-500 bg-warning-200 p-4"
    >
      <div aria-live="polite" className="flex flex-col gap-1">
        <p className="text-sm font-medium text-foreground">{t('infra.enroll.token.title')}</p>
        <p className="text-sm text-foreground-light">{t('infra.enroll.token.once')}</p>
        <p className="text-sm text-foreground-light">
          {t('infra.enroll.token.expires')}{' '}
          <ObservedTime observedAt={revealed.expiresAt} withDate />
        </p>
      </div>
      <code
        id="enrollment-token"
        className="once select-all break-all rounded-sm bg-surface-100 px-2 py-1 font-mono text-sm text-foreground"
      >
        {revealed.token}
      </code>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="default" size="small" onClick={() => void copy()}>
          {t('infra.enroll.token.copy')}
        </Button>
        <Button type="button" variant="text" size="small" onClick={onHide}>
          {t('infra.enroll.token.hide')}
        </Button>
      </div>
      <Admonition type="default" title={t('infra.enroll.commands.title')}>
        <p className="text-sm">{t('infra.enroll.commands.body')}</p>
        <pre className="mt-2 overflow-x-auto rounded-sm bg-surface-100 p-2 font-mono text-xs">
          {ENROLL_COMMANDS.join('\n')}
        </pre>
      </Admonition>
    </section>
  )
}
