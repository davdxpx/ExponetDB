import type { PageBreadcrumbItem } from '@exponetdb/ui-patterns'
import { isSchemaKind, isSlug, parseTargetParams } from '../features/target/params.ts'
import { t } from '../lib/i18n/i18n.ts'
import { ULID } from '../lib/navigation/links.ts'
import {
  GLOBAL_NAV,
  isCurrent,
  NAV_SECTIONS,
  navItemShown,
  projectHref,
  sectionOf,
  shownSections,
  TARGET_NAV,
  targetHref,
} from './navigation.ts'

/**
 * The breadcrumb trail of a detail page, derived from the route that is
 * matched and its parameters (information-architecture.md section 2): the
 * labels are the navigation's own (`NAV_SECTIONS`, `GLOBAL_NAV`, `TARGET_NAV`),
 * the last crumb is the typed id or schema kind of the page, and every link
 * leads to a parent route of the page, built from the navigation's paths and
 * the validated slugs, never from text. A parameter that fails its grammar
 * (an id that is not `pln_<ULID>`, a slug that is not a slug, a kind that is not
 * a schema kind) gives no trail at all: the page itself renders "not found" for
 * it, and nothing of the address is shown.
 */

const sectionLabel = (id: string): string =>
  NAV_SECTIONS.find((section) => section.id === id)?.label ?? id

const pageLabel = (id: string): string => GLOBAL_NAV.find((item) => item.id === id)?.label ?? id

const targetLabel = (id: string): string => TARGET_NAV.find((item) => item.id === id)?.label ?? id

interface IdTrail {
  /** The route parameter that holds the id. */
  readonly param: string
  /** The prefix of the id (`pln` for `pln_<ULID>`). */
  readonly prefix: string
  readonly section: { readonly label: string; readonly href: string }
  readonly list: { readonly label: string; readonly href: string }
}

/** The detail pages of the global level, by route id (a map, so no route id can name a prototype member). */
const ID_TRAILS: ReadonlyMap<string, IdTrail> = new Map<string, IdTrail>(
  Object.entries({
    '/_app/changes/plans/$planId': {
      param: 'planId',
      prefix: 'pln',
      section: { label: sectionLabel('changes'), href: '/changes' },
      list: { label: pageLabel('plans'), href: '/changes/plans' },
    },
    '/_app/changes/operations/$operationId': {
      param: 'operationId',
      prefix: 'op',
      section: { label: sectionLabel('changes'), href: '/changes' },
      list: { label: pageLabel('operations'), href: '/changes/operations' },
    },
    '/_app/infrastructure/servers/$serverId': {
      param: 'serverId',
      prefix: 'srv',
      section: { label: sectionLabel('infrastructure'), href: '/infrastructure/servers' },
      list: { label: pageLabel('servers'), href: '/infrastructure/servers' },
    },
    '/_app/infrastructure/clusters/$clusterId': {
      param: 'clusterId',
      prefix: 'cls',
      section: { label: sectionLabel('infrastructure'), href: '/infrastructure/servers' },
      list: { label: pageLabel('clusters'), href: '/infrastructure/clusters' },
    },
    '/_app/access/people/$identityId': {
      param: 'identityId',
      prefix: 'idn',
      section: { label: sectionLabel('access'), href: '/access/people' },
      list: { label: pageLabel('people'), href: '/access/people' },
    },
    '/_app/access/service-accounts/$identityId': {
      param: 'identityId',
      prefix: 'idn',
      section: { label: sectionLabel('access'), href: '/access/people' },
      list: { label: pageLabel('service-accounts'), href: '/access/service-accounts' },
    },
    '/_app/access/oauth-clients/$oauthClientId': {
      param: 'oauthClientId',
      prefix: 'cli',
      section: { label: sectionLabel('access'), href: '/access/people' },
      list: { label: pageLabel('oauth-clients'), href: '/access/oauth-clients' },
    },
    '/_app/infrastructure/nodes/$nodeId': {
      param: 'nodeId',
      prefix: 'nod',
      section: { label: sectionLabel('infrastructure'), href: '/infrastructure/servers' },
      list: { label: pageLabel('nodes'), href: '/infrastructure/nodes' },
    },
    '/_app/settings/break-glass/$grantId': {
      param: 'grantId',
      prefix: 'bgl',
      section: { label: sectionLabel('settings'), href: '/settings/products' },
      list: { label: pageLabel('break-glass'), href: '/settings/break-glass' },
    },
  }),
)

/** The id of a detail page of the global level, once it passes its grammar. */
export function pageId(
  routeId: string,
  params: Readonly<Record<string, unknown>>,
): string | undefined {
  const trail = ID_TRAILS.get(routeId)
  return trail === undefined ? undefined : idOf(trail.prefix, params[trail.param])
}

