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

## Round 2 (2026-12-06): BG-UI head `91e7feb`

Scope: the BG-UI commits `e895581` (the F-1 to F-9 fixes) and `ea7b9a0`
(adaptation to BG's bound Web proof, `capsByRiskTier` and idempotent
revocations). The merges `8cc0244` and `e1d3a52` were read only where they
touch break-glass. The review branch was brought up to `91e7feb` by merge
(`6b516e0`).

### Verdict (round 2)

**Merge. No P0, P1 or P2 finding is open.** F-1, F-2 and F-3 are resolved.
F-4, F-5, F-6, F-8 and F-9 are resolved. F-7 is partly resolved: one P3
remains (R2-1). The adaptation to the backend holds under probing (below).

### Evidence (round 2)

| Check | Result |
|---|---|
| `bun run typecheck` (root), `check`, `boundaries`, `golden:check`, `golden:history origin/main`, `secrets`, `verify:generated` | all pass |
| `bunx vitest run` in `apps/web` | 175 files, 2592 tests passed |
| `bunx vitest run` in `apps/cli` | 13 files, 249 tests passed |
| `bun run --cwd apps/web build` | pass; entry 302.7 kB of 308.0 kB, CSS 31.5 of 35.0 kB |
| `bun run test:e2e` | 10 files, 52 tests passed. The first two attempts failed with `ECONNREFUSED 127.0.0.1:55432` because the test containers had stopped; `cloud-session.sh` reports "ready" without restarting stopped containers. After `docker start`, everything passed. |
| Lab: `up.sh --rebuild` at `6b516e0` (= `91e7feb`), then `break-glass-e2e.ts` | exit 0 against the real server. The bound Web proof (passkey with `breakGlassActivation`) is accepted. Then re-plan, apply, admin approval, `succeeded` / `applied` / `passed`, revoke from the banner, independent review. |
| Probe component tests (temporary, not committed) | below |

### What was asked, and what was found

- **Can the POST differ from the proven body?** No.
  - `submit` builds `targetIds` and `request` once per submission. The proof binding is `{ targets: targetIds, request }`, and the POST body is `{ targets: targetIds, ...request }`, made from the same objects. Form edits made while the re-authentication dialog is open never reach either.
  - Every field is sent explicitly (`durationMinutes`, `maxUses`), so the server's defaults never enter the digest on one side only.
  - Target order does not matter: `activationDigest` sorts and de-duplicates.
  - The author's test checks that the proof body equals the POSTed body.
- **Repeat after a failed POST.**
  - Probe: the first POST gets `REAUTH_REQUIRED`, then a proof, then a repeat with the same Idempotency-Key. The server answers `BREAK_GLASS_LIMIT_REACHED`.
  - The person lowers the duration and submits again. That submission gets a new key, and the server asks for a new proof because no unused proof matches.
  - The proof made with the new binding is accepted.
  - So an edit always needs a new proof, and a resubmission never carries the old key.
  - Server-side, `beginIdempotent` runs before `claimWebProof` in the same transaction. A `REAUTH_REQUIRED` rolls back the key row, so the repeat with that key is new.
- **Reuse of a proof.**
  - The UI never sends a proof twice: one `confirmIdentity` per `withReauth`, and none after success.
  - The server marks a proof `used_at` when an activation succeeds (`breakglass.ts:396`).
  - Note for REV-BG, not a BG-UI defect: a refusal after the claim rolls back, so the proof stays unused for the same content for up to 300 s. Submitting identical content again in that window needs no new proof. This is bound to the same content and window, and acceptable as designed.
- **Caps.**
  - `capsFor` uses the highest risk tier of the chosen rules from `capsByRiskTier`. In degraded mode it takes the minimum of that tier's caps and the degraded caps.
  - Without `capsByRiskTier` (an older server), without a chosen rule, or without degraded caps, it falls back to `capsOf` (the strictest offered rule), and the duration hint says so.
  - A duration chosen under higher caps falls back to the default when the caps drop.
  - A uses value above the new cap is caught by the input check, not silently clamped.
  - Probe: degraded mode on an older server shows 30 min / 3 uses with durations [15, 30] and uses max 3. With per-tier degraded caps of 20 / 2 it shows durations [15, 20] and uses max 2.
  - On a real server `caps.degraded*` and `capsByRiskTier.degraded` come from the same parameter (`tierCaps('degraded')` and `scope('degraded')`), so the text before and after choosing a rule agrees.
