import { Input } from '@exponetdb/ui'
import { ResourceSheet, ResourceSheetAlert } from '@exponetdb/ui-patterns'
import { type ReactNode, useId, useRef, useState } from 'react'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { useAccessAction } from './actions.ts'
import { Field } from './fields.tsx'
import { type RevealedInvitation, revealedOf } from './invitation-link.tsx'
import { peopleKeys } from './people-keys.ts'
import type { StatusLine } from './status.tsx'

/**
 * "Invite person" in the resource sheet (`#invite-person`, identity.md "Enrollment"): an
 * address and an optional name. The new identity is `invited` and holds no role; the answer
 * carries a one-time link the page shows once (`InvitationLink`) once the sheet has closed, and
 * never caches. Re-authentication when the server asks for it. The address is checked for its
 * shape only; the server decides.
 */
const EMAIL = /^[^\s@\p{Cc}]{1,64}@[^\s@\p{Cc}]{1,190}\.[^\s@\p{Cc}]{1,63}$/u
const NAME_MAX = 128

export function InviteSheet({
  line,
  onRevealed,
  onClose,
}: {
  readonly line: StatusLine
  readonly onRevealed: (revealed: RevealedInvitation) => void
  readonly onClose: () => void
}): ReactNode {
  const action = useAccessAction()
  const id = useId()
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [error, setError] = useState<{ email?: string; name?: string }>({})
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  const submit = async (): Promise<void> => {
    const address = email.trim()
    const display = name.trim()
    const next: { email?: string; name?: string } = {}
    if (address.length < 3 || address.length > 254 || !EMAIL.test(address)) {
      next.email = t('people.invite.email.invalid')
    }
    if (display.length > NAME_MAX || /\p{Cc}/u.test(display)) {
      next.name = t('people.invite.name.invalid')
    }
    setError(next)
    if (next.email !== undefined || next.name !== undefined || inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setFailure('')
    line.clear()
    try {
      const invitation = await action.change(() =>
        action.client.operation('inviteIdentity', {
          body:
            display.length === 0 ? { email: address } : { email: address, displayName: display },
        }),
      )
      // The link goes to the page's state only; the list is read again without it.
      onRevealed(revealedOf(invitation))
      onClose()
      line.say(t('people.invite.done'))
      void action.refresh(peopleKeys.identities)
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
      title={t('people.invite.title')}
      description={t('people.invite.description')}
      submitLabel={t('people.invite.submit')}
      onSubmit={submit}
      pending={busy}
      dirty={email !== '' || name !== ''}
      formId="invite-person"
    >
      <Field
        id={`${id}-email`}
        label={t('people.invite.email')}
        description={t('people.invite.email.hint')}
        error={error.email}
      >
        <Input
          id={`${id}-email`}
          type="email"
          inputMode="email"
          autoComplete="off"
          spellCheck={false}
          maxLength={254}
          required
          value={email}
          aria-invalid={error.email !== undefined}
          aria-describedby={`${id}-email-description`}
          onChange={(event) => setEmail(event.target.value)}
        />
      </Field>
      <Field
        id={`${id}-name`}
        label={t('people.invite.name')}
        description={t('people.invite.name.hint')}
        error={error.name}
      >
        <Input
          id={`${id}-name`}
          autoComplete="off"
          maxLength={NAME_MAX}
          value={name}
          aria-invalid={error.name !== undefined}
          aria-describedby={`${id}-name-description`}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <ResourceSheetAlert>{failure}</ResourceSheetAlert>
    </ResourceSheet>
  )
}
