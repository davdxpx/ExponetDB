import type { AccessRole, CredentialView } from '@exponetdb/sdk/operations'
import {
  Button,
  copyToClipboard,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  toast,
} from '@exponetdb/ui'
import { DeadlineTime, formatUtc, KeyValueList, useLinkComponent } from '@exponetdb/ui-patterns'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { InterstitialLayout } from '../../layouts/interstitial-layout.tsx'
import { useApi } from '../../lib/api/context.tsx'
import { ApiError } from '../../lib/api/errors.ts'
import { withReauth } from '../../lib/api/reauth.ts'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { credentialTarget } from '../../lib/navigation/links.ts'
import { useFragmentBinding } from '../approvals/fragment-binding.ts'
import { clusterQuery } from '../infrastructure/keys.ts'
import { clusterPath } from '../infrastructure/model.ts'
import { isScramSafePassword, scramSha256Verifier } from '../infrastructure/scram.ts'
import {
  ACCESS_ROLES,
  credentialKeys,
  credentialListQuery,
  isAccessRole,
  latestOf,
} from './keys.ts'

/**
 * The password of one of ExponetDB's roles on an external cluster
 * (`/credentials#cluster=cls_…[&role=…]`, credentials-and-roles.md §5): the
 * person set the password on the cluster (psql `\password`, or a SCRAM
 * verifier) and enters the same password here once. Write-only: the page
 * never shows a password, keeps it out of React state and the query cache,
 * empties both fields before the request is sent, checks the two match and
 * have at least 16 characters (nothing is sent otherwise), and sends it
 * through `withReauth` (a fresh passkey or authenticator proof). The CLI
 * (`exponetdb cluster credential submit`) opens the page and watches the
 * state. Another fragment reloads the page.
 */
export const MIN_PASSWORD_LENGTH = 16
export const MAX_PASSWORD_LENGTH = 256

export function CredentialsPage(): ReactNode {
  const fragment = useFragmentBinding()
  const [target] = useState(() => credentialTarget(fragment))
  if (target === undefined) {
    return (
      <InterstitialLayout title={t('credentials.title')}>
        <p id="credentials-missing" className="px-6 pb-6 text-center text-sm">
          {t('credentials.missing')}
        </p>
      </InterstitialLayout>
    )
  }
  return (
    <CredentialForm
      cluster={target.cluster}
      initialRole={isAccessRole(target.role) ? target.role : 'observer'}
    />
  )
}

interface Message {
  readonly kind: 'status' | 'alert'
  readonly text: string
}

/**
 * The role ExponetDB logs in as on the cluster (bootstrap.md §5; `ROLE_NAMES` of the PostgreSQL
 * adapter, which the Web App does not import).
 */
export function clusterRoleName(role: AccessRole): string {
  return `exponetdb_${role}`
}

/**
 * The statement a person runs on the cluster to set the password they just typed, with the
 * verifier the browser derived (maturation DBX, UXT-2 F6/F7): the password itself never goes into
 * a SQL client's history or the server log. The verifier is not the password, and the page shows
 * it only until it is hidden or left.
 */
export function alterRoleStatement(roleName: string, verifier: string): string {
  return `ALTER ROLE ${roleName} PASSWORD '${verifier}';`
}

/** A shown statement, bound to the version it was derived for (REV-DBX P2-2). */
interface Statement {
  readonly credentialId: string
  readonly version: number
  readonly text: string
}

/** The text of a refused submission: the registry's reason in words where it names one. */
function refusalText(error: unknown): string {
  if (error instanceof ApiError && error.code === 'REGISTRY_CONFLICT') {
    const details = error.details as { readonly reason?: unknown } | undefined
    if (details?.reason === 'cluster_not_confirmed') return t('credentials.refused.notConfirmed')
    if (details?.reason === 'cluster_retired') return t('credentials.refused.retired')
  }
  return describeError(error)
}

