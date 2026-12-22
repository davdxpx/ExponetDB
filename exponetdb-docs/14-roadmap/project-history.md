# Project history

| | |
|---|---|
| Status | Archive. Nothing here is an instruction for current work |
| Holds | the "Current phase" section of [`../../CLAUDE.md`](../../CLAUDE.md) as it stood on 2026-12-22, word for word; only the link targets are adapted to this directory |
| What applies today | [`../../CLAUDE.md`](../../CLAUDE.md) "What applies today", the [gate records](./gates/), [`implementation-waves.md`](./implementation-waves.md) and [`../00-product/open-decisions.md`](../00-product/open-decisions.md) |

The section grew with every wave until it was the larger part of a file that
every session reads first. It records how Waves 0 to 10 were ordered, built,
reviewed and accepted between 2026-10-05 and 2026-11-05. Some of its statements
were overtaken later (for example that CI has never run). Where this page and
a current document disagree, the current document wins. New history goes into
the gate records and the deployment records, not here.

## Current phase as recorded until 2026-12-22

**Wave 0 accepted. Wave 1 accepted. Wave 2 accepted. Wave 3A accepted. Wave 3B accepted. Wave 4 accepted. Wave 5 (node agent) accepted on 2026-10-12, with items 2 and 4 waived with an expiry. Wave 6 (migration engine and CLI) accepted on 2026-10-12 (merged in `davdxpx/ExponetDB#14`, `c7e8bc7`, deployed on `reos-01` on 2026-10-12: [record](../12-operations/deployments/2026-10-12-reos-01-wave6.md)). Wave 7 (MCP) authorized on 2026-10-12; its eleven phases are merged in `davdxpx/ExponetDB#16` (`4e99244`, 2026-10-13) and, with the follow-up `davdxpx/ExponetDB#17`, deployed on `reos-01` on 2026-10-13 at the owner's request before G7 ([record](../12-operations/deployments/2026-10-13-reos-01-wave7.md); [G7 record](./gates/7.md)); the owner decided the record's open points on 2026-10-13 (lab client as built, `toolVersion` raised mechanically by digest, four residuals fixed in a follow-up); G7 awaits the owner. Wave 8 (Web App and Supabase UI source adoption) authorized on 2026-10-13 by the owner's [Wave 8 order](./orders/wave-8-order.md); G7 acceptance is not its dependency; in progress ([G8 record](./gates/8.md)), delivered in two pull requests by the owner's decision of 2026-10-13 (part 1 is `davdxpx/ExponetDB#24`, merged; part 2 is `davdxpx/ExponetDB#27`, whose Phase A server work merged in `#26`; the OD-22 declared-tier field on clusters and a tier-aware `registry.manage` are implemented there; the Wave 8 completion with the Studio parity work, additive REST reads and OD-41 to OD-48 opened, is `davdxpx/ExponetDB#29` ([parity](../11-ui/studio-parity.md)), merged as `1484bb5` and deployed on `reos-01` on 2026-10-20 at the owner's request before G8 ([record](../12-operations/deployments/2026-10-20-reos-01-wave8.md)); the owner's UI review of 2026-10-21 (a Studio-like frame, the plan page rebuilt, server providers with logos, OD-49 opened) is `davdxpx/ExponetDB#31`, merged as `825b17f` and deployed on `reos-01` on 2026-10-21 ([record](../12-operations/deployments/2026-10-21-reos-01-studio-frame.md)); G8 awaits the owner).** The owner
accepted the Wave 0 gate on 2026-10-05 after a hardening review
([gate record](./gates/0.md)) and the Wave 1 gate
(contracts) on 2026-10-05 after the pre-G1 hardening pass
([gate record](./gates/1.md)). Since that acceptance
`c1`, `ls1`, the RFC 8785 (JCS) behavior of the contracts and the plan-hash
construction are **frozen**: their output never changes; a change is a new
version (`c2`, `ls2`, a new plan-hash prefix) through an ADR, and golden
vectors are append-only (`bun run golden:check`, `bun run golden:history`).
The owner accepted G2 (Control Plane skeleton,
[`implementation-waves.md`](./implementation-waves.md#wave-2-control-plane-skeleton))
on 2026-10-05 and confirmed ADR-0023 with it
([gate record](./gates/2.md)); `ac1`, `se1` and
`pv1` are frozen like the G1 contracts. The first rollout on `reos-01` is
running (2026-10-06; [deployment record](../12-operations/deployments/2026-10-06-reos-01.md)).
HTTPS, the roles and a full backup/restore are proven; external audit export,
automated off-host backups and an owner-held offline key copy remain open.
**G2 off-host deployment evidence is still outstanding.** On 2026-10-07
the owner explicitly chose temporary local storage and requested initial
access. Owner enrollment is authorized in this local bootstrap mode; this
does not close G2 off-host evidence or authorize any real managed target,
except the one real nonprod target set the owner authorized on 2026-10-21
(OD-7a): REOSA staging and its scratch database on `reos-db-01`, to be
registered, imported and migrated by the owner after Part A of Wave 9. No
production target is authorized for changes (OD-7b: no applies to REOSA
production before Wave 11). The owner's [Wave 10 order](./orders/wave-10-order.md)
(2026-11-03) allows REOSA production as a `registered` target with an
observer credential only: no identity marker, no `exponetdb` schema, no
write (W10-D3); Wave 10 is in progress ([G10 record](./gates/10.md)).
REOSA production moved to `reos-db-01` on 2026-11-04; the owner then amended OD-7b and
superseded W10-D3 for that one database: it is registered as a **managed** target, its baseline (covering 41 bundles, OD-72)
passed on 2026-11-05 ([record](../12-operations/deployments/2026-11-05-reos-01-cce2ee05-and-node-0.7.1.md)), and every step needs the owner's yes
([decisions P1 to P7](../00-product/open-decisions.md#owner-decisions-of-the-reosa-production-session-2026-11-04)).
The worker uses a persistent local audit volume. The first-owner identity
is pending until the owner completes enrollment. See the dated follow-up in
the deployment record. The owner authorized Wave 3A on 2026-10-05 and resolved OD-9
(option a) with it, and accepted G3A on 2026-10-06 on the baseline of
`davdxpx/ExponetDB#6` (merge `06613bc`)
([gate record](./gates/3a.md)). The owner
authorized Wave 3B (OAuth and delegated clients) on 2026-10-06 and resolved
OD-5 (option a) with it, and accepted G3B on 2026-10-06 on the baseline
`548c9a7` (the final hardening after `davdxpx/ExponetDB#7`: an MCP client
holds `/mcp` only, the device flow carries no explicit-consent scope, CIMD
reads at most 5 KiB of a JSON media type, PKCE compared in constant time;
[gate record](./gates/3b.md)). The Wave 2, Wave 3A,
Wave 3B, Wave 4, Wave 5 and Wave 6 Control Store bundles are **frozen** (pinned in
`packages/control-store/test/immutable-bundles.test.ts` and listed in
`packages/control-store/frozen-bundles.json`, which `bun run golden:history`
compares byte for byte with the base commit); any schema change is a new,
additive bundle. The owner authorized Wave 4 (target registry and PostgreSQL
adapter) with the G3B acceptance; it shipped in `davdxpx/ExponetDB#8`, a
fresh review found defects corrected in `davdxpx/ExponetDB#10`, and G4 was
accepted on 2026-10-07 under the owner's conditional delegation (the Wave 5
order) on the verified baseline `04b2e77`
([gate record](./gates/4.md) §10). `fp1` is
**frozen** since then (golden vectors `fp1-001` to `fp1-018` and `diff-001`
to `diff-007`; a change is `fp2` through an ADR). OD-22 (registration
authority by declared tier) was decided on 2026-10-12 for the new registry workflows; the declared-tier field on clusters was not implemented at the G6 acceptance (an open limit then); Wave 8 part 2 implements it (see Wave 8 above). The owner's Wave 5 order (node agent,
private mTLS gateway, host desired state) started from the G4 acceptance and
freeze commit; its implementation is in `davdxpx/ExponetDB#12` (merged as
`e3c922f`). An independent review then found two P1 and seven P2 defects
(F1 to F9: host secrets in node exports, no production approval for node
changes, and lease, credential, TLS, journal, enrollment-trust and caller
defects); the owner's correction order (2026-10-08) corrects them in
`davdxpx/ExponetDB#13` (merged as `2380451`) with regression tests and eight independent
review rounds ([G5 record](./gates/5.md) §10).
G5 was accepted by the owner on 2026-10-12 ([G5 record](./gates/5.md) §11): items 2 and 4 (a run on a real systemd host) are **waived** with the expiry "before a node agent is installed on, or enrolled for, any real host"; OD-26 (a Wave 6 decision) and OD-28 are resolved, OD-27 stays open; the bundles `nodes` and `node-gateway-admission` are frozen. The owner's Wave 6 order (2026-10-12; migration engine and the complete CLI) adopted OD-6, OD-14, OD-15 and OD-16 (option a), OD-22 for the new registry workflows and OD-26 (c); its work is in `davdxpx/ExponetDB#14` with the [G6 record](./gates/6.md), which the owner accepted on 2026-10-12 (§10) after running the owner test package on a local lab: the failure cases E16, E18 and E25 (no detection yet) and the node part of criterion 14 are waived with expiries; CI has never run (no GitHub Actions runner starts; not waived, the matrix is re-run when it can); the Wave 6 bundles (`migration-engine`, `break-glass`, `legacy-import`, `step-up`, `operation-authority`, `verification-retry`, `migration-baselines`) are frozen. Open after the acceptance: the declared-tier field on clusters (OD-22; implemented in Wave 8 part 2), OD-21 (notification channel, so break-glass activation is refused), OD-27, and G2 off-host deployment evidence (`bun run secrets`, red on `main` after G6, is fixed on the Wave 7 branch with the scanner unchanged). The owner's Wave 7 order (2026-10-12; the `/mcp` endpoint for both protocol eras, the tool catalog, approvals from MCP, the agent data-read path) is based on the acceptance branch `c701e2e`; its entry conditions are decided: OD-13 (a) (`humans_only` by default for production data reads by agents) and OD-29 (c) (F9: no node planning through MCP). The owner's Wave 8 order (2026-10-13) resolved OD-1 (English UI strings behind typed message keys) and OD-11 (neutral placeholder brand until the owner supplies one) with its defaults and adopted Supabase's UI source by copy under [ADR-0030](../01-architecture/adr/0030-supabase-ui-source-adoption.md), which amends C-2; OD-38 (license basis of the copied files) blocks release, not development; OD-39 (design-system hosting) is open. On 2026-10-13 the owner resolved OD-40 (CodeMirror 6 built like Supabase's SQL editor; the CSP stays strict), extended OD-22 (the declared-tier field and a tier-aware `registry.manage` are both built in Wave 8), decided the raw statement view (live lookup, no new store) and the role verifiers (write-only storage and a new operation kind), and asked for a light ExponetDB character so the Web App is not a one-to-one Supabase copy ([decisions](../00-product/open-decisions.md#owner-decisions-in-the-wave-8-session-2026-10-13)). OD-5 was revised by the owner on 2026-10-13: new CIMD and DCR clients are approved automatically by default (`EXPONETDB_OAUTH_CLIENT_REGISTRATION=open`), a person still consents. Wave 9 (backup, restore, performance, with the migration engine made fit for real imported schemas) authorized on 2026-10-21 by the owner's [Wave 9 order](./orders/wave-9-order.md): Part A (the migration engine for real, Supabase-origin schemas; Wave 6 corrections and the product capabilities pulled forward from Wave 10) comes first as its own pull request ([Part A record](./gates/9-part-a.md)); Part B (Wave 9 proper) waits for OD-8 and stops at the storage decision; OD-7 is split (OD-7a yes, OD-7b no), OD-51 and OD-52 are decided by the order's defaults. Part A is done. Part B was ordered by the owner on 2026-10-26 ([Part B order](./orders/wave-9-part-b-order.md), [G9 record](./gates/9.md)): OD-8's technical default is option (a) (the legal review stays open), OD-53 (a), OD-54 (a), OD-55 (c)+(d) and OD-56 (a) are decided, and the storage part of OD-4 stays open and blocks the full G9 acceptance; open gating items of every wave are indexed in [`PRE-WAVE-11-REVIEW.md`](./PRE-WAVE-11-REVIEW.md). Wave 10 (REOSA integration) authorized on 2026-11-03 by the owner's [Wave 10 order](./orders/wave-10-order.md): every default of its §3 confirmed, OD-65 (a) and OD-66 (a) decided, OD-4-storage still open; G7 to G9 are not its start condition but come before G10 ([G10 record](./gates/10.md)). Work only on the wave you
were asked to do, and stop at its gate. Open decisions that block a later wave are entry conditions of
that wave ([G1 gate record §7](./gates/1.md#7-open-after-g1),
[G2 gate record §8](./gates/2.md#8-open-after-g2)).
