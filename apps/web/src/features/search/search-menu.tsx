import {
  Bot,
  Cable,
  Database,
  FolderKanban,
  GitCompareArrows,
  Layers,
  Lightbulb,
  type LucideIcon,
  Server,
  Table2,
  Users,
} from '@exponetdb/icons'
import { Button, CommandGroup, CommandItem } from '@exponetdb/ui'
import {
  CommandHeader,
  CommandMenuBackButton,
  CommandMenuInput,
  CommandMenuList,
  generateCommandClassNames,
  isAppPath,
  TierChip,
  UntrustedName,
  useCommandMenuQuery,
  useNavigate,
  useSetCommandMenuOpen,
} from '@exponetdb/ui-patterns'
import { useRouterState } from '@tanstack/react-router'
import { type ReactNode, useMemo } from 'react'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { targetHref } from '../../shell/navigation.ts'
import { targetOfPathname } from '../target/params.ts'
import { readRecentTargets } from '../target/recent-storage.ts'
import { type SearchResult, useSearch } from './use-search.ts'

/**
 * The first page of the command menu: what the search over everything finds, above the commands.
 * Every result is an option of the same list, so the arrow keys, Enter and a screen reader treat
 * it like a command. Below the list stands what was not searched, so an empty list is never
 * mistaken for "it does not exist".
 */
export function SearchMenu(): ReactNode {
  const me = useMe()
  const typed = useCommandMenuQuery()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const first = useMemo(() => {
    const current = targetOfPathname(pathname)?.path
    const recent = readRecentTargets(me.identity.id)
    return current === undefined ? recent : [current, ...recent.filter((path) => path !== current)]
  }, [pathname, me.identity.id])
  const result = useSearch(typed, me, first)
  const complete =
    result.loading.length + result.failed.length + result.cut.length === 0 &&
    result.skipped + result.suspended === 0 &&
    !result.short &&
    result.guessed === undefined
  return (
    <>
      <CommandHeader>
        <CommandMenuBackButton />
        <CommandMenuInput placeholder={t('search.placeholder')} />
      </CommandHeader>
      <CommandMenuList
        found={result.searching ? <Results result={result} /> : null}
        foundCount={result.count}
        statusText={({ searching, count }) => {
          if (count > 0) {
            if (!searching) return ''
            if (!complete) return t('search.count.unsure', { count })
            return t(result.more ? 'search.count.more' : 'search.count', { count })
          }
          if (!complete) return t('search.none.unsure')
          return t(result.limited ? 'search.none.limited' : 'search.none')
        }}
      />
      <Notes result={result} />
    </>
  )
}

const OBJECT_KINDS: Readonly<Record<string, MessageKey>> = {
  schema: 'search.kind.schema',
  table: 'search.kind.table',
  view: 'search.kind.view',
  materialized_view: 'search.kind.materialized_view',
  function: 'search.kind.function',
  procedure: 'search.kind.procedure',
  sequence: 'search.kind.sequence',
  type: 'search.kind.type',
  index: 'search.kind.index',
  policy: 'search.kind.policy',
  trigger: 'search.kind.trigger',
  extension: 'search.kind.extension',
}

const ID_KINDS = {
  operation: 'search.kind.operation',
  plan: 'search.kind.plan',
  server: 'search.kind.server',
  cluster: 'search.kind.cluster',
  node: 'search.kind.node',
  client: 'search.kind.client',
} as const satisfies Record<string, MessageKey>

const SEVERITIES = {
  critical: 'search.severity.critical',
  warning: 'search.severity.warning',
  info: 'search.severity.info',
} as const satisfies Record<string, MessageKey>

