import {
  Activity,
  Cable,
  Database,
  DatabaseBackup,
  FileDiff,
  FolderKanban,
  Gauge,
  GitCompareArrows,
  House,
  KeyRound,
  Layers,
  LayoutDashboard,
  Lightbulb,
  Lock,
  type LucideIcon,
  Rows3,
  ScrollText,
  Server,
  Settings,
  Settings2,
  Siren,
  SquareTerminal,
  Table2,
  Users,
} from '@exponetdb/icons'
import type { CommandShortcutId } from '@exponetdb/ui-patterns'
import { SCHEMA_KINDS, type TARGET_SECTIONS } from '../lib/navigation/links.ts'

/**
 * The information architecture as data (information-architecture.md §2):
 * the sections of the icon rail, the pages of each section (its section
 * menu), the target sections and what each needs. The shell, the command
 * menu and the shortcut sheet read these lists; a page whose requirement
 * does not hold renders a named state instead of a broken page. `wave`
 * marks pages whose data arrives later (order D7): they exist, they are
 * navigable, and they say "not available yet".
 */
export type Requirement =
  | 'target.reachable'
  | 'node.online'
  | 'od21'
  | 'permission:access.read'
  | 'permission:access.manage'
  | 'permission:targets.read'
  | 'permission:diagnostics.read'
  | 'permission:migrations.read'
  | 'permission:backups.read'
  | 'permission:audit.read'
  | 'permission:registry.manage'
  | 'permission:plans.approve'
  | 'permission:policy.manage'
  | 'permission:nodes.read'

/** Named here because a project's page leads to it as well. */
export const PROJECT_ROLES = { label: 'Project roles', path: '/access/project-roles' } as const

export type SectionId =
  | 'overview'
  | 'projects'
  | 'targets'
  | 'changes'
  | 'infrastructure'
  | 'backups'
  | 'access'
  | 'audit'
  | 'settings'

/** A section of the icon rail. */
export interface NavSection {
  readonly id: SectionId
  readonly label: string
  /** Where the rail item goes: the section's first page. */
  readonly path: string
  /** The paths that belong to the section (each page and the pages below it). */
  readonly prefixes: readonly string[]
  readonly icon: LucideIcon
  /** The `G` sequence of the registry (`packages/ui-patterns/src/shortcuts`). */
  readonly shortcut: CommandShortcutId
  /** Sections of the same block sit together; a separator divides the blocks. */
  readonly block: 1 | 2 | 3 | 4
}

export const NAV_SECTIONS: readonly NavSection[] = [
  {
    id: 'overview',
    label: 'Overview',
    path: '/',
    // The fleet overview is `/` alone; the findings across every database sit beside it.
    prefixes: ['/findings'],
    icon: LayoutDashboard,
    shortcut: 'nav.overview',
    block: 1,
  },
  {
    // The portfolio of projects and each project's home (`/p/<product>/<project>`): the level
    // between the fleet and one target (ADR-0035).
    id: 'projects',
    label: 'Projects',
    path: '/projects',
    prefixes: ['/projects', '/p'],
    icon: FolderKanban,
    shortcut: 'nav.projects',
    block: 1,
  },
  {
    id: 'targets',
    label: 'Databases',
    path: '/targets',
    prefixes: ['/targets', '/t'],
    icon: Database,
    shortcut: 'nav.targets',
    block: 1,
  },
  {
    id: 'changes',
    label: 'Changes',
    path: '/changes',
    prefixes: ['/changes', '/approvals'],
    icon: GitCompareArrows,
    shortcut: 'nav.changes',
    block: 1,
  },
  {
    id: 'infrastructure',
    label: 'Infrastructure',
    path: '/infrastructure/servers',
    prefixes: ['/infrastructure'],
    icon: Server,
    shortcut: 'nav.infrastructure',
    block: 2,
  },
  {
    id: 'backups',
    label: 'Backups',
    path: '/backups',
    prefixes: ['/backups'],
    icon: DatabaseBackup,
    shortcut: 'nav.backups',
    block: 2,
  },
  {
    id: 'access',
    label: 'Access',
    path: '/access/people',
    prefixes: ['/access', '/connect'],
    icon: Users,
    shortcut: 'nav.access',
    block: 3,
  },
  {
    id: 'audit',
    label: 'Audit',
    path: '/audit',
    prefixes: ['/audit'],
    icon: ScrollText,
    shortcut: 'nav.audit',
    block: 3,
  },
  {
    id: 'settings',
    label: 'Settings',
    path: '/settings/products',
    prefixes: ['/settings'],
    icon: Settings,
    shortcut: 'nav.settings',
    block: 4,
  },
]

