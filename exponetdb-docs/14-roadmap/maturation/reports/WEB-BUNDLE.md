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

## 6. The catalog split by feature (2026-12-06, WEB-1 branch)

After #87 to #90 merged, the single `en` chunk was 88.6 of its 89 kB ceiling on the WEB-1
branch, and BG-UI's copy would push it over. On the orchestrator's order the catalog outside
the core is split into feature chunks, each with its own ceiling of 89 kB. The entry budget
(260 kB) and the core are unchanged.

- **`src/lib/i18n/chunks.ts`** lists the chunks, the `CATALOG_PARTS` each holds (a part lives
  in exactly one), one `import()` per chunk (`chunks/catalog-<name>.ts`), and
  `chunksForPath(pathname)`. The rules: `auth` always. The hand-off pages with a session but
  no shell (OAuth consent and device, credentials, step-up) add `app`. Signed-in pages add
  `app` and `changes`, plus their area: `data` for `/t`, `/p`, `/changes` and `/backups`; `ops`
  for `/`, `/t`, `/p`, `/changes`, `/backups` and `/infrastructure`; `admin` for `/access`,
  `/settings`, `/admin`, `/audit`, `/projects` and `/infrastructure`; `break-glass` for
  `/settings/break-glass` and `/approvals`.
- **`i18n.ts`** keeps #90's API (`catalogLoaded`, `installCatalog`, `loadCatalog`).
  `loadCatalog(pathname)` loads that path's chunks; without a path it loads every chunk. Each
  chunk loads once and merges into the catalog. A failed chunk rejects and is tried again on
  the next navigation. `catalogLoaded()` answers for the chunks of the page being loaded, so
  the crash page tells the truth per chunk.
- **`__root.tsx`** now uses `beforeLoad: ({ location }) => loadCatalog(location.pathname)`.
  It runs before every navigation and preload. A root `loader` could be served stale while a
  new area's page renders without its words.
- **Break-glass slot.** `catalog-break-glass` exists with no parts and has its own budget
  line. BG-UI adds its messages part there, in `CHUNK_PARTS['break-glass']` and in `en.ts`.

**Guard (`test/i18n/catalog-chunks.test.ts`, analysis in `test/i18n/route-keys.ts`).** For
every one of the 73 route files, the test collects the modules reachable from the route and
from its layouts (`__root`, `_app`, `_session`, the target layout). It follows every relative
`import`, `export … from` and `import()`, and collects every message key those modules use:
string literals plus template prefixes such as `refusal.reason.${…}`. It then requires each
key to be in the core or in a chunk `chunksForPath` names for the route's sample path. A key
used by a shared component must therefore be held by the chunks of every route that renders
it. The test also checks that every part is in exactly one chunk, that each chunk holds
exactly its parts, and that the core shares no key with a chunk.
`test/i18n/catalog-failure.test.ts` checks the failure path with one chunk made to fail. The
module-scope test is unchanged and passes.

| Chunk | gzip | Ceiling |
|---|---:|---:|
| `catalog-app` | 30.0 kB | 89 kB |
| `catalog-data` | 19.6 kB | 89 kB |
| `catalog-admin` | 17.0 kB | 89 kB |
| `catalog-ops` | 11.0 kB | 89 kB |
| `catalog-changes` | 8.3 kB | 89 kB |
| `catalog-auth` | 6.2 kB | 89 kB |
| `catalog-break-glass` | 0.1 kB | 89 kB |
| (before: `en`) | 88.6 kB | 89 kB |

The error-code messages (5.3 kB) are their own shared chunk: the operation page's
`errorTextKey` also imports them. The entry is 226.7 of 260 kB, unchanged by the split.

**Checks at `0dee5ff`:**

| Check | Result |
|---|---|
| Root `typecheck` | 29 of 29 |
| `check` | clean |
| `boundaries`, `ui-safety` | hold |
| `verify:generated` | up to date |
| `golden:history origin/main` | intact |
| `apps/web` | **187 files, 2678 tests**, including the new guard, the failure test, `module-scope-keys` and the budget tests |
| `ui-patterns` | 1161 tests |
| Build with budgets | green |
| `test:e2e` | **10 files, 52 tests**, the chunks loading per path in Chromium |

## 7. Review REV-WEB-CATALOG-SPLIT (on `68f0784`): findings and fixes

`reviews/REV-WEB-CATALOG-SPLIT.md` on `feat/maturation-review-web2` (`d2306a1`) gave the verdict "merge after fixes".

| Finding | Fix | Commit |
|---|---|---|
| F-1 (P2) Mixed-case addresses (`/ACCESS/roles`, `/T/…/SQL`) loaded only the shell's chunks and showed raw keys | The root route's `beforeLoad` derives the path from the deepest matched route id (`catalogPathOf`), which is canonical. `chunksForPath` lowercases its input, the fallback for a page not found. Tests check every route under its lowercase, uppercase and mixed-case address and its route id. A second test matches five mixed-case addresses through the real route tree and resolves a key of each page. Both tests fail without the change. | `011aef8` |
| F-2 (P3) A flat 89 kB ceiling per chunk | Each ceiling is the measured size plus 15 percent, rounded up, with its reason: auth 8, app 35, changes 10, data 23, ops 13, admin 20, and 1 kB for the empty break-glass slot. | `d7ad487` |
| F-3 (P3) A preload overwrote the page `catalogLoaded()` answers for | Only a navigation (not a preload) sets it. A test checks that a failing preload leaves the shown page's answer true. | `011aef8` |
| F-4 (P3) The analysis missed `main.tsx` and the providers, and accepted any `t()` argument | Modules mounted outside the route tree must use core keys only, and they do. Every `t()` argument is classified (literal, template, conditional, constant map, `…Key()` helper); the remaining 77 calls in 43 modules are listed in `test/i18n/dynamic-keys.ts` with their count and reason, so a new unclassifiable call fails the guard. No package imports the app's catalog. | `3e736cf` |
| F-5 (P3) A slow chunk kept the previous page up with no sign | A thin progress bar at the top shows while the router loads the next page, after 150 ms, as `role="progressbar"` named "Loading the page" (a core key). It has a component test. | `f6f9fc7`, `a7ac895` |

