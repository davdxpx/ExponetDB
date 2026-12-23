import { Button } from '@exponetdb/ui'
import {
  ConfirmDialog,
  type KeyValueItem,
  KeyValueList,
  LifecycleAction,
  LifecycleSection,
  TimestampInfo,
  TypedConfirmDialog,
  UntrustedName,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { ApiError } from '../../lib/api/errors.ts'
import { usePlanAction } from '../../lib/api/plan-action.ts'
import { t } from '../../lib/i18n/i18n.ts'
import { nounPhrase } from '../target/phrases.ts'
import { useAccessAction } from './actions.ts'
import { ApiKeySecret, type RevealedKey } from './api-key-secret.tsx'
import { toApiKeyRequest, toGrantRequest } from './authority.ts'
import { AuthorityForm } from './authority-form.tsx'
import { BindingForm } from './binding-form.tsx'
import { DetailSection } from './detail-frame.tsx'
import { ErasureImpact } from './erasure-impact.tsx'
import { Field, NativeSelect } from './fields.tsx'
import { accessKeys } from './keys.ts'
import { responsibleFailed } from './leaving.ts'
import { useSuccessors } from './leaving-choices.tsx'
import {
  type ApiKey,
  apiKeyLine,
  grantLine,
  keySummary,
  type MachineGrant,
  restrictionsLine,
  type ServiceAccount,
  targetsText,
} from './model.ts'
import { identityBindingsQuery, peopleKeys } from './people-keys.ts'
import { type Identity, identityName, reasonBody } from './people-model.ts'
import { Bindings } from './person-card.tsx'
import { PublicKeysForm } from './public-keys-form.tsx'
import { ReasonField } from './reason-field.tsx'
import { ActionFailed, actionFailed, type StatusLine } from './status.tsx'

/** Whether the responsible person can no longer answer for the account. */
const responsibleGone = (account: ServiceAccount): boolean =>
  account.responsibleState !== undefined && account.responsibleState !== 'active'

/**
 * The body of one service account's page (`article[data-service]`, identity.md §5): its key
 * facts, its client and public keys, its machine grant, its API keys, and the lifecycle block of
 * the account itself last. Every change needs `access.manage` and a fresh proof; a new API key's
 * secret is shown once here (`#api-key-secret`) and held by the page, not here, so a refresh of
 * the read cannot drop or repeat it.
 *
 * Disabling is inline (a confirmation with an optional audit reason and a fresh proof); enabling
 * again and erasing are plans, and erasing asks for the account's name to be typed and states
 * what the erasure removes. The responsible person is shown by name, with a link to their page,
 * when their read gave one, else by ID.
 */
export interface ServiceAccountCardProps {
  readonly account: ServiceAccount
  /** The responsible person, when their read has them. */
  readonly responsible: Identity | undefined
  readonly line: StatusLine
  readonly canManage: boolean
  /** The secret to show once, when it belongs to this account. */
  readonly revealed: RevealedKey | null
  readonly onCreated: (revealed: RevealedKey) => void
  readonly onHideSecret: () => void
  readonly onRevoked: (keyId: string) => void
}

export function ServiceAccountDetail({
  account,
  responsible,
  line,
  canManage,
  revealed,
  onCreated,
  onHideSecret,
  onRevoked,
}: ServiceAccountCardProps): ReactNode {
  const action = useAccessAction()
  const Link = useLinkComponent()
  const roles = useQuery(identityBindingsQuery(action.client, account.id))
  const params = { identityId: account.id }
  const active = account.state === 'active'
  const activeGrant = account.grants.some((grant) => grant.state === 'active')
  const facts: KeyValueItem[] = [
    {
      id: 'label',
      label: t('access.service.label'),
      value: <UntrustedName name={account.label} mono label={t('access.service.label')} />,
    },
    {
      id: 'responsible',
      label: t('access.service.responsible'),
      value: (
        <span className="flex flex-col gap-1">
          {responsible === undefined ? (
            <code className="font-mono text-xs">{account.responsibleIdentityId}</code>
          ) : (
            <Link
              href={`/access/people/${responsible.id}`}
              className="text-foreground underline focus-ring"
            >
              <UntrustedName
                name={identityName(responsible)}
                label={t('access.service.responsible')}
              />
            </Link>
          )}
          {account.state === 'active' && responsibleGone(account) ? (
            <span role="alert" className="text-xs text-foreground" data-responsible-gone>
              {t('access.service.responsible.gone')}
            </span>
          ) : null}
          {(account.undecidedCredentialsOf ?? []).length === 0 ? null : (
            <span role="alert" className="text-xs text-foreground" data-undecided>
              {t('access.service.undecided')}{' '}
              {(account.undecidedCredentialsOf ?? []).map((id) => (
                <Link
                  key={id}
                  href={`/access/people/${id}`}
                  className="mr-2 font-mono underline focus-ring"
                >
                  {id}
                </Link>
              ))}
            </span>
          )}
        </span>
      ),
      copyText: account.responsibleIdentityId,
    },
    {
      id: 'id',
      label: t('access.service.id'),
      value: <code className="font-mono text-xs">{account.id}</code>,
      copyText: account.id,
    },
    {
      id: 'created',
      label: t('access.service.created'),
      value: <TimestampInfo timestamp={account.createdAt} />,
    },
    {
      id: 'client',
      label: t('access.service.client'),
      value:
        account.client === null ? (
          <span className="text-foreground-lighter">{t('access.service.client.none')}</span>
        ) : (
          <code className="font-mono text-xs">{account.client.clientId}</code>
        ),
    },
    {
      id: 'keys',
      label: t('access.service.keys'),
      value:
        account.client === null || account.client.keys.length === 0 ? (
          <span className="text-foreground-lighter">{t('access.service.keys.none')}</span>
        ) : (
          <span className="font-mono text-xs">
            {account.client.keys.map(keySummary).join(', ')}
          </span>
        ),
    },
  ]

  return (
    <article className={`state-${account.state} flex flex-col gap-10`} data-service={account.id}>
      <DetailSection id="service-facts" title={t('access.detail.facts')}>
        <KeyValueList items={facts} />
      </DetailSection>

      <DetailSection
        id="service-roles"
        title={t('people.bindings.title')}
        description={t('access.service.roles.description')}
      >
        <Bindings
          bindings={roles.data?.items}
          line={line}
          canManage={canManage && account.state !== 'erased'}
          partial={roles.data?.nextCursor != null}
          holder={account.displayName ?? account.label}
          emptyText={
            account.state === 'erased'
              ? t('access.bindings.none.erased')
              : t('access.service.roles.none')
          }
        />
        {canManage && active ? <BindingForm identityId={account.id} line={line} /> : null}
      </DetailSection>

      <DetailSection
        id="service-keys"
        title={t('access.service.keys.title')}
        description={t('access.service.keys.description')}
      >
        {canManage && active ? <PublicKeysForm account={account} line={line} /> : null}
      </DetailSection>

      <DetailSection
        id="service-grants"
        title={t('access.service.grants.title')}
        description={t('access.service.grants.description')}
      >
        {account.grants.length === 0 ? (
          <p className="text-sm text-foreground-lighter">{t('access.service.grants.none')}</p>
        ) : (
          <ul className="list flex flex-col gap-2 text-sm">
            {account.grants.map((grant) => (
              <GrantRow key={grant.id} grant={grant} canManage={canManage} line={line} />
            ))}
          </ul>
        )}
        {canManage && active ? (
          account.client === null ? (
            <p className="text-sm text-foreground-lighter">
              {t('access.service.grants.needsClient')}
            </p>
          ) : (
            <AuthorityForm
              kind="grant"
              submitLabel={t('access.service.grant.submit')}
              confirm={
                activeGrant
                  ? {
                      title: t('access.service.grant.replace.title'),
                      description: t('access.service.grant.replace.body'),
                      actionLabel: t('access.service.grant.replace.action'),
                    }
                  : undefined
              }
              onSend={async (values) => {
                line.clear()
                await action.run(
                  () =>
                    action.client.operation('createMachineGrant', {
                      params,
                      body: toGrantRequest(values),
                    }),
                  accessKeys.serviceAccounts,
                )
                line.say(t('access.service.grant.done'))
              }}
              onError={line.fail}
              toFailure={actionFailed}
            />
          )
        ) : null}
      </DetailSection>

      <DetailSection
        id="service-api-keys"
        title={t('access.service.apiKeys.title')}
        description={t('access.service.apiKeys.description')}
      >
        {account.apiKeys.length === 0 ? (
          <p className="text-sm text-foreground-lighter">{t('access.service.apiKeys.none')}</p>
        ) : (
          <ul className="list flex flex-col gap-2">
            {account.apiKeys.map((key) => (
              <ApiKeyRow
                key={key.id}
                apiKey={key}
                canManage={canManage}
                onRevoke={async () => {
                  line.clear()
                  try {
                    await action.run(
                      () =>
                        action.client.operation('revokeApiKey', {
                          params: { keyId: key.id },
                          body: {},
                        }),
                      accessKeys.serviceAccounts,
                    )
                  } catch (error) {
                    throw actionFailed(error)
                  }
                  onRevoked(key.id)
                  line.say(t('access.service.apiKey.revoke.done'))
                }}
              />
            ))}
          </ul>
        )}
        {canManage && active ? (
          <AuthorityForm
            kind="apiKey"
            submitLabel={t('access.service.apiKey.submit')}
            onSend={async (values) => {
              line.clear()
              const created = await action.change(() =>
                action.client.operation('createApiKey', {
                  params,
                  body: toApiKeyRequest(values),
                }),
              )
              // The secret goes to the page's state only, at once; the list holds the key without it.
              onCreated({ accountId: account.id, keyId: created.apiKey.id, secret: created.secret })
              line.say(t('access.service.apiKey.done'))
              void action.refresh(accessKeys.serviceAccounts)
            }}
            onError={line.fail}
          />
        ) : null}
        {revealed !== null && revealed.accountId === account.id ? (
          <ApiKeySecret revealed={revealed} onHide={onHideSecret} />
        ) : null}
      </DetailSection>

      {canManage ? <AccountActions account={account} line={line} /> : null}
    </article>
  )
}

function ApiKeyRow({
  apiKey,
  canManage,
  onRevoke,
}: {
  readonly apiKey: ApiKey
  readonly canManage: boolean
  readonly onRevoke: () => Promise<void>
}): ReactNode {
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-sm text-foreground">
          {apiKey.label === null ? (
            <code className="font-mono text-xs">{apiKey.id}</code>
          ) : (
            <UntrustedName name={apiKey.label} label={t('access.service.apiKey.name')} />
          )}
        </span>
        <span className="meta font-mono text-xs text-foreground-light">{apiKeyLine(apiKey)}</span>
        <span className="restriction text-xs text-foreground-light">
          {restrictionsLine(apiKey.restrictions)}
        </span>
      </span>
      {canManage && apiKey.state === 'active' ? (
        <ConfirmDialog
          trigger={
            <Button
              type="button"
              variant="text"
              size="tiny"
              aria-label={t('access.service.apiKey.revoke.label', { key: apiKey.id })}
            >
              {t('access.service.apiKey.revoke')}
            </Button>
          }
          title={t('access.service.apiKey.revoke.title')}
          description={t('access.service.apiKey.revoke.body')}
          actionLabel={t('access.service.apiKey.revoke.action')}
          destructive
          onConfirm={onRevoke}
        />
      ) : null}
    </li>
  )
}

