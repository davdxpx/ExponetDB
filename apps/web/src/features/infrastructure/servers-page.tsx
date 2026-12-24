import type { Server, ServerProvider } from '@exponetdb/sdk/operations'
import {
  Input,
  Label,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import {
  ObservedTime,
  ResourceSheet,
  ResourceSheetAlert,
  ROW_LINK_ROW,
  RowLink,
  TierChip,
  UntrustedName,
} from '@exponetdb/ui-patterns'
import { useInfiniteQuery } from '@tanstack/react-query'
import { Fragment, type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { CreateButton } from '../../lib/ui/create-button.tsx'
import { ListView } from '../access/list-view.tsx'
import { loadedPages } from '../access/paged-list.ts'
import { LoadMore } from '../target-ops/paged.tsx'
import { usePlanRequest } from './actions.ts'
import { INFRA_PAGE_LIMIT, serverPagesQuery } from './keys.ts'
import { serverPath } from './model.ts'
import { InfraPage, InfraSection } from './parts.tsx'
import { isProvider, PROVIDER_GROUPS, ProviderName } from './provider.tsx'
import { RetiredBadge } from './retirement.tsx'

const DEFAULT_PROVIDER: ServerProvider = 'unknown'

/**
 * `/infrastructure/servers` (information-architecture.md §2.1): the servers
 * of the registry (`GET /servers`, `nodes.read`), page by page ("Load more"),
 * with what their agent last reported; each row leads to the server's page.
 * "Register server" in the header (and in the empty list) opens the resource
 * sheet, which asks for the plan `registry.server.create` (`POST /servers`,
 * `registry.manage`) and opens its review page. A server record holds no
 * address; endpoint addresses live on a cluster and only `registry.manage`
 * holders read them.
 */
export function ServersPage(): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const [registering, setRegistering] = useState(false)
  const list = useInfiniteQuery(serverPagesQuery(client))
  const register = holdsForAll(me, 'registry.manage') ? (
    <CreateButton onClick={() => setRegistering(true)}>{t('infra.servers.new')}</CreateButton>
  ) : undefined
  return (
    <InfraPage
      title={t('infra.servers.title')}
      description={t('infra.servers.description')}
      actions={register}
    >
      <InfraSection id="servers" title={t('infra.servers.list.title')}>
        <ListView
          readable={toReadable(loadedPages(list), {
            missing: (value) =>
              value.nextCursor === null
                ? undefined
                : [t('infra.list.more', { count: value.items.length || INFRA_PAGE_LIMIT })],
          })}
          error={list.error}
          what={t('infra.servers.what')}
          permission="nodes.read"
          isEmpty={(value) => value.items.length === 0 && value.nextCursor === null}
          emptyTitle={t('infra.servers.empty.title')}
          emptyDescription={t('infra.servers.empty.description')}
          emptyAction={register}
          onRetry={() => void list.refetch()}
          busy={list.isFetching && !list.isFetchingNextPage}
        >
          {(value) =>
            value.items.length === 0 ? null : (
              <>
                <ServerTable servers={value.items} />
                <LoadMore
                  more={value.nextCursor !== null}
                  loading={list.isFetchingNextPage}
                  onLoad={() => void list.fetchNextPage()}
                  label={t('infra.servers.loadMore')}
                />
              </>
            )
          }
        </ListView>
      </InfraSection>
      {registering ? <RegisterServerSheet onClose={() => setRegistering(false)} /> : null}
    </InfraPage>
  )
}

export function ServerFacts({ server }: { readonly server: Server }): ReactNode {
  const facts = server.observedFacts
  if (facts === null) return <span>{t('infra.servers.facts.none')}</span>
  return (
    <span className="flex flex-col gap-0.5 text-xs">
      <span className="inline-flex flex-wrap gap-x-2">
        <UntrustedName name={facts.os} label={t('infra.servers.facts.os')} />
        <UntrustedName name={facts.kernel} mono label={t('infra.servers.facts.kernel')} />
      </span>
      <span>
        {t('infra.servers.facts.size', {
          cpus: facts.cpus,
          memory: (facts.memoryBytes / 1024 ** 3).toFixed(1),
        })}
      </span>
      <span className="text-foreground-light">
        {t('infra.servers.facts.reported')} <ObservedTime observedAt={facts.reportedAt} withDate />
      </span>
    </span>
  )
}

function ServerTable({ servers }: { readonly servers: readonly Server[] }): ReactNode {
  return (
    <Table>
      <TableCaption className="sr-only">{t('infra.servers.caption')}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('infra.column.name')}</TableHead>
          <TableHead scope="col">{t('infra.servers.column.provider')}</TableHead>
          <TableHead scope="col">{t('infra.servers.column.location')}</TableHead>
          <TableHead scope="col">{t('infra.column.tier')}</TableHead>
          <TableHead scope="col">{t('infra.servers.column.facts')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {servers.map((server) => (
          <TableRow key={server.id} data-server={server.id} className={ROW_LINK_ROW}>
            <TableCell>
              <span className="flex flex-col gap-0.5">
                <span className="inline-flex flex-wrap items-center gap-2">
                  <ServerName server={server} />
                  {server.state === 'retired' ? <RetiredBadge /> : null}
                </span>
                <code className="font-mono text-xs text-foreground-lighter">{server.id}</code>
              </span>
            </TableCell>
            <TableCell>
              <ProviderName provider={server.provider} />
            </TableCell>
            <TableCell>
              {server.location === null ? (
                t('infra.value.none')
              ) : (
                <UntrustedName name={server.location} label={t('infra.servers.column.location')} />
              )}
            </TableCell>
            <TableCell>
              {server.derivedTier === null ? (
                t('infra.tier.noneDerived')
              ) : (
                <TierChip tier={server.derivedTier} />
              )}
            </TableCell>
            <TableCell>
              <ServerFacts server={server} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/** The server's name as the row's one link to its page (the id only builds the path). */
function ServerName({ server }: { readonly server: Server }): ReactNode {
  const name = <UntrustedName name={server.displayName} label={t('infra.column.name')} />
  const href = serverPath(server.id)
  return href === undefined ? name : <RowLink href={href}>{name}</RowLink>
}

/** Text a label of the registry accepts: 1 to `max` characters, no control characters. */
function labelOk(value: string, max: number): boolean {
  return value.length > 0 && value.length <= max && !/\p{Cc}/u.test(value)
}

/** "Register server": the plan `registry.server.create` from the resource sheet. */
function RegisterServerSheet({ onClose }: { readonly onClose: () => void }): ReactNode {
  const request = usePlanRequest()
  const nameId = useId()
  const providerId = useId()
  const locationId = useId()
  const refId = useId()
  const [displayName, setDisplayName] = useState('')
  const [location, setLocation] = useState('')
  const [providerRef, setProviderRef] = useState('')
  const [alert, setAlert] = useState('')
  const [busy, setBusy] = useState(false)
  // The design system's Select is a button with a listbox, not a form field: the choice is state.
  const [provider, setProvider] = useState<string>(DEFAULT_PROVIDER)

  const submit = async (): Promise<void> => {
    if (busy) return
    const name = displayName.trim()
    const where = location.trim()
    const ref = providerRef.trim()
    if (!labelOk(name, 128)) {
      setAlert(t('infra.servers.register.nameInvalid'))
      return
    }
    if (!isProvider(provider)) {
      setAlert(t('infra.servers.register.providerInvalid'))
      return
    }
    if ((where !== '' && !labelOk(where, 64)) || (ref !== '' && !labelOk(ref, 128))) {
      setAlert(t('infra.servers.register.labelInvalid'))
      return
    }
    setAlert('')
    setBusy(true)
    try {
      await request((client) =>
        client.operation('planServer', {
          body: {
            displayName: name,
            provider,
            ...(where === '' ? {} : { location: where }),
            ...(ref === '' ? {} : { providerRef: ref }),
          },
        }),
      )
    } catch (error) {
      setAlert(describeError(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ResourceSheet
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={t('infra.servers.sheet.title')}
      description={t('infra.servers.sheet.description')}
      submitLabel={t('infra.servers.register.submit')}
      onSubmit={submit}
      pending={busy}
      dirty={
        displayName !== '' || location !== '' || providerRef !== '' || provider !== DEFAULT_PROVIDER
      }
      formId="server-register-form"
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={nameId}>{t('infra.servers.register.name')}</Label>
        <Input
          id={nameId}
          name="displayName"
          maxLength={128}
          autoComplete="off"
          value={displayName}
          onChange={(event) => setDisplayName(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={providerId}>{t('infra.servers.register.provider')}</Label>
        <Select value={provider} onValueChange={setProvider} disabled={busy}>
          <SelectTrigger id={providerId}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PROVIDER_GROUPS.map((group, index) => (
              <Fragment key={group.id}>
                {index > 0 && <SelectSeparator />}
                <SelectGroup>
                  <SelectLabel>{t(`infra.servers.providerGroup.${group.id}`)}</SelectLabel>
                  {group.providers.map((p) => (
                    <SelectItem key={p} value={p}>
                      <ProviderName provider={p} />
                    </SelectItem>
                  ))}
                </SelectGroup>
              </Fragment>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={locationId}>{t('infra.servers.register.location')}</Label>
        <Input
          id={locationId}
          name="location"
          maxLength={64}
          autoComplete="off"
          value={location}
          onChange={(event) => setLocation(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={refId}>{t('infra.servers.register.providerRef')}</Label>
        <Input
          id={refId}
          name="providerRef"
          maxLength={128}
          autoComplete="off"
          value={providerRef}
          onChange={(event) => setProviderRef(event.target.value)}
        />
      </div>
      <p className="m-0 text-sm text-foreground-light">{t('resource.plan.note')}</p>
      <ResourceSheetAlert>{alert}</ResourceSheetAlert>
    </ResourceSheet>
  )
}