**Merge watch (for the merge after #92 DBX and #93 BG-UI):**

- BG-UI's app-wide banner copy goes into a chunk every signed-in page loads (`app` or `changes`) or the core, not the break-glass slot. If the banner is mounted from the providers, the outside-the-routes check requires core keys.
- DBX: the `/credentials` copy goes to `auth` or `app`; `/setup`, `/invite` and `/recover` to `auth`; the settings and roles pages to `admin`.
- Each part stays in exactly one chunk. `catalog-chunks`, `module-scope-keys` and the build with budgets run again after the merge.

**Checks at `a7ac895`:**

| Check | Result |
|---|---|
| Root `typecheck` | 29 of 29 |
| `check` | clean |
| `boundaries` | hold |
| `verify:generated` | up to date |
| `golden:history origin/main` | intact |
| `apps/web` | **189 files, 2690 tests**, including the guard (9 tests), the failure and mixed-case tests, `module-scope-keys`, the progress bar and the budget tests |
| `ui-patterns` | 1161 tests |
| Build with budgets | green; entry 227.0 of 260 kB, every catalog chunk under its new ceiling |
| `test:e2e` | **10 files, 52 tests** |

## 8. After merging #92 (DBX) and #93 (BG-UI)

**Break-glass copy.** BG-UI's `breakGlass` part (286 keys) is split by what the shell reaches:

- The 95 keys used by the app-wide banner, its revoke dialog and the break-glass model they import are now the part `breakGlassShell` (`messages/break-glass-shell.ts`) in `catalog-app`, loaded on every signed-in page. `breakGlass.incident` joined them because the step-up page (which loads `app`) uses it.
- The 190 page-only keys (activation dialog, plan panel, grants, review, inbox, channels) stay in `breakGlass` in `catalog-break-glass`.
- `chunksForPath` loads `catalog-break-glass` for `/settings/break-glass`, `/settings/notifications` (the inbox), `/approvals` and `/changes/plans` (the plan panel and activation dialog).

The keys did not change; only the files that hold them did.

**Shared dialog.** `FormDialog` (its Cancel label `wave9.dialog.cancel`) is now opened by break-glass and settings pages too. That key moved to a small part `dialogs` in `catalog-app`.

**DBX.** DBX's copy lives in existing parts: the credentials hand-over in `plans` (`app`, which `/credentials` loads), setup, invite and recover in `account` (`auth`), and the infrastructure pages in `infrastructure` (`app`). The guard needed no rule change for them.

**Guard.** No route has a gap, and no real gap is allowlisted. Three modules gained `t()` calls with a non-literal argument; each is listed with its reason:

- `break-glass/model.ts`: a key map with a key-literal fallback;
- `operation-page.tsx`: `errorReasonTextKey`;
- `credentials-page.tsx`: an array of key literals.

**Budgets.** These ceilings were re-measured plus 15 percent because new copy arrived: `catalog-app` 34.4 kB → 40 kB, and `catalog-break-glass` 4.2 kB → 5 kB. The others are unchanged: auth 6.2 of 8, changes 8.5 of 10, data 19.6 of 23, ops 10.9 of 13, admin 16.7 of 20. The entry is 227.9 of 260 kB.

**Checks at `3cadb2be`:**

| Check | Result |
|---|---|
| Root `typecheck` | 29 of 29 |
| `check` | clean |
| `boundaries` | hold |
| `verify:generated` | up to date |
| `golden:history origin/main` | intact against `694e65c` |
| `apps/web` | **194 files, 2762 tests**, including `catalog-chunks`, `module-scope-keys`, `catalog-failure` and the budget tests |
| `ui-patterns` | 1161 tests |
| Build with budgets | green |
| `test:e2e` | **10 files, 52 tests** |

**Raw-key crawl.** A temporary e2e test, not committed, reused the tour's setup: a real Chromium, signed in as owner with a passkey. It opened 66 addresses:

- every section of the shell;
- the staging and production pages of a target;
- a plan and a page not found;
- 20 mixed-case variants, among them `/ACCESS/roles`, `/Settings/Projects`, `/Infrastructure/Clusters` and `/T/…/SQL`-style paths.

It compared every word of the visible text and of `aria-label`, `title` and `placeholder` with the catalog keys. **No raw key was found.**

## Addendum 2026-12-23: the overview's own text chunk

The history of a database and the new overview brought `catalog-data` close to its ceiling of 23 kB. The parts `targetOverview` and `timeline` now form `catalog-overview` (5.8 kB, ceiling 7 kB). It loads for the first page of a database, its Activity page and the pages that share the overview's page module (`features/target/section-page.tsx`): the schema browser, the data and the SQL editor. The other pages of a database, the project pages, `/changes` and `/backups` no longer load these words. `catalog-data` falls to 16.8 kB; its ceiling is unchanged.

## Addendum 2026-12-23: the words of a decision and of the policy rules

`catalog-app`, the words of the signed-in shell, had reached its ceiling of 40 kB. The checks of a plan and the dialogs that approve or reject it (part `planDecision`) now form `catalog-approvals` (1.4 kB, ceiling 2 kB), loaded with `/approvals` and `/changes`. The policy rules in plain words (part `policyRules`) are `catalog-policy-rules` (3.2 kB, ceiling 4 kB), loaded with the page of a plan only. No ceiling went up.