/**
 * A machine grant of the account: its scopes, tiers and expiry, where it may
 * act, and, while it is active, the way to end it at once (an optional
 * reason is kept in the audit, permanently). Revoking ends every token of the
 * grant, as on the Connected applications page.
 */
function GrantRow({
  grant,
  canManage,
  line,
}: {
  readonly grant: MachineGrant
  readonly canManage: boolean
  readonly line: StatusLine
}): ReactNode {
  const action = useAccessAction()
  const reasonId = useId()
  const [reason, setReason] = useState('')
  return (
    <li
      className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1"
      data-machine-grant={grant.id}
    >
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="font-mono text-xs text-foreground">{grantLine(grant)}</span>
        <span className="restriction text-xs text-foreground-light">
          {targetsText(grant.restrictions)}
        </span>
      </span>
      {canManage && grant.state === 'active' ? (
        <ConfirmDialog
          trigger={
            <Button
              type="button"
              variant="text"
              size="tiny"
              aria-label={t('access.service.grant.revoke.label', { id: grant.id })}
            >
              {t('access.service.grant.revoke')}
            </Button>
          }
          title={t('access.service.grant.revoke.title')}
          description={t('access.service.grant.revoke.body')}
          actionLabel={t('access.service.grant.revoke.action')}
          destructive
          onOpenChange={(open) => {
            if (!open) setReason('')
          }}
          onConfirm={async () => {
            line.clear()
            try {
              await action.run(
                () =>
                  action.client.operation('revokeGrant', {
                    params: { grantId: grant.id },
                    body: reasonBody(reason),
                  }),
                accessKeys.serviceAccounts,
              )
            } catch (error) {
              throw actionFailed(error)
            }
            setReason('')
            // The same grant is on the Connected applications page: that list is read again too.
            void action.refresh(peopleKeys.grantsAll)
            line.say(t('access.service.grant.revoke.done'))
          }}
        >
          <ReasonField id={reasonId} value={reason} onChange={setReason} maxLength={500} />
        </ConfirmDialog>
      ) : null}
    </li>
  )
}

