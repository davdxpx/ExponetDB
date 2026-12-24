# Design system

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05; brand values **[DECIDED]** 2026-10-13 as a neutral placeholder ([OD-11](../00-product/open-decisions.md#od-11-exponet-brand-input-for-the-web-app), resolved; the owner's brand replaces it when supplied); the system starts from Supabase's UI source under [ADR-0030](../01-architecture/adr/0030-supabase-ui-source-adoption.md) |
| Applies to | Wave 8 (tokens, primitives, patterns, design-system app), every UI wave |
| Read before | [`supabase-reference-audit.md`](./supabase-reference-audit.md), [`information-architecture.md`](./information-architecture.md) |

> Supabase Studio's interaction DNA (its UI source adopted by copy under
> [ADR-0030](../01-architecture/adr/0030-supabase-ui-source-adoption.md)) +
> the Exponet brand (a neutral placeholder until the owner supplies one) +
> ExponetDB's information architecture = ExponetDB. No Supabase branding.

## 1. Packages

**[DECIDED]** (layout in [`../01-architecture/package-architecture.md`](../01-architecture/package-architecture.md)):

| Package | Contains | Must not contain |
|---|---|---|
| `packages/tokens` | OKLCH token inputs, semantic CSS variables, light/dark themes, chart color slots, Tailwind v4 `@theme inline` mapping, utility classes (focus ring, shimmer, hit area) | components |
| `packages/ui` | primitives on Radix + `cva`: Button, Input, Textarea, Select, Combobox, Checkbox, Switch, RadioGroup, Label, Dialog, AlertDialog, Sheet, Popover, Tooltip, DropdownMenu, Tabs, Table, Badge, Card, Toast, Skeleton, ScrollArea, Separator | data fetching, routing, app state |
| `packages/ui-patterns` | composites: page layout family, dialogs (confirm, typed confirm, plan confirm), state components (loading, failed read, empty, stale, partial, not supported, not permitted), form layout and field arrays, filter bar, multi-select, command menu, charts, timestamp, info tooltip, admonition, status badges, key-value lists | the SQL editor, virtualized grids, framework imports (Next.js, router) |
| `packages/ui-data` | data grid (TanStack Table + Virtual), SQL editor and diff (CodeMirror 6 in a shadow root, lazy-loaded; [OD-40](../00-product/open-decisions.md#od-40-the-sql-editor-component-under-the-web-apps-csp)), plan viewer, schema diff viewer, EXPLAIN plan viewer, schema tree, migration timeline | domain logic |
| `packages/icons` | `lucide-react` re-export plus a small factory for database glyphs; the brand glyphs of hosting providers copied from Simple Icons and `BrandGlyph` ([ADR-0033](../01-architecture/adr/0033-provider-glyphs-from-simple-icons.md)) | any other brand logo (ExponetDB's own mark comes from the brand inputs, OD-11) |
| `apps/design-system` | guidance pages, live demos, accessibility notes; source of truth for humans and agents | product features |

Framework seams defined once in `ui-patterns`: a link component contract, an
injected `navigate`, a color-scheme hook reading `data-theme`, and
`onTelemetry` callbacks. No component imports a router or a telemetry client.

**[DECIDED]** (Wave 8, ADR-0030) Origins: `packages/tokens`, `packages/ui` and
`packages/ui-patterns` start as copies of allowlisted Supabase files (see
[§1.1](#11-provenance-of-copied-files)); `packages/icons` is **native** (a
`lucide-react` re-export plus a few glyphs written here; the fork's icon
packages are never copied), except the provider glyphs, which are copied
from Simple Icons (CC0-1.0) under
[ADR-0033](../01-architecture/adr/0033-provider-glyphs-from-simple-icons.md)
(**[DECIDED]** 2026-10-21, the owner's decision S11); `packages/ui-data` is written natively (the data
grid, SQL editor and viewers are not copied from Studio); `apps/design-system`
restates the guidance in ExponetDB's own words.

### 1.1 Provenance of copied files

**[DECIDED]** ([ADR-0030](../01-architecture/adr/0030-supabase-ui-source-adoption.md))
Every file that starts as a copy of Supabase source:

- is on the allowlist of the Wave 8 order §6.2 and comes from commit
  `8b9af568` of `davdxpx/supabase`;
- starts with the provenance header `Derived from supabase/supabase <source
  path> @ 8b9af568. Apache-2.0 (Copyright 2024 Supabase); package declared
  MIT. Modified for ExponetDB.`;
- has one row in [`third-party-register.md`](./third-party-register.md) (license
  basis, notices, changes, review) and a file-specific license review before
  its first commit; `tooling/checks/third-party.ts` fails `bun run verify`
  otherwise;
- is ExponetDB code after the copy and is changed freely (the header stays);
- is covered by `LICENSES/` and `THIRD_PARTY_NOTICES.md` at the repository
  root.

Never copied: fonts, logos and wordmarks, the brand scale, telemetry and
feature flags, `packages/icons`, anything that imports `@supabase/*`, `next`
or `next-themes`, and Studio's data layer. Copied renderers that can turn data
into markup are neutralized, and copied code that injects `<style>` elements at
run time is replaced so the CSP stays free of `unsafe-*` (ADR-0030 §6).

## 2. Tokens

**[DECIDED]** model. **[DECIDED]** 2026-10-13 brand values as a neutral
placeholder ([OD-11](../00-product/open-decisions.md#od-11-exponet-brand-input-for-the-web-app),
resolved): replaced when the owner supplies a brand, through the token inputs
only.

- Inputs: `--hue`, `--surface-hue`, `--chroma`, `--surface`,
  `--foreground-lightness`, `--contrast`, `--elevation-step`. Everything else
  derives in OKLCH.
- Semantic layers: `background` (default, surface-100/200/300, overlay,
  muted), `foreground` (default, light, lighter, muted), `border` (default,
  strong, stronger, control), `primary` (the spot color, with the stepped
  scale `primary-200` to `primary-600`), `accent` (the neutral hover and
  selection surface, as in shadcn/ui), `destructive`, `warning`, `success`,
  `info`, and **`production`** (a reserved token used only for the production
  tier chip, banners and confirmation frames, so production is recognizable
  everywhere and never confused with an error color). **[OBSERVED]**
  (`packages/tokens`) production has its own fixed hue (262, indigo-blue since S9); `--hue` stays
  at least 45 degrees away from it, and the token tests pin the production,
  destructive and warning hues.
- **[OBSERVED]** Supported input ranges, proven by the contrast sweep in real
  Chromium (`packages/tokens/test/contrast.test.ts`, 114 pairs; text at least
  4.5:1, controls, rings and chart slots at least 3:1): surface light 0.96 to
  1, dark 0.14 to 0.22; foreground lightness light 0 to 0.15, dark 0.92 to 1;
  chroma 0 to 0.04; elevation step 0 to 0.04; contrast 0 to 1. Every text
  tier is body-text safe.
- Tier and state colors are semantic tokens, never hard-coded:
  `state-healthy`, `state-degraded`, `state-unhealthy`, `state-unknown`,
  `state-stale`.
- Dark and light themes from the same inputs; `data-theme` attribute; system
  preference respected. **[DECIDED]** `data-theme` on `<html>` is the **single**
  theme mechanism (no `.dark` class, no `next-themes`): a small theme provider
  sets the attribute, and the copied `dark:` variant matches
  `[data-theme*='dark']`, so a bare `.dark` class would do nothing.
- Charts use numbered color slots from tokens; no hex values in components.
- **[DECIDED]** (OD-11, amended by S9) Placeholder values: the accent hue is
  178, a turquoise accent chosen by the owner (S9, 2026-10-13; it replaced the
  indigo-blue 255 placeholder and is clearly not Supabase's green); the wordmark is the text "ExponetDB" set in
  the UI font, with no logo mark; the source's `--brand-*` scale is not kept
  (no `brand` token exists; copied `brand` classes become `primary` and
  `primary-200` to `primary-600`).
- **[DECIDED]** (OD-11) Fonts: Inter (UI) and Source Code Pro (mono), both
  SIL OFL 1.1, self-hosted from pinned `@fontsource/*` packages with their
  license files (the CSP needs `font-src 'self'` for them); Circular is never
  used.
- **[DECIDED]** 2026-10-13 by the owner ([S5](../00-product/open-decisions.md#owner-decisions-in-the-wave-8-session-2026-10-13)):
  the Web App carries a light ExponetDB character everywhere and must not
  look like a one-to-one copy of Supabase. The means are the token inputs
  and small, consistent choices of shape (radius), spacing, density and
  emphasis (how the primary color, the production tier and states stand
  out), applied through tokens and shared components, never per page. It
  stays within the OD-11 placeholder: no new brand, font or logo.

### 2.1 ExponetDB character (owner decision S5, 2026-10-13)

**[DECIDED]** Every choice below is a token input or a shared component class,
never a per-page override. The hue and fonts stay within OD-11 (no new brand,
font or logo). Source = Supabase Studio at `8b9af568`.

| Choice | Token (file) | Source | ExponetDB | Why |
|---|---|---|---|---|
| Radius scale | `--radius` input; `--radius-sm/md/lg/xl` derived in `theme.css` | Tailwind 3 / 6 / 8 / 12 px (Studio 5.3 / 8 px) | 3 / 5 / 10 / 14 px | Crisp controls, soft panels: cards, dialogs and alerts (`lg`) read as calm panels, controls stay tight. One input moves the whole scale. `--radius-panel` and `--radius-item` follow it. |
| Row density | `--row-padding-y` (0.625rem), `--table-head-height` (2.25rem); `TableCell`, `TableHead` | cells `p-4` (16 px), head 40 px | cell 10 px vertical, head 36 px | Data screens show more rows; forms keep the comfortable 26 to 42 px control heights. |
| Surface layering | light `--surface` 0.965, `--elevation-step` 0.02; dark `--surface` 0.18, `--elevation-step` 0.03 | 0.97 / 0.015; 0.19 / 0.025 | as listed | Cards separate from the page by tone, so the border can stay a hairline. |
| Neutral tint | `--chroma` light 0.012, dark 0.014 | 0.008 / 0.01 | as listed | The neutral ramp carries a trace of the accent hue. |
| Primary action | `--button-shadow-primary` (`utilities.css`); `Button` primary | raised edge only | inner top highlight, spot-tinted drop shadow and edge | The primary action is recognizable at a glance. |
| Focus ring | `--focus-ring-width` (3px); `focus-ring` utility | 2 px | 3 px, same opaque `--ring` color | Stronger keyboard focus; color and its 3:1 contrast unchanged. |
| Headings and labels | `--heading-weight` 600, `--heading-tracking` -0.015em (`base.css`); `--label-weight` 500, `--label-tracking` 0.02em (`eyebrow` utility) | monospace uppercase labels (card title, column header, metric, chart title) | quiet sans labels | Calmer; removes the most recognizable Supabase trait. Used by `CardTitle`, `TableHead`, metric card, chart title, collapsible card section, inner side menu. |

The production tier token and the `state-*` tokens are unchanged by S5 and stay
distinct and accessible (contrast sweep, 117 pairs, still green).

**[DECIDED]** 2026-10-13 by the owner (S9): the accent is a **turquoise accent
chosen by the owner** (`--hue` 178). The reserved `production` hue moves from
magenta 320 to **indigo-blue 262**, clear of the teal accent, destructive red
and warning amber; `info` moves from 215 to 205 so production stays at least
delta E 0.12 from it (the token test pins the new hues). `destructive`,
`warning` and `state-*` keep their hues and meaning.

## 3. Database-specific patterns

The owner brief lists the patterns the system must have; each is a documented
component with a demo page and states.

| Pattern | Package | Notes |
|---|---|---|
| Forms | ui-patterns | one layout component for label, description, error, help; field arrays; dirty-state guard on navigation with an in-app dialog (never `window.confirm`) |
| Dialogs and confirmation flows | ui-patterns | graduated: plain confirm (reversible), warning confirm with checklist, typed confirmation (target path or object name), plan confirm (shows plan hash, tier, class); confirm button disabled until the typed text matches; dismissal blocked while pending. **[OBSERVED]** (Wave 8, `packages/ui-patterns/src/confirmations/`): built on `AlertDialog`; the typed text matches exactly (case-sensitive, NFC on both sides, no trimming, an empty expected text never matches) and the expected text is shown with invisible and direction characters made visible; plan classes are the contract's `low`, `standard`, `high`, `critical`: `high` needs the typed target path, `critical` the path and the typed effect (order §8), an unknown class the path; a production tier (anything not exactly `nonprod`) frames the dialog with the reserved token and says "Production"; typed text and ticks reset when the expected text, plan hash or tier changes; one press runs the action once; `onConfirm` receives exactly the facts shown. **[DECIDED]** (maturation P4) the plan confirm takes the server's `typed` (`PlanRead.confirmation.typed`) and applies the stricter of it and the class (a missing or lighter value never lowers the ladder); the apply dialog lists what applying needs as the server computed it (`ConfirmationRequirementsList`) and offers "Also approve it as myself" only when the server says `selfApproveInOneStep` (D-7). Typed text stays a misclick guard: the server binds the plan hash |
| Times | ui-patterns | **[OBSERVED]** (maturation DBX, UXT-2 round 2 F-N2) `ObservedTime` for a past observation ("4 min ago", a time ahead of the clock is flagged as "dated in the future"); `DeadlineTime` for an expiry or a wait limit that lies ahead ("in 29 min", "passed 4 min ago" once over), each optionally with the UTC time; a value that is not a date is "time unknown" |
| Destructive-action UX | ui-patterns | destructive variant only for actions that destroy; least-destructive alternative offered in the same dialog (cancel before terminate) |
| Plan/apply UX | ui-data | plan review page blocks: summary, steps, analysis, evidence, policy decision, approvals, expiry; apply and verify as separate indicators. **[OBSERVED]** (2026-10-21, the owner's design of the plan page) `PlanChecklist` ("Before it can run": one row per check with a state of its own shape and words: passed, waiting, blocked, not known, could not be read, no verdict yet; `applyVerifyChecks` gives the apply and verification rows, never a passed row for an applied change) and `PlanDetailsList` (the technical details: a fact that does not apply to the plan's kind is left out, "not known" only where it applies) |
| Diff views | ui-data | text diff (CodeMirror merge view), structured diff for settings and grants (before/after table), schema diff by object with classification badges |
| Query and result views | ui-data | virtualized grid, column type rendering, truncation with on-demand full value, copy and export with caps, untrusted-content rendering (no HTML, escaped) |
| Performance visualizations | ui-patterns (charts) | time series with explicit gaps (cause shown), stacked breakdowns, top-N tables with sparklines |
| Migrations timeline | ui-data | per project: bundles as nodes in DAG order, columns per environment, applied/verified/drifted markers, evidence links |
| Server/node state | ui-patterns | node card (agent version, heartbeat age, capabilities, skew), cluster card (version, role, placements) |
| Badges and status | ui-patterns | tier chip, state badge (with source and age on hover; what works is a quiet tint, what is broken a solid mark), classification badges (destructive, rewrite, non-transactional, security) |
| Audit and event surfaces | ui-patterns | event row (actor with client, action, subject, outcome, time), chain verification indicator, links to plan/operation/ledger |
| Tables and data grids | ui + ui-data | simple table (ui) for small lists; data grid (ui-data) for large or interactive data |
| Command patterns | ui-patterns | command menu with registry from route metadata and capabilities; shortcut ids; `G` + key navigation; `D` + key for a page of the database one is on; `E` + key environment switch. **[OBSERVED]** (Wave 8, `src/command-menu/`, `src/shortcuts/`): commands carry an app path (navigated through the seam) or an action and an `enabled` flag the app computes (the menu decides no permission); the app may put its own results above the commands (`CommandMenuList` `found`), and a command matches when every typed word occurs in it; `Mod+K` opens it, `?` opens the shortcut help that lists the shortcuts active on the page; sequences start with `G`, `D` or `E` and time out after one second; a chord is `Mod` plus a letter or `Mod+Enter` (the SQL editor's run, Phase 11); letter shortcuts are ignored in text fields, in a tree (which steers with letters itself), in a code editor (a host marked `data-exdb-editor`, and whatever has the focus inside an open shadow root: the SQL editor's keys reach the document with its host as target; UXT-1 F-05, maturation WEB-1) and in open dialogs and can be switched off in the help dialog (WCAG 2.1.4); a binding used twice is an error at definition |
| Loading, empty, error states | ui-patterns | see [`information-architecture.md` §6](./information-architecture.md#6-states-every-page-must-render) |
| Whole-card links | ui-patterns | **[OBSERVED]** on `feat/studio-ux-overhaul` (UI/UX order 2026-10-26, ADR-0035, proposed; `src/link-card/`): `LinkCard` is one `<a>` through the link seam for an entire card (hover lifts it by one pixel and strengthens its edge, a press settles it, focus rings the whole card, all still under `prefers-reduced-motion`; a tone bar on its leading edge is never the only signal). A card holds no other control; untrusted names inside it use `expandable={false}` (cut with an ellipsis, no "Show all" button inside a link). A card with more than one action is a `Card` with real buttons; a card without a destination is a plain card with no pointer. |
| Create and edit | ui-patterns | **[OBSERVED]** (maturation, 2026-12, `src/resource-sheet/`): one pattern for every resource. The page header carries the primary "New …" (or "Register …", "Invite …") button; the empty state of the list carries the same action; a row's "Edit" opens the same form. The form opens in `ResourceSheet`, a right sheet (656 px, or 800 px `wide`, the whole width on a phone) that owns the frame (title, description, a scrolling body, Cancel and the submit button in the footer) and the `noValidate` form; the caller owns the fields, their validation and the request. While a request is in flight nothing closes it; while its fields are dirty a close asks "Discard changes?" in-app first; focus returns to the control that opened it. Forms are no longer always-visible sections at the bottom of a list page. Dialogs stay for confirmations. |
| Whole-row links | ui-patterns | **[OBSERVED]** (maturation, 2026-12, `src/row-link/`): in a list whose rows lead to a resource's page, the row's name is the one `RowLink` (through the link seam) and its hit area stretches over the row (`ROW_LINK_ROW` on the row), so a click anywhere on the row opens it while the keyboard and a screen reader meet one named link per row; the focus ring surrounds the row. Another control in the row adds `ROW_LINK_ABOVE`. A small underlined ID link in a column is not used for this. |
| Detail pages | ui-patterns + app | **[OBSERVED]** (maturation, 2026-12, `src/lifecycle-section/`; `apps/web/src/features/access/detail-frame.tsx`): a resource with its own URL has one layout: the name as the page title with its state beside it (one badge), one line of what it is, then the read rendered truthfully (loading, failed, refused with the permission named; an unknown or invisible resource is "page not found"), then its sections in a fixed order (key facts as a `KeyValueList`, the resource's own sections, separated by space and a heading, not frames) and one `LifecycleSection` last. `LifecycleSection` holds every action that changes whether the resource exists or works (disable, enable, revoke, erase, retire), one row each with what it does on the left and its button on the right; it has no red frame or colored surface (the danger button and the confirmation carry the weight) and says in one sentence when no action applies. |
| Pages of a list read whole | ui-patterns | **[OBSERVED]** (same branch, `src/pager/`): `Pager` is a named navigation landmark with the range as a polite live region and Previous/Next that stay in place when disabled; `pageSlice`, `clampPage` and `pageCount` are its tested arithmetic. Its `note` says when the pages divide one whole read rather than server pages. A list the server pages by cursor uses "Load more" instead. |

## 4. Rules

- **Truthful states first**: every data component has explicit props for
  `failed`, `stale` and `partial`; there is no way to render a failed read as
  empty (type-level: the data prop is a `Readable<T>` union, not `T[]`).
  **[DECIDED]** (2026-10-20) A value keeps its place when its banner comes or
  goes: `ReadableView` renders `ready`, `stale` and `partial` in one shape, so a
  read that turns old never mounts the content again and nothing typed,
  focused or pressed in it is lost (before, a minute-old object read rebuilt
  the row browser and swallowed a "Load more rows" press).
- **Untrusted content** (object names, comments, statement text, row values,
  client names) is rendered as text, never as HTML or Markdown, and long values
  are truncated with an explicit control to expand. **[OBSERVED]** (Wave 8,
  `packages/ui-patterns/src/untrusted/`, `confirmations/marked-code.tsx`) It is
  laid out left to right in logical order (`dir="ltr"` with
  `unicode-bidi: isolate-override`): invisible, control and bidirectional
  characters are shown by code point (a line break too in a one-line value such as
  a name; only the line ends of the CA bundle in a plan's facts are ordinary, a lone
  carriage return is marked there as well), and letters of a right-to-left script stay
  where they are stored, so they cannot carry digits or punctuation elsewhere (a
  real-Chromium test pins the order). Every surface that shows foreign text uses
  these patterns or the same rule.
- **Production cues** appear on every surface that can lead to a production
  change: chip in the header, frame on plan pages, path in typed confirmations.
  **[DECIDED]** (owner, 2026-10-21) Production is marked **once, clearly**, not
  on every block: on the plan review page and the operation page the one chip
  sits beside the title (`PageHeaderTitle productionCue`), the reserved
  `production` frame surrounds the review (`PlanFrame`), and one short sentence
  heads it ("This plan changes production.", or for a plan or operation without
  a tier, such as a server or node plan, "This plan has no target tier; it is
  treated as production."). No block inside the frame repeats a chip beside its
  heading (`PlanBlock` carries none, in the default border): a chip on every
  block made a production page a wall of equally loud blocks. The typed
  confirmations and the plan confirmation keep their own production frame and
  words unchanged; they are the safety-critical moment. The test for production
  still fails closed: a tier that is not exactly `nonprod` is production.
- **Accessibility**: WCAG 2.2 AA; navigation uses navigation semantics (not
  `role="menu"`); sortable headers set `aria-sort`; focus is visible; dialogs
  trap focus and restore it; color is never the only signal (icons and text
  accompany state colors).
- **Badges are quiet** (maturation, 2026-12): `Badge` is a 12 px sentence-case label on a
  tint, without a hairline or uppercase tracking; the non-production `TierChip` is a tint
  without a hairline, and only production keeps a strong mark (the reserved color, its icon and
  the word). One state indicator per object per view: a retired or disabled object shows its
  state as one such word (the retired mark of servers and clusters is a `Badge`, not a
  hand-built bordered chip), never a second chip that repeats a column. A block that holds a
  single sentence is plain text, not a bordered box or a `Card`; borders stay on tables, inputs
  and cards that group several things.
- **Copy**: professional, short, specific; buttons name the action ("Create
  plan", "Approve plan", "Apply to production"), never "Submit" or "OK".
  Error copy names what failed and what to do next, with the stable error code
  available for support. [DECIDED] A refused request is shown by one
  component, `FailureReport` (`@exponetdb/ui-patterns`): the catalog message,
  the refusal's schema-checked `details` as labeled facts (what blocks, which
  binding changed, the required scope; at most 20 items per list, then "and
  N more"), the catalog's remediation as "Next step" and the code. Every
  value is server text drawn by `UntrustedName`/`UntrustedText`; a plan or an
  operation id becomes a link only when it matches the contract's id grammar.
  The Web App labels the fields (`features/plans/failure.ts`, keys
  `refusal.field.*`); a field without a label is shown with its name spelled
  out, never dropped. Every dialog of the confirmation ladder and every
  `FormDialog` uses it. **[DECIDED, UXT-3 F-6, F-7]** A failed *read* is the
  same refusal: `toReadable` carries the remediation and the labeled details
  into `ReadFailure`, and `FailedReadState` (every `ReadableView`) shows them
  under the catalog message ("Next step: …"), so a panel refusal names the
  required scope, the rule or the blocker whenever the server sends it. A
  target path the server does not show is "Page not found" with the same hint
  for every such path ("you may not have access to its environment; ask an
  owner or administrator"): it says what to do, never whether it exists. **[DECIDED, UXT-4 round 2 N4]** For
  every code, known or not, the refusal also shows the server's structured
  next step (`Problem.resolution`) as a "Next step" fact: its kind in words
  (`refusal.next.*`; an unknown kind reads as one for a person), the wait
  it names and its reason. A failed operation shows the server's message
  when the code is not in the catalog, the failure's remediation whenever
  present, and the operation's `nextAction` in words. The catalog of known
  codes (`messages/error-codes.ts`) holds every code of the contract's error
  catalog; `test/i18n/error-codes.test.ts` compares the two lists.
- **Approval words** **[DECIDED]** (2026-12-23; `ApprovalWords`, `PlanSentence`,
  `PlanChangeSummary` in `ui-data`): wherever a person confirms or approves a
  plan (approvals queue, plan page, approve and apply dialogs, the step-up page,
  a batch or a window, the terminal before a production apply), the first thing
  they read is what happens, what can go wrong and how it is undone, in this
  order, on a phone without a tap. Codes, counts, hashes and the binding follow
  below; none is removed or folded away for it. The words are the server's
  (`packages/application/src/plan-words.ts`, one entry for every kind the worker
  runs, enforced by a test), derived from the stored plan alone:
  - The tier comes before the sentence where the page does not already show it;
    an unknown tier says so and is treated as production.
  - A sentence is ExponetDB's own text. A value in it is a fact: untrusted text
    with its hidden characters marked, quoted in the terminal, so it never reads
    as a second statement. A cut value says that it is cut; a list says how many
    are missing; facts that do not fit are named as "Only in the full plan".
  - "Cannot be undone" is said when there is no way back, "Partly" when
    something is lost, and "Not known" when the plan does not say. A severity or
    a way back this build does not know counts as danger and as not known.
  - A migration is read statement by statement: a deletion or overwrite inside
    another statement (`WITH`, `MERGE`, an upsert, `EXPLAIN ANALYZE`), a cascade,
    a change of owner, row security or view security, triggers or rules switched
    off or on, and a function or rule ExponetDB does not look into are said. The
    short name of a statement holds 64 characters; one that does not say
    everything ends in `AND MORE`, and the words tell the reader to open it. The compatibility class is unchanged
    by this. A statement is named in plain words with its SQL command behind it:
    "change the structure of public.accounts (ALTER TABLE)".
  - What is deleted for good by name stands in "What happens" and again under
    "What can go wrong": it is what the button does, not only a risk.
  - Where applications may have to wait, one more sentence says how long the
    whole change took on the test environment and how large its tables are
    there today and here. It is good to know only for a small, quick change
    that reads nothing else; otherwise it is a caution. It is never a forecast,
    and it says when tables are not counted, a size is not known or nothing was
    measured. A plan made before these numbers existed says nothing about them.
  - A change of roles says each value with the one it replaces ("connection
    limit: from 7 to 12"); a setting names the new value first, and a value the
    host withholds is said to be withheld.
  - Values run with the text of their sentence, never in a box of their own.
  - A severity is a word (Danger, Caution, Good to know) beside its icon, never
    a color alone.
  - A policy rule says first what it wants and why it applies here
    (`apps/web/src/lib/i18n/messages/policy-rules.ts`; a test holds the list
    against the rule catalog), then what it does to the plan: does not allow
    it, asks for more, or only warns. The rule's id and its own message stay
    below. Why it applies is said only for a rule the server found to apply. A
    rule that could not be checked says so and that it counts as if it applied;
    a rule the server only names by its id (every plan but migrations, drift
    and restores) says only what it wants, and that no more is shown; an
    overridden rule says that emergency access switched it off; a rule without
    words here shows its own message.
  - What a person types to confirm is the subject by the name the server gives
    it. Without one it is the id of the cluster, the node or the plan, called
    exactly that, never a target path.
- **Lists in a card** (label and value) take two columns by the width of the
  card (`@container`), never of the window: a card is narrow on a wide page too.
- **Times** **[DECIDED, UXT-2 round 2 F-N2]**: a time in the past is shown
  as its age with the UTC time (`ObservedTime`: "4 min ago (2026-12-06 19:56
  UTC)"); a time that lies ahead (an expiry, a deadline, an end) as how long
  until it (`DeadlineTime`, `formatUntil`: "in 29 min (2026-12-06 20:45 UTC)"),
  never "dated in the future", which stays only for an observation stamped
  ahead of the clock. A line breaks between the
  age and the UTC time, never inside one of them.
- **Empty lists** **[OBSERVED]** (`features/target-ops/empty-list.tsx`): a list
  that was read and holds nothing says what there is none of, and below it when
  the list was read (the last read that succeeded), which says nothing about when
  the database itself was last checked; its mark is neutral, because an empty list is a fact, not
  a good state. When filters left nothing it offers to reset them. A failed read
  never reaches it.
- **Distance** **[OBSERVED]**: two titled parts of a page (`PageSection`) stand 48 px
  apart. A page whose container has a gap of its own takes that gap off the
  section's space.
- **Verification failures** **[DECIDED, UXT-1 round 2 N-01]**: the operation
  page counts each verification layer on its own line (schema expectations,
  the checks of `verify.sql`, engine checks), so a failed `verify.sql` check
  never reads as "0 of 4 failed"; a failed run ends with what to do next (the
  change stays applied; a follow-up migration, or a rollback where the bundle
  has a `down.sql`) with links to the history and to a draft.
- **No Supabase vocabulary** where ExponetDB has its own terms: "target", not
  "project"; "plan" and "operation", not "run"; "environment" and "tier", not
  "branch".

## 5. Design-system app

`apps/design-system` holds, per component: purpose, when to use and when not,
anatomy, states, accessibility notes, copy rules, live demo. Guidance pages:
layout widths, forms, tables vs grids, modality and dismissal, confirmation
ladder, plan/apply flow, truthful states, production cues, charts, copywriting.
An agent-readable index (Markdown) lets coding agents look up the pattern
before building a screen (the same role `.agents/skills` plays in the Supabase
reference).

**[OBSERVED]** (Wave 8 completion, 2026-10-20, `apps/design-system/vite.config.ts`,
`src/content/markdown-export.ts`) Pages are MDX with GitHub-flavored tables
(`remark-gfm`, a build-time dependency only; nothing is parsed in the
browser). The build writes `llms.txt` and one Markdown file per page under
`md/<area>/<slug>.md`: `import` and `export` statements are dropped, a live
demo becomes a line naming it, links to other pages of the site
(`/ui/table#states`) point at the exported file next to it
(`../ui/table.md#states`), and fenced code blocks and inline code are copied
untouched (an `import` line or a demo inside a fence is an example).

## 6. Quality gates for UI work

- Visual regression snapshots for every pattern state (light and dark).
- Automated contrast checks over token combinations at the extremes of the
  theme inputs.
- Render tests: failed read never shows empty state; production chip present on
  production pages; typed confirmation requires the exact path.
- Bundle budgets: the editor and the grid only load on pages that use them.
