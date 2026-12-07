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
} from '@exponetdb/ui-patterns'
import { type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { usePlanAction } from '../../lib/api/plan-action.ts'
import { t } from '../../lib/i18n/i18n.ts'
import { nounPhrase } from '../target/phrases.ts'
import { useAccessAction } from './actions.ts'
import { BindingForm } from './binding-form.tsx'
import { DetailSection } from './detail-frame.tsx'
import { ErasureImpact } from './erasure-impact.tsx'
import { type RevealedInvitation, revealedOf } from './invitation-link.tsx'
import { peopleKeys } from './people-keys.ts'
import {
  factorParts,
  type Identity,
  type RoleBinding,
  reasonBody,
  roleLabel,
  scopeText,
} from './people-model.ts'
import { ReasonField } from './reason-field.tsx'
import { actionFailed, type StatusLine } from './status.tsx'

/**
 * The body of one person's page (`article[data-identity]`): address as untrusted text, factors
 * and times as key facts, the active role bindings with their scope and the form for a new one,
 * and the lifecycle block last. Binding, unbinding, enabling and erasing are plans (the review
 * page opens); disabling and a new invitation link are inline changes with a confirmation and
 * re-authentication, as the API defines them. Erasing asks for the person's name to be typed and
 * states what the erasure removes.
 */
export interface PersonCardProps {
  readonly identity: Identity
  /** The person's active bindings, or undefined when the binding read failed or is loading. */
  readonly bindings: readonly RoleBinding[] | undefined
  /** The binding read was cut at its bound (more bindings exist than were read). */
  readonly bindingsPartial?: boolean
  readonly line: StatusLine
  readonly canManage: boolean
  /** The card is the signed-in person's own. */
  readonly isYou: boolean
  readonly onRevealed: (revealed: RevealedInvitation) => void
}

export function PersonDetail({
  identity,
  bindings,
  bindingsPartial = false,
  line,
  canManage,
  isYou,
  onRevealed,
}: PersonCardProps): ReactNode {
  const facts: KeyValueItem[] = [
    {
      id: 'email',
      label: t('people.email'),
      value:
        identity.email === null ? (
          <span className="text-foreground-lighter">{t('people.email.none')}</span>
        ) : (
          <UntrustedName name={identity.email} mono label={t('people.email')} />
        ),
    },
    {
      id: 'id',
      label: t('people.id'),
      value: <code className="font-mono text-xs">{identity.id}</code>,
      copyText: identity.id,
    },
    {
      id: 'factors',
      label: t('people.factors'),
      value: (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0" data-factors>
          {factorParts(identity.factors).map((part) => (
            <li key={part}>{part}</li>
          ))}
        </ul>
      ),
    },
    {
      id: 'created',
      label: t('people.created'),
      value: <TimestampInfo timestamp={identity.createdAt} />,
    },
    {
      id: 'activated',
      label: t('people.activated'),
      value:
        identity.activatedAt === null ? (
          <span className="text-foreground-lighter">{t('people.activated.never')}</span>
        ) : (
          <TimestampInfo timestamp={identity.activatedAt} />
        ),
    },
  ]
  const live = identity.state !== 'erased'

  return (
    <article className={`state-${identity.state} flex flex-col gap-10`} data-identity={identity.id}>
      <DetailSection id="person-facts" title={t('access.detail.facts')}>
        <KeyValueList items={facts} />
      </DetailSection>

      <DetailSection id="person-roles" title={t('people.bindings.title')}>
        <Bindings
          bindings={bindings}
          line={line}
          canManage={canManage && live && !isYou}
          partial={bindingsPartial}
          holder={identity.displayName ?? identity.email ?? identity.label}
          emptyText={
            identity.state === 'erased'
              ? t('access.bindings.none.erased')
              : identity.state === 'disabled'
                ? t('people.bindings.none.disabled')
                : undefined
          }
        />
        {canManage && (identity.state === 'active' || identity.state === 'invited') ? (
          <BindingForm identityId={identity.id} line={line} />
        ) : null}
      </DetailSection>

      {canManage && isYou ? (
        // Your own lifecycle is decided by another owner or administrator, never from here.
        <LifecycleSection
          id="person-lifecycle"
          title={t('access.lifecycle.title')}
          empty={t('people.lifecycle.self')}
        />
      ) : canManage ? (
        <PersonActions identity={identity} line={line} onRevealed={onRevealed} />
      ) : null}
    </article>
  )
}

/** The active role bindings of one identity (a person or a service account), each removable. */
export function Bindings({
  bindings,
  line,
  canManage,
  partial,
  holder,
  emptyText,
}: {
  readonly bindings: readonly RoleBinding[] | undefined
  readonly line: StatusLine
  readonly canManage: boolean
  /** The binding read stopped at its bound: a person with none read may still hold a role. */
  readonly partial: boolean
  /** Who holds the roles, named in the removal dialog. */
  readonly holder?: string
  /** What "no role" means for this identity (its kind and state); the person default otherwise. */
  readonly emptyText?: string
}): ReactNode {
  if (bindings === undefined) {
    return <p className="text-sm text-foreground-lighter">{t('people.bindings.unknown')}</p>
  }
  if (bindings.length === 0 && partial) {
    return <p className="text-sm text-foreground-lighter">{t('people.bindings.notAllRead')}</p>
  }
  if (bindings.length === 0) {
    return (
      <p className="text-sm text-foreground-lighter" data-bindings="none">
        {emptyText ?? t('people.bindings.none')}
      </p>
    )
  }
  return (
    <ul className="bindings flex flex-col gap-1">
      {bindings.map((binding) => (
        <BindingRow
          key={binding.id}
          binding={binding}
          line={line}
          canManage={canManage}
          {...(holder === undefined ? {} : { holder })}
        />
      ))}
    </ul>
  )
}

export function BindingRow({
  binding,
  line,
  canManage,
  who,
  holder,
}: {
  readonly binding: RoleBinding
  readonly line: StatusLine
  readonly canManage: boolean
  /** The person, when the row stands outside their card (the Roles page). */
  readonly who?: ReactNode
  /** Who holds the role, as text for the removal dialog (untrusted, shown as text only). */
  readonly holder?: string
}): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  return (
    <li
      className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1"
      data-binding={binding.id}
    >
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm text-foreground">
        {who}
        <span className="font-medium">{roleLabel(binding.roleId)}</span>
        <span className="font-mono text-xs text-foreground-light">{scopeText(binding.scope)}</span>
        {binding.expiresAt === null || binding.expiresAt === undefined ? null : (
          <span className="text-xs text-foreground-light" data-slot="binding-ends">
            {t('access.binding.untilLabel')} <TimestampInfo timestamp={binding.expiresAt} />
          </span>
        )}
      </span>
      {canManage ? (
        <ConfirmDialog
          trigger={
            <Button
              type="button"
              variant="text"
              size="tiny"
              aria-label={t('people.binding.remove.label', {
                role: roleLabel(binding.roleId),
                scope: scopeText(binding.scope),
              })}
            >
              {t('people.binding.remove')}
            </Button>
          }
          title={t('people.binding.remove.title')}
          description={
            <>
              <span data-slot="binding-removal-subject">
                {holder === undefined
                  ? t('people.binding.remove.what', {
                      role: roleLabel(binding.roleId),
                      scope: scopeText(binding.scope),
                    })
                  : t('people.binding.remove.whatWho', {
                      role: roleLabel(binding.roleId),
                      scope: scopeText(binding.scope),
                      who: holder,
                    })}
              </span>{' '}
              {t('people.binding.remove.body')}
            </>
          }
          actionLabel={t('people.binding.remove.action')}
          onConfirm={async () => {
            line.clear()
            try {
              await createPlan(() =>
                client.operation('planRoleBindingRemoval', { params: { bindingId: binding.id } }),
              )
            } catch (error) {
              throw actionFailed(error)
            }
          }}
        />
      ) : null}
    </li>
  )
}

