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

const KIND_LABEL = {
  webhook: 'breakGlass.channels.kind.webhook',
  email: 'breakGlass.channels.kind.email',
  heartbeat: 'breakGlass.channels.kind.heartbeat',
} as const satisfies Record<Channel['kind'], string>

function ChannelRow({ channel }: { readonly channel: Channel }): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const [failure, setFailure] = useState<string | undefined>()
  const [quieting, setQuieting] = useState(false)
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
      <span className="text-foreground-light">{t(KIND_LABEL[channel.kind])}</span>
      <span className="text-foreground-light">
        {t('breakGlass.channels.host')}:{' '}
        <code className="font-mono text-xs">{channel.endpointHost ?? '-'}</code>
      </span>
      <span className="text-foreground-light">
        {channel.kind === 'heartbeat'
          ? t('breakGlass.channels.lastCall')
          : t('breakGlass.channels.lastDelivery')}
        :{' '}
        {channel.lastDelivery === null
          ? t('breakGlass.channels.lastDelivery.none')
          : `${channel.lastDelivery.status}${channel.lastDelivery.errorCode === null ? '' : ` (${channel.lastDelivery.errorCode})`}, ${formatUtc(channel.lastDelivery.at)}`}
      </span>
      {channel.quietHours === null ? null : (
        <span className="text-foreground-light">
          {t('breakGlass.channels.quiet.now', { ...channel.quietHours })}
        </span>
      )}
      {channel.kind === 'heartbeat' ? null : (
        <Button
          type="button"
          variant="default"
          size="tiny"
          className="ml-auto"
          aria-label={t('breakGlass.channels.quiet.changeOf', { name: channel.name })}
          onClick={() => setQuieting(true)}
        >
          {t('breakGlass.channels.quiet.change')}
        </Button>
      )}
      <Button
        type="button"
        variant="default"
        size="tiny"
        {...(channel.kind === 'heartbeat' ? { className: 'ml-auto' } : {})}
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
      {quieting ? <ChangeQuietHours channel={channel} onClose={() => setQuieting(false)} /> : null}
    </li>
  )
}

const EMPTY_QUIET = { quiet: 'no', quietFrom: '22:00', quietTo: '07:00', timeZone: '' }
type QuietForm = typeof EMPTY_QUIET

const ownTimeZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone

function quietFormOf(quiet: Channel['quietHours']): QuietForm {
  return quiet === null
    ? { ...EMPTY_QUIET, timeZone: ownTimeZone() }
    : { quiet: 'yes', quietFrom: quiet.from, quietTo: quiet.to, timeZone: quiet.timeZone }
}

const quietHoursOf = (form: QuietForm) =>
  form.quiet === 'yes' ? { from: form.quietFrom, to: form.quietTo, timeZone: form.timeZone } : null

const quietProblem = (form: QuietForm): string | undefined =>
  form.quiet === 'yes' &&
  (form.quietFrom === '' || form.quietTo === '' || form.quietFrom === form.quietTo)
    ? t('breakGlass.channels.quiet.invalid')
    : undefined

/** Whether warnings wait at night, and when that is. */
function QuietFields({
  form,
  onChange,
}: {
  readonly form: QuietForm
  readonly onChange: (change: Partial<QuietForm>) => void
}): ReactNode {
  const id = useId()
  const time = (field: 'quietFrom' | 'quietTo', label: string) => (
    <Field id={`${id}-${field}`} label={label}>
      <Input
        id={`${id}-${field}`}
        type="time"
        value={form[field]}
        onChange={(e) => onChange({ [field]: e.target.value })}
      />
    </Field>
  )
  const zones = [...new Set([form.timeZone, 'UTC', ...Intl.supportedValuesOf('timeZone')])]
  return (
    <>
      <Field
        id={`${id}-quiet`}
        label={t('breakGlass.channels.quiet')}
        description={t('breakGlass.channels.quiet.hint')}
      >
        <NativeSelect
          id={`${id}-quiet`}
          value={form.quiet}
          onChange={(e) => onChange({ quiet: e.target.value })}
          aria-describedby={`${id}-quiet-description`}
          options={[
            { value: 'no', label: t('breakGlass.channels.quiet.no') },
            { value: 'yes', label: t('breakGlass.channels.quiet.yes') },
          ]}
        />
      </Field>
      {form.quiet === 'yes' ? (
        <>
          <div className="grid grid-cols-2 gap-3">
            {time('quietFrom', t('breakGlass.channels.quiet.from'))}
            {time('quietTo', t('breakGlass.channels.quiet.to'))}
          </div>
          <Field id={`${id}-zone`} label={t('breakGlass.channels.quiet.zone')}>
            <NativeSelect
              id={`${id}-zone`}
              value={form.timeZone}
              onChange={(e) => onChange({ timeZone: e.target.value })}
              options={zones.map((zone) => ({ value: zone, label: zone.replaceAll('_', ' ') }))}
            />
          </Field>
        </>
      ) : null}
    </>
  )
}

