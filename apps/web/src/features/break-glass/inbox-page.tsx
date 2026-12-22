import { Badge, Button, Input } from '@exponetdb/ui'
import {
  formatUtc,
  TimestampInfo,
  UntrustedName,
  useLinkComponent,
  useNavigate,
} from '@exponetdb/ui-patterns'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { usePlanAction } from '../../lib/api/plan-action.ts'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { Field, holds, NativeSelect } from '../access/fields.tsx'
import { ListView } from '../access/list-view.tsx'
import { StatusLines, useStatusLine } from '../access/status.tsx'
import { AlertBody } from '../alerts/alert-body.tsx'
import { SettingsFrame } from '../settings/settings-frame.tsx'
import { FormDialog } from '../wave9/form-dialog.tsx'
import {
  breakGlassKeys,
  type Channel,
  channelsQuery,
  type InboxFilter,
  type InProductNotification,
  notificationsQuery,
} from './keys.ts'
import { grantPath, notificationText } from './model.ts'
import type { InboxSearch } from './search.ts'

/**
 * `/settings/notifications` (break-glass.md §8.2, §8.9 (5); decision D-1):
 * the person's in-product notifications, unacknowledged first, each with
 * Acknowledge (once; it ends its banner and escalation for the person), and
 * for owners and admins the external channels of the outbox with their
 * state and last delivery. A channel is added, enabled or disabled only
 * through a plan (`notify.channel.create`, `notify.channel.change`), applied
 * on its review page with a fresh proof; the URL path and the secret are
 * never shown after the plan is made.
 */
export function InboxPage({ search }: { readonly search: InboxSearch }): ReactNode {
  const me = useMe()
  return (
    <SettingsFrame
      title={t('breakGlass.inbox.title')}
      description={t('breakGlass.inbox.description')}
    >
      <Inbox filter={search.show === 'all' ? 'all' : 'unacknowledged'} />
      {holds(me, 'policy.manage') ? (
        <Channels />
      ) : (
        <p className="m-0 text-sm text-foreground-light">{t('breakGlass.channels.ownerOnly')}</p>
      )}
    </SettingsFrame>
  )
}

function Inbox({ filter }: { readonly filter: InboxFilter }): ReactNode {
  const { client } = useApi()
  const navigate = useNavigate()
  const id = useId()
  const line = useStatusLine()
  const read = useQuery(notificationsQuery(client, filter))
  const readable = toReadable(read, {
    missing: (page) => (page.nextCursor === null ? undefined : [t('breakGlass.inbox.more')]),
  })
  return (
    <section aria-label={t('breakGlass.inbox.what')} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="w-52">
          <Field id={`${id}-filter`} label={t('breakGlass.inbox.filter')}>
            <NativeSelect
              id={`${id}-filter`}
              value={filter}
              options={[
                { value: 'unacknowledged', label: t('breakGlass.inbox.filter.unacknowledged') },
                { value: 'all', label: t('breakGlass.inbox.filter.all') },
              ]}
              onChange={(event) =>
                navigate(
                  event.target.value === 'all'
                    ? '/settings/notifications?show=all'
                    : '/settings/notifications',
                )
              }
            />
          </Field>
        </div>
        {read.data === undefined ? null : (
          <p
            className="m-0 text-sm text-foreground-light"
            data-unacknowledged={read.data.unacknowledged}
          >
            {t('breakGlass.inbox.unread', { n: read.data.unacknowledged })}
          </p>
        )}
      </div>
      <StatusLines line={line} />
      <ListView
        readable={readable}
        error={read.error}
        what={t('breakGlass.inbox.what')}
        permission="api"
        isEmpty={(page) => page.items.length === 0}
        emptyTitle={t('breakGlass.inbox.empty.title')}
        emptyDescription={t('breakGlass.inbox.empty.body')}
        onRetry={() => void read.refetch()}
        busy={read.isFetching}
      >
        {(page) => (
          <ul className="m-0 flex list-none flex-col gap-2 p-0" data-inbox="">
            {page.items.map((n) => (
              <NotificationRow
                key={n.notificationId}
                notification={n}
                onDone={line.say}
                onFail={line.fail}
              />
            ))}
          </ul>
        )}
      </ListView>
    </section>
  )
}

