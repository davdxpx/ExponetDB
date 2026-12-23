import type { MigrationNumber } from '@exponetdb/sdk/operations'
import {
  Button,
  Input,
  Label,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import { ObservedTime, ReadableView, UntrustedText } from '@exponetdb/ui-patterns'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { withReauth } from '../../lib/api/reauth.ts'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsAt } from '../../lib/session/holds-at.ts'
import { newUlid } from '../../lib/ulid.ts'
import { migrationNumbersQuery, opsKeys } from '../target-ops/keys.ts'
import { CopyButton } from '../targets/copy.tsx'
import { FormDialog } from '../wave9/form-dialog.tsx'
import { ActionButton } from '../wave9/parts.tsx'

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
const NAME_MAX = 64
const NOTE_MAX = 200

const STATE: Readonly<Record<MigrationNumber['state'], MessageKey>> = {
  reserved: 'project.numbers.state.reserved',
  stored: 'project.numbers.state.stored',
  discarded: 'project.numbers.state.discarded',
  released: 'project.numbers.state.released',
}

/**
 * The numbers a project gives its migrations (`GET /projects/{id}/migration-numbers`,
 * migration-bundles.md "Migration numbers"), highest first: whose number has no migration yet,
 * and where the count has gaps. Reserving and giving back run nothing on a database.
 */
export function ProjectNumbers({
  projectId,
  productId,
}: {
  readonly projectId: string
  readonly productId: string
}): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const queryClient = useQueryClient()
  const query = useInfiniteQuery(migrationNumbersQuery(client, projectId))
  const [reserving, setReserving] = useState(false)
  const [releasing, setReleasing] = useState<MigrationNumber | undefined>(undefined)
  const [done, setDone] = useState<ReactNode>(null)
  const items = query.data?.pages.flatMap((page) => page.items)
  const notPermitted = holdsAt(me, 'migrations.plan', { productId, projectId })
    ? undefined
    : t('project.numbers.notPermitted')
  const reread = () => void queryClient.invalidateQueries({ queryKey: opsKeys.numbers(projectId) })
  return (
    <section aria-labelledby="project-numbers" className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="flex flex-col gap-1">
          <h2 id="project-numbers" className="m-0 text-base font-medium">
            {t('project.numbers.title')}
          </h2>
          <p className="m-0 text-xs text-foreground-light">{t('project.numbers.description')}</p>
        </div>
        <ActionButton
          label={t('project.numbers.reserve')}
          disabledReason={notPermitted}
          onClick={() => setReserving(true)}
        />
      </div>
      <div className="text-sm empty:hidden" role="status" data-numbers-status="">
        {done}
      </div>
      <ReadableView
        readable={toReadable({ ...query, data: items })}
        what={t('project.numbers.what')}
        onRetry={() => void query.refetch()}
        onRefresh={() => void query.refetch()}
        busy={query.isFetching}
        headingLevel={3}
        ready={(rows) =>
          rows.length === 0 ? (
            <p className="m-0 text-sm text-foreground-light">{t('project.numbers.empty')}</p>
          ) : (
            <NumbersTable
              rows={rows}
              onRelease={notPermitted === undefined ? setReleasing : undefined}
            />
          )
        }
      />
      {query.hasNextPage ? (
        <div>
          <Button
            type="button"
            size="tiny"
            variant="default"
            loading={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            {t('project.numbers.more')}
          </Button>
        </div>
      ) : null}
      {reserving ? (
        <ReserveDialog
          projectId={projectId}
          first={items?.length === 0}
          onClose={() => setReserving(false)}
          onDone={(number, directory) => {
            setDone(
              <span className="flex flex-wrap items-center gap-2">
                {t('project.numbers.reserved', { number })}
                <code className="break-all font-mono text-xs">{directory}</code>
                <CopyButton
                  what={t('project.numbers.directory')}
                  label={t('project.numbers.directory.copy')}
                  text={directory}
                />
              </span>,
            )
            reread()
          }}
        />
      ) : null}
      {releasing === undefined ? null : (
        <ReleaseDialog
          projectId={projectId}
          number={releasing}
          onClose={() => setReleasing(undefined)}
          onDone={() => {
            setDone(t('project.numbers.released', { number: releasing.number }))
            reread()
          }}
        />
      )}
    </section>
  )
}

function skippedText({ number, skippedBefore }: MigrationNumber): string {
  return skippedBefore === 1
    ? t('project.numbers.skipped.one', { first: number - 1 })
    : t('project.numbers.skipped.many', { first: number - skippedBefore, last: number - 1 })
}

