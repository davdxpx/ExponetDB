import { Input } from '@exponetdb/ui'
import { ResourceSheet, ResourceSheetAlert } from '@exponetdb/ui-patterns'
import { type ReactNode, useId, useRef, useState } from 'react'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { useAccessAction } from './actions.ts'
import { Field } from './fields.tsx'
import { accessKeys } from './keys.ts'
import type { StatusLine } from './status.tsx'

/**
 * "Add client" in the resource sheet: a client by its Client ID Metadata Document (oauth.md §3),
 * the exact `https` address that is also its `client_id`, no wildcard. The server fetches the
 * document through its hardened fetcher and records the client; the page never fetches it and
 * never follows it. The sheet closes on success and the page's outcome line says what happened,
 * without echoing the address.
 */
const CIMD_MAX_LENGTH = 512

export function CimdSheet({
  line,
  onClose,
}: {
  readonly line: StatusLine
  readonly onClose: () => void
}): ReactNode {
  const action = useAccessAction()
  const id = useId()
  const [address, setAddress] = useState('')
  const [problem, setProblem] = useState<string | undefined>(undefined)
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  const submit = async (): Promise<void> => {
    const value = address.trim()
    if (value.length < 9 || value.length > CIMD_MAX_LENGTH || !value.startsWith('https://')) {
      setProblem(t('access.cimd.invalid'))
      return
    }
    setProblem(undefined)
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setFailure('')
    line.clear()
    try {
      const client = await action.run(
        () => action.client.operation('registerCimdClient', { body: { clientId: value } }),
        accessKeys.oauthClients,
      )
      onClose()
      line.say(
        client.state === 'pending' ? t('access.cimd.done.pending') : t('access.cimd.done.recorded'),
      )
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
      title={t('access.cimd.title')}
      description={t('access.cimd.description')}
      submitLabel={t('access.cimd.submit')}
      onSubmit={submit}
      pending={busy}
      dirty={address !== ''}
      formId="cimd-add"
    >
      <Field
        id={`${id}-address`}
        label={t('access.cimd.label')}
        description={t('access.cimd.hint')}
        error={problem}
      >
        <Input
          id={`${id}-address`}
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          maxLength={CIMD_MAX_LENGTH}
          value={address}
          aria-invalid={problem !== undefined}
          aria-describedby={`${id}-address-description`}
          onChange={(event) => setAddress(event.target.value)}
        />
      </Field>
      <ResourceSheetAlert>{failure}</ResourceSheetAlert>
    </ResourceSheet>
  )
}