/** A page of the global level. */
export interface NavItem {
  readonly id: string
  /** Message-free label; the English text the shell shows. */
  readonly label: string
  readonly path: string
  readonly section: SectionId
  /** A shortcut of the registry that goes to this page, when the page has its own. */
  readonly shortcut?: CommandShortcutId
  readonly requires: readonly Requirement[]
  /**
   * The permissions of which any one shows the page in the navigation, when that differs from
   * its `permission:` requirements (a page that also serves the person's own records).
   */
  readonly shownWith?: readonly string[]
  readonly wave?: '9'
}

export const GLOBAL_NAV: readonly NavItem[] = [
  { id: 'overview', label: 'Overview', path: '/', section: 'overview', requires: [] },
  // What needs a person across the fleet (`GET /findings`). It belongs to the overview, whose
  // purpose is the same, and not to Databases: a section menu there would sit beside every
  // target page.
  {
    id: 'findings',
    label: 'Findings',
    path: '/findings',
    section: 'overview',
    requires: ['permission:diagnostics.read'],
  },
  {
    id: 'project-list',
    label: 'Projects',
    path: '/projects',
    section: 'projects',
    requires: ['permission:targets.read'],
  },
  {
    id: 'targets',
    label: 'Databases',
    path: '/targets',
    section: 'targets',
    requires: ['permission:targets.read'],
  },
  { id: 'changes', label: 'All changes', path: '/changes', section: 'changes', requires: [] },
  {
    id: 'plans',
    label: 'Plans',
    path: '/changes/plans',
    section: 'changes',
    shortcut: 'nav.plans',
    requires: [],
  },
  {
    id: 'operations',
    label: 'Operations',
    path: '/changes/operations',
    section: 'changes',
    shortcut: 'nav.operations',
    requires: [],
  },
  {
    id: 'promotion',
    label: 'Promotion',
    path: '/changes/promotion',
    section: 'changes',
    requires: ['permission:migrations.read'],
  },
  {
    id: 'approvals',
    label: 'Approvals',
    path: '/approvals',
    section: 'changes',
    requires: ['permission:plans.approve'],
  },
  {
    id: 'servers',
    label: 'Servers',
    path: '/infrastructure/servers',
    section: 'infrastructure',
    requires: ['permission:nodes.read'],
  },
  {
    id: 'clusters',
    label: 'Clusters',
    path: '/infrastructure/clusters',
    section: 'infrastructure',
    requires: ['permission:nodes.read'],
  },
  {
    id: 'nodes',
    label: 'Nodes',
    path: '/infrastructure/nodes',
    section: 'infrastructure',
    requires: ['permission:nodes.read'],
  },
  {
    id: 'certificates',
    label: 'Certificates',
    path: '/infrastructure/certificates',
    section: 'infrastructure',
    requires: ['permission:nodes.read'],
  },
  {
    id: 'backups',
    label: 'Backups',
    path: '/backups',
    section: 'backups',
    requires: ['permission:backups.read'],
  },
  {
    id: 'people',
    label: 'People',
    path: '/access/people',
    section: 'access',
    requires: ['permission:access.read'],
  },
  {
    id: 'roles',
    label: 'Roles',
    path: '/access/roles',
    section: 'access',
    requires: ['permission:access.read'],
  },
  {
    id: 'access-review',
    label: 'Access review',
    path: '/access/review',
    section: 'access',
    requires: ['permission:access.read'],
  },
  {
    // The one page of this section for whoever manages access in a product or project only.
    id: 'project-roles',
    ...PROJECT_ROLES,
    section: 'access',
    requires: ['permission:access.manage'],
  },
  {
    id: 'service-accounts',
    label: 'Service accounts',
    path: '/access/service-accounts',
    section: 'access',
    requires: ['permission:access.read'],
  },
  {
    id: 'oauth-clients',
    label: 'OAuth clients',
    path: '/access/oauth-clients',
    section: 'access',
    requires: ['permission:access.read'],
  },
  {
    id: 'connected-apps',
    label: 'Connected apps',
    path: '/access/connected-apps',
    section: 'access',
    // The clients of everybody. One's own are on the account page.
    requires: ['permission:access.read'],
  },
  // How to connect an MCP client to this installation (order §8); API keys live on the
  // service accounts page, so they have no page of their own.
  { id: 'connect', label: 'Connect a client', path: '/connect', section: 'access', requires: [] },
  {
    id: 'audit',
    label: 'Audit',
    path: '/audit',
    section: 'audit',
    requires: ['permission:audit.read'],
  },
  {
    id: 'products',
    label: 'Products',
    path: '/settings/products',
    section: 'settings',
    requires: ['permission:targets.read'],
  },
  // The page itself is built by another change; this is its entry in the section menu.
  {
    id: 'projects',
    label: 'Projects',
    path: '/settings/projects',
    section: 'settings',
    requires: ['permission:targets.read'],
  },
  {
    id: 'environments',
    label: 'Environments',
    path: '/settings/environments',
    section: 'settings',
    requires: ['permission:targets.read'],
  },
  {
    id: 'policies',
    label: 'Policies',
    path: '/settings/policies',
    section: 'settings',
    // `GET /policy-settings` is an access read.
    requires: ['permission:access.read'],
  },
  {
    id: 'notifications',
    label: 'Notifications',
    path: '/settings/notifications',
    section: 'settings',
    // The inbox and the channels are both `policy.manage` reads.
    requires: ['permission:policy.manage'],
  },
  {
    id: 'installation',
    label: 'Installation',
    path: '/settings/installation',
    section: 'settings',
    requires: [],
    // Both reads of the page are of the installation as a whole.
    shownWith: ['nodes.read'],
  },
  {
    id: 'break-glass',
    label: 'Break-glass',
    path: '/settings/break-glass',
    section: 'settings',
    requires: ['permission:policy.manage'],
    // The page also lists the person's own grants, which `breakglass.activate` reads.
    shownWith: ['policy.manage', 'breakglass.activate'],
  },
]