const TARGET_KIND_ROUTE = '/_app/t/$product/$project/$environment/schema/$kind'
const REGISTER_ROUTE = '/_app/targets/register'
const PROJECT_ROUTE = '/_app/p/$product/$project/'
const EXECUTION_ROLES_ROUTE = '/_app/p/$product/$project/execution-roles'

function idOf(prefix: string, value: unknown): string | undefined {
  return typeof value === 'string' && new RegExp(`^${prefix}_${ULID}$`).test(value)
    ? value
    : undefined
}

/** A crumb that links to the page the next crumb also links to adds nothing: it is shown as text. */
function withoutRepeatedLinks(
  crumbs: readonly PageBreadcrumbItem[],
): readonly PageBreadcrumbItem[] {
  return crumbs.map((crumb, index) =>
    crumb.href !== undefined && crumbs[index + 1]?.href === crumb.href
      ? { label: crumb.label }
      : crumb,
  )
}

/**
 * The trail for the matched route, or `undefined` for a page that has none
 * (only detail pages do) or whose parameters do not pass their grammar.
 */
export function breadcrumbTrail(
  routeId: string,
  params: Readonly<Record<string, unknown>>,
): readonly PageBreadcrumbItem[] | undefined {
  const idTrail = ID_TRAILS.get(routeId)
  if (idTrail !== undefined) {
    const id = idOf(idTrail.prefix, params[idTrail.param])
    if (id === undefined) return undefined
    return withoutRepeatedLinks([idTrail.section, idTrail.list, { label: id }])
  }
  if (routeId === REGISTER_ROUTE) {
    return [{ label: sectionLabel('targets'), href: '/targets' }, { label: t('register.title') }]
  }
  if (routeId === PROJECT_ROUTE || routeId === EXECUTION_ROLES_ROUTE) {
    const product = params['product']
    const project = params['project']
    if (!isSlug(product) || !isSlug(project)) return undefined
    const projects = { label: sectionLabel('projects'), href: '/projects' }
    if (routeId === PROJECT_ROUTE) return [projects, { label: `${product}/${project}` }]
    return [
      projects,
      { label: `${product}/${project}`, href: projectHref(product, project) },
      { label: t('executionRoles.title') },
    ]
  }
  if (routeId === TARGET_KIND_ROUTE) {
    const target = parseTargetParams({
      product: strOrUndefined(params['product']),
      project: strOrUndefined(params['project']),
      environment: strOrUndefined(params['environment']),
    })
    const kind = params['kind']
    if (target === undefined || !isSchemaKind(kind)) return undefined
    return [
      { label: sectionLabel('targets'), href: '/targets' },
      { label: target.path, href: targetHref(target) },
      { label: targetLabel('schema'), href: targetHref(target, '/schema') },
      { label: kind.replaceAll('-', ' ') },
    ]
  }
  return undefined
}

function strOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * The path of a fleet page for the header: the section, then the page, and on a detail page the
 * whole of its trail. Every step above the page links to its page. The overview has no step of its
 * own, and a section whose only page carries its name is one step. What the address has below a
 * known page and its grammar does not accept is never shown: the path ends at the page above it,
 * as a link. `held` are the person's permissions: a section leads where the rail leads for them,
 * and a section or a page the navigation does not offer them stays as text.
 */
export function fleetPath(
  pathname: string,
  detail: readonly PageBreadcrumbItem[] | undefined,
  held: ReadonlySet<string> | undefined,
): readonly PageBreadcrumbItem[] {
  const section = sectionOf(pathname)
  if (section === undefined || pathname === '/') return detail ?? []
  const step = (label: string, href: string | undefined): PageBreadcrumbItem =>
    href === undefined || href === pathname ? { label } : { label, href }
  const first = step(
    section.label,
    shownSections(held).find((entry) => entry.id === section.id)?.path,
  )
  const offered = (href: string | undefined): string | undefined => {
    const item = GLOBAL_NAV.find((entry) => entry.path === href)
    return item === undefined || navItemShown(item, held) ? href : undefined
  }
  if (detail !== undefined) {
    const [, ...below] = detail
    return withoutRepeatedLinks([first, ...below.map((c) => step(c.label, offered(c.href)))])
  }
  // The longest match is the page (`/changes` and `/changes/plans`).
  const page = GLOBAL_NAV.filter(
    (item) => item.section === section.id && isCurrent(item.path, pathname),
  ).sort((a, b) => b.path.length - a.path.length)[0]
  if (page === undefined || page.label === section.label) return [first]
  // `/changes` has the section's other pages below it: an unknown address there is not its page.
  const holdsPages = GLOBAL_NAV.some(
    (item) => item.path !== page.path && isCurrent(page.path, item.path),
  )
  if (holdsPages && page.path !== pathname) return [first]
  return withoutRepeatedLinks([first, step(page.label, offered(page.path))])
}