- **Revoke-all with the key.**
  - The Web App takes a fresh `crypto.randomUUID()` for each confirmation, and the CLI a fresh `randomUUID()` per run.
  - A person's retry after a lost answer is therefore a new request. It revokes everything active at that moment, including grants created since, and is never a replay of the first answer.
  - The only resend with the same key is the client's automatic retry after a rotated CSRF cookie (`#attempt`, `mayRetry`). That retry follows an answer the server refused before doing any work, so nothing is masked.
  - The UI therefore does not hide the server-side replay issue BG is fixing. Once that fix lands, it matters only for API clients that reuse keys, and both of our clients mint a new key for each attempt.
  - Revoke and revoke-own also send a key per confirmation.

### Resolution of round-1 findings

| Finding | Resolution | Status |
|---|---|---|
| F-1 root typecheck | walk script fixed; root typecheck green | resolved |
| F-2 typed path covers one production target | one typed field per production target, keyed by target id; every one must match (`problems.typed` uses `some`) | resolved |
| F-3 deep link dead-ends on `PLAN_NOT_FOUND` | the dialog falls back to the link's target, says the plan is not theirs, and sends no `basedOnPlanId` and no re-plan | resolved |
| F-4 ids in the result | paths from the form; ids only when a path is unknown | resolved |
| F-5 hard-coded degraded caps in the CLI | text points to `break-glass availability` | resolved |
| F-6 strictest-tier caps | `capsByRiskTier` per chosen tier; a labeled fallback | resolved |
| F-7 banner announce, expiry lag, focus | `role="status"` + `aria-live="polite"`, and a timer that drops the strip at `expiresAt`, are resolved. Focus after revoke is **not** resolved: see R2-1 | partly |
| F-8 Idempotency-Key on activation | one key per submission, kept across the proof repeat; tested | resolved |
| F-9 channel name, CLI scope hint | `UntrustedName`; `needsManage` adds `requiredScope: policy.manage` to scope refusals of `--admin`/`--all` | resolved |

### R2-1 (P3, CONFIRMED in jsdom): focus still falls to `body` after revoking from the banner

- **Where:** `banner.tsx` `OwnGrants` passes `onDone={focusPage}` to `RevokeGrantButton`.
- **Scenario:** `focusPage` runs inside `onConfirm`, before the confirm dialog closes. Radix then returns focus to the dialog's trigger (the strip's Revoke button). The invalidation makes the strip disappear, so that trigger unmounts and focus falls to `body`.
- **Evidence:** A probe test using the activator's banner revoked the grant, waited until the strip was gone, and found `document.activeElement` to be `BODY`. No committed test asserts the focus.
- **Fix:** Move focus after the dialog has closed. Options: `onCloseAutoFocus` with `preventDefault()` and a focus on `#content`, or schedule `focusPage` after the strip unmounts. Add a test on `document.activeElement`.

## Round 3 (2026-12-06): BG-UI head `0d754822`

Scope: the BG-UI commits after round 2:

- `6d9d353a`: Web App; the grant's end and whether a plan made under it can still be approved, labels for people, the break-glass remediation
- `fe3c493e`: CLI; people by their audit label in `list` and `show`
- `fe51eefe`: axe test of the plan page under a grant
- `4e2f07ba`: the lab walk checks the grant's end in the approvals queue and on the plan
- `0d754822`: the report
- the merges of BG

