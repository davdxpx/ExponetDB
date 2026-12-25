import { Button, Textarea } from '@exponetdb/ui'
import { ConfirmDialog } from '@exponetdb/ui-patterns'
import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useId, useRef, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { actionFailed } from '../access/status.tsx'
import { breakGlassKeys } from './keys.ts'
import { REVOKE_REASON_MAX } from './model.ts'

/**
 * Revoking one grant: the activator revokes their own (`POST
 * /me/break-glass-grants/{id}/revoke`), an owner or admin any grant (`POST
 * /break-glass-grants/{id}/revoke`). Reducing privilege never needs a
 * re-authentication, so this is one confirmation with an optional reason.
 * The reason is kept with the revocation and is untrusted text for its
 * readers; the dialog says not to put personal data in it.
 */
export function RevokeGrantButton({
  grantId,
  target,
  own,
  onDone,
  focusAfterRevoke,
  label,
  objection = false,
}: {
  readonly grantId: string
  readonly target: string
  /** The person's own grant (`revoke_own`) or any grant (owner or admin). */
  readonly own: boolean
  readonly onDone?: (() => void) | undefined
  /**
   * Where focus goes after a successful revocation whose trigger leaves the page with it (a
   * banner strip): the dialog does not return focus to the removed trigger, this runs instead.
   */
  readonly focusAfterRevoke?: (() => void) | undefined
  readonly label?: string | undefined
  /** Another person's grant still waits for its objection window: revoking it is the objection. */
  readonly objection?: boolean
}): ReactNode {
  const { client } = useApi()
  const queryClient = useQueryClient()
  const id = useId()
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const revoked = useRef(false)
  const long = reason.length > REVOKE_REASON_MAX
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setReason('')
      }}
      trigger={
        <Button type="button" variant="danger" size="tiny" data-revoke={grantId}>
          {label ?? (objection ? t('breakGlass.object') : t('breakGlass.list.revoke'))}
        </Button>
      }
      onCloseAutoFocus={(event) => {
        // A canceled dialog returns focus to its trigger; after a revocation whose trigger is gone
        // (the banner strip ends with the grant), focus moves where the caller says, not to body.
        if (revoked.current && focusAfterRevoke !== undefined) {
          event.preventDefault()
          focusAfterRevoke()
        }
        revoked.current = false
      }}
      title={
        objection
          ? t('breakGlass.object.title', { target })
          : t('breakGlass.revoke.title', { target })
      }
      description={objection ? t('breakGlass.object.body') : t('breakGlass.banner.revoke.body')}
      actionLabel={t('breakGlass.revoke.action')}
      destructive
      onConfirm={async () => {
        const body = reason.trim() === '' ? {} : { reason }
        // Revocations honor Idempotency-Key: a lost answer is replayed, not answered CONFLICT.
        const idempotencyKey = crypto.randomUUID()
        try {
          if (own) {
            await client.operation('revokeMyBreakGlassGrant', {
              params: { grant: grantId },
              body,
              idempotencyKey,
            })
          } else {
            await client.operation('revokeBreakGlassGrant', {
              params: { grant: grantId },
              body,
              idempotencyKey,
            })
          }
        } catch (failure) {
          throw actionFailed(failure)
        } finally {
          void queryClient.invalidateQueries({ queryKey: breakGlassKeys.all })
        }
        revoked.current = true
        onDone?.()
      }}
    >
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-reason`} className="text-sm">
          {t('breakGlass.revoke.reason')}
        </label>
        <Textarea
          id={`${id}-reason`}
          rows={2}
          value={reason}
          maxLength={REVOKE_REASON_MAX}
          aria-invalid={long}
          onChange={(event) => setReason(event.target.value)}
        />
        {long ? (
          <p className="m-0 text-xs text-destructive" role="alert">
            {t('breakGlass.revoke.reason.long')}
          </p>
        ) : null}
      </div>
    </ConfirmDialog>
  )
}