function stateLine(
  credential: CredentialView | undefined,
  truncated: boolean,
  active: CredentialView | undefined,
): string {
  if (credential === undefined) {
    return truncated ? t('credentials.state.notListed') : t('credentials.state.none')
  }
  if (credential.state === 'pending' && active !== undefined && active !== credential) {
    // A staged rotation: the new version waits for the change on the cluster (registry
    // credentials.ts); the active one keeps working until then.
    return t('credentials.state.waiting', {
      version: credential.version,
      active: active.version,
    })
  }
  const at = credential.verifiedAt ?? credential.submittedAt
  const time = formatUtc(at) ?? at
  if (credential.state === 'failed') {
    return credential.failureCode === null
      ? t('credentials.state.failedNoCode', { version: credential.version, time })
      : t('credentials.state.failed', {
          version: credential.version,
          code: credential.failureCode,
          time,
        })
  }
  return t('credentials.state.version', {
    version: credential.version,
    state: credential.state,
    time,
  })
}

function CredentialForm({
  cluster,
  initialRole,
}: {
  readonly cluster: string
  readonly initialRole: AccessRole
}): ReactNode {
  const { client, confirmIdentity } = useApi()
  const queryClient = useQueryClient()
  const list = useQuery(credentialListQuery(client, cluster))
  const [role, setRole] = useState<AccessRole>(initialRole)
  const [mine, setMine] = useState<readonly CredentialView[]>([])
  const [message, setMessage] = useState<Message | null>(null)
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const passwordRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLInputElement>(null)
  const hintId = useId()

  const clusterRead = useQuery(clusterQuery(client, cluster))
  const Link = useLinkComponent()
  const [statement, setStatement] = useState<Statement | null>(null)
  const [statementGone, setStatementGone] = useState<string | null>(null)
  const latest = latestOf([...(list.data?.items ?? []), ...mine], role)
  const active = (list.data?.items ?? []).find(
    (item) => item.accessRole === role && item.state === 'active',
  )
  const rotating = active !== undefined
  // How a new password reaches this cluster comes from the server (REV-DBX P2-1): staged on an
  // external cluster, through the node on an agent-managed one. Unknown until the list is read.
  const mode = list.data?.handOver?.mode
  const staged = rotating && mode === 'staged'
  const throughNode = rotating && mode === 'node'
  // R2-3: with the node offline, a person may hand a password over by hand, in the first-password
  // order (set on the cluster first; not staged on a node-managed cluster).
  const [manual, setManual] = useState(false)
  const showFields = !rotating || staged || (throughNode && manual)
  const roleName = active?.roleName ?? latest?.roleName ?? clusterRoleName(role)
  // The statement lives only while its version waits (REV-DBX P2-2): activated, superseded or
  // expired, it is hidden at once, with a note never to run it.
  const bound =
    statement === null
      ? undefined
      : (list.data?.items ?? []).find((item) => item.id === statement.credentialId)
  useEffect(() => {
    if (statement === null || bound === undefined || bound.state === 'pending') return
    setStatement(null)
    setStatementGone(
      t('credentials.statement.gone', { version: statement.version, state: bound.state }),
    )
  }, [statement, bound])
  // Before the confirmation only the observer can be handed over (the registry refuses the rest).
  const confirmed = clusterRead.data?.state === 'active'
  const unconfirmed = clusterRead.data !== undefined && !confirmed
  const state = list.isError
    ? t('credentials.state.readFailed', { reason: describeError(list.error) })
    : list.data === undefined && latest === undefined
      ? t('credentials.state.reading')
      : stateLine(latest, list.data?.truncated === true, active)
  const clusterHref = clusterPath(cluster)

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (inFlight.current) return
    const value = passwordRef.current?.value ?? ''
    const repeated = confirmRef.current?.value ?? ''
    // Both fields are emptied before anything else happens, so nothing is left in them.
    if (passwordRef.current !== null) passwordRef.current.value = ''
    if (confirmRef.current !== null) confirmRef.current.value = ''
    if (value !== repeated) {
      setMessage({ kind: 'alert', text: t('credentials.mismatch') })
      return
    }
    if (value.length < MIN_PASSWORD_LENGTH) {
      setMessage({ kind: 'alert', text: t('credentials.short') })
      return
    }
    const forRole = role
    inFlight.current = true
    setBusy(true)
    setMessage(null)
    setStatement(null)
    setStatementGone(null)
    // The verifier for the cluster statement is derived before the request, from the same value;
    // nothing but the verifier is kept (printable ASCII only, scram.ts). Only for a staged rotation.
    const forName = roleName
    const derived =
      staged && isScramSafePassword(value)
        ? scramSha256Verifier(value).then(
            (verifier) => alterRoleStatement(forName, verifier),
            () => null,
          )
        : Promise.resolve(null)
    withReauth(client, confirmIdentity, () =>
      client.operation('submitClusterCredential', {
        params: { clusterId: cluster, role: forRole },
        body: { password: value },
      }),
    )
      .then(
        (submitted) => {
          setMine((earlier) => [...earlier, submitted])
          setMessage({
            kind: 'status',
            text: t('credentials.done', { version: submitted.version, role: forRole }),
          })
          void derived.then((text) =>
            setStatement(
              text === null
                ? null
                : { credentialId: submitted.id, version: submitted.version, text },
            ),
          )
          void queryClient.invalidateQueries({ queryKey: credentialKeys.list(cluster) })
        },
        (error: unknown) => setMessage({ kind: 'alert', text: refusalText(error) }),
      )
      .finally(() => {
        inFlight.current = false
        setBusy(false)
      })
  }

  return (
    <InterstitialLayout
      title={t('credentials.title')}
      description={t('credentials.description')}
      width="wide"
    >
      <section
        id="credentials"
        aria-label={t('credentials.title')}
        className="flex flex-col gap-4 px-6 pb-6"
      >
        <KeyValueList
          layout="stacked"
          items={[
            {
              id: 'cluster',
              label: t('credentials.cluster'),
              value: (
                <span className="flex flex-col gap-0.5">
                  {clusterRead.data === undefined ? null : (
                    <span id="credential-cluster-name" className="text-sm">
                      {clusterRead.data.displayName}
                    </span>
                  )}
                  <code id="credential-cluster" className="font-mono text-xs">
                    {cluster}
                  </code>
                  {clusterHref === undefined ? null : (
                    <Link href={clusterHref} className="text-xs text-primary underline focus-ring">
                      {t('credentials.cluster.open')}
                    </Link>
                  )}
                </span>
              ),
            },
          ]}
        />
        <section aria-labelledby="credential-steps-title" className="flex flex-col gap-1 text-sm">
          <h2 id="credential-steps-title" className="font-medium">
            {staged
              ? // UXT-2 round 2 F-N5: right after the first observer password the next step is the
                // confirmation, not a rotation; the rotation is offered as optional.
                unconfirmed
                ? t('credentials.rotate.titleOptional')
                : t('credentials.rotate.title')
              : throughNode
                ? t('credentials.node.title')
                : rotating
                  ? t('credentials.state.reading')
                  : t('credentials.first.title')}
          </h2>
          {throughNode ? (
            <p data-credential-steps="node">
              {t('credentials.node.body', { role: roleName })}{' '}
              {clusterHref === undefined ? null : (
                <Link
                  href={`${clusterHref}#cluster-credentials`}
                  className="text-primary underline focus-ring"
                >
                  {t('credentials.node.link')}
                </Link>
              )}
            </p>
          ) : null}
          {throughNode ? (
            <details className="text-sm" data-node-offline="" open={manual}>
              <summary className="cursor-pointer focus-ring">
                {t('credentials.offline.title')}
              </summary>
              <ol className="list-decimal flex flex-col gap-1 pl-5 pt-1">
                {(
                  [
                    'credentials.offline.1',
                    'credentials.offline.2',
                    'credentials.offline.3',
                  ] as const
                ).map((key) => (
                  <li key={key}>{t(key, { role: roleName, min: MIN_PASSWORD_LENGTH })}</li>
                ))}
              </ol>
              {manual ? null : (
                <Button type="button" variant="default" size="tiny" onClick={() => setManual(true)}>
                  {t('credentials.offline.action')}
                </Button>
              )}
            </details>
          ) : rotating && !staged ? null : (
            <ol
              className="list-decimal flex flex-col gap-1 pl-5"
              data-credential-steps={staged ? 'rotate' : 'first'}
            >
              {(staged
                ? ([
                    'credentials.rotate.1',
                    'credentials.rotate.2',
                    'credentials.rotate.3',
                  ] as const)
                : (['credentials.first.1', 'credentials.first.2', 'credentials.first.3'] as const)
              ).map((key) => (
                <li key={key}>{t(key, { role: roleName, min: MIN_PASSWORD_LENGTH })}</li>
              ))}
            </ol>
          )}
          {unconfirmed ? (
            <p className="text-foreground-light" data-credential-order="">
              {rotating ? t('credentials.order.next') : t('credentials.order')}
            </p>
          ) : null}
        </section>
        {/* The role and its state always show; the password fields only where the server says
            a hand-over reaches the cluster this way (REV-DBX P2-1). */}
        <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="credential-role">{t('credentials.role')}</Label>
            <Select
              value={role}
              onValueChange={(next) => {
                if (isAccessRole(next)) setRole(next)
              }}
              disabled={busy}
            >
              <SelectTrigger id="credential-role" aria-describedby="credential-state">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ACCESS_ROLES.map((r) => (
                  <SelectItem key={r} value={r} disabled={unconfirmed && r !== 'observer'}>
                    {unconfirmed && r !== 'observer'
                      ? t('credentials.role.afterConfirm', { role: r })
                      : r}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id="credential-state" className="text-sm text-foreground-light">
              {state}
            </p>
          </div>
          {!showFields ? null : (
            <>
              <p id={hintId} className="text-sm text-foreground-light">
                {t('credentials.hint', { min: MIN_PASSWORD_LENGTH })}
              </p>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="credential-password">{t('credentials.password')}</Label>
                <Input
                  id="credential-password"
                  ref={passwordRef}
                  name="password"
                  type="password"
                  autoComplete="new-password"
                  minLength={MIN_PASSWORD_LENGTH}
                  maxLength={MAX_PASSWORD_LENGTH}
                  spellCheck={false}
                  aria-describedby={hintId}
                  disabled={busy}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="credential-confirm">{t('credentials.confirm')}</Label>
                <Input
                  id="credential-confirm"
                  ref={confirmRef}
                  name="confirm"
                  type="password"
                  autoComplete="new-password"
                  minLength={MIN_PASSWORD_LENGTH}
                  maxLength={MAX_PASSWORD_LENGTH}
                  spellCheck={false}
                  disabled={busy}
                />
              </div>
              {statement === null ? null : (
                <section
                  aria-labelledby="credential-statement-title"
                  className="flex flex-col gap-2 rounded-md border border-default p-3"
                  data-credential-statement=""
                >
                  <h2 id="credential-statement-title" className="text-sm font-medium">
                    {t('credentials.statement.title')}
                  </h2>
                  <p className="text-sm text-foreground-light">
                    {t('credentials.statement.rotate', { version: statement.version })}
                  </p>
                  {bound?.waitUntil === null || bound?.waitUntil === undefined ? null : (
                    <p className="text-sm" data-statement-deadline="">
                      {t('credentials.statement.deadline', { version: statement.version })}{' '}
                      <DeadlineTime at={bound.waitUntil} withDate />
                    </p>
                  )}
                  <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-surface-200 p-2 font-mono text-xs">
                    {statement.text}
                  </pre>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="default"
                      size="tiny"
                      onClick={() => {
                        void copyToClipboard(statement.text).then((ok) =>
                          ok ? toast.success(t('credentials.statement.copied')) : undefined,
                        )
                      }}
                    >
                      {t('credentials.statement.copy')}
                    </Button>
                    <Button
                      type="button"
                      variant="text"
                      size="tiny"
                      onClick={() => setStatement(null)}
                    >
                      {t('credentials.statement.hide')}
                    </Button>
                  </div>
                </section>
              )}
              {/* Live regions stay in the page while empty, so a new message is announced. */}
              <div className="flex flex-col">
                <p className="status text-sm" role="status">
                  {message?.kind === 'status' ? message.text : ''}
                </p>
                <p className="alert text-sm text-destructive" role="alert">
                  {message?.kind === 'alert' ? message.text : ''}
                </p>
              </div>
              <div>
                <Button
                  id="credential-submit"
                  type="submit"
                  variant="primary"
                  size="small"
                  loading={busy}
                >
                  {t('credentials.submit')}
                </Button>
              </div>
            </>
          )}
        </form>
        {statementGone === null ? null : (
          <p className="text-sm text-warning" role="status" data-statement-gone="">
            {statementGone}
          </p>
        )}
      </section>
    </InterstitialLayout>
  )
}
