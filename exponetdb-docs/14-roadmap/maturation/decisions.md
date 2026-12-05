# Decisions of the maturation initiative

The owner's mandate of 2026-12-05 delegates product and engineering decisions
to the orchestrating session. Each decision below is **provisional**: it is
taken so the work can proceed, is recorded with its reason, is implemented so
that it can be reversed by a policy parameter or a follow-up change where
possible, and stays open for the owner to confirm or overturn. Where a
decision touches an open decision of
[`open-decisions.md`](../../00-product/open-decisions.md), that entry is
updated with a pointer here; it is not marked resolved.

| Id | Decision | Reason | Reversible by | Owner check |
|---|---|---|---|---|
| D-1 | Break-glass "never silent" means: the grant, its audit event and an in-product notification for every owner are written in one transaction; every owner and admin sees a persistent banner until acknowledged; external delivery (webhook, later email) goes through a durable outbox with retries and escalation. A configured mail server is no longer the criterion. | Today activation is impossible on a real installation (no channel exists, OD-21 open), so the strategic emergency mechanism does not exist in practice; delivery was a single attempt, so the old rule proved configuration, not notification. | code | yes |
| D-2 | Without any enabled external channel, activation is allowed in an **acknowledged degraded mode**: the person acknowledges that only in-product notification exists, the grant is capped at 30 minutes and 3 uses whatever its tier, and its review must be done by another owner or admin when one exists. An owner can require an external channel with the policy parameter of rule `breakglass.notification-minimum`. (Proposed OD-74 of the break-glass report.) | Break-glass must work when the surrounding systems are degraded; refusing it because a webhook is not configured recreates the circular dependency. The in-product notification, the audit chain, the banner, the caps and the independent review keep it loud and short. | policy parameter (owner-only, `access.policy-safety`) | **yes** |
| D-3 | No co-sign or veto window before activation in this initiative (proposed OD-75 stays open). | Break-glass is the path for when others are unreachable; a veto window is a reasonable later option for `critical` grants with several owners. | — | yes |
| D-4 | Break-glass never satisfies or overrides an approval requirement, never the critical cooling period, and never a rule outside the code's overridable set; the documents are corrected to the code (proposed OD-76). | The code's set is the safer one; approvals are the human control break-glass must not erase. | — | yes |
| D-5 | Numeric defaults of the break-glass report §8.6 and §8.7 (risk tiers, caps, one active grant per person and target, 4 activations per day, review due at grant end and overdue after 7 days) are adopted as rule parameters (proposed OD-77). | Concrete, conservative values; parameters, not constants. | policy parameters | yes |
| D-6 | Agents never activate or use a break-glass grant; they see that break-glass is required, which rules it could override, and a link for their human. | A grant binds rules and a target, not content; an injected agent could spend it on any change. The human "re-plan under my grant" path gives the same result safely. | — | no (keeps C-25 and ai-agent-safety) |
