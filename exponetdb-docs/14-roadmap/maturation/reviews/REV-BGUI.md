# REV-BGUI: independent review of BG-UI (break-glass v2 Web App and CLI)

| | |
|---|---|
| Reviewer | REV-BGUI (independent; did not write the code) |
| Scope | `git diff origin/feat/maturation-break-glass...origin/feat/maturation-break-glass-ui` at `e379a4f` (commits `228a8b8`, `073eba9`, `2cf88bd`, `1a02c09`, `e379a4f`; merge `238584d` not reviewed as own work) |
| Not in scope | the BG backend (REV-BG); read only where the UI depends on it |
| Date | 2026-12-05 |
| Accepts | nothing; every gate stays the owner's |

## Verdict

**Merge after fixes. No P0 and no P1 finding.** F-1 (P2) makes the root
`bun run typecheck` red, so under D-13 (merge needs green CI) it must be
fixed before the merge. The other P2 findings (F-2, F-3) should be fixed in
the same pass. The P3 findings can be follow-ups.

The parts that matter most for safety hold:

- The Web App and the CLI never decide anything the server does not decide again.
- Activation needs a fresh proof: `withReauth` in the Web App, and in the CLI a step-up receipt bound to `activationDigest`.
- Reasons, revocation reasons, review notes and incident references are shown as `UntrustedText`/`UntrustedName`. The CLI strips escape, C1 and bidi sequences in `output/text.ts`.
- Nothing shows the webhook secret, and it is cleared when its dialog closes.
- The activator cannot record an independent review. The UI disables the button, and the server refuses at `breakglass.ts:1205`.
- Only owners hold `breakglass.activate` (humanSessionOnly, so not MCP-grantable). No MCP or agent path to activate or use a grant was added (D-6).

## Evidence (run by the reviewer)

| Check | Result |
|---|---|
| `bun run typecheck` (root) | **fails**: `@exponetdb/tooling#typecheck`, `dev/walkthrough/break-glass-e2e.ts(141,32)`, `(163,51)`, `(166,49)`: `document` / `location` not found (F-1) |
| `bun run check`, `boundaries`, `golden:check`, `golden:history origin/main`, `secrets`, `verify:generated` | pass |
| CLI reference | `bun run --cwd apps/cli reference` regenerates `15-cli/reference.md` byte-identical: it was generated, not edited by hand |
| `bunx vitest run` in `apps/web` | 174 files, 2559 tests passed |
| `bunx vitest run` in `apps/cli` | passed |
| `bun run --cwd apps/web build` | pass; entry 299.5 kB of 308.0 kB, CSS 31.4/35.0 kB, all chunk budgets green |
| Lab: `up.sh --rebuild` from `e379a4f`, then `break-glass-e2e.ts` | exit 0: denied plan → degraded activation with passkey → re-plan → apply → admin approval → `succeeded`, `applied`, verification `passed` → revoke from the banner → admin review recorded. Screenshots checked, including the 390 px layout. |
| Probe component tests (temporary, not committed) | F-2 and F-3 reproduced (below) |
| `bun run test:e2e` | not run: the lab walk above exercises the same flow in a real browser |

## Findings

### F-1 (P2, CONFIRMED): root typecheck is red because of the new walk script

- **Where:** `tooling/dev/walkthrough/break-glass-e2e.ts:141`, `:163`, `:166`
- **Scenario:** The functions passed to `page.evaluate` and `page.waitForFunction` use the DOM globals `document` and `location`. The `tooling` tsconfig has no `dom` lib.
- **Evidence:** `bun run typecheck` fails at `@exponetdb/tooling#typecheck`. The report lists only `apps/web` and `apps/cli` typecheck as passing.
- **Fix:** Use `globalThis` casts as the other walkthrough scripts do, or pass the strings in as arguments. Then run the root typecheck again.

### F-2 (P2, CONFIRMED): the typed production confirmation covers only the first production target

- **Where:** `activation-dialog.tsx`: `production = allTargets.find(isProductionTier)`, then one typed field.
- **Scenario:**
  1. The person opens the dialog for `shop/app/production`.
  2. They add a second production target, `bank/ledger/production`.
  3. They type only `shop/app/production`.
  4. One activation is sent for both production targets.
- **Why it matters:** The second production target is never confirmed by typing. The CLI step-up page does list every target, so the CLI path is unaffected.
- **Evidence:** A probe test rendered one typed field and sent `{"targets":["tgt_…01","tgt_…02"],…}`. The author's own test "opens from the server activate link … adds a second target" shows the same thing: two `prod` targets, one path typed.
- **Fix:** Require a typed confirmation for each production target, or one confirmation that names all of them (for example, the number of production targets plus each path). Add a test with two production targets.

### F-3 (P2, CONFIRMED): the deep link `?target=…&plan=…` dead-ends when the plan is not the viewer's

- **Where:** `grants-page.tsx` builds `subject` and prefers `plan` over `target`. `activation-dialog.tsx` has no fallback.
- **Scenario:**
  1. The server's `activateUrl` (`/settings/break-glass?target=<tgt>&plan=<pln>`) is shared with another owner. For example, the activator is unreachable and a colleague takes over the incident.
  2. The availability read for a plan that is not the viewer's answers `PLAN_NOT_FOUND` (backend `breakglass.ts:604-611`).
  3. The dialog says "Could not check whether break-glass is available: PLAN_NOT_FOUND … Check again", and retrying can never succeed.
  4. The target is in the same URL, and the plan page panel already falls back to it (`notMine`).