/** Whether `pathname` is the page at `path` or a page below it (never a sibling sharing a prefix). */
export function isCurrent(path: string, pathname: string): boolean {
  if (path === '/') return pathname === '/'
  return pathname === path || pathname.startsWith(`${path}/`)
}

/** The rail section a path belongs to; the overview only at `/`. */
export function sectionOf(pathname: string): NavSection | undefined {
  if (pathname === '/') return NAV_SECTIONS[0]
  return NAV_SECTIONS.find((section) =>
    section.prefixes.some((prefix) => isCurrent(prefix, pathname)),
  )
}

/**
 * Whether the navigation offers a page to a person holding `held` (UXT-3 round 2 F-9): every
 * permission it requires, or any of its `shownWith`. `held` undefined offers every page. It is a
 * reading aid like the page gates: the server decides every request, and a page reached by its
 * address still shows its refusal.
 */
export function navItemShown(item: NavItem, held: ReadonlySet<string> | undefined): boolean {
  if (held === undefined) return true
  if (item.shownWith !== undefined) return item.shownWith.some((name) => held.has(name))
  return item.requires.every(
    (requirement) =>
      !requirement.startsWith('permission:') || held.has(requirement.slice('permission:'.length)),
  )
}

/** The pages of a section, its section menu; a section with one page has none. */
export function sectionMenu(section: SectionId, held?: ReadonlySet<string>): readonly NavItem[] {
  const pages = GLOBAL_NAV.filter((item) => item.section === section && navItemShown(item, held))
  return pages.length > 1 ? pages : []
}

