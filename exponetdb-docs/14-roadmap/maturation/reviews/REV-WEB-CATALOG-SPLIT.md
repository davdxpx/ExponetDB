# REV-WEB-CATALOG-SPLIT: adversarial review of WEB-1's per-route message chunks

| | |
|---|---|
| Reviewer | REV-WEB2 session, third assignment (maturation initiative) |
| Reviewed | `feat/maturation-web-lifecycle` at `68f0784` (split commit `0dee5ff`; report `reports/WEB-BUNDLE.md` §6) |
| Design under review | `src/lib/i18n/chunks.ts`: every `CATALOG_PARTS` part goes into one of seven chunks, and `chunksForPath(pathname)` picks the chunks for a path. `__root.tsx` calls `loadCatalog(location.pathname)` in `beforeLoad`. `catalogLoaded()` answers per page. Guards: `test/i18n/catalog-chunks.test.ts` with `route-keys.ts` (static analysis), and `catalog-failure.test.ts` |
| Lab | the walkthrough lab rebuilt from `68f0784` (`up.sh --rebuild`), seeded; requests only to `localhost` |
| Accepts | nothing |

## Verdict

**Merge after fixes.** The design is sound, and on the canonical paths it holds:
- 326 page visits as owner, viewer and developer showed no raw key, both on full loads and on
  in-app navigation.
- A failed chunk ends on the truthful crash page, and "Try again" recovers.
- Preload, slow chunks, back/forward and hash changes stay clean.
- The e2e suite passes.

One P2 must be fixed first. The router matches paths **case-insensitively**, but `chunksForPath`
compares prefixes **case-sensitively**. A mixed-case address renders its page with raw message
keys everywhere, and `catalogLoaded()` reports it as complete (F-1).

## Findings

### F-1 · P2 · CONFIRMED · A mixed-case path renders with raw keys

- **Where:** `apps/web/src/lib/i18n/chunks.ts:89-117` (`under`, `anyUnder` and `chunksForPath`
  compare the raw `pathname`). `app/router.ts` leaves TanStack Router at its default, which
  matches case-insensitively.
- **Scenario:** a typed, pasted or linked address such as `/Access/People`, `/Audit` or
  `/Settings/Projects`. The router matches the route, but `chunksForPath` finds no area prefix,
  so it loads only `auth, app, changes`. The page renders, and `catalogLoaded()` is true because
  `needed` was computed from the same wrong path, so not even the crash page catches it.
- **Evidence (lab, owner, full load):**

| Path | Chunks requested | Raw keys on screen |
|---|---|---|
| `/Access/People` | app, changes, auth | 21 (`people.title`, `people.new`, `roles.role.owner`, …) |
| `/ACCESS/roles` | app, changes, auth | 14 |
| `/Settings/Projects` | app, changes, auth | 8 |
| `/T/demo/app/staging/SQL` | app, changes, auth | 20 (`sql.mode.label`, `sql.run.run`, …) |
| `/Audit` | app, changes, auth | 78 |
| `/Infrastructure/Clusters` | app, changes, auth | 3 |
| `/t/demo/app/staging/Schema`, `//access/people`, `/access/people/`, `/Changes/Plans` | correct | 0 |

  Screenshot: [mixed-case-path-raw-keys.png](REV-WEB-CATALOG-SPLIT/mixed-case-path-raw-keys.png).
  The static test cannot see this, because it computes chunks from lowercase sample paths only.
- **Fix:** lowercase the path in `chunksForPath`, since every rule prefix is lowercase. Or derive
  the chunks from the matched routes rather than the address (each route's `staticData`, or the
  ids of `matches`). Or make the router case-sensitive so that such paths become "page not
  found". Add a test that `chunksForPath(p)` equals `chunksForPath(p.toLowerCase())`, plus the
  mixed-case cases above.

### F-2 · P3 · CONFIRMED · The seven chunk ceilings are 89 kB each, not their measured size plus 15 percent

- **Where:** `apps/web/scripts/budgets.ts`, the `catalog-*` entries.
- **Evidence:** measured sizes are auth 6.2, app 30.0, changes 8.3, data 19.6, ops 11.0,
  admin 17.0 and break-glass 0.1 kB, and every ceiling is 89 kB. The file's own rule is
  "the measured size … plus 15 percent". With these ceilings, `catalog-auth` (loaded on the
  sign-in page) can grow 14 times and `catalog-changes` (loaded on every signed-in page) 10 times
  without a budget noticing. Altogether 623 kB is allowed for 92 kB of copy. Nothing heavy moved
  into the entry: the entry is 226.7 kB, against 226.3 kB on the pre-split commit `0dee5ff~1`
  (+0.4 kB for `chunks.ts`). The +7 kB over `main` (219.3 kB) comes from the branch's other
  work, not from the split.
- **Fix:** give each chunk its measured size plus 15 percent (about auth 7.2, app 34.5,
  changes 9.6, data 22.6, ops 12.7 and admin 19.6 kB). Set the break-glass ceiling when the
  BG-UI part fills that chunk.