function NotificationRow({
  notification: n,
  onDone,
  onFail,
}: {
  readonly notification: InProductNotification
  readonly onDone: (text: string) => void
  readonly onFail: (error: unknown) => void
}): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const Link = useLinkComponent()
  const queryClient = useQueryClient()
  const [pending, setPending] = useState(false)
  const grant = n.subject.grantId === null ? undefined : grantPath(n.subject.grantId)
  return (
    <li
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-default bg-surface-100 px-4 py-3 text-sm"
      data-notification={n.notificationId}
      data-kind={n.kind}
      data-acknowledged={n.acknowledgedAt === null ? 'no' : 'yes'}
    >
      <span className="min-w-0 flex-1 basis-64">
        {n.kind === 'installation.alert' && n.subject.alert !== undefined ? (
          <AlertBody alert={n.subject.alert} />
        ) : (
          <>{notificationText(n, me.identity.id, (iso) => formatUtc(iso) ?? iso)} </>
        )}
        <TimestampInfo timestamp={n.createdAt} className="text-xs text-foreground-lighter" />
      </span>
      {grant !== undefined && holds(me, 'policy.manage') ? (
        <Link href={grant} className="underline underline-offset-2 focus-ring">
          {t('breakGlass.inbox.grant')}
        </Link>
      ) : null}
      {n.acknowledgedAt === null ? (
        <Button
          type="button"
          variant="default"
          size="tiny"
          loading={pending}
          onClick={() => {
            setPending(true)
            client
              .operation('acknowledgeMyNotification', {
                params: { notification: n.notificationId },
              })
              .then(async () => {
                await queryClient.invalidateQueries({ queryKey: breakGlassKeys.all })
                onDone(t('breakGlass.inbox.acknowledgeDone'))
              })
              .catch(onFail)
              .finally(() => setPending(false))
          }}
        >
          {t('breakGlass.inbox.acknowledge')}
        </Button>
      ) : (
        <Badge variant="success">{t('breakGlass.inbox.acknowledged')}</Badge>
      )}
    </li>
  )
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/
const SECRET = /^[!-~]{32,256}$/

/** The contract's webhook endpoint grammar (the server checks again). */
export function endpointOk(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return (
    url.protocol === 'https:' &&
    value.length <= 512 &&
    url.username === '' &&
    url.password === '' &&
    !value.includes('#') &&
    url.hostname !== 'localhost' &&
    !/^[0-9.]+$/.test(url.hostname) &&
    !url.hostname.startsWith('[') &&
    url.hostname.includes('.')
  )
}

function Channels(): ReactNode {
  const { client } = useApi()
  const read = useQuery(channelsQuery(client))
  const readable = toReadable(read)
  const [adding, setAdding] = useState(false)
  return (
    <section aria-label={t('breakGlass.channels.title')} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="m-0 text-base font-medium text-foreground">
            {t('breakGlass.channels.title')}
          </h2>
          <p className="m-0 text-sm text-foreground-light">
            {t('breakGlass.channels.description')}
          </p>
        </div>
        <Button type="button" variant="default" size="small" onClick={() => setAdding(true)}>
          {t('breakGlass.channels.add')}
        </Button>
      </div>
      <ListView
        readable={readable}
        error={read.error}
        what={t('breakGlass.channels.what')}
        permission="policy.manage"
        isEmpty={(list) => list.items.length === 0}
        emptyTitle={t('breakGlass.channels.empty.title')}
        emptyDescription={t('breakGlass.channels.empty.body')}
        onRetry={() => void read.refetch()}
        busy={read.isFetching}
      >
        {(list) => (
          <ul className="m-0 flex list-none flex-col gap-2 p-0" data-channels="">
            {list.items.map((channel) => (
              <ChannelRow key={channel.channelId} channel={channel} />
            ))}
          </ul>
        )}
      </ListView>
      <AddChannel open={adding} onOpenChange={setAdding} />
    </section>
  )
}