The server side (PR #99) is REV-BG's. This round checks that the Web App and the CLI use its contract:

- `PlanBreakGlass { grantId, state, expiresAt, approvable }`
- `BREAK_GLASS_GRANT_ENDED`
- `APPROVAL_BATCH_REFUSED` with reason `break_glass_grant_ended`
- the `label` fields
- the `PLAN_DENIED` remediation

The review branch was merged up to `0d754822` as `b9114dc4`. That merge, and every commit from here on, is authored as 𝕏0L0™. The round-2 merge `6b516e0` carries the author "Claude"; I cannot rewrite it because it is already pushed.

### Verdict (round 3)

**Merge. No P0, P1 or P2 finding is open.** Four new P3 findings (R3-1 to R3-4). R2-1 is resolved.

Before the pull request is opened, the branch must take a merge of `main` (see R3-N1).

### Evidence (round 3)

| Check | Result |
|---|---|
| `bun run typecheck` (root), `check`, `boundaries`, `golden:check`, `secrets`, `verify:generated` | all pass |
| `bun run golden:history origin/main` | **red** against today's `origin/main` (`7696ca60`): MCP tool versions "of the base removed" / "another digest", because `main` is 21 commits ahead of this branch's merge base. Against the merge base `53eceba3` it is intact: 453 vectors unchanged, 21 frozen bundles byte-identical, 91 MCP tool versions unchanged, 5 newly pinned. See R3-N1. |
| `bunx vitest run` in `apps/web` | 195 files, 2773 tests passed |
| `bunx vitest run` in `apps/cli` | 14 files, 253 tests passed |
| `bun run --cwd apps/web build` | pass; entry 228.0 kB of 260.0 kB |
| `bun run test:e2e` | 10 files, 52 tests passed |
| Lab: `up.sh --rebuild` at `b9114dc4` (= `0d754822`), then `break-glass-e2e.ts` | exit 0, through `succeeded` / `applied` / `passed`, revoke and review. The walk's new screenshots of the grant's end in the queue and on the plan row were produced. |
| Probe component tests (temporary, not committed) | below |

### Contract use: holds

- **`PlanBreakGlass`.**
  - The plan page and the plan checklist read `item.breakGlass ?? plan.breakGlass`. The approvals queue reads `item.breakGlass`.
  - `grantApprovable` respects the server's `approvable`. It turns false at `expiresAt` on the browser clock and never turns true on its own.
  - On the plan page, Approve (`offered`) and the checklist row follow it.
  - After the plan's operation has progressed, the row passes ("made under grant …"), so a plan applied before the end does not read as blocked.
- **`BREAK_GLASS_GRANT_ENDED`.**
  - The error code has catalog text (`errorCode.BREAK_GLASS_GRANT_ENDED`), and `details.grantId` becomes a link to the grant page through `LINK_FIELDS` (grammar-checked by `grantPath`).
  - The operation page shows the server's remediation and `nextAction` for `BREAK_GLASS_*` codes.
  - The CLI exit code is 4.
- **`APPROVAL_BATCH_REFUSED` with `break_glass_grant_ended`.** It is rendered by the generic refusal facts. A machine word becomes words ("break glass grant ended"); no raw key is shown, though there is no dedicated sentence (`refusal.reason.*` has no entry).
- **Labels.**
  - `personText` / `Person` (Web) and `personOf` (CLI) show the server's `label` only when it matches `^(human|service) #[0-9]{1,12}$`; otherwise they show the raw identity id.
  - On the Web App the id stays in `title` and `data-identity`, and the viewer's own identity reads "You".
  - A hostile label therefore never renders as text it chose.
  - `show` prints the label and the id. The timeline prints "system" for a null actor.
- **The banner no longer stacks the activator's own activation notice under their own grant strip.** The "more" count subtracts the hidden notice. The notice stays in the inbox.
- **R2-1 resolved.** My round-2 probe, run again, now ends with focus on `MAIN#content` after a revoke from the banner.

### R3-1 (P3, CONFIRMED): the approvals queue still offers batch selection after the grant has ended on the clock

- **Where:** `approvals-page.tsx` `QueueItem`. The checkbox is hidden only when `item.breakGlass?.approvable === false` at the read. `ApprovalGrantLine` uses `useGrantApprovable` and flips to "Break-glass grant ended; an approval is refused" at `expiresAt`, but the checkbox does not follow it.
- **Scenario:**
  1. An approver opens `/approvals` while the grant is active.
  2. The grant's end passes before the next queue refetch.
  3. The card now says "an approval is refused", yet still offers "Select for batch approval". A selection made before the end also stays selected.
  4. The batch goes through the warning confirmation and the proof, then the server refuses the whole batch with `APPROVAL_BATCH_REFUSED` / `break_glass_grant_ended`. The other selected operations are not approved either.
- **Evidence:** A probe gave the queue item a grant ending 1.5 s later. Before the end the line was `open` and the checkbox was present. After the end the line was `ended` and the checkbox was still present.
- **Fix:**
  - In `QueueItem`, use `useGrantApprovable(item.breakGlass)` for the checkbox.
  - Drop an ended item from `selected`: `stillListed` should also filter on approvability.
  - Optionally add a sentence for `refusal.reason.break_glass_grant_ended`.

### R3-2 (P3, CONFIRMED): "ended {future time}" when the server says not approvable because the holder is no longer an owner

- **Where:**
  - `plan-grant.tsx` `breakGlassGrantCheck`, the not-approvable branch: it picks `breakGlass.plan.revoked` for `state === 'revoked'` and otherwise `breakGlass.plan.ended` with `until`.
  - `ApprovalGrantLine`: "Break-glass grant ended".
- **Scenario:**
  1. The server sets `approvable` to false while `state` stays `active` and `expiresAt` is in the future when the holder is no longer an active owner (`HOLDER_ACTIVE` in `planGrantStatus`, `packages/registry/src/breakglass.ts:665`). For example, the activator's owner binding was removed during the incident.
  2. The plan page then says "The break-glass grant … ended 2099-10-13 09:00 UTC", a time in the future.
- **Evidence:** A probe of the plan page with `{ state: 'active', expiresAt: 2099-…, approvable: false }` rendered exactly that sentence.
- **Fix:** When `approvable` is false while `state` is `active` and the end is in the future, use a third sentence, for example "The person who activated it is no longer an active owner, so an approval is refused". The same applies to the queue line.
- **Note for REV-BG:** the contract description of `approvable` (`packages/contracts/src/rest/migrations.ts`) names only "revoked or expired" and omits the holder condition the registry applies.

### R3-3 (P3, CONFIRMED by code): the CLI's new apply-scope hint drops every other scope

- **Where:** `apps/cli/src/commands/breakglass.ts`, the `activate` result line: "sign in again with: exponetdb login --scope migrations.apply:prod".
- **Scenario:**
  1. `login` asks for exactly the union of `--preset` and `--scope` (`requestedScopes`, `apps/cli/src/commands/auth.ts:89`), not the remembered scopes plus the new one.
  2. A responder who follows the hint mid-incident signs in with `migrations.apply:prod` alone.
  3. They lose `targets.read`, `migrations.plan` and `breakglass.activate`. The last one is the scope that `break-glass revoke` of their own grant uses.
  4. Their next `migration plan --break-glass …` is refused for scope, and they cannot revoke from the CLI until they sign in again.
- **Fix:** Build the hint with the existing `scopeHint(granted, ['migrations.apply:prod'])`, which keeps the granted scopes, or name `--preset admin --scope "breakglass.activate migrations.apply:prod"` as the activate description already does. Only show it when the stored token lacks the scope.

### R3-4 (P3, PLAUSIBLE): the grant's end is judged on the browser clock without skew correction

- **Where:** `grantApprovable` / `useGrantApprovable` (`Date.now()`), and `usePlanClock(undefined, …)`.
- **Scenario:** The server decides `approvable` on the database clock (`clock_timestamp()`). A browser clock that runs ahead hides Approve and says "ended" early, while the server would still accept an approval. A clock that runs behind keeps Approve until the server refuses with `BREAK_GLASS_GRANT_ENDED`; that case is acceptable.
- **Context:** Grants last 15 to 120 minutes, so a skew of a few minutes is a real share of the window. The plan expiry uses the same uncorrected pattern, so this is consistent with existing code, not a regression.
- **Fix (optional):** Derive an offset from a server time the reads already carry (`observedAt`, or the response `Date` header), or reload the plan read at the end instead of hiding Approve on the local clock alone.

### R3-N1 (note, not a BG-UI defect): the branch is behind `main`

`golden:history origin/main` fails because `main` has moved 21 commits past the merge base and pinned new MCP tool versions. Once `main` is merged into the branch, this check is expected to pass (it is intact against the merge base). The orchestrator should merge `main` before opening the pull request and run the check again.

## Round 4 (2026-12-07): BG-UI head `4093ade7`

Scope: the BG-UI commits after round 3, all authored as 𝕏0L0™:

- `6fb6791d`: Web App; R3-1 and R3-2
- `2226a023`: CLI; R3-3
- `4093ade7`: the report

The review branch was merged up to `4093ade7` as `cb9e93a0`, also authored as 𝕏0L0™.

### Verdict (round 4)

**Merge. No P0, P1 or P2 finding is open.**

- R3-1 and R3-3 are resolved.
- R3-2 is partly resolved: R4-1 (P3) remains.
- R3-4 stays as the author decided: it follows the plan-expiry pattern, and the server decides every approval again. I accept that as a known P3.
- One new note, R4-2 (P3).
- The branch is now 27 commits behind `main`, so R3-N1 still holds: merge `main` before the pull request.

### Evidence (round 4)

| Check | Result |
|---|---|
| `bun run typecheck` (root), `check`, `boundaries`, `golden:check`, `secrets`, `verify:generated` | all pass |
| `bun run golden:history origin/main` | red only because the branch is 27 commits behind `main`. Intact against the merge base `53eceba3`: 453 vectors, 21 frozen bundles, 91 MCP tool versions unchanged. |
| `bunx vitest run` in `apps/web` | 195 files, 2775 tests passed |
| `bunx vitest run` in `apps/cli` | 14 files, 254 tests passed |
| `bun run --cwd apps/web build` | pass; entry 228.0 kB of 260.0 kB |
| `bun run test:e2e` | 10 files, 52 tests passed |
| Lab: `up.sh --rebuild` at `cb9e93a0`, then `break-glass-e2e.ts` | exit 0: `succeeded` / `applied` / `passed`, revoke, review |
| Probe component test (temporary, not committed) | R4-1 below |

### Resolution of round-3 findings

| Finding | Resolution | Status |
|---|---|---|
| R3-1 batch box outlives the grant's end | `ApprovalsPage` keeps one clock (`useRenderAt` over every queued grant's end). `grantApprovable` gates the box per card, and `stillListed` drops an ended item, so the toolbar and `approvalImpact` only see items that can still be approved. The author's test selects two items, waits past one grant's end, and finds the box gone and "1 selected". | resolved |
| R3-2 "ended {future}" | The plan row and the queue line have a third wording, "can no longer be used, although its time box runs until …", used when the server says not approvable while the time box still runs. | partly: see R4-1 |
| R3-3 CLI hint drops scopes | `applyScopeLines` uses `scopeHint(granted, ['migrations.apply:prod'])`, so the login line asks for the granted scopes plus the apply scope. Nothing is shown when the scope is already granted. Without a stored OAuth grant (an API-key profile) it says "Check your scopes with: exponetdb auth scopes" and gives no login line that would replace the set. Tested. | resolved |
| R3-4 browser clock | Left as is, same as the plan expiry; noted in the report | accepted (P3) |