### F-3 · P3 · PLAUSIBLE · `needed` is global and a preload overwrites it

- **Where:** `i18n.ts`: `loadCatalog` sets `needed` on every call, and the root `beforeLoad` also
  runs for preloads (`defaultPreload: 'intent'`).
- **Scenario:** a person hovers a link whose chunk then fails to preload, and the current page
  later crashes for an unrelated reason. `catalogLoaded()` then answers for the hovered page, so
  the crash page claims "could not load its words". In the lab, hovering with the `admin` chunk
  blocked and then clicking after unblocking rendered People correctly. The preload error is not
  reused and the click loads the chunk again.
- **Fix:** compute `catalogLoaded()` from the current location (`chunksForPath(location)`) when
  the crash page renders, instead of from the last call.

### F-4 · P3 · CONFIRMED · Blind spots of the static analysis

The static analysis (`route-keys.ts`) is good. It follows layouts, `import()` and template
prefixes, and a source sweep found no key built by concatenation or by a template whose
`${…}` is not preceded by a dotted prefix. Its limits:

1. **Path case (F-1):** the test only ever uses lowercase sample paths.
2. **Code outside the route tree:** `main.tsx` and `app/providers.tsx` (the reauth dialog, the
   toaster) are not in any chain. Today they use core keys only, but a key added there is
   invisible to the test.
3. **Only relative imports are followed:** there are no path aliases today. One added later
   would silently cut reachability.
4. **Key shapes it cannot see:** a key from server data that is not mapped through a literal
   table, such as `t(response.messageKey)`, or a template whose dynamic part comes before a dot,
   such as `` `${area}.title` ``. None exist today.

- **Fix:**
  - Add `app/providers.tsx` to every chain.
  - Fail the analysis on a `t(` whose argument it cannot classify.
  - Keep the module-scope test from #90; it still runs and passes here.

### F-5 · P3 · CONFIRMED · Slow chunk: the old page stays without a sign of progress

With `catalog-data` delayed 3 s on a client navigation from `/targets` to a database, the
previous page ("Databases") stays on screen for about 3.7 s with no pending indicator. Then the
new page renders with all its words, and no raw key appears at any point. This is the router's
behavior for any slow `beforeLoad` (and route chunk), not new, but the split adds one more
request to each first visit of an area. A `pendingComponent` with a `pendingMs` of about 500 on
the root would fix it.

## Navigation and failure behavior checked (lab, Chromium)

| Case | Result |
|---|---|
| Hover-preload with the `admin` chunk failing, then click once it is reachable | People renders with all its words; the preload error is not reused |
| Client navigation with the `admin` chunk failing | crash page: "This page could not load its words … Nothing was changed …" ([admin-chunk-failed.png](REV-WEB-CATALOG-SPLIT/admin-chunk-failed.png)); "Try again" once the chunk is reachable renders People. #90's semantics are kept |
| `catalog-data` delayed 3 s | the old page stays (F-5), then the new page renders complete; 0 raw keys during the wait |
| Back, forward, hash-only change | 0 raw keys |
| Trailing slash, double leading slash | correct chunks |
| Mixed case | F-1 |

## What BG-UI and DBX must watch when they merge before this branch

- **BG-UI's app-wide banner.**
  - The `break-glass` chunk loads only under `/settings/break-glass` and `/approvals`. Copy
    for a banner shown on every signed-in page must go into a part of `app` or `changes`, or
    `chunksForPath` must add `break-glass` for every signed-in path.
  - If the banner is rendered from the `_app` layout, `catalog-chunks.test.ts` will fail for
    every route. That failure is correct; do not narrow the test to pass it.
  - If the banner is mounted in `app/providers.tsx` or `main.tsx`, the test will **not** see it
    (F-4.2), and every page would show its raw keys. Mount it inside the route tree, or extend
    the chains first.
  - If the banner should also show on hand-off pages (`/oauth/consent`, `/step-up`,
    `/credentials`), note that they load only `auth` and `app`.
- **DBX pages.**
  - `/credentials` is a hand-off path (`auth`, `app`), and `/setup`, `/invite` and `/recover`
    are session-less (`auth` only). New copy for credentials and enrollment pages must go into
    parts of those chunks.
  - Settings and roles copy goes into `admin`.
  - Every new part must be added to exactly one chunk; the test enforces this.
  - Re-check each chunk's ceiling (F-2).
- **For both:**
  - After the merge, run `catalog-chunks.test.ts`, `module-scope-keys.test.ts` and the build
    with budgets.
  - Keep `catalogLoaded()` semantics: a failed chunk must lead to the crash page's
    "could not load its words" text, never to a page with raw keys.

## Commands and results