function ChannelRow({ channel }: { readonly channel: Channel }): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const [failure, setFailure] = useState<string | undefined>()
  const enabled = channel.state === 'enabled'
  return (
    <li
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-default bg-surface-100 px-4 py-3 text-sm"
      data-channel={channel.channelId}
    >
      <UntrustedName
        name={channel.name}
        label={t('breakGlass.channels.name')}
        className="font-medium"
      />
      <Badge variant={enabled ? 'success' : 'default'}>
        {enabled ? t('breakGlass.channels.enabled') : t('breakGlass.channels.disabled')}
      </Badge>
      <span className="text-foreground-light">
        {t('breakGlass.channels.host')}:{' '}
        <code className="font-mono text-xs">{channel.endpointHost ?? '-'}</code>
      </span>
      <span className="text-foreground-light">
        {t('breakGlass.channels.lastDelivery')}:{' '}
        {channel.lastDelivery === null
          ? t('breakGlass.channels.lastDelivery.none')
          : `${channel.lastDelivery.status}${channel.lastDelivery.errorCode === null ? '' : ` (${channel.lastDelivery.errorCode})`}`}
      </span>
      <Button
        type="button"
        variant="default"
        size="tiny"
        className="ml-auto"
        onClick={() => {
          setFailure(undefined)
          createPlan(() =>
            client.operation('planNotificationChannelChange', {
              params: { channel: channel.channelId },
              body: { state: enabled ? 'disabled' : 'enabled' },
            }),
          ).catch((error: unknown) => setFailure(describeError(error)))
        }}
      >
        {enabled ? t('breakGlass.channels.disable') : t('breakGlass.channels.enable')}
      </Button>
      {failure === undefined ? null : (
        <p className="m-0 w-full text-xs text-destructive" role="alert">
          {failure}
        </p>
      )}
    </li>
  )
}

function AddChannel({
  open,
  onOpenChange,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const id = useId()
  const [name, setName] = useState('')
  const [endpoint, setEndpoint] = useState('')
  const [secret, setSecret] = useState('')
  const problem = !NAME.test(name)
    ? t('breakGlass.channels.name.invalid')
    : !endpointOk(endpoint)
      ? t('breakGlass.channels.endpoint.invalid')
      : !SECRET.test(secret)
        ? t('breakGlass.channels.secret.invalid')
        : undefined
  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          // The secret never stays in the page once the dialog is closed.
          setSecret('')
          setEndpoint('')
          setName('')
        }
        onOpenChange(next)
      }}
      title={t('breakGlass.channels.add.title')}
      description={t('breakGlass.channels.add.description')}
      submitLabel={t('breakGlass.channels.plan')}
      problem={problem}
      onSubmit={() =>
        createPlan(() =>
          client.operation('planNotificationChannel', {
            body: { kind: 'webhook', name, webhookEndpoint: endpoint, secret },
          }),
        )
      }
    >
      <Field id={`${id}-name`} label={t('breakGlass.channels.name')}>
        <Input
          id={`${id}-name`}
          value={name}
          maxLength={64}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field id={`${id}-endpoint`} label={t('breakGlass.channels.endpoint')}>
        <Input
          id={`${id}-endpoint`}
          type="url"
          value={endpoint}
          maxLength={512}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setEndpoint(e.target.value)}
        />
      </Field>
      <Field
        id={`${id}-secret`}
        label={t('breakGlass.channels.secret')}
        description={t('breakGlass.channels.secret.hint')}
      >
        <Input
          id={`${id}-secret`}
          type="password"
          value={secret}
          maxLength={256}
          autoComplete="new-password"
          aria-describedby={`${id}-secret-description`}
          onChange={(e) => setSecret(e.target.value)}
        />
      </Field>
    </FormDialog>
  )
}