/**
 * The rail sections a person is offered: a section none of whose pages the person can use is
 * left out, and a section whose first page is not offered goes to its first page that is.
 */
export function shownSections(held: ReadonlySet<string> | undefined): readonly NavSection[] {
  return NAV_SECTIONS.flatMap((section) => {
    const pages = GLOBAL_NAV.filter((item) => item.section === section.id)
    const shown = pages.filter((item) => navItemShown(item, held))
    if (pages.length === 0 || shown.some((item) => item.path === section.path)) return [section]
    const first = shown[0]
    return first === undefined ? [] : [{ ...section, path: first.path }]
  })
}

export type TargetSection = (typeof TARGET_SECTIONS)[number] | 'overview'

export interface TargetNavItem {
  readonly id: TargetSection
  readonly label: string
  /** Appended to `/t/<product>/<project>/<environment>`. */
  readonly suffix: string
  readonly requires: readonly Requirement[]
  readonly wave?: '9'
  /** The glyph of the section in the target's rail. */
  readonly icon: LucideIcon
  /**
   * The rail's group, as Studio groups a project's rail: the target and its data (1), its
   * changes (2), what runs on it (3), how it is kept (4); a separator divides the groups.
   */
  readonly group: 1 | 2 | 3 | 4
}

/** The target sections, grouped as the target's rail shows them (information-architecture.md §2.2). */
export const TARGET_NAV: readonly TargetNavItem[] = [
  { id: 'overview', label: 'Overview', suffix: '', requires: [], icon: House, group: 1 },
  // The rows of a table, read-only (`features/schema/data-page.tsx`).
  {
    id: 'data',
    label: 'Data',
    suffix: '/data',
    requires: ['target.reachable'],
    icon: Rows3,
    group: 1,
  },
  {
    id: 'schema',
    label: 'Schema',
    suffix: '/schema',
    requires: ['target.reachable'],
    icon: Table2,
    group: 1,
  },
  {
    id: 'sql',
    label: 'SQL',
    suffix: '/sql',
    requires: ['target.reachable'],
    icon: SquareTerminal,
    group: 1,
  },
  // The roles of the database itself; who may use ExponetDB is `/access`.
  {
    id: 'access',
    label: 'Database access',
    suffix: '/access',
    requires: ['target.reachable'],
    icon: KeyRound,
    group: 1,
  },
  {
    id: 'migrations',
    label: 'Migrations',
    suffix: '/migrations',
    requires: [],
    icon: Layers,
    group: 2,
  },
  // The environments of the project side by side (`/t/<product>/<project>/<environment>/compare`).
  {
    id: 'compare',
    label: 'Compare environments',
    suffix: '/compare',
    requires: [],
    icon: GitCompareArrows,
    group: 2,
  },
  { id: 'drift', label: 'Drift', suffix: '/drift', requires: [], icon: FileDiff, group: 2 },
  {
    id: 'connections',
    label: 'Connections',
    suffix: '/connections',
    requires: ['target.reachable'],
    icon: Cable,
    group: 3,
  },
  {
    id: 'locks',
    label: 'Locks',
    suffix: '/locks',
    requires: ['target.reachable'],
    icon: Lock,
    group: 3,
  },
  {
    id: 'performance',
    label: 'Performance',
    suffix: '/performance',
    requires: [],
    icon: Gauge,
    group: 3,
  },
  {
    id: 'activity',
    label: 'Activity',
    suffix: '/activity',
    requires: [],
    icon: Activity,
    group: 3,
  },
  { id: 'findings', label: 'Findings', suffix: '/findings', requires: [], icon: Siren, group: 3 },
  {
    id: 'advisors',
    label: 'Advisors',
    suffix: '/advisors',
    requires: ['target.reachable'],
    icon: Lightbulb,
    group: 3,
  },
  {
    id: 'backups',
    label: 'Backups',
    suffix: '/backups',
    requires: [],
    icon: DatabaseBackup,
    group: 4,
  },
  {
    id: 'configuration',
    label: 'Configuration',
    suffix: '/configuration',
    requires: [],
    icon: Settings2,
    group: 4,
  },
]