function NumbersTable({
  rows,
  onRelease,
}: {
  readonly rows: readonly MigrationNumber[]
  readonly onRelease: ((number: MigrationNumber) => void) | undefined
}): ReactNode {
  return (
    <Table>
      <TableCaption className="sr-only">{t('project.numbers.title')}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col" className="text-right">
            {t('project.numbers.column.number')}
          </TableHead>
          <TableHead scope="col">{t('project.numbers.column.name')}</TableHead>
          <TableHead scope="col">{t('project.numbers.column.state')}</TableHead>
          <TableHead scope="col">{t('project.numbers.column.reserved')}</TableHead>
          <TableHead scope="col">{t('project.numbers.column.note')}</TableHead>
          {onRelease === undefined ? null : (
            <TableHead scope="col">
              <span className="sr-only">{t('project.numbers.column.action')}</span>
            </TableHead>
          )}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.number} data-migration-number={row.number}>
            <TableCell className="text-right font-mono tabular-nums">{row.number}</TableCell>
            <TableCell>
              <span className="flex flex-col gap-0.5">
                <span className="font-mono">{row.name}</span>
                <span className="hidden font-mono text-xs text-foreground-lighter sm:inline">
                  {row.migrationId}
                </span>
              </span>
            </TableCell>
            <TableCell>
              <span className="flex min-w-36 flex-col gap-0.5">
                <span>{t(STATE[row.state])}</span>
                {row.overtaken ? (
                  <span className="text-xs text-warning">{t('project.numbers.overtaken')}</span>
                ) : null}
                {row.skippedBefore === 0 ? null : (
                  <span className="text-xs text-foreground-light">{skippedText(row)}</span>
                )}
              </span>
            </TableCell>
            <TableCell>
              <ObservedTime observedAt={row.reservedAt} />
            </TableCell>
            <TableCell>
              {row.note === null ? null : (
                <UntrustedText text={row.note} label={t('project.numbers.column.note')} />
              )}
            </TableCell>
            {onRelease === undefined ? null : (
              <TableCell className="text-right">
                {row.state === 'reserved' ? (
                  <Button
                    type="button"
                    size="tiny"
                    variant="default"
                    aria-label={t('project.numbers.release.label', { number: row.number })}
                    onClick={() => onRelease(row)}
                  >
                    {t('project.numbers.release')}
                  </Button>
                ) : null}
              </TableCell>
            )}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

function ReserveDialog(props: {
  readonly projectId: string
  /** No number was reserved yet: the count needs its start. */
  readonly first: boolean
  readonly onClose: () => void
  readonly onDone: (number: number, directory: string) => void
}): ReactNode {
  const { client, confirmIdentity } = useApi()
  const id = useId()
  const [name, setName] = useState('')
  const [after, setAfter] = useState('')
  const [note, setNote] = useState('')
  // One id per opened dialog: sending again after a lost answer gets the same number.
  const [migrationId] = useState(() => newUlid())
  const problem = (): string | undefined => {
    if (!NAME.test(name.trim()) || name.trim().length > NAME_MAX) {
      return t('project.numbers.form.name.invalid', { max: NAME_MAX })
    }
    if (after.trim() === '' ? props.first : !/^[0-9]{1,7}$/.test(after.trim())) {
      return t('project.numbers.form.after.invalid')
    }
    return note.trim().length > NOTE_MAX
      ? t('project.numbers.form.note.long', { max: NOTE_MAX })
      : undefined
  }
  const field = (
    key: string,
    label: MessageKey,
    hint: MessageKey,
    value: string,
    onChange: (value: string) => void,
    numeric = false,
  ) => (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={`${id}-${key}`}>{t(label)}</Label>
      <Input
        id={`${id}-${key}`}
        value={value}
        autoComplete="off"
        {...(numeric ? { inputMode: 'numeric' as const } : {})}
        aria-describedby={`${id}-${key}-hint`}
        onChange={(event) => onChange(event.target.value)}
      />
      <p id={`${id}-${key}-hint`} className="m-0 text-xs text-foreground-light">
        {t(hint)}
      </p>
    </div>
  )
  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      title={t('project.numbers.reserve')}
      description={t('project.numbers.form.description')}
      submitLabel={t('project.numbers.reserve')}
      problem={problem()}
      onSubmit={async () => {
        const result = await withReauth(client, confirmIdentity, () =>
          client.operation('reserveMigrationNumber', {
            params: { projectId: props.projectId },
            body: {
              name: name.trim(),
              migrationId,
              ...(after.trim() === '' ? {} : { after: Number(after.trim()) }),
              ...(note.trim() === '' ? {} : { note: note.trim() }),
            },
          }),
        )
        props.onDone(result.reservation.number, result.directory)
      }}
    >
      {field('name', 'project.numbers.form.name', 'project.numbers.form.name.hint', name, setName)}
      {field(
        'after',
        'project.numbers.form.after',
        props.first ? 'project.numbers.form.after.first' : 'project.numbers.form.after.hint',
        after,
        setAfter,
        true,
      )}
      {field('note', 'project.numbers.form.note', 'project.numbers.form.note.hint', note, setNote)}
    </FormDialog>
  )
}

function ReleaseDialog(props: {
  readonly projectId: string
  readonly number: MigrationNumber
  readonly onClose: () => void
  readonly onDone: () => void
}): ReactNode {
  const { client, confirmIdentity } = useApi()
  const { number, name } = props.number
  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      title={t('project.numbers.release.title', { number })}
      description={t('project.numbers.release.description', { name })}
      submitLabel={t('project.numbers.release')}
      destructive
      onSubmit={async () => {
        await withReauth(client, confirmIdentity, () =>
          client.operation('releaseMigrationNumber', {
            params: { projectId: props.projectId, number },
          }),
        )
        props.onDone()
      }}
    >
      {null}
    </FormDialog>
  )
}