/**
 * The lifecycle block of the account, as a person's page has it: disable at once (confirmation,
 * optional reason, fresh proof), plan enabling again, plan erasing with the account's name typed
 * and what the erasure removes stated. Plans open their review page; nothing changes until a plan
 * is approved and applied there. An erased account has no action left.
 */
function AccountActions({
  account,
  line,
}: {
  readonly account: ServiceAccount
  readonly line: StatusLine
}): ReactNode {
  const action = useAccessAction()
  const createPlan = usePlanAction()
  const reasonId = useId()
  const [reason, setReason] = useState('')
  const params = { identityId: account.id }
  // An empty name cannot be typed: the audit label stands in for it.
  const typedName =
    account.displayName !== null && account.displayName !== '' ? account.displayName : account.label
  const activeKeys = account.apiKeys.filter((key) => key.state === 'active').length

  const plan = async (create: () => Promise<{ readonly id: string }>): Promise<void> => {
    line.clear()
    try {
      await createPlan(create)
    } catch (error) {
      throw actionFailed(error)
    }
  }

  return (
    <LifecycleSection
      id="service-lifecycle"
      title={t('access.lifecycle.title')}
      description={t('access.service.lifecycle.description')}
      empty={t('access.lifecycle.erased')}
    >
      {account.state === 'erased' ? null : <ChangeResponsible account={account} line={line} />}
      {account.state === 'active' || account.state === 'invited' ? (
        <LifecycleAction
          title={t('access.service.disable')}
          description={t('access.service.disable.body')}
          action={
            <ConfirmDialog
              trigger={
                <Button type="button" variant="danger" size="small">
                  {t('access.service.disable')}
                </Button>
              }
              title={t('access.service.disable.title')}
              description={t('access.service.disable.body')}
              actionLabel={t('access.service.disable.action')}
              destructive
              onOpenChange={(open) => {
                if (!open) setReason('')
              }}
              onConfirm={async () => {
                line.clear()
                try {
                  await action.run(
                    () =>
                      action.client.operation('disableIdentity', {
                        params,
                        body: reasonBody(reason),
                      }),
                    accessKeys.serviceAccounts,
                  )
                } catch (error) {
                  throw actionFailed(error)
                }
                setReason('')
                void action.refresh(peopleKeys.identities)
                line.say(t('access.service.disable.done'))
              }}
            >
              <ReasonField id={reasonId} value={reason} onChange={setReason} maxLength={1000} />
            </ConfirmDialog>
          }
        />
      ) : null}
      {account.state === 'disabled' ? (
        <LifecycleAction
          title={t('access.service.enable')}
          description={t('access.service.enable.body')}
          action={
            <ConfirmDialog
              trigger={
                <Button type="button" variant="default" size="small">
                  {t('access.service.enable')}
                </Button>
              }
              title={t('access.service.enable.title')}
              description={t('access.service.enable.body')}
              actionLabel={t('access.service.enable.action')}
              onConfirm={() =>
                plan(() =>
                  action.client
                    .operation('planIdentityEnable', { params, body: {} })
                    .catch((error: unknown) => {
                      if (error instanceof ApiError && error.code === 'RESPONSIBLE_NOT_ELIGIBLE') {
                        throw new ActionFailed(error.code, t('access.service.enable.nobody'))
                      }
                      throw error
                    }),
                )
              }
            />
          }
        />
      ) : null}
      {account.state === 'erased' ? null : (
        <LifecycleAction
          title={t('access.service.erase')}
          description={t('access.service.erase.body')}
          action={
            <TypedConfirmDialog
              trigger={
                <Button type="button" variant="danger" size="small">
                  {t('access.service.erase')}
                </Button>
              }
              title={t('access.service.erase.title')}
              description={t('access.service.erase.body')}
              actionLabel={t('access.service.erase.action')}
              destructive
              expectedText={typedName}
              expectedTextName={nounPhrase('access.service.erase.typed')}
              resetKey={account.id}
              onConfirm={() =>
                plan(() => action.client.operation('planIdentityErasure', { params, body: {} }))
              }
            >
              <ErasureImpact identityId={account.id} kind="service" activeApiKeys={activeKeys} />
            </TypedConfirmDialog>
          }
        />
      )}
    </LifecycleSection>
  )
}