function ChangeQuietHours({
  channel,
  onClose,
}: {
  readonly channel: Channel
  readonly onClose: () => void
}): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const [form, setForm] = useState<QuietForm>(() => quietFormOf(channel.quietHours))
  const same =
    JSON.stringify(quietHoursOf(quietFormOf(channel.quietHours))) ===
    JSON.stringify(quietHoursOf(form))
      ? t('breakGlass.channels.quiet.same')
      : undefined
  return (
    <FormDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={t('breakGlass.channels.quiet.title')}
      description={t('breakGlass.channels.quiet.description')}
      submitLabel={t('breakGlass.channels.plan')}
      problem={quietProblem(form) ?? same}
      onSubmit={() =>
        createPlan(() =>
          client.operation('planNotificationChannelChange', {
            params: { channel: channel.channelId },
            body: { quietHours: quietHoursOf(form) },
          }),
        )
      }
    >
      <QuietFields form={form} onChange={(change) => setForm((f) => ({ ...f, ...change }))} />
    </FormDialog>
  )
}

const EMPTY_CHANNEL = {
  name: '',
  endpoint: '',
  secret: '',
  smtpHost: '',
  smtpPort: '587',
  username: '',
  password: '',
  from: '',
  to: '',
}
type ChannelForm = typeof EMPTY_CHANNEL

const addressesOf = (text: string) => text.split(/[\s,;]+/).filter((a) => a !== '')

const formProblem = (kind: Channel['kind'], form: ChannelForm): string | undefined => {
  if (!NAME.test(form.name)) return t('breakGlass.channels.name.invalid')
  if (kind === 'email') {
    if (!HOST.test(form.smtpHost)) return t('breakGlass.channels.smtpHost.invalid')
    if (form.username === '' || form.password === '') return t('breakGlass.channels.login.invalid')
    const to = addressesOf(form.to)
    return ADDRESS.test(form.from) && to.length >= 1 && to.length <= 10 && to.every(isAddress)
      ? undefined
      : t('breakGlass.channels.addresses.invalid')
  }
  if (!endpointOk(form.endpoint)) return t('breakGlass.channels.endpoint.invalid')
  if (kind === 'webhook' && !SECRET.test(form.secret)) {
    return t('breakGlass.channels.secret.invalid')
  }
  return undefined
}