### R4-1 (P3, CONFIRMED): the plan page's approvals check still says "has ended" for a grant that can no longer be used

- **Where:** `plan-checks.tsx` `EligibilityText`. When `decision.grantEnded` is set it prints `breakGlass.plan.noApprove`: "The break-glass grant this plan was made under has ended, so no approval is offered."
- **Why it is wrong:** `grantEnded` is set whenever `grantOpen` is false (`plan-page.tsx`), and that includes the R3-2 case: the holder lost the owner role while the time box still runs.
- **Evidence:** A probe of the plan page with `{ state: 'active', expiresAt: 2099-…, approvable: false }`. The grant row now says "can no longer be used, although its time box runs until …". On the same page the approvals check still says "…has ended, so no approval is offered." The author's R3-2 test asserts "not /ended/" on the grant row only.
- **Fix:** Pick the sentence the way `endedKey` does (revoked, ended, or no longer usable), or use a neutral one ("…can no longer be used, so no approval is offered"). Extend the test to the whole checklist.

### R4-2 (P3, CONFIRMED by code): the apply-scope hint asks for the production scope on any activation

- **Where:** `applyScopeLines` / `applyScopeHint` in `apps/cli/src/commands/breakglass.ts`.
- **Scenario:** The hint checks only whether the stored grant lacks `migrations.apply:prod`. It does not check whether any activated target is production. A responder who activates on a staging target is told "Your sign-in lacks it; sign in again … --scope "… migrations.apply:prod"".
- **Why it matters:** That nudges them toward a production scope they do not need (least privilege, C-24 keeps `:prod` and `:nonprod` distinct). The apply on staging needs `migrations.apply:nonprod`.
- **Fix:** Choose the scope by the tiers of `a.grants` targets: `:prod` when any target is production, `:nonprod` otherwise, or both when they are mixed. Skip the line when the needed scope is held.

