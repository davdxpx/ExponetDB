/**
 * The message catalog outside the core, split into chunks by feature so that no single chunk
 * grows past its bundle budget as features add copy (`scripts/budgets.ts`, one ceiling per
 * chunk). The root route loads the chunks a path needs before the page renders (`loadCatalog`
 * in `i18n.ts`), beside the page's own code. `test/i18n/catalog-chunks.test.ts` checks, for
 * every route, that the chunks `chunksForPath` names hold every key the modules of that route
 * can show; a feature that adds a messages part adds it to one chunk below and to `en.ts`.
 *
 * Each chunk module (`chunks/catalog-<name>.ts`) spreads its parts into one `messages` object;
 * `CHUNK_PARTS` names the same parts (by their `CATALOG_PARTS` names) for the tests.
 */

export const CHUNK_NAMES = [
  'auth',
  'app',
  'changes',
  'data',
  'overview',
  'ops',
  'admin',
  'break-glass',
  'performance',
  'backups',
  'database-access',
  'access-comparison',
] as const
export type ChunkName = (typeof CHUNK_NAMES)[number]

/** The `CATALOG_PARTS` of each chunk (`en.ts`). A part lives in exactly one chunk. */
export const CHUNK_PARTS: Readonly<Record<ChunkName, readonly string[]>> = {
  // Sign-in, enrollment, OAuth consent and the account: every page, signed in or not.
  auth: ['account', 'oauth', 'sessionEnded'],
  // The shell of a signed-in page: navigation, the command menu, the connect sheet, the target bar.
  app: [
    'plans',
    'connectDenied',
    'connectSheet',
    'executionRoles',
    'fleet',
    'fleetAnswer',
    'search',
    'infrastructure',
    'refusals',
    'target',
    'targetPages',
    'projects',
    // The break-glass banner of every signed-in page and what it shows (BG-UI).
    'breakGlassShell',
    // The shared form dialog, opened on pages of several areas.
    'dialogs',
  ],
  // Plans, operations and their failures: every signed-in page can open one.
  changes: [
    'changes',
    'errorCodes',
    'sqlstate',
    'migrationFailure',
    'planLint',
    'planLineage',
    'operationFailure',
  ],
  // The first page of a database and its history, which share the words of health and its gaps.
  overview: ['targetOverview', 'timeline'],
  // A database's own pages: schema, SQL, connections, migrations.
  data: [
    'schema',
    'sql',
    'connections',
    'draftExecution',
    'migrationRecovery',
    'migrationRevise',
    'rollbackDraft',
    'bundleDiscard',
  ],
  // What several pages say about backups and restores, advisors, the infrastructure plans.
  ops: ['wave9', 'backupPrerequisites', 'nodeEnrollment', 'clusterAdmin'],
  // Access, settings and audit.
  admin: [
    'access',
    'accessAdmin',
    'accessDetail',
    'accessLifecycle',
    'settings',
    'resourceForms',
    'audit',
  ],
  // The slot for the break-glass copy: its workstream adds its messages part here.
  'break-glass': ['breakGlass'],
  // The Performance pages of a target: statements, tables and indexes, one statement's history.
  performance: ['performance'],
  // The Backups page of a target; what other pages also say about backups is in `ops`.
  backups: ['targetBackups', 'repositoryLifecycle'],
  // Who may do what in a database: its own page only.
  'database-access': ['databaseAccess'],
  // The same of two environments side by side: the page below it.
  'access-comparison': ['accessComparison'],
}

type ChunkModule = { readonly messages: Readonly<Record<string, string>> }

/** One `import()` per chunk, so the bundler emits each as its own file (`catalog-<name>`). */
export const CHUNK_LOADERS: Readonly<Record<ChunkName, () => Promise<ChunkModule>>> = {
  auth: () => import('./chunks/catalog-auth.ts'),
  app: () => import('./chunks/catalog-app.ts'),
  changes: () => import('./chunks/catalog-changes.ts'),
  data: () => import('./chunks/catalog-data.ts'),
  overview: () => import('./chunks/catalog-overview.ts'),
  ops: () => import('./chunks/catalog-ops.ts'),
  admin: () => import('./chunks/catalog-admin.ts'),
  'break-glass': () => import('./chunks/catalog-break-glass.ts'),
  performance: () => import('./chunks/catalog-performance.ts'),
  backups: () => import('./chunks/catalog-backups.ts'),
  'database-access': () => import('./chunks/catalog-database-access.ts'),
  'access-comparison': () => import('./chunks/catalog-access-comparison.ts'),
}