function Results({ result }: { readonly result: SearchResult }): ReactNode {
  const { id } = result
  return (
    <>
      {id === undefined ? null : (
        <Group heading={t('search.group.open')}>
          <Hit
            value={`id:${id.href}`}
            href={id.href}
            icon={id.kind === 'server' || id.kind === 'cluster' ? Server : GitCompareArrows}
            name={id.href.slice(id.href.lastIndexOf('/') + 1)}
            detail={t(ID_KINDS[id.kind])}
          />
        </Group>
      )}
      <Group heading={t('search.group.databases')}>
        {result.databases.map(({ route, tier }) => (
          <Hit
            key={route.path}
            value={`database:${route.path}`}
            href={targetHref(route, '')}
            icon={Database}
            name={route.environment}
            detail={`${route.product} / ${route.project}`}
            badge={<TierChip tier={tier} />}
          />
        ))}
      </Group>
      <Group heading={t('search.group.projects')}>
        {result.projects.map(({ product, project }) => (
          <Hit
            key={`${product}/${project}`}
            value={`project:${product}/${project}`}
            href={`/p/${product}/${project}`}
            icon={FolderKanban}
            name={project}
            detail={product}
          />
        ))}
      </Group>
      <Group heading={t('search.group.objects')}>
        {result.objects.map(({ key, object, route, href }) => {
          const words = Object.hasOwn(OBJECT_KINDS, object.kind)
            ? OBJECT_KINDS[object.kind]
            : undefined
          return (
            <Hit
              key={key}
              value={`object:${key}`}
              href={href}
              icon={object.kind === 'table' ? Table2 : Layers}
              name={
                object.kind === 'schema' || object.schema === ''
                  ? object.name
                  : `${object.schema}.${object.name}`
              }
              detail={route.path}
              badge={words === undefined ? object.kind : t(words)}
            />
          )
        })}
      </Group>
      <Group heading={t('search.group.migrations')}>
        {result.migrations.map(({ id: migration, name, route, href }) => (
          <Hit
            key={`${route.path}:${migration}`}
            value={`migration:${route.path}:${migration}`}
            href={href}
            icon={GitCompareArrows}
            name={name}
            detail={route.path}
          />
        ))}
      </Group>
      <Group heading={t('search.group.servers')}>
        {result.places.map((place) => (
          <Hit
            key={place.id}
            value={`place:${place.id}`}
            href={`/infrastructure/${place.kind}s/${place.id}`}
            icon={Server}
            name={place.name}
            detail={place.retired ? t('search.retired') : undefined}
            badge={t(ID_KINDS[place.kind])}
          />
        ))}
      </Group>
      <Group heading={t('search.group.people')}>
        {result.people.map((person) => (
          <Hit
            key={person.id}
            value={`person:${person.id}`}
            href={`/access/${person.kind === 'service' ? 'service-accounts' : 'people'}/${person.id}`}
            icon={person.kind === 'service' ? Bot : Users}
            name={person.name}
            detail={person.email === person.name ? undefined : (person.email ?? undefined)}
            badge={t(person.kind === 'service' ? 'search.kind.service' : 'search.kind.person')}
          />
        ))}
      </Group>
      <Group heading={t('search.group.apps')}>
        {result.apps.map((app) => (
          <Hit
            key={app.id}
            value={`app:${app.id}`}
            href={`/access/oauth-clients/${app.id}`}
            icon={Cable}
            name={app.name}
            detail={app.clientId}
            badge={app.state === 'active' ? undefined : t('search.inactive')}
          />
        ))}
      </Group>
      <Group heading={t('search.group.findings')}>
        {result.findings.map(({ finding, route }) => (
          <Hit
            key={finding.id}
            value={`finding:${finding.id}`}
            href={targetHref(route, '/findings')}
            icon={Lightbulb}
            name={finding.summary}
            detail={route.path}
            badge={t(SEVERITIES[finding.severity])}
          />
        ))}
      </Group>
    </>
  )
}

function Group(props: { readonly heading: string; readonly children: ReactNode }): ReactNode {
  if (Array.isArray(props.children) && props.children.length === 0) return null
  return (
    <CommandGroup
      heading={props.heading}
      forceMount
      className="overflow-hidden px-2 py-2 text-foreground-lighter **:[[cmdk-group-heading]]:px-2 **:[[cmdk-group-heading]]:pb-1.5 **:[[cmdk-group-heading]]:text-sm"
    >
      {props.children}
    </CommandGroup>
  )
}

/** One result. The name and the detail may come from a database or a person: always shown as text. */
function Hit(props: {
  readonly value: string
  readonly href: string
  readonly icon: LucideIcon
  readonly name: string
  readonly detail?: string | undefined
  readonly badge?: ReactNode
}): ReactNode {
  const navigate = useNavigate()
  const setOpen = useSetCommandMenuOpen()
  const { href, icon: Icon } = props
  if (!isAppPath(href)) return null
  return (
    <CommandItem
      value={props.value}
      forceMount
      className={generateCommandClassNames(true)}
      onSelect={() => {
        setOpen(false)
        navigate(href)
      }}
    >
      <Icon aria-hidden="true" className="shrink-0 text-foreground-lighter" strokeWidth={1.5} />
      <span className="flex min-w-0 flex-1 flex-col md:flex-row md:items-baseline md:gap-2">
        <UntrustedName
          name={props.name}
          expandable={false}
          className="min-w-0 truncate text-foreground"
        />
        {props.detail === undefined ? null : (
          <UntrustedName
            name={props.detail}
            expandable={false}
            className="min-w-0 truncate text-xs text-foreground-lighter"
          />
        )}
      </span>
      {props.badge === undefined ? null : (
        <span className="shrink-0 text-xs text-foreground-lighter">{props.badge}</span>
      )}
    </CommandItem>
  )
}

/** What the search has not looked at, or not yet. */
function Notes({ result }: { readonly result: SearchResult }): ReactNode {
  const list = (parts: readonly string[]) => parts.join(', ')
  const notes: string[] = []
  if (result.loading.length > 0) notes.push(t('search.loading', { what: list(result.loading) }))
  if (result.cut.length > 0) notes.push(t('search.cut', { what: list(result.cut) }))
  if (result.skipped > 0) notes.push(t('search.skipped', { count: result.skipped }))
  if (result.suspended > 0) notes.push(t('search.suspended', { count: result.suspended }))
  if (result.more) notes.push(t('search.more'))
  if (result.short) notes.push(t(result.searching ? 'search.short' : 'search.short.all'))
  if (result.guessed !== undefined) {
    notes.push(t('search.guessed', { name: result.guessed }))
  }
  if (notes.length === 0 && result.failed.length === 0) return null
  return (
    <div className="flex shrink-0 flex-col gap-1 border-t border-default px-4 py-2 text-xs text-foreground-light">
      {result.failed.length === 0 ? null : (
        <div className="flex items-center justify-between gap-3">
          <p role="alert">{t('search.failed', { what: list(result.failed) })}</p>
          <Button type="button" variant="outline" size="tiny" onClick={result.retry}>
            {t('state.retry')}
          </Button>
        </div>
      )}
      {notes.map((note) => (
        <p key={note}>{note}</p>
      ))}
    </div>
  )
}
