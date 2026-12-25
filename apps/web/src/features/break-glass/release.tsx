import { Button } from '@exponetdb/ui'
import { ConfirmDialog } from '@exponetdb/ui-patterns'
import { type ReactNode, useState } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { useAccessAction } from '../access/actions.ts'
import { actionFailed } from '../access/status.tsx'
import { breakGlassKeys } from './keys.ts'

/**
 * Releasing another person's grant before its objection window ends (OD-75 (b); `POST
 * /break-glass-grants/{id}/release`): one confirmation, then a fresh passkey or authenticator
 * proof when the server asks for it. The server refuses the person who asked for the grant and
 * both, if one of the two has not been an active owner, unchanged, since 24 hours before.
 */
export function ReleaseGrantButton({
  grantId,
  target,
}: {
  readonly grantId: string
  readonly target: string
}): ReactNode {
  const action = useAccessAction()
  const [open, setOpen] = useState(false)
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={setOpen}
      trigger={
        <Button type="button" variant="default" size="tiny" data-release={grantId}>
          {t('breakGlass.release')}
        </Button>
      }
      title={t('breakGlass.release.title', { target })}
      description={t('breakGlass.release.body')}
      actionLabel={t('breakGlass.release.action')}
      onConfirm={async () => {
        try {
          await action.run(
            () => action.client.operation('releaseBreakGlassGrant', { params: { grant: grantId } }),
            breakGlassKeys.all,
          )
        } catch (failure) {
          // The grant may have been released, revoked or opened meanwhile: read it again.
          void action.refresh(breakGlassKeys.all)
          throw actionFailed(failure)
        }
      }}
    />
  )
}
