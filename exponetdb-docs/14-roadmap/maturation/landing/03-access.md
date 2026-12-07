## Outcome

People can now see their own access and when it ends, and a page they lost access to says so instead of "Page not found". Access plans say what a role allows, until when, for what purpose, and whether production is affected (round-2 walkthroughs UXT-3 and UXT-4, review REV-ACC rounds 5 and 6).

## Changes

- Plans for role bindings (UXT-3 N-1, N-2, N-3): the summary says what the role allows there, "until {end}" or "with no end", purpose and reason; a removal names the role, scope and end. The binding form lists a role's permissions before planning. A service account's list leaves out human-only permissions.
- Own access (UXT-3 N-4, UXT-4 N2): `GET /me` carries the person's live bindings with scope names and ends, and `recentlyEnded` (last 7 days, database clock, at most 50). The account page shows "Your access" and "Recently ended"; the CLI's `access bindings` has scope names and an `ENDS` column.
- Lost access: a target page the person may no longer read says "Your access ended" when an ended target binding covered it, and "Your access here may have ended" under a broader ended scope; every other path keeps the single "Page not found", so nothing is told to someone who never held access.
- One minimum end, 30 minutes, in contract, server, form and docs (UXT-4 N1).
- Production framing (UXT-3 N-13, UXT-4 N14): `coversProduction` is read from the registry for target and environment scopes; an environment without a live target reads `unknown` (treated as production), so it cannot be re-tiered after a plan said "no". Broader scopes stay production (fail closed).
- Access review: the granter's display name beside the audit label (UXT-3 N-7).
- `GET /role-bindings` pages for real: state filter in SQL, keyset cursor `rb1_…` (before, it cut at `limit` and never returned a cursor); the CLI follows it.
- Incident access that reads rows also plans and applies migrations; this is now disclosed, and a rows-only role is owner question OD-96.

## Database / Control Store bundles

None new; `role-binding-expiry` is already on main.

## Contracts

Additive: `GET /me` bindings and `recentlyEnded`, `scopeName` on binding views, the plan summary facts, `grantedBy.displayName`, `nextCursor` on role bindings; the minimum binding duration documented as 30 minutes.

## Gates

- check, typecheck (29/29), boundaries (incl. the row-hold check), verify:generated, golden:check, golden:history origin/main (no MCP pin change), secrets: green
- Integration: auth 165, control-store 119, whole apps/server 551; unit: contracts 236, server 239, cli 255, application 107, auth 137; web 2778
- Verified again by the orchestrating session on this head (`c9494a05`): gates, auth 165, control-store 119, apps/server 551.

## Docs

`14-roadmap/maturation/reports/ACC.md` §8 to §10.1; OD-96.

## Rollback

Revert the merge commit; no bundle.

## Evidence

Integration tests for the plan facts of a plain, an incident and a removal plan, the production flag of production, staging and empty environments, `recentlyEnded` and its window, paging over more than 520 bindings, service-account permission lists. Web tests for the account page, the lost-access page (target, environment, project, product, global; a never-existing path still "not found") and the form, with axe. Independent review REV-ACC rounds 5 and 6: merge.

## Open

- OD-96: a built-in incident role that reads rows and nothing more (owner).
- UXT-3 N-12 / UXT-4 N14: putting a target-scoped binding's target into the plan subject changes who may read the plan and which rules apply; left for the approvals and access owners.
