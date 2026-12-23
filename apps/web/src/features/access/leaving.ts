import type { Body, ResponseOf } from '../../lib/api/client.ts'
import { ApiError } from '../../lib/api/errors.ts'
import { t } from '../../lib/i18n/i18n.ts'
import { ActionFailed, actionFailed } from './status.tsx'

/** What a person leaves behind, as the server lists it (complete, never a page). */
export type Responsibilities = ResponseOf<'getIdentityResponsibilities'>
export type LeavingAccount = Responsibilities['serviceAccounts'][number]
export type LeavingCredential = Responsibilities['credentials'][number]
type DisableBody = Body<'disableIdentity'>
type CredentialChoice = NonNullable<DisableBody['credentials']>[number]
type AccountChoice = NonNullable<DisableBody['serviceAccounts']>[number]

/** The choices made so far: `''` is none, `end`, `keep`, or the id of the new person. */
export interface LeavingChoices {
  readonly endEverything: boolean
  readonly byId: Readonly<Record<string, string>>
}

export const NO_CHOICES: LeavingChoices = { endEverything: false, byId: {} }

/** The keys and grants that need a choice: those of accounts that go on. */
export function openCredentials(
  left: Responsibilities,
  choices: LeavingChoices,
): readonly LeavingCredential[] {
  return left.credentials.filter((c) => choices.byId[c.serviceAccountId] !== 'end')
}

/** How many choices are missing; the server refuses while there is one. */
export function missingChoices(left: Responsibilities, choices: LeavingChoices): number {
  if (choices.endEverything) return 0
  return [...left.serviceAccounts, ...openCredentials(left, choices)].filter(
    (item) => (choices.byId[item.id] ?? '') === '',
  ).length
}

/** The part of the disable request that carries the choices. */
export function choicesBody(
  left: Responsibilities | undefined,
  choices: LeavingChoices,
): Pick<DisableBody, 'serviceAccounts' | 'credentials' | 'endEverything'> {
  if (choices.endEverything) return { endEverything: true }
  if (left === undefined) return {}
  const serviceAccounts = left.serviceAccounts.flatMap((account): readonly AccountChoice[] => {
    const choice = choices.byId[account.id] ?? ''
    if (choice === '') return []
    return choice === 'end'
      ? [{ serviceAccountId: account.id, action: 'end' }]
      : [{ serviceAccountId: account.id, action: 'transfer', responsibleIdentityId: choice }]
  })
  const credentials = openCredentials(left, choices).flatMap(
    (credential): readonly CredentialChoice[] => {
      const action = choices.byId[credential.id]
      return action === 'end' || action === 'keep' ? [{ id: credential.id, action }] : []
    },
  )
  return {
    ...(serviceAccounts.length === 0 ? {} : { serviceAccounts }),
    ...(credentials.length === 0 ? {} : { credentials }),
  }
}

const NOT_ELIGIBLE = {
  not_active: 'access.service.responsible.notActive',
  same_person: 'access.service.responsible.samePerson',
  missing_permissions: 'access.service.responsible.missingPermissions',
} as const

/** A refused change with the server's reason why a person cannot take an account over. */
export function responsibleFailed(error: unknown): ActionFailed {
  if (error instanceof ApiError && error.code === 'RESPONSIBLE_NOT_ELIGIBLE') {
    const details = error.details as
      | { readonly reason?: string; readonly permissions?: readonly string[] }
      | undefined
    const reason = details?.reason
    if (reason === 'not_active' || reason === 'same_person' || reason === 'missing_permissions') {
      return new ActionFailed(
        error.code,
        t(NOT_ELIGIBLE[reason], { permissions: (details?.permissions ?? []).join(', ') }),
      )
    }
  }
  return actionFailed(error)
}