/** Names another responsible person: when somebody takes the account over, or when the person is gone. */
function ChangeResponsible({
  account,
  line,
}: {
  readonly account: ServiceAccount
  readonly line: StatusLine
}): ReactNode {
  const action = useAccessAction()
  const id = useId()
  const successors = useSuccessors(account.responsibleIdentityId)
  const [person, setPerson] = useState('')
  const [reason, setReason] = useState('')
  const reset = () => {
    setPerson('')
    setReason('')
  }
  return (
    <LifecycleAction
      title={t('access.service.responsible.change')}
      description={t('access.service.responsible.change.body')}
      action={
        <ConfirmDialog
          trigger={
            <Button type="button" variant="default" size="small">
              {t('access.service.responsible.change')}
            </Button>
          }
          title={t('access.service.responsible.change')}
          description={t('access.service.responsible.change.body')}
          actionLabel={t('access.service.responsible.change.action')}
          onOpenChange={(open) => {
            if (!open) reset()
          }}
          onConfirm={async () => {
            line.clear()
            if (person === '') {
              throw new ActionFailed('VALIDATION_FAILED', t('access.service.responsible.choose'))
            }
            try {
              await action.run(
                () =>
                  action.client.operation('changeServiceAccountResponsible', {
                    params: { identityId: account.id },
                    body: { responsibleIdentityId: person, ...reasonBody(reason) },
                  }),
                accessKeys.serviceAccounts,
              )
            } catch (error) {
              throw responsibleFailed(error)
            }
            reset()
            line.say(t('access.service.responsible.changed'))
          }}
        >
          <Field id={`${id}-person`} label={t('access.service.responsible')}>
            <NativeSelect
              id={`${id}-person`}
              value={person}
              options={[{ value: '', label: t('people.leaving.choose') }, ...successors.options]}
              onChange={(event) => setPerson(event.target.value)}
            />
          </Field>
          {successors.gap === undefined ? null : (
            <p role="status" className="m-0 text-sm text-foreground-light" data-people-gap>
              {successors.gap}
            </p>
          )}
          <ReasonField id={`${id}-reason`} value={reason} onChange={setReason} maxLength={1000} />
        </ConfirmDialog>
      }
    />
  )
}
