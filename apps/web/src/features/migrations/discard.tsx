import { Label, Textarea } from '@exponetdb/ui'
import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { withReauth } from '../../lib/api/reauth.ts'
import { t } from '../../lib/i18n/i18n.ts'
import { FormDialog } from '../wave9/form-dialog.tsx'
import { ActionButton } from '../wave9/parts.tsx'
import { isMigrationId } from './bundle-model.ts'

/** The longest reason the contract accepts (`MigrationBundleDiscardRequest.reason`). */
export const DISCARD_REASON_MAX = 500

/**
 * "Discard" a pending migration (MIG D-MIG-3): `POST /projects/{p}/bundles/{m}/discard`,
 * an append-only, audited record that takes the bundle out of every pending
 * list; its revision cannot be planned again, a new revision brings it back.
 * It is not a plan: nothing runs on a database and applied history never
 * changes, so the dialog says so and asks only for an optional reason. The
 * server refuses an applied bundle, one a plan or operation uses, and one
 * others depend on (`MIGRATION_BUNDLE_NOT_DISCARDABLE`, `details.reason` and
 * the ids), shown by the dialog's failure report.
 */
export function DiscardButton(props: {
  readonly projectId: string
  readonly migrationId: string
  readonly name: string
  /** Why the person may not discard here, or `undefined` when they may. */
  readonly notPermitted: string | undefined
  /** Told the outcome, as a sentence for a status line. */
  readonly onDone?: (sentence: string) => void
}): ReactNode {
  const { client, confirmIdentity } = useApi()
  const queryClient = useQueryClient()
  const id = useId()
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  if (!isMigrationId(props.migrationId)) return null
  const trimmed = reason.trim()
  return (
    <>
      <ActionButton
        label={t('bundleDiscard.button')}
        disabledReason={props.notPermitted}
        onClick={() => {
          setReason('')
          setOpen(true)
        }}
        data-discard={props.migrationId}
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('bundleDiscard.title')}
        description={t('bundleDiscard.description')}
        submitLabel={t('bundleDiscard.submit')}
        destructive
        problem={
          trimmed.length > DISCARD_REASON_MAX
            ? t('bundleDiscard.reason.long', { max: DISCARD_REASON_MAX })
            : undefined
        }
        onSubmit={async () => {
          const result = await withReauth(client, confirmIdentity, () =>
            client.operation('discardBundle', {
              params: { projectId: props.projectId, migrationId: props.migrationId },
              body: trimmed.length === 0 ? {} : { reason: trimmed },
            }),
          )
          // The pending lists, streams and operations that name the bundle are read again.
          void queryClient.invalidateQueries()
          props.onDone?.(
            result.status === 'unchanged'
              ? t('bundleDiscard.unchanged', { name: props.name })
              : t('bundleDiscard.done', { revision: result.revision, name: props.name }),
          )
        }}
      >
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-reason`}>{t('bundleDiscard.reason')}</Label>
          <Textarea
            id={`${id}-reason`}
            rows={3}
            value={reason}
            aria-describedby={`${id}-hint`}
            onChange={(event) => setReason(event.target.value)}
          />
          <p id={`${id}-hint`} className="m-0 text-xs text-foreground-light">
            {t('bundleDiscard.reason.hint')}
          </p>
        </div>
      </FormDialog>
    </>
  )
}