## Round 5 (2026-12-07): BG-UI head `73d4011e`

Scope: the last BG-UI changes before its pull request:

- `6fe564d5`: the plan's grant row flips at the grant's end, at the same moment as the Approve gate
- `e8b138c3`: R4-1 (`useGrantRefusal`, ended or unusable, in the approvals check) and R4-2 (`activate` reads `GET /me/break-glass-grants?state=active` to choose `:prod` / `:nonprod`)
- `318aa74c`: merge of `main` `a791bf6e`, which includes BG #99
- `73d4011e`: the report

The review branch was merged up to `73d4011e` as `a5d2fde4`, authored as 𝕏0L0™.

### Verdict (round 5)

**Merge. No P0, P1 or P2 finding is open.**

- R4-1 and R4-2 are resolved.
- One wording nit, R5-1 (P3).
- R3-4 stays accepted, as in round 4.
- `golden:history origin/main` is green against today's `main` (`9afc6cf0`), so R3-N1 is closed.

### Evidence (round 5)

| Check | Result |
|---|---|
| `bun run typecheck` (root), `check`, `boundaries`, `golden:check`, `secrets`, `verify:generated` | all pass |
| `bun run golden:history origin/main` | pass against `9afc6cf0`: 453 vectors unchanged, 21 frozen bundles byte-identical, 138 MCP tool versions unchanged, 0 newly pinned. BG's five pins are already on `main`, and nothing from BG-UI changes a pin. |
| `bunx vitest run` in `apps/web` | 196 files, 2781 tests passed |
| `bunx vitest run` in `apps/cli` | 14 files, 256 tests passed |
| `bun run --cwd apps/web build` | pass; entry 228.1 kB of 260.0 kB |
| `bun run test:e2e` | 10 files, 52 tests passed |
| Environment note | The container restarted mid-round. `cloud-session.sh` brought `dockerd` back but left the test containers `Exited (255)`; `docker start` was needed again (see round 2). |
| Probe CLI test (temporary, not committed) | `activate` with the grants read answering 500, and again 403, below |

