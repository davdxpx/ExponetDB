# Report WEB-BUNDLE: the Web App entry chunk

Ordered by the orchestrating session on 2026-12-05. Each web branch alone was near the
entry budget of 308 kB gzip (WEB-1 307.7, BG-UI 299.5, ACC 297.8, WEB-2 296.4), and their
additions add up when they merge. The goal: an entry well below budget on `main` (target
≤ 270 kB) without changing behavior and without raising the entry budget. The branch
`feat/maturation-web-bundle` starts from `origin/main` (`5a49f2b`) and is independent of
the other web branches.

**Result: 293.5 kB → 216.7 kB (−76.8 kB, −26 %)** **[OBSERVED]**, measured by
`apps/web/scripts/postbuild.ts` (gzip level 9 of every script `index.html` loads or
preloads).

## 1. What the entry held

Measured on `main` with a source-map build (`sourcemap: true` for the measurement only)
and the gzip size of each file `index.html` loads (62 files):

| File | gzip before | Main content |
|---|---:|---|
| `app.js` | 126.3 kB | React DOM (~60 % of the raw bytes), TanStack Router and Query, the generated SDK operation table, the shell, toasts, dialogs, WebAuthn |
| `chunks/i18n-*.js` | **79.1 kB** | the **whole English message catalog** (every `messages/*.ts` part) and `t()` |
| 60 smaller chunks | 88.1 kB | Radix, `@exponetdb/ui` parts, models, icons |

Route pages were already split: every route component is loaded with
`lazyRouteComponent`, and the heavy features (charts, CodeMirror, the schema diagram) have
their own chunks. Lazy-loading more pages would therefore barely move the entry. The
largest piece that first paint does not need is the message catalog: every new screen of
every branch adds its copy there. The budget comment of 2026-10-20 named it already:
"Splitting the catalog by area is the next way to shrink the entry."

## 2. The change

- **`src/lib/i18n/messages/core.ts`** (new): the former `core` block of `en.ts`, moved
  verbatim. It holds the shell basics, errors, and the crash and not-found pages.
  `en.ts` now imports it; its parts, `CATALOG_PARTS` and the `MessageKey` type are
  unchanged.
- **`src/lib/i18n/i18n.ts`**: the module imports only the core at runtime (the full
  catalog is a type-only import). `loadCatalog()` loads `en.ts` with `import()` once.
  Before that, a key outside the core renders as itself, which is visible rather than a
  crash. `installCatalog()` is the new name of `useCatalog()`, because Biome reads a
  `use…` function called at module level as a hook. `useCatalog` stays as an alias, so
  other branches compile unchanged.
- **`src/routes/__root.tsx`**: `loader: () => loadCatalog()`. The router runs the root
  loader in parallel with loading the matched route's lazy chunk, and no page renders
  before it resolves. So the catalog still arrives before any text is shown: it moved from
  the entry's preload list to a request beside the page's own chunk. A failed load shows
  the crash page, which uses core messages only.
- **`test/setup.ts`**: installs the full catalog, so component tests keep rendering
  synchronously.
- **`test/i18n/catalog-load.test.ts`** (new): every key used by the crash page, the
  not-found page, the document title and `describeError` must be in the core. It also
  checks that `en` is the core plus the parts, and that `loadCatalog()` loads once.
- **`scripts/budgets.ts`**: a named ceiling for the new catalog chunk `en`: 77.2 kB
  measured, plus 15 %, = 89 kB. This follows the file's rule for chunks that carry one
  large payload. Without it, the generic 51 kB lazy ceiling refuses the chunk. The entry
  budget (308 kB) is **not** changed. Lowering it to keep the gain is the owner's or the
  integrator's call; measured plus 15 % would be 250 kB.

No page, route or component changed, and no behavior changed: the same text appears at
the same moment.

## 3. Before and after

| Budget line (`bun run build`) | Before (`main`) | After |
|---|---:|---:|
| Entry JavaScript | 293.5 kB of 308 | **216.7 kB** of 308 |
| Largest chunk | 145.0 kB (overview-page) | 145.0 kB (overview-page) |
| CSS | 31.4 kB | 31.4 kB |
| Largest lazy route chunk | 35.7 kB (schemas) | 35.7 kB (schemas) |
| Heavy: overview-page / cm-untrusted / schema-erd | 145.0 / 134.7 / 73.2 kB | unchanged |
| Heavy: `en` (the catalog) | (in the entry) | 77.2 kB of 89 |

| Entry file | Before | After |
|---|---:|---:|
| `app.js` | 126.3 kB | 126.4 kB |
| `chunks/i18n-*.js` | 79.1 kB | 1.8 kB (`t()` and `loadCatalog`) |
| `chunks/core-*.js` | — | 1.4 kB |
| other preloaded chunks | 88.1 kB | 87.1 kB |

## 4. For the other web branches

- A branch that adds a `messages/*.ts` part and two lines in `en.ts` merges without
  conflict, and its copy now lands in the lazy `en` chunk, not the entry.
- A branch that edited the `core` block inside `en.ts` conflicts: move those keys into
  `messages/core.ts`.
- A key used where the root loader has not run (outside the route tree) must be in the
  core, and the new guard test lists the files that need this. No such use was found on
  `main`.
- With every branch merged, the `en` chunk grows by their copy. When it nears 89 kB, the
  next step is to split it per area (one chunk per section, loaded by that section's
  route), so no single file carries everything.

## 5. Checks (this container, at the branch head)

| Check | Result |
|---|---|
| `bun run --cwd apps/web typecheck` | clean |
| Biome on `apps/web` | clean |
| `bun run boundaries`, `bun run ui-safety` | hold |
| Web unit tests (`apps/web` vitest) | **170 files, 2515 tests, all pass** |
| `bun run --cwd apps/web build` with budgets | passes; entry 216.7 kB of 308 |
| `bun run test:e2e` (after `tooling/dev/cloud-session.sh`) | **10 files, 52 tests, all pass**, including the visual regression and browser-surface suites; no baseline changed |
