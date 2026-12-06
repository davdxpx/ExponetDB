import { Input } from '@exponetdb/ui'
import { ResourceSheet, ResourceSheetAlert, useNavigate } from '@exponetdb/ui-patterns'
import { type ReactNode, useId, useRef, useState } from 'react'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { useAccessAction } from './actions.ts'
import { Field } from './fields.tsx'
import { accessKeys } from './keys.ts'

/**
 * "New service account" (`#service-create`, identity.md §5) in the resource sheet: a name only.
 * The account starts active with no role and no credential; the responsible person is the
 * creator. Re-authentication when the server asks for it. Creating is not a plan (the API creates
 * it at once), so the sheet closes onto the new account's page, where its keys are added.
 */
const NAME_MAX_LENGTH = 128
const NAME = /^[^\p{Cc}]+$/u

export function ServiceCreateSheet({ onClose }: { readonly onClose: () => void }): ReactNode {
  const action = useAccessAction()
  const navigate = useNavigate()
  const id = useId()
  const [name, setName] = useState('')
  const [problem, setProblem] = useState<string | undefined>(undefined)
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  const submit = async (): Promise<void> => {
    const value = name.trim()
    if (value === '' || value.length > NAME_MAX_LENGTH || !NAME.test(value)) {
      setProblem(t('access.services.create.invalid'))
      return
    }
    setProblem(undefined)
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setFailure('')
    try {
      const created = await action.run(
        () => action.client.operation('createServiceAccount', { body: { displayName: value } }),
        accessKeys.serviceAccounts,
      )
      onClose()
      navigate(`/access/service-accounts/${created.id}`)
    } catch (error) {
      setFailure(describeError(error))
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <ResourceSheet
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={t('access.services.sheet.title')}
      description={t('access.services.sheet.description')}
      submitLabel={t('access.services.create.submit')}
      onSubmit={submit}
      pending={busy}
      dirty={name !== ''}
      formId="service-create"
    >
      <Field
        id={`${id}-name`}
        label={t('access.services.create.name')}
        description={t('access.services.create.hint')}
        error={problem}
      >
        <Input
          id={`${id}-name`}
          maxLength={NAME_MAX_LENGTH}
          autoComplete="off"
          value={name}
          aria-invalid={problem !== undefined}
          aria-describedby={`${id}-name-description`}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <ResourceSheetAlert>{failure}</ResourceSheetAlert>
    </ResourceSheet>
  )
}