### What was asked

- **The new read in `activate`.**
  - **What it calls and what it needs:** `listMyBreakGlassGrants` (`GET /me/break-glass-grants?state=active`), action `me.breakglass.list`, scope `breakglass.activate`. The person has just used that scope to activate, so the read needs nothing new.
  - **No other person's data:** it reads the caller's own grants only.
  - **No secret or reason printed:** it keeps only `target.tier` for the grant ids the activation returned. Nothing from the read is printed or put in `--json` data except the derived scope names.
  - **Failure path:** any error, refusal or missing grant makes the tiers "unknown", and `applyScopesFor(undefined)` returns both scopes, so it fails closed and `:prod` is included. A tier that is not exactly `nonprod` counts as production. Probe: with the read answering 500 or 403, the activation still ends with exit 0 and says "Applying the plan needs migrations.apply:prod and migrations.apply:nonprod. Check your scopes with: exponetdb auth scopes". No error leaks to stderr beyond the step-up line.
- **R4-1 resolved.** `decisionStateOf` carries `grantRefused: 'ended' | 'unusable'`. `EligibilityText` says "…can no longer be used, so no approval is offered" for `unusable`, which matches the grant row and the queue line. `useGrantRefusal` uses the same `stillRunning` rule as the row (revoked or expired: ended).
- **R4-2 resolved.** A staging-only activation asks for `migrations.apply:nonprod` only; mixed tiers ask for both. The login line still keeps every granted scope (R3-3) and asks only for the missing ones. Tested.
- **The merge took BG's final contract.**
  - The `PlanBreakGlass.approvable` description now names the holder condition, which also settles the round-3 note for REV-BG.
  - `verify:generated` passes, so the SDK types the Web App uses are the generated ones.
  - The Web App still treats `approvable` as the server's word and adds only the local end-of-time-box check. There is no drift between the UI and the contract.
- **`6fe564d5`.** `useBreakGlassGrantCheck` takes the later of the per-second tick and a render at `expiresAt`, so the grant row and the Approve gate flip together.

### R5-1 (P3, nit, CONFIRMED): when the tiers are unknown, the sentence overstates what the apply needs

- **Where:** `applyScopeLines`, sentence ``Applying the plan needs ${needed.join(' and ')}.``
- **Scenario:** When the grants read fails, `needed` is both scopes, so the text says the apply needs `:prod` and `:nonprod`. It actually needs one of them, per target tier.
- **Why it is only a nit:** Failing closed and asking for both is the right behavior; only the sentence is wrong.
- **Fix:** For the unknown case, say "needs the apply scope of each target's tier (migrations.apply:prod or migrations.apply:nonprod)".