/**
 * The `D` sequences: a page of the database the person is on, by its section. The section's
 * command and the tooltip in the target's rail read them from here.
 */
export const TARGET_SHORTCUTS: Readonly<Partial<Record<TargetSection, CommandShortcutId>>> = {
  overview: 'db.overview',
  data: 'db.data',
  schema: 'db.schema',
  sql: 'db.sql',
  migrations: 'db.migrations',
  compare: 'db.compare',
  drift: 'db.drift',
  connections: 'db.connections',
  locks: 'db.locks',
  performance: 'db.performance',
  activity: 'db.activity',
  findings: 'db.findings',
  advisors: 'db.advisors',
  backups: 'db.backups',
  configuration: 'db.configuration',
}

export interface TargetPath {
  readonly product: string
  readonly project: string
  readonly environment: string
}

/** `/t/<product>/<project>/<environment><suffix>`, each segment percent-encoded. */
export function targetHref(target: TargetPath, suffix = ''): string {
  return `/t/${encodeURIComponent(target.product)}/${encodeURIComponent(target.project)}/${encodeURIComponent(target.environment)}${suffix}`
}

/** `/p/<product>/<project>`, each segment percent-encoded: a project's home (ADR-0035). */
export function projectHref(product: string, project: string): string {
  return `/p/${encodeURIComponent(product)}/${encodeURIComponent(project)}`
}

/** `/t/<product>/<project>/<environment>`, then at most a section and one more segment. */
const TARGET_PAGE = /^\/t\/([^/]+)\/([^/]+)\/[^/]+(\/[^/]+)?(\/[^/]+)?/

/**
 * What of a target page survives a switch to another target: the section
 * (`/migrations`) and a schema kind (`/schema/tables`), nothing deeper (an
 * object name may not exist there) and nothing for a path that names no
 * section of the navigation. `undefined` when `pathname` is no target page.
 */
function keptSuffix(pathname: string): string | undefined {
  const m = TARGET_PAGE.exec(pathname)
  if (m === null) return undefined
  const [, , , section, sub] = m
  const sectionName = section?.slice(1)
  const keepSection = TARGET_NAV.some((s) => s.suffix !== '' && s.suffix === section)
  const keepSub =
    keepSection &&
    sectionName === 'schema' &&
    sub !== undefined &&
    (SCHEMA_KINDS as readonly string[]).includes(sub.slice(1))
  return `${keepSection ? section : ''}${keepSub ? sub : ''}`
}

/**
 * The same page on another environment of the same project ("switching
 * environment keeps the page", IA §3): only the section and a schema kind
 * survive the switch; anything deeper (an object name) is dropped, because
 * it may not exist there.
 */
export function switchEnvironment(pathname: string, environment: string): string | undefined {
  const m = TARGET_PAGE.exec(pathname)
  const kept = keptSuffix(pathname)
  if (m === null || kept === undefined) return undefined
  const [, product = '', project = ''] = m
  return `/t/${product}/${project}/${encodeURIComponent(environment)}${kept}`
}

/**
 * The same page on another database ("Switch database"): the section and a
 * schema kind of the page the person is on carry over, as they do for an
 * environment switch. From a page that is no target page, or whose section
 * the navigation does not know, the way leads to the target's overview.
 */
export function switchTarget(pathname: string, target: TargetPath): string {
  return targetHref(target, keptSuffix(pathname) ?? '')
}
