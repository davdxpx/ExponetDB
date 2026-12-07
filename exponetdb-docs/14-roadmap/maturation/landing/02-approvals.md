## Outcome

An approver now knows what they are deciding and an agent knows why its change stopped. A rejection can carry a reason. Queue cards tell two waiting changes apart. A requester's own cancel no longer reads as a rejection. An expired plan reads expired. The approve dialog shows the change in words (round-2 walkthroughs UXT-5 and UXT-4, review REV-APR rounds 3 to 5).

## Changes

- Rejection reason (UXT-5 N2): `POST /approvals/{id}/reject` takes an optional `reason` (1 to 1000 characters, not blank; the same character set MCP escapes is refused in the contract and in the bundle's check). It is stored once with the decision, recorded in the audit event, and returned on `Approval`, the operation and the plan read, always as untrusted text. The agent's resolution points at it. The Web App's reject dialog has a "Reason (optional)" field that says who reads it and that it is permanent.
- Queue cards (N3, UXT-4 F10, F11): each item carries a summary in words, the target path, the requester (pseudonym or display name, the client's own name marked unverified) and the deadline on the database clock. A plan under break-glass shows the grant's end, or that it ended. The approve dialog shows "What it changes" above the hash.
- Cancel and expiry (N6, N11, UXT-4 N5): `OPERATION_CANCELLED` carries `approval_rejected` or `canceled_by_requester` with its own remediation, using AGT's rule: only a cancel by the plan's own actor counts. Reads show `expired` past `expires_at` on the database clock. A canceled operation's plan page waits for nothing and reads "Never ran".
- Who decided (N10): "Approved by" / "Rejected by" on the plan page, by the audit pseudonym (`human #n`), the display name only for a person holding `access.read` in a Web App session, never an email (OD-8 (a)). MCP tools carry the approval round without `decisions` (outcome, deadline, untrusted reason), so the served tool list stays under its 220,000-character bound.
- Authorization windows end as a `DeadlineTime` ("in …").
- MCP: `operation_get`, `operation_list`, `operation_cancel`, `plan_apply` 7, `migration_verify` 8, `plan_get` 6 (appended pins, one above main).

## Database / Control Store bundles

New additive bundle `01M969TV2ZSQF76DTK1NA6PF2X_approval-rejection-reasons` (a nullable column with a check), chained after `breakglass-row-holds`. Verified on a fresh Control Store and on one at main's bundle set (applies exactly this bundle; a re-run is a no-op); frozen bundles byte-identical.

## Contracts

Additive: `reason` on the reject request, `Approval` and the operation's approval; queue item `summary`, `targetPath`, `requester`, `expiresAt`; `approval` on the plan read; `failure.reason` tokens. MCP tool versions appended (golden history append-only).

## Gates

- check, typecheck, boundaries, verify:generated, golden:check, golden:history origin/main (138 unchanged, 6 newly pinned), secrets: green
- Integration: auth 161, control-store 119, operations 63, whole apps/server 556; unit: contracts 236, application 112, auth 137, server 239, cli 255, ui-data 778, web 2775; e2e 52
- Verified again by the orchestrating session on this head (`38682e66`): gates, auth 161, control-store 119, operations 63, apps/server 556.

## Docs

`14-roadmap/maturation/reports/APR.md` §9 to §9.5; `06-rest-api/resources.md`; OD-97 (the requester's name on the approval queue).

## Rollback

Revert the merge commit; the bundle is additive (its column stays unused).

## Evidence

`http-approval-ux` integration tests for N2 (REST, MCP, audit, character refusals), N3, N6, N10 (who sees a name: an owner with `access.read` yes, a viewer and an MCP client only the pseudonym, no email anywhere) and N11; Web tests for the reject reason, the cards, the canceled operation's plan page. Independent review REV-APR rounds 3 to 5: merge.

## Open

- OD-97: whether approvers without `access.read` keep seeing the requester's display name on the queue (owner).
- OD-94 (UXT-4 F9): a "plan again" action (owner).