const HOST = /^(?![0-9.]+$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
const ADDRESS =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$/
const isAddress = (text: string) => ADDRESS.test(text)

const requestOf = (kind: Channel['kind'], form: ChannelForm, quiet: QuietForm) => {
  const { name } = form
  const quietHours = quietHoursOf(quiet)
  const calm = quietHours === null ? {} : { quietHours }
  switch (kind) {
    case 'webhook':
      return { kind, name, webhookEndpoint: form.endpoint, secret: form.secret, ...calm }
    case 'heartbeat':
      return { kind, name, heartbeatEndpoint: form.endpoint }
    case 'email':
      return {
        kind,
        name,
        mail: {
          smtpHost: form.smtpHost,
          smtpPort: form.smtpPort === '587' ? (587 as const) : (465 as const),
          username: form.username,
          password: form.password,
          from: form.from,
          to: addressesOf(form.to),
        },
        ...calm,
      }
  }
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
  const [kind, setKind] = useState<Channel['kind']>('email')
  const [form, setForm] = useState<ChannelForm>(EMPTY_CHANNEL)
  const [quiet, setQuiet] = useState<QuietForm>(() => quietFormOf(null))
  const text = (
    field: keyof ChannelForm,
    label: string,
    options: {
      readonly type?: 'url' | 'password'
      readonly max: number
      readonly hint?: string
    },
  ) => (
    <Field
      id={`${id}-${field}`}
      label={label}
      {...(options.hint === undefined ? {} : { description: options.hint })}
    >
      <Input
        id={`${id}-${field}`}
        type={options.type ?? 'text'}
        value={form[field]}
        maxLength={options.max}
        autoComplete={options.type === 'password' ? 'new-password' : 'off'}
        spellCheck={false}
        {...(options.hint === undefined
          ? {}
          : { 'aria-describedby': `${id}-${field}-description` })}
        onChange={(e) => setForm((f) => ({ ...f, [field]: e.target.value }))}
      />
    </Field>
  )
  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        // The secrets never stay in the page once the dialog is closed.
        if (!next) {
          setForm(EMPTY_CHANNEL)
          setQuiet(quietFormOf(null))
        }
        onOpenChange(next)
      }}
      title={t('breakGlass.channels.add.title')}
      description={t('breakGlass.channels.add.description')}
      submitLabel={t('breakGlass.channels.plan')}
      problem={formProblem(kind, form) ?? (kind === 'heartbeat' ? undefined : quietProblem(quiet))}
      onSubmit={() =>
        createPlan(() =>
          client.operation('planNotificationChannel', { body: requestOf(kind, form, quiet) }),
        )
      }
    >
      <Field
        id={`${id}-kind`}
        label={t('breakGlass.channels.kind')}
        description={t(`breakGlass.channels.kind.${kind}.hint`)}
      >
        <NativeSelect
          id={`${id}-kind`}
          value={kind}
          onChange={(e) => setKind(e.target.value as Channel['kind'])}
          aria-describedby={`${id}-kind-description`}
          options={(['email', 'webhook', 'heartbeat'] as const).map((value) => ({
            value,
            label: t(KIND_LABEL[value]),
          }))}
        />
      </Field>
      {text('name', t('breakGlass.channels.name'), { max: 64 })}
      {kind === 'email' ? (
        <>
          {text('smtpHost', t('breakGlass.channels.smtpHost'), { max: 253 })}
          <Field
            id={`${id}-smtpPort`}
            label={t('breakGlass.channels.smtpPort')}
            description={t('breakGlass.channels.smtpPort.hint')}
          >
            <NativeSelect
              id={`${id}-smtpPort`}
              value={form.smtpPort}
              aria-describedby={`${id}-smtpPort-description`}
              onChange={(e) => setForm((f) => ({ ...f, smtpPort: e.target.value }))}
              options={[
                { value: '587', label: t('breakGlass.channels.smtpPort.587') },
                { value: '465', label: t('breakGlass.channels.smtpPort.465') },
              ]}
            />
          </Field>
          {text('username', t('breakGlass.channels.username'), { max: 256 })}
          {text('password', t('breakGlass.channels.password'), { max: 512, type: 'password' })}
          {text('from', t('breakGlass.channels.from'), { max: 254 })}
          {text('to', t('breakGlass.channels.to'), {
            max: 2600,
            hint: t('breakGlass.channels.to.hint'),
          })}
        </>
      ) : (
        text('endpoint', t('breakGlass.channels.endpoint'), { max: 512, type: 'url' })
      )}
      {kind === 'webhook'
        ? text('secret', t('breakGlass.channels.secret'), {
            max: 256,
            type: 'password',
            hint: t('breakGlass.channels.secret.hint'),
          })
        : null}
      {kind === 'heartbeat' ? null : (
        <QuietFields form={quiet} onChange={(change) => setQuiet((q) => ({ ...q, ...change }))} />
      )}
    </FormDialog>
  )
}
