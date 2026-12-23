import { Checkbox, Label } from '@exponetdb/ui'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useId } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { inlineName } from '../consent/inline-name.ts'
import { NativeSelect } from './fields.tsx'
import {
  type LeavingAccount,
  type LeavingChoices,
  type LeavingCredential,
  openCredentials,
  type Responsibilities,
} from './leaving.ts'
import { activePeopleQuery, responsibilitiesQuery } from './people-keys.ts'
import { type Identity, identityName } from './people-model.ts'

const accountName = (label: string, name: string | null) => inlineName(name ?? '') ?? label

export interface Successors {
  readonly options: readonly { readonly value: string; readonly label: string }[]
  /** Why the list is not everybody (a failed or a cut read); undefined when it is. */
  readonly gap: string | undefined
}

/** The active people an account can be given to; the server checks what they may do. */
export function useSuccessors(without: string): Successors {
  const { client } = useApi()
  const people = useQuery(activePeopleQuery(client))
  return {
    options: (people.data?.items ?? [])
      .filter((person: Identity) => person.kind === 'human' && person.id !== without)
      .map((person: Identity) => ({
        value: person.id,
        label: inlineName(identityName(person)) ?? person.label,
      })),
    gap:
      people.data === undefined
        ? people.isError
          ? t('people.leaving.people.failed', { reason: describeError(people.error) })
          : t('people.leaving.people.loading')
        : people.data.complete
          ? undefined
          : t('people.leaving.people.cut'),
  }
}

function credentialName(credential: LeavingCredential): string {
  if (credential.kind === 'client_keys') return t('people.leaving.clientKeys')
  return credential.kind === 'api_key'
    ? t('people.leaving.key', { name: inlineName(credential.label ?? '') ?? credential.id })
    : t('people.leaving.grant')
}

/**
 * What a person leaves behind, inside the dialog that disables them
 * (identity.md §7): every service account they are responsible for (end it,
 * or give it to somebody) and every key and grant they set up on an account
 * that goes on (end it, or keep it on purpose). One switch ends all of it for
 * a stolen account; it works also when the list could not be read. The server
 * refuses while a choice is missing.
 */