- **Evidence:** A probe test mounted `/settings/break-glass?target=…&plan=…` with a `PLAN_NOT_FOUND` answer for the plan read. The dialog showed only the failure and the retry.
- **Fix:** Use the panel's rule: on `PLAN_NOT_FOUND`, fall back to the target availability, say the plan is not theirs, and drop `basedOnPlanId`.

### F-4 (P3, CONFIRMED): the "activated" view names targets by id

- **Where:** `activation-dialog.tsx` `Activated`: `targetIds = grants.map(g => g.targetId)`
- **Evidence:** Lab screenshot `05-activated`: "Active on tgt_01M945K0Y7R4C5Z2ZFJQH8J7DX until …". For the multi-target case, the person cannot see by path which targets were just armed.
- **Fix:** Map ids to the paths the form already holds (`allTargets`).

### F-5 (P3, CONFIRMED by code): degraded caps are hard-coded in the CLI text

- **Where:** `apps/cli/src/commands/breakglass.ts`:
  - the description of `activate`
  - the `BREAK_GLASS_NOTIFICATION_DEGRADED` hint: "at most 30 minutes and 3 uses"
- **Scenario:** An owner changes `breakglass.scope.degraded` (a policy parameter). The CLI still states 30 minutes and 3 uses.
- **Why it matters:** The Web App reads the server's caps (`capsOf`) and the availability command prints them, but these two strings do not.
- **Fix:** Drop the numbers or read them from the availability.

### F-6 (P3, PLAUSIBLE): caps from a target show the strictest tier, not the chosen rules' tier

- **Where:** `capsOf(av)` and the backend `caps(riskTier)` over every usable rule.
- **Scenario:**
  1. The dialog is opened from a target, so the availability covers every overridable rule and the caps are the critical tier's.
  2. The person picks only an `elevated` rule.
  3. Duration and uses are still limited to the critical caps.
- **Why it matters:** It fails safe, but the dialog offers less than the server would allow, and it labels these as the tier's caps.
- **Fix:** Have the server answer caps per risk tier, and select by `highestRisk(chosen)`.

### F-7 (P3, PLAUSIBLE): the banner is not announced and can lag

- **Where:** `banner.tsx`
- **Not announced:** A new activation or escalation appears through the 30 s poll with no `role="status"`/`aria-live`, so screen-reader users are not told.
- **Lag:** The activator's own strip keeps "active until T" for up to 30 s after T, because the client does not compare `expiresAt` with the clock. The server computes the state at read time, so nothing becomes usable through this.
- **Focus:** Revoking from the banner removes the strip that holds the confirm dialog's trigger, so focus falls to `body`.
- **Fix:** Add a polite live region for new items, hide strips once their `expiresAt` has passed, and move focus to the main region after a revoke.

### F-8 (P3, CONFIRMED): the Web App sends no `Idempotency-Key` on activation

- **Status:** The report acknowledges this.
- **Why it matters:** A lost 201 followed by a retry by the person gives `BREAK_GLASS_ALREADY_ACTIVE` (per person and target) rather than a second grant, so the impact is low. It does break the replay contract the CLI already follows.
- **Fix:** Add the header option in `lib/api/client.ts`, with one key per dialog submission that is reused across the re-authentication repeat.

### F-9 (P3, CONFIRMED by code): channel names are shown as plain text and `--admin`/`--all` give the wrong scope hint

- **Channel names:** `inbox-page.tsx` `ChannelRow` renders `channel.name` as plain text, not `UntrustedName`. It is grammar-restricted and React escapes it, so the only gap is consistency with "untrusted text is marked".
- **Scope hint:** The CLI `revoke` declares `scopes: ['breakglass.activate']`. `--admin` and `--all` need `policy.manage`, so a refusal without a `requiredScope` detail produces a sign-in hint for the wrong scope.
- **Fix:** Use `UntrustedName` for channel names, and declare both scopes on `revoke` or choose the scope by flag.

## Probed and found sound

- **State carried across dialogs:** the dialog content unmounts on close (no `forceMount`), so its state resets.
- **Double submit:** an in-flight ref plus the loading button prevent it.
- **Re-authentication:** the repeat sends the same body. The reason is never prefilled.
- **Rule preselection:** only a denied plan's failed rules are preselected (fixed in `1a02c09`).
- **Re-plan grant:** "Re-plan under this grant" uses `grants[0]`, and the backend creates grants in request order with the primary target first, so the grant matches the plan's target.
- **CLI step-up idempotency:** `beginIdempotent` runs after `withStepUp` in the same transaction, so the `REAUTH_REQUIRED` attempt is rolled back and the repeat with the same key is new. The step-up binds `activationDigest` over the resolved target ids, rules, limits, incident, plan, the degraded flag and the hash of the reason. The step-up page shows all of these except the reason.
- **Failed reads:** banner, panel, lists and the inbox say a failed read failed, and never show it as "none" (C-28). Absent routes and reads that are not permitted (404/403) show nothing.
- **Search parameters:** the deep-link parameters are validated against exact grammars (`search.ts`). Grant ids are checked before routing.
- **CLI exit codes:** every contract `BREAK_GLASS_*` refusal maps to exit 4. `--no-input` with a step-up exits 3. `--json` goes through the shared renderer.
- **Degraded-mode wording:** truthful. It says only the in-product notification exists and shows the server's caps. Its "another owner or admin must review it" is narrower than D-17, which applies independent review to every v2 grant, but it is not wrong.
- **Mobile layout:** at 390 px the dialog scrolls inside its section and the banner wraps (lab screenshot 13).