function PersonActions({
  identity,
  line,
  onRevealed,
}: {
  readonly identity: Identity
  readonly line: StatusLine
  readonly onRevealed: (revealed: RevealedInvitation) => void
}): ReactNode {
  const action = useAccessAction()
  const createPlan = usePlanAction()
  const reasonId = useId()
  const [reason, setReason] = useState('')
  const params = { identityId: identity.id }
  // The name the person is known by; an address or the audit label stands in for a missing one.
  const typedName = identity.displayName ?? identity.email ?? identity.label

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
      id="person-lifecycle"
      title={t('access.lifecycle.title')}
      empty={t('access.lifecycle.erased')}
    >
      {identity.state === 'invited' ? (
        <LifecycleAction
          title={t('people.reissue')}
          description={t('people.reissue.body')}
          action={
            <ConfirmDialog
              trigger={
                <Button type="button" variant="default" size="small">
                  {t('people.reissue')}
                </Button>
              }
              title={t('people.reissue.title')}
              description={t('people.reissue.body')}
              actionLabel={t('people.reissue.action')}
              onConfirm={async () => {
                line.clear()
                try {
                  const invitation = await action.change(() =>
                    action.client.operation('reissueInvitation', { params, body: {} }),
                  )
                  onRevealed(revealedOf(invitation))
                } catch (error) {
                  throw actionFailed(error)
                }
                line.say(t('people.reissue.done'))
                void action.refresh(peopleKeys.identities)
              }}
            />
          }
        />
      ) : null}
      {identity.state === 'active' || identity.state === 'invited' ? (
        <LifecycleAction
          title={t('people.disable')}
          description={t('people.disable.body')}
          action={
            <ConfirmDialog
              trigger={
                <Button type="button" variant="danger" size="small">
                  {t('people.disable')}
                </Button>
              }
              title={t('people.disable.title')}
              description={t('people.disable.body')}
              actionLabel={t('people.disable.action')}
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
                    peopleKeys.identities,
                  )
                } catch (error) {
                  throw actionFailed(error)
                }
                setReason('')
                line.say(t('people.disable.done'))
              }}
            >
              <ReasonField id={reasonId} value={reason} onChange={setReason} maxLength={1000} />
            </ConfirmDialog>
          }
        />
      ) : null}
      {identity.state === 'disabled' ? (
        <LifecycleAction
          title={t('people.enable')}
          description={t('people.enable.body')}
          action={
            <ConfirmDialog
              trigger={
                <Button type="button" variant="default" size="small">
                  {t('people.enable')}
                </Button>
              }
              title={t('people.enable.title')}
              description={t('people.enable.body')}
              actionLabel={t('people.enable.action')}
              onConfirm={() =>
                plan(() => action.client.operation('planIdentityEnable', { params, body: {} }))
              }
            />
          }
        />
      ) : null}
      {identity.state === 'erased' ? null : (
        <LifecycleAction
          title={t('people.erase')}
          description={t('people.erase.body')}
          action={
            <TypedConfirmDialog
              trigger={
                <Button type="button" variant="danger" size="small">
                  {t('people.erase')}
                </Button>
              }
              title={t('people.erase.title')}
              description={t('people.erase.body')}
              actionLabel={t('people.erase.action')}
              destructive
              expectedText={typedName}
              expectedTextName={nounPhrase('people.erase.typed')}
              resetKey={identity.id}
              onConfirm={() =>
                plan(() => action.client.operation('planIdentityErasure', { params, body: {} }))
              }
            >
              <ErasureImpact identityId={identity.id} kind="person" />
            </TypedConfirmDialog>
          }
        />
      )}
    </LifecycleSection>
  )
}