export function LeavingChoicesFields({
  identityId,
  choices,
  onChange,
}: {
  readonly identityId: string
  readonly choices: LeavingChoices
  readonly onChange: (choices: LeavingChoices) => void
}): ReactNode {
  const { client } = useApi()
  const id = useId()
  const query = useQuery(responsibilitiesQuery(client, identityId))
  const successors = useSuccessors(identityId)
  const left = query.data
  const nothing =
    left !== undefined && left.serviceAccounts.length === 0 && left.credentials.length === 0
  const choose = (item: string, choice: string) =>
    onChange({ ...choices, byId: { ...choices.byId, [item]: choice } })
  if (nothing) return null
  return (
    <div className="flex flex-col gap-4 text-sm" data-leaving={identityId}>
      {left === undefined ? (
        query.isError ? (
          <p role="alert" className="m-0 text-foreground-light">
            {t('people.leaving.failed', { reason: describeError(query.error) })}
          </p>
        ) : (
          <p role="status" className="m-0 text-foreground-lighter">
            {t('people.leaving.loading')}
          </p>
        )
      ) : (
        <p className="m-0 text-foreground-light">{t('people.leaving.intro')}</p>
      )}
      <div className="flex items-start gap-2">
        <Checkbox
          id={`${id}-all`}
          checked={choices.endEverything}
          onCheckedChange={(checked) => onChange({ ...choices, endEverything: checked === true })}
          aria-describedby={`${id}-all-text`}
        />
        <div className="flex flex-col gap-0.5">
          <Label htmlFor={`${id}-all`}>{t('people.leaving.all')}</Label>
          <p id={`${id}-all-text`} className="m-0 text-xs text-foreground-lighter">
            {t('people.leaving.all.body')}
          </p>
        </div>
      </div>
      {left === undefined || choices.endEverything ? null : (
        <div className="flex max-h-72 flex-col gap-4 overflow-y-auto pr-1">
          {left.serviceAccounts.length === 0 || successors.gap === undefined ? null : (
            <p role="status" className="m-0 text-foreground-light" data-people-gap>
              {successors.gap}
            </p>
          )}
          <Items
            title={t('people.leaving.accounts')}
            items={left.serviceAccounts}
            render={(account: LeavingAccount) => (
              <Choice
                key={account.id}
                id={`${id}-${account.id}`}
                name={accountName(account.label, account.displayName)}
                note={t('people.leaving.account.uses', {
                  keys: account.activeKeys,
                  grants: account.activeGrants,
                })}
                value={choices.byId[account.id] ?? ''}
                options={[
                  { value: 'end', label: t('people.leaving.account.end') },
                  ...successors.options.map((person) => ({
                    value: person.value,
                    label: t('people.leaving.account.give', { name: person.label }),
                  })),
                ]}
                onChange={(choice) => choose(account.id, choice)}
              />
            )}
          />
          <Items
            title={t('people.leaving.credentials')}
            items={openCredentials(left, choices)}
            render={(credential: LeavingCredential) => (
              <Choice
                key={credential.id}
                id={`${id}-${credential.id}`}
                name={credentialName(credential)}
                note={t('people.leaving.credential.of', {
                  account: accountName(
                    credential.serviceAccountLabel,
                    credential.serviceAccountName,
                  ),
                })}
                value={choices.byId[credential.id] ?? ''}
                options={[
                  { value: 'end', label: t('people.leaving.credential.end') },
                  { value: 'keep', label: t('people.leaving.credential.keep') },
                ]}
                onChange={(choice) => choose(credential.id, choice)}
              />
            )}
          />
        </div>
      )}
    </div>
  )
}

function Items<T>({
  title,
  items,
  render,
}: {
  readonly title: string
  readonly items: readonly T[]
  readonly render: (item: T) => ReactNode
}): ReactNode {
  return items.length === 0 ? null : (
    <fieldset className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
      <legend className="mb-2 p-0 font-medium text-foreground">{title}</legend>
      {items.map(render)}
    </fieldset>
  )
}

function Choice({
  id,
  name,
  note,
  value,
  options,
  onChange,
}: {
  readonly id: string
  readonly name: string
  readonly note: string
  readonly value: string
  readonly options: readonly { readonly value: string; readonly label: string }[]
  readonly onChange: (value: string) => void
}): ReactNode {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id} className="break-words">
        {name}
      </Label>
      <NativeSelect
        id={id}
        value={value}
        aria-describedby={`${id}-note`}
        options={[{ value: '', label: t('people.leaving.choose') }, ...options]}
        onChange={(event) => onChange(event.target.value)}
      />
      <p id={`${id}-note`} className="m-0 break-words text-xs text-foreground-lighter">
        {note}
      </p>
    </div>
  )
}

/** Before an erasure is planned: what stands in its way, with the next step. Nothing when nothing does. */
export function ErasureBlocked({
  identityId,
  active,
}: {
  readonly identityId: string
  readonly active: boolean
}): ReactNode {
  const { client } = useApi()
  const { data, error } = useQuery(responsibilitiesQuery(client, identityId))
  if (data === undefined) {
    return error === null ? null : (
      <p role="alert" className="m-0 text-sm text-foreground-light">
        {t('people.leaving.unread', { reason: describeError(error) })}
      </p>
    )
  }
  if (!somethingLeft(data)) return null
  return (
    <p role="alert" className="m-0 text-sm text-foreground" data-erasure-blocked>
      {active ? t('people.leaving.erase.disableFirst') : t('people.leaving.erase.decideFirst')}
    </p>
  )
}

/** Whether anything waits for a decision. */
export function somethingLeft(left: Responsibilities): boolean {
  return left.serviceAccounts.length > 0 || left.credentials.length > 0
}