/** The pages that work without a session: no shell, only the sign-in and enrollment words. */
const SESSIONLESS = ['/login', '/setup', '/invite', '/recover', '/oauth/error']

/** The pages with a session but no shell (a hand-off from the CLI or an OAuth client). */
const HANDOFF = ['/oauth/consent', '/oauth/device', '/credentials', '/step-up']

/** A target's Performance page and the pages below it. */
const PERFORMANCE = /^\/t\/[^/]+\/[^/]+\/[^/]+\/performance(?:\/|$)/

/** A target's Backups page. */
const BACKUPS = /^\/t\/[^/]+\/[^/]+\/[^/]+\/backups(?:\/|$)/

const under = (path: string, prefix: string): boolean =>
  path === prefix || path.startsWith(`${prefix}/`)

const anyUnder = (path: string, prefixes: readonly string[]): boolean =>
  prefixes.some((prefix) => under(path, prefix))

/**
 * A target's overview and its Activity page; with them the pages that share the overview's page
 * module (`features/target/section-page.tsx`): the schema browser, the data and the SQL editor.
 */
const OVERVIEW = /^\/t\/[^/]+\/[^/]+\/[^/]+(?:\/(?:activity|data|sql|schema(?:\/[^/]+)?))?$/

/**
 * The chunks a path needs: `auth` always; for a page with a session the shell's `app`; for a
 * signed-in page also `changes` and the chunks of its area. A path no rule names (a page not
 * found) gets the shell's chunks. The rules follow what each route's modules use, which
 * `test/i18n/catalog-chunks.test.ts` measures for every route.
 */
export function chunksForPath(pathname: string): readonly ChunkName[] {
  // The router matches paths without regard to case (`/Access/People` is the people page), so
  // the rules do too (REV-WEB-CATALOG-SPLIT F-1).
  const lower = pathname.toLowerCase()
  const path = lower.length > 1 ? lower.replace(/\/+$/, '') : lower
  if (anyUnder(path, SESSIONLESS)) return ['auth']
  if (anyUnder(path, HANDOFF)) return ['auth', 'app']
  const chunks = new Set<ChunkName>(['auth', 'app', 'changes'])
  if (anyUnder(path, ['/t', '/p', '/changes', '/backups'])) chunks.add('data')
  if (OVERVIEW.test(path)) chunks.add('overview')
  if (path === '/' || anyUnder(path, ['/t', '/p', '/changes', '/backups', '/infrastructure'])) {
    chunks.add('ops')
  }
  if (
    anyUnder(path, ['/access', '/settings', '/admin', '/audit', '/projects', '/infrastructure'])
  ) {
    chunks.add('admin')
  }
  if (
    anyUnder(path, [
      '/settings/break-glass',
      '/settings/notifications',
      '/approvals',
      '/changes/plans',
    ])
  ) {
    chunks.add('break-glass')
  }
  if (PERFORMANCE.test(path)) chunks.add('performance')
  if (BACKUPS.test(path)) chunks.add('backups')
  const access = /^\/t\/[^/]+\/[^/]+\/[^/]+\/access(\/compare)?$/.exec(path)
  if (access !== null) chunks.add('database-access')
  if (access?.[1] !== undefined) chunks.add('access-comparison')
  return [...chunks]
}

/**
 * The path whose chunks a navigation needs, from the router's matched route ids rather than the
 * typed address (REV-WEB-CATALOG-SPLIT F-1): the deepest match's id with its pathless segments
 * (`_app`, `_session`) left out, such as `/_app/access/people/$identityId` → `/access/people/$identityId`.
 * A segment's trailing `_` (a page outside its parent's layout) is not part of the address either.
 * A page not found (the `$` splat or no match) falls back to the address, lowercased.
 */
export function catalogPathOf(routeIds: readonly string[], pathname: string): string {
  const deepest = routeIds.at(-1)
  if (deepest === undefined || deepest === '__root__' || deepest.endsWith('/$')) {
    return pathname.toLowerCase()
  }
  const segments = deepest
    .split('/')
    .filter((segment) => segment !== '' && !segment.startsWith('_'))
    .map((segment) => segment.replace(/_$/, ''))
  return `/${segments.join('/')}`
}
