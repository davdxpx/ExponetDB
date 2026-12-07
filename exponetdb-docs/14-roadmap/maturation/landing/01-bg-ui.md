## Outcome

The Web App and the CLI now tell an approver when a break-glass grant has ended or can no longer be used, and stop offering an approval the server would refuse. People appear as their audit label instead of a raw id, and the CLI's sign-in hints keep a responder's scopes. This is the Web and CLI side of #99 (round-2 walkthrough UXT-4, review REV-BGUI rounds 3 to 5).

## Changes

- Grant end on plans and in the approvals queue (UXT-4 N3): a plan made under a grant has a "Break-glass grant" row in "Before it can run", read from `PlanBreakGlass`. It shows the grant's end and the time left; once the server says `approvable: false`, or the end passes, Approve, Reject and the batch checkbox go away, and the row and the approvals check give the remediation of `BREAK_GLASS_GRANT_ENDED` with a link to the grant. A grant whose holder lost the owner role while its time box runs has its own sentence ("can no longer be used"). The queue re-renders at the earliest grant end and drops ended items from a batch selection.
- Server remediation (N4): the operation page shows `failure.remediation` and the next action for every `BREAK_GLASS_*` code.
- Labels (N6): the banner, inbox, grant cards, detail, review, revocation and timeline name people by the audit label (`human #n`), "You" for the viewer, the id as hover text. CLI `break-glass list` has a BY column; `show` prints labels.
- CLI hints (N8, REV-BGUI R3-3, R4-2): `activate` says that applying needs the apply scope and builds the sign-in hint from the granted scopes plus `migrations.apply:prod` or `:nonprod`, chosen by the activated targets' tiers (read from the person's own active grants; `:prod` for any other tier, both when the tiers cannot be read). An API-key profile is pointed to `exponetdb auth scopes`.
- Wording (N10, N12): "In-product only (degraded mode was accepted)"; the activator's own notice is not stacked under their own grant's strip; `show` prints "Revoked: no" and "Reviewed by: not yet".

## Database / Control Store bundles

None.

## Contracts

None changed here; the Web App and the CLI use #99's additive `PlanBreakGlass`, `label` fields and refusal codes.

## Gates

- typecheck (29/29), check, boundaries, verify:generated, golden:history origin/main: green
- Web 196 files / 2781 tests, CLI 256, build budgets green (entry 228.1 of 260 kB, catalog-app 35.0 of 40 kB, catalog-break-glass 4.2 of 5 kB)
- test:e2e 10 files / 52 tests; lab rebuild and break-glass walk: exit 0, the operation succeeded and verified
- Verified again by the orchestrating session on this head (`73d4011e`): gates, web 2781, cli 256, contracts 236.

## Docs

`14-roadmap/maturation/reports/BG-UI.md` §11 to §11.3 with screenshots in `reports/BG-UI/`.

## Rollback

Revert the merge commit; Web App and CLI only.

## Evidence

Tests for each finding: the grant row and approvals check for ended and unusable grants, the queue at a grant's end ("2 selected" becomes "1 selected"), the operation page remediation, labels and their fallback, the CLI hints for prod, nonprod and unreadable tiers. Axe on the plan page under a grant. Independent review REV-BGUI rounds 3 to 5: merge.

## Open

- REV-BGUI R5-1 (P3, wording): when the tiers cannot be read, the hint says the apply "needs migrations.apply:prod and migrations.apply:nonprod"; it needs the one of each target's tier. The behavior (asking for both, fail closed) is right.
- The grant's end is judged on the browser clock without skew correction (REV-BGUI R3-4), as the plan expiry already is; the server decides every approval again.
- The grant detail's acknowledgements carry no label yet, so they still show the identity id.
