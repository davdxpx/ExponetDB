/**
 * Bundle budgets of the Web App build (Wave 8 order §10 Phase 15), checked by `postbuild.ts` on
 * the output of `vite build`. All sizes are gzip bytes at level 9, the size `serve` delivers
 * (`.gz` and `.br` are precompressed next to the file).
 *
 * - `entryJs`: all JavaScript the page loads before it renders (the `<script>` and the
 *   `modulepreload` links of `index.html`);
 * - `largestChunk`: the largest single JavaScript file, entry or lazy;
 * - `css`: all stylesheets together;
 * - `lazyChunk`: the ceiling of every lazy chunk (a route, a dialog, a library behind
 *   `import()`), except the three named heavy chunks in `heavy`, which have a ceiling of their
 *   own because they carry one large library each (charts, the SQL editor, the schema diagram).
 *
 * Each number is the measured size of the build when it was set, plus 15 percent, rounded up
 * to a whole kB. A budget moves only in a change that says why (a new library, a new screen),
 * never to get a build green.
 */

export interface Budgets {
  readonly entryJs: number
  readonly largestChunk: number
  readonly css: number
  readonly lazyChunk: number
  /** Chunk name (the file name before the content hash) to its ceiling. */
  readonly heavy: Readonly<Record<string, number>>
}

export const BUDGETS: Budgets = {
  // 2026-10-20: 267.7 kB after the Studio parity work (database switcher, breadcrumbs, the
  // command pages, the crash page and the copy of every new screen in the eagerly loaded
  // message catalog, 62 kB of it); measured plus 15 percent. Splitting the catalog by area
  // is the next way to shrink the entry. Was 268 kB, set from 232.7 kB on 2026-10-13.
  // 2026-12-06 (WEB-BUNDLE, review REV-WEB-BUNDLE): the catalog beyond its core loads beside
  // the page; 218.2 kB measured on main, lowered to 260 kB (measured plus about 15 percent and
  // room for the web branches of the maturation initiative still to land), was 308 kB.
  entryJs: 260_000,
  largestChunk: 190_000, // overview-page with the charts, 143.4 kB (was section-page, 165.1 kB)
  css: 35_000, // 29.8 kB
  lazyChunk: 51_000, // largest unnamed lazy chunk, app-*, 43.9 kB
  heavy: {
    // The target overview with its charts (recharts). Until 2026-10-20 the overview, the
    // schema browser and the SQL workspace were one `section-page` chunk (165.1 kB, then
    // 204.0 kB with the Studio parity work); each body now loads with its own section, so
    // the charts' chunk is the overview's: 143.4 kB measured, plus 15 percent.
    // 2026-12-23: the statement page draws the same charts, so they are a chunk both load
    // (`time-series-chart`, 108.7 kB plus 15 percent) and the overview's own chunk shrank to
    // 40.5 kB; its ceiling follows, with room for the web changes under way.
    'overview-page': 60_000,
    'time-series-chart': 126_000,
    // CodeMirror 6, shared by the SQL editor and the text diff since the migration SQL panel
    // (2026-10-20) uses the diff; Rolldown names the shared chunk after its first module. Was
    // `sql-editor` at 138.0 kB; the same library, 134.7 kB, so the ceiling is unchanged.
    'cm-untrusted': 159_000,
    'schema-erd': 85_000, // @xyflow/react and the schema diagram, 73.1 kB
    // 2026-12-06: the message catalog beyond its core, split by feature (`src/lib/i18n/chunks.ts`)
    // so no chunk carries every feature's copy (the single chunk was 88.6 of 89 kB). The root
    // route loads the chunks a path needs beside the page. Each ceiling is the chunk's measured
    // size plus 15 percent, rounded up to a whole kB (REV-WEB-CATALOG-SPLIT F-2); a feature's copy
    // goes into one chunk, and a ceiling moves only with that reason.
    'catalog-auth': 8_000, // sign-in, OAuth, the account: 6.2 kB
    // The shell of a signed-in page: 30.0 kB, then 34.4 kB on 2026-12-06 with the break-glass
    // banner copy (BG-UI, `breakGlassShell`) and the credentials hand-over copy (DBX).
    // 30.8 kB since 2026-12-24, when the infrastructure pages took their words along.
    // Less room than 15 percent on purpose: 31.3 kB with everything under way then.
    'catalog-app': 33_000,
    'catalog-changes': 10_000, // plans, operations, error codes: 8.3 kB
    // Until 2026-12-23 with the overview, which now has `catalog-overview`; 16.8 kB without it.
    'catalog-data': 23_000, // schema, SQL, overview, connections, migrations: 19.6 kB
    'catalog-ops': 9_000, // what several pages say about backups, advisors, clusters: 7.4 kB
    // The Performance pages of a target, 2.5 kB. Part of `catalog-ops` until 2026-12-23, when the
    // history of one statement and other new copy took that chunk past its ceiling. 2.9 kB with
    // the proposals for a statement, 4.2 kB with the history of connections, locks and growth,
    // 5.6 kB with the limits per role, 6.3 kB with the cost of observing.
    'catalog-performance': 7_000,
    // The Backups page of a target: part of `catalog-ops` until 2026-12-23.
    'catalog-backups': 7_000, // 5.8 kB
    'catalog-admin': 20_000, // access, settings, audit: 17.0 kB
    // The break-glass pages: grants, activation, review, the inbox (BG-UI's page-only copy,
    // `breakGlass`): 4.2 kB on 2026-12-06. Its banner copy is in `catalog-app`.
    'catalog-break-glass': 5_000,
    // The first page of a database and its history. Part of `catalog-data` until 2026-12-23, when
    // the history and the new overview took that chunk to its ceiling: 5.8 kB, plus 15 percent.
    'catalog-overview': 7_000,
    // Servers, clusters, nodes and certificates. Part of `catalog-app` until 2026-12-24, when that
    // chunk stood at 39.8 kB of 40 and every signed-in page loaded these words: 9.5 kB,
    // 10.0 kB with everything under way then.
    'catalog-infrastructure': 11_000,
    // Who may do what in a database, its own page only: 3.3 kB on 2026-12-23.
    'catalog-database-access': 4_000,
  },
}