| Command | Result |
|---|---|
| `bun run --cwd apps/web typecheck`, `bun run check` | pass |
| `apps/web` `bunx vitest run` | 187 files, 2678 tests, all pass |
| `bun run test:e2e` | 10 files, 52 tests, all pass (entry 226.7 / 260 kB; all chunk budgets hold) |
| Build at `0dee5ff~1` / at `origin/main` (`df3215e`) | entry 226.3 kB / 219.3 kB |
| Lab crawl (owner 120, viewer 120, developer 86 visits; full loads of 40 seeded paths plus click-through) | 0 pages with a raw key, 0 page errors |
| Lab edge script (case, slashes, preload failure, chunk failure, slow chunk, back/forward/hash) | F-1, F-5; the rest clean |

## Confirmation round (`dc5c272`, code `3cadb2b`, 2026-12-06)

Re-checked on `feat/maturation-web-lifecycle` at `dc5c272`: the fixes `011aef8`, `d7ad487`,
`3e736cf`, `f6f9fc7` and `a7ac895`, plus the merge of `main` `563269f` (#92 DBX, #93 BG-UI). The
walkthrough lab was rebuilt from `dc5c272`. A break-glass grant was activated through the Web App
on `demo/app/production`, so the banner is live on every page.

| Finding | Fix | Check | Status |
|---|---|---|---|
| F-1 (P2) | The chunks follow the matched route ids (`catalogPathOf`); `chunksForPath` lowercases the path; `catalog-route-case.test.ts` | Lab, full loads: `/Access/People`, `/ACCESS/roles`, `/Settings/Projects`, `/T/demo/app/staging/SQL`, `/Audit`, `/Infrastructure/Clusters` and `/Changes/Plans` request the right chunks and show 0 raw keys. Mixed-case break-glass, notifications, plan, credentials and approvals paths are also in the crawl, with 0 raw keys | **resolved** |
| F-2 (P3) | Each `catalog-*` ceiling is the measured size plus 15 percent, rounded up | auth 6.2/8, app 34.4/40, changes 8.5/10, data 19.6/23, ops 10.9/13, admin 16.7/20, break-glass 4.2/5 kB. The entry is 227.9/260 kB (+1.2 kB from the merged DBX/BG-UI work) | **resolved** |
| F-3 (P3) | `loadCatalog(path, { preload })`: a preload never changes `needed` | code read; a hover-preload with the `admin` chunk failing, then a click once it is reachable, renders People | **resolved** |
| F-4 (P3) | Modules outside the route tree may use core keys only; every `t()` argument is classified, and the unclassifiable ones are listed with a reason (`dynamic-keys.ts`) | code read; the guard tests pass | **resolved** |
| F-5 (P3) | `NavigationProgress` appears after 150 ms (an indeterminate `progressbar` named "Loading the page", in the core) | `catalog-data` delayed 3 s on a client navigation: the bar is present from the first sample (about 1.5 s) until the page switches at about 4.1 s; 0 raw keys | **resolved** |

**Placement of BG-UI's copy (merge):**
- **Banner:** with an active grant, the banner shows its copy on `/`, `/targets`, a database's
  SQL page, `/access/people` and `/account`, with 0 raw keys. Its `breakGlassShell` part is in
  `catalog-app`.
- **Page copy:** the `breakGlass` part is in `catalog-break-glass`. That chunk loads for
  `/settings/break-glass`, `/settings/notifications`, `/approvals` and `/changes/plans`, so it
  covers the grant list, the grant detail, the activation dialog, the notifications inbox and the
  plan pages, all crawled with 0 raw keys.

**DBX pages:** `/credentials`, `/t/…/configuration`, `/p/demo/app/execution-roles`,
`/access/roles` and `/settings/notifications` were crawled with 0 raw keys. The session-less
enrollment pages `/setup`, `/invite` and `/recover` render from the `auth` chunk; they are covered
by the static test and were not opened with live links in the lab.

**New observation (P3, accepted design):** a plan page now also needs the `break-glass` chunk.
With that chunk failing, a client navigation to a plan shows the truthful "could not load its
words" page instead of the plan, so the plan page gains one more way to fail. "Try again"
recovers it. Optional: render the plan without its break-glass block when only that chunk fails.

**Not exercised:** a plan page whose break-glass block shows a *denied* rule. The lab has no
denied production plan, and the crawl saw only the plan pages that exist.

| Command | Result |
|---|---|
| `bun run --cwd apps/web typecheck`, `bun run check` | pass |
| `apps/web` `bunx vitest run` | 194 files, 2762 tests, all pass |
| `bun run test:e2e` | first run: 43 of 52. `web.e2e.test.ts` cascaded from its logout step (`:840`, a cookie set by the test read back as `undefined`) while the lab ran beside it. `web.e2e` alone: 15/15. The full suite again: **10 files, 52 tests, all pass**. A flake under load, PLAUSIBLE; not caused by this change |
| Lab build from `dc5c272` | every budget holds (values above) |
| Lab crawl: owner 140, admin 140, developer 102, viewer 140 visits; full loads of 63 seeded paths, mixed-case ones included, plus click-through; break-glass grant active | **0 pages with a raw key, 0 page errors** |
| Lab edge script (case, slashes, preload failure, chunk failure, slow chunk, back/forward/hash, banner, break-glass chunk failure on a plan) | all as expected |

**Verdict after the fixes and the merge: merge.**
