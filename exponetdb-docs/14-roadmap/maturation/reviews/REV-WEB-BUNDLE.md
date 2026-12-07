# REV-WEB-BUNDLE: adversarial review of the message-catalog split

| | |
|---|---|
| Reviewer | REV-WEB2 session, second assignment (maturation initiative) |
| Reviewed | `feat/maturation-web-bundle` at `d9bede0` (functional commit `c61a0c2` "perf(web): load the message catalog beside the page, not in the entry", plus a merge of `main` with #81 and #82) |
| Changed | `apps/web/src/lib/i18n/{i18n.ts,en.ts,messages/core.ts}`, `routes/__root.tsx` (root `loader`), `scripts/budgets.ts` (`en` heavy-chunk ceiling), `test/setup.ts`, `test/i18n/catalog-load.test.ts` |
| Accepts | nothing |

## Verdict

**Merge after fixes.** The split works and is honest: the build passes (entry 218.2 kB of 308 kB,
down from about 294 kB), the new `en` ceiling is measured plus 15 percent, CSP and e2e hold, and a
failed catalog load ends on the crash page from which "Try again" recovers. One P2 must be fixed
first: a module evaluates `t()` at import time, so its labels can freeze as raw keys when that
chunk runs before the catalog (F-1). The guard test would not catch it (F-2).

## Findings

### F-1 · P2 · CONFIRMED (pattern) / PLAUSIBLE (in the browser) · Module-scope `t()` freezes chart labels as keys

- **Where:** `apps/web/src/features/target-overview/history-block.tsx:66-74`: `SERIES` and
  `SEGMENTS` are module constants whose `label` is `t(seriesLabelKey(key))`, evaluated once when
  the `overview-page` chunk is evaluated.
- **Scenario:** a direct load (or reload) of `/t/<product>/<project>/<env>`. The root loader starts
  `import('./en.ts')`. At the same time the router loads the lazy route component, so the
  `overview-page` chunk (145 kB gzip) and the `en` chunk (78.6 kB) load and evaluate in parallel.
  If `overview-page` evaluates first (it is cached, `en` is not; or the network orders them that
  way), `t()` answers from the core catalog. That catalog has no `overview.history.series.*`, so
  `t()` returns the key and the health-history legend and breakdown show
  `overview.history.series.healthy` and similar until a full reload. Before this change the
  catalog was in the entry, so this could not happen.
- **Evidence:** a review-only check (uncommitted) imported every `src/**` module with only the
  core catalog installed and recorded every `t()` call whose key was missing. The 12 calls found
  are all of this kind, 6 keys twice each, at `history-block.tsx:68` and `:73`. No other module
  calls `t()` at import time (`lib/ui/pager-text.ts` is a function, so it is fine). I did not
  reproduce the race in a browser; it depends on chunk timing.
- **Fix:** build `SERIES`/`SEGMENTS` inside the component (or `useMemo`). Then add the check below
  as a permanent test so module-scope `t()` cannot return.

### F-2 · P3 · CONFIRMED · The guard test checks four files by regex and only literal keys

- **Where:** `apps/web/test/i18n/catalog-load.test.ts:14-36`.
- **Gaps:**
  - It reads `t('literal')` calls in four files. It misses computed keys (`t(named)` in
    `title.ts:48`, `t(seriesLabelKey(k))` as in F-1), the modules those files import, and every
    module-scope `t()`.
  - `test/setup.ts` installs the full catalog for every test, so no component test runs in the
    core-only state the entry really starts in.
- **Fix:** add a test without the global install (a separate vitest project or `installCatalog`
  of the core first). It imports every `src` module with only the core catalog installed and fails
  on any `t()` that has no key; this is the check that found F-1. Then render `RouteErrorPage` and
  `NotFoundPage` with only the core catalog installed.

### F-3 · P3 · CONFIRMED · A failed catalog load reads as a render crash

- **Where:** `routes/__root.tsx:19` (`loader: () => loadCatalog()`) with
  `errorComponent: RouteErrorPage`.
- **Evidence:** the built `dist`, served statically, with the `en-*.js` request aborted in
  Chromium. The person sees "This page failed to render. The page stopped while drawing…" with
  "Try again" and "Reload", and no shell. "Try again" after the chunk is reachable again renders
  the sign-in page correctly: `loadCatalog` resets its promise on failure, as intended. The text
  is truthful about safety but wrong about the cause, because a network or chunk failure is not
  a drawing failure. Screenshot: [catalog-chunk-failed.png](REV-WEB-BUNDLE/catalog-chunk-failed.png).
- **Fix (optional):** a core message for "Part of the app could not be loaded. Check your
  connection and try again." when the root loader's error is a failed dynamic import.

### F-4 · P3 · CONFIRMED · The entry budget was not lowered with the saving

- **Where:** `apps/web/scripts/budgets.ts:33`. `entryJs` stays at 308 kB while the entry is now
  218.2 kB. No ceiling was raised (the new `en` ceiling of 89 kB is 77.2 kB plus 15 percent, as
  the file's rule asks). But about 90 kB of entry growth can now come back without any budget
  noticing, and that is how WEB-2 grew the entry to 345 kB unnoticed (REV-WEB2 F-1).
- **Fix:** set `entryJs` to the measured value plus 15 percent (about 251 kB) in the same change,
  with a dated note.

### F-5 · P3 · Nits

- `t()` now returns the key for any missing key in production too (`i18n.ts:57`). It is
  visible rather than a crash, as intended, but it also hides a missing key in a future catalog.
  A dev-only `console.error` would keep it loud.
- `export const useCatalog = installCatalog` (`i18n.ts:25`) is a non-hook named `use*`, kept "for
  callers on other branches". Two in-repo tests still use it. Remove it once those tests use
  `installCatalog`.

## What holds

- **Nothing renders before the catalog** except through the root route. The root loader blocks the
  route tree, and there is no pending component. Providers and dialogs outside the router render
  nothing until they are asked to. The reauth dialog's keys (`reauth.*`), `session.*`,
  `error.*`, `crash.*`, `page.notFound.*`, `title.*` and `app.name` are in the core.
- **The sign-in page** renders fully, with its title "Sign in · ExponetDB", from the static build
  (Chromium).
- **Load failure:** the crash page speaks from the core, and recovery works (F-3 for the wording).
- **CSP:** the catalog is a same-origin chunk under `script-src 'self'`, with no inline code.
  `csp-ui-surface.e2e` passes, and "no script error and no CSP violation" passes in `web.e2e`.
- **Budgets:** honest for the new chunk (F-4 for the entry). `index.html` does not preload the
  `en` chunk, so it is truly out of the entry.
- **SSR:** none. The app is a client SPA; nothing assumes a server render.
- **Design system:** `apps/design-system` does not import the Web App's i18n. It builds in
  `test:e2e`, and the visual regression passes.

## Commands and results

| Command | Result |
|---|---|
| `bun run --cwd apps/web build` | pass; entry 218.2 / 308 kB, `en` 78.6 / 89 kB, all other budgets unchanged |
| `apps/web` `bunx vitest run` | 171 files, 2545 tests, all pass |
| `bun run test:e2e` (web build, design-system build, CLI build, `apps/server` e2e) | 10 files, 52 tests, all pass. The first run was environment-only: Docker had stopped and the Playwright 1194 shell was not mapped; after `tooling/dev/cloud-session.sh` and restarting the test containers, all pass |
| Module-scope `t()` check (review-only, not committed) | 12 calls with a missing key, all in `history-block.tsx` (F-1) |
| Static `dist` in Chromium, `en` chunk aborted, then restored | crash page, then "Try again" shows the sign-in page (F-3) |

## Confirmation of the fixes (`595c6bf`, 2026-12-06)

Re-checked on `feat/maturation-web-bundle` at `595c6bf` (diff `d9bede0..595c6bf`, 6 files).

| Finding | Fix | Check | Status |
|---|---|---|---|
| F-1 (P2) | `history-block.tsx` builds the labels while rendering (`historySeries()`, `historySegments()`) | the new module-scope test passes on `595c6bf` | **resolved** |
| F-2 (P3) | `test/i18n/module-scope-keys.test.ts` evaluates every `src` module except `main.tsx` with a core-only catalog (a Proxy records every read of a key outside the core) | with the `d9bede0` `history-block.tsx` restored locally, the test fails and names the six `overview.history.series.*` keys; it passes with the fix | **resolved** (the core-only render of `RouteErrorPage`/`NotFoundPage` is still not a component test; the literal-key guard and the new test cover what they read) |
| F-3 (P3) | `catalogLoaded()` and two new core keys; the crash page still never reads the error | static `dist` in Chromium with the `en` chunk aborted: "This page could not load its words … usually because the connection dropped. Nothing was changed …"; "Try again" then shows the sign-in page | **resolved** |
| F-4 (P3) | `entryJs` 308 → 260 kB with a dated note | measured 218.3 kB; 260 kB is about 19 percent above the measurement, not the file's 15 percent rule (about 251 kB). The note says this leaves room for the web branches still to land. Accepted as stated; lower it to measurement plus 15 percent once they land. | **resolved, with that note** |
| F-5 (nits) | not changed (the documented fallback that returns the key; the `useCatalog` alias kept for other branches) | — | open, P3, accepted |

| Command | Result |
|---|---|
| `bun run --cwd apps/web build` | pass; entry 218.3 / 260 kB, `en` 78.6 / 89 kB |
| `apps/web` `bunx vitest run` | 172 files, 2546 tests, all pass |
| `module-scope-keys.test.ts` against the old `history-block.tsx` | fails with the six keys (the test works) |

**Verdict after the fixes: merge.**