export interface BuiltFile {
  /** Path relative to the output directory, with forward slashes: `assets/chunks/x-AbC.js`. */
  readonly name: string
  readonly gzip: number
}

export interface Measured {
  readonly entryJs: number
  readonly largestChunk: { readonly name: string; readonly gzip: number }
  readonly css: number
  /** The largest lazy chunk of each name. */
  readonly lazyByName: Readonly<Record<string, number>>
}

/** `assets/chunks/sql-editor-Bb8A0_PY.js` is the chunk `sql-editor`; `assets/app.js` is `app`. */
export function chunkName(file: string): string {
  const base = file.slice(file.lastIndexOf('/') + 1).replace(/\.js$/, '')
  return base.replace(/-[A-Za-z0-9_-]{8}$/, '')
}

/** The scripts and module preloads `index.html` names: the JavaScript of the first render. */
export function entryFiles(html: string): Set<string> {
  const names = new Set<string>()
  for (const tag of html.match(/<(?:script|link)\b[^>]*>/g) ?? []) {
    if (/<link\b/.test(tag) && !/rel="modulepreload"/.test(tag)) continue
    const target = /\b(?:src|href)="([^"]+\.js)"/.exec(tag)?.[1]
    if (target !== undefined) names.add(target.replace(/^\//, ''))
  }
  return names
}

export function measure(files: readonly BuiltFile[], entry: ReadonlySet<string>): Measured {
  const scripts = files.filter((f) => f.name.endsWith('.js'))
  const largest = (list: readonly BuiltFile[]) =>
    list.reduce<BuiltFile>((a, b) => (b.gzip > a.gzip ? b : a), { name: '(none)', gzip: 0 })
  const lazyByName: Record<string, number> = {}
  for (const f of scripts) {
    if (entry.has(f.name)) continue
    lazyByName[chunkName(f.name)] = Math.max(lazyByName[chunkName(f.name)] ?? 0, f.gzip)
  }
  return {
    entryJs: scripts.filter((f) => entry.has(f.name)).reduce((sum, f) => sum + f.gzip, 0),
    largestChunk: largest(scripts),
    css: files.filter((f) => f.name.endsWith('.css')).reduce((sum, f) => sum + f.gzip, 0),
    lazyByName,
  }
}

/** The lazy chunks other than the named heavy ones, largest first. */
export function lazyCeilingCandidate(
  files: readonly BuiltFile[],
  entry: ReadonlySet<string>,
  budgets: Budgets,
): BuiltFile {
  return files
    .filter((f) => f.name.endsWith('.js') && !entry.has(f.name))
    .filter((f) => !(chunkName(f.name) in budgets.heavy))
    .reduce<BuiltFile>((a, b) => (b.gzip > a.gzip ? b : a), { name: '(none)', gzip: 0 })
}

const kb = (bytes: number): string => `${(bytes / 1000).toFixed(1)} kB`

/** The budgets a build exceeds, each as a message that names the number, the budget and the file. */
export function checkBudgets(
  files: readonly BuiltFile[],
  entry: ReadonlySet<string>,
  budgets: Budgets,
): { readonly problems: string[]; readonly report: string[] } {
  const m = measure(files, entry)
  const lazy = lazyCeilingCandidate(files, entry, budgets)
  const problems: string[] = []
  const report: string[] = []
  const line = (label: string, size: number, budget: number, file?: string) => {
    report.push(`${label}: ${kb(size)} of ${kb(budget)}${file === undefined ? '' : ` (${file})`}`)
    if (size > budget) {
      problems.push(
        `bundle budget exceeded: ${label} is ${kb(size)} gzip, the budget is ${kb(budget)}` +
          `${file === undefined ? '' : ` (${file})`}; remove weight or move it behind import(), ` +
          'and raise the budget in scripts/budgets.ts only with the reason',
      )
    }
  }
  line('entry JavaScript', m.entryJs, budgets.entryJs)
  line('largest chunk', m.largestChunk.gzip, budgets.largestChunk, m.largestChunk.name)
  line('CSS', m.css, budgets.css)
  line('largest lazy route chunk', lazy.gzip, budgets.lazyChunk, lazy.name)
  for (const [name, budget] of Object.entries(budgets.heavy)) {
    const size = m.lazyByName[name]
    if (size === undefined) {
      problems.push(
        `bundle budget names the chunk "${name}", which the build no longer has; remove it from scripts/budgets.ts`,
      )
      continue
    }
    line(`heavy chunk ${name}`, size, budget)
  }
  return { problems, report }
}
