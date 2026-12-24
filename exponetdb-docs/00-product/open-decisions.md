# Open decisions

| | |
|---|---|
| Status | OD-2, OD-3, OD-9 and OD-19 resolved on 2026-10-05; OD-5 resolved on 2026-10-06; OD-17, OD-18 and OD-20 resolved on 2026-10-07 (Wave 5 entry conditions); OD-23, OD-24 and OD-25 resolved on 2026-10-07 (Wave 5 design); OD-20 and OD-21 added on 2026-10-05; OD-22 added on 2026-10-07 (G4 acceptance); OD-23 to OD-25 added on 2026-10-07 (Wave 5 design); OD-26 added on 2026-10-07 and OD-27 on 2026-10-08 (Wave 5 Phases 5 and 6); OD-28 added on 2026-10-08 (Wave 5 correction F1); OD-6, OD-14, OD-15, OD-16, OD-22 and OD-26 resolved on 2026-10-12 by the owner's Wave 6 order (OD-22's declared-tier field on clusters was an open limit of the G6 acceptance until Wave 8 part 2 implemented it on 2026-10-13); OD-28 resolved on 2026-10-12 at the G5 acceptance (nothing to do on the owner's installation); OD-13 resolved and OD-29 (F9) added and resolved on 2026-10-12 by the owner's Wave 7 order, which also decided the points listed in ["Decisions of the Wave 7 order"](#decisions-of-the-wave-7-order-2026-10-12); OD-30 to OD-37 added on 2026-10-13 (Wave 7 follow-up, after an external test of the live endpoint; OD-30 and OD-31 are already built and wait for the owner's confirmation, the others are not implemented); OD-8: Wave 2 design settled on 2026-10-05, legal setting open; OD-1 and OD-11 resolved and OD-38 and OD-39 added on 2026-10-13 by the owner's Wave 8 order (which named them OD-30 and OD-31; renumbered because the Wave 7 follow-up took OD-30 to OD-37 the same day), which also decided the points listed in ["Decisions of the Wave 8 order"](#decisions-of-the-wave-8-order-2026-10-13); OD-40 added on 2026-10-13 from the Wave 8 CSP spike and resolved the same day by the owner, who also extended OD-22 and decided the points listed in ["Owner decisions in the Wave 8 session"](#owner-decisions-in-the-wave-8-session-2026-10-13); OD-41 to OD-48 added on 2026-10-20 by the Wave 8 completion's Studio parity audit ([`../11-ui/studio-parity.md`](../11-ui/studio-parity.md)); OD-49 added on 2026-10-21 with the owner's decision on the provider list (S11 in ["Owner decisions after the Wave 8 session"](#owner-decisions-after-the-wave-8-session)); OD-50 added on 2026-10-21 with the CLI's scope presets; on 2026-10-21 the owner's Wave 9 order ([`../14-roadmap/orders/wave-9-order.md`](../14-roadmap/orders/wave-9-order.md)) split OD-7 into OD-7a (staging: yes) and OD-7b (production: no applies before Wave 11), decided the engine part of OD-4 (pgBackRest; the storage stays open until the measured spike B0), and added OD-51 (a declared `BYPASSRLS` execution-role exception) and OD-52 (adopting a running pgBackRest setup), both decided by the order's defaults; OD-53 (fingerprint lineage across per-environment owner roles) added on 2026-10-21 by Part A (A5); OD-54 (how an external cluster gains the node agent) added on 2026-10-22 by Part A (A8); OD-55 (procedural code in a migration session can act as any role the migrator holds) added on 2026-10-22 by Part A's review round 3; OD-56 (an excused value outside the fingerprint that changes after the review) added on 2026-10-24 by the review of Part A follow-up 3; on 2026-10-26 the owner's Wave 9 Part B order decided OD-8 (technical default option (a); the legal review stays open as EXTERNAL LEGAL REVIEW), OD-53 (a), OD-54 (a), OD-55 (c) with (d) and OD-56 (a), and kept the storage part of OD-4 open (it blocks the full G9 acceptance; see ["Owner decisions of the Wave 9 Part B order"](#owner-decisions-of-the-wave-9-part-b-order-2026-10-26)); OD-57 (an advisor run's scope) added on 2026-10-27 by the Part B review F-4; OD-58 to OD-67 added on 2026-10-28 by the test campaign fixes; OD-68 to OD-70 added on 2026-11-02 by the verification campaign fixes and decided the same day under the owner's delegation to the fix session; OD-71 (the Wave 11 path from an observed target to a managed one) added on 2026-11-04 by the reviews of ADR-0039; OD-72 (a production baseline that covers bundles) added and resolved on 2026-11-04 with the owner's decisions of the REOSA production session (P1 amends OD-7b for REOSA production on `db-01`); OD-78 to OD-82 added on 2026-12-05 by the security workstream (SEC) of the maturation initiative (OD-74 to OD-77 are left to the proposals of its break-glass report); all other entries wait for the owner |
| Read before | [`../14-roadmap/implementation-waves.md`](../14-roadmap/implementation-waves.md) |

Only real decisions are listed: questions where the answer changes the design,
the security posture or the order of work, and that the documents cannot settle
on their own. Each entry has a recommendation; the documents describe the
recommended option as the working assumption and mark the affected text
`[OPEN: OD-n]`. Implementation of an affected part waits for the decision.

When the owner decides, the entry keeps its number, question, options and
reasoning as history and gains a status block (`Status: RESOLVED`, decision
date, decision). Text elsewhere that depended on it changes from `[OPEN: OD-n]`
to **[DECIDED]** with a link to the resolved entry.

## Summary

| # | Decision | Status | Recommendation or decision | Blocks | Owner needed |
|---|---|---|---|---|---|
| OD-1 | Web App language | **resolved 2026-10-13** | option (c): English UI strings behind typed message keys from day one; German later by adding a catalog | (was Wave 8) | decided |
| OD-2 | Node agent implementation language | **resolved 2026-10-05** | Go | (was Wave 5 and the Go golden vectors of Wave 1) | decided |
| OD-3 | Toolchain and runtime | **resolved 2026-10-05** | Bun workspaces + Turborepo + Vitest + Biome + TypeScript; Node.js 24 LTS for production server processes | (was Waves 1, 2) | decided |
| OD-4 | Backup engine | **engine decided 2026-10-21**; **storage open** (`OD-4-storage`, reaffirmed open by the owner on 2026-10-26: **blocks the full G9 acceptance**) | pgBackRest for L1, `pg_dump` for L2, restic for L3; the architecture is provider-neutral with several repositories per cluster ([ADR-0036](../01-architecture/adr/0036-backup-repositories-and-providers.md)); the provisional recommendation (Hetzner Object Storage with S3 Object Lock as the L1 candidate, Cloudflare R2 as the independent L3 candidate, existing R2 repositories adopted read-only) is **not** an owner decision; the comparison and the spike are in [`PRE-WAVE-11-REVIEW.md` W9-03](../14-roadmap/PRE-WAVE-11-REVIEW.md#w9-03-storage-choice-spike) | the full G9 acceptance and any productive activation of a repository | yes (after the spike) |
| OD-5 | MCP client registration policy | **resolved 2026-10-06, revised 2026-10-13** | revised 2026-10-13 by the owner: new CIMD and DCR clients are approved automatically by default (`EXPONETDB_OAUTH_CLIENT_REGISTRATION=open`), a person still consents, an administrator can still disable a client; `review` keeps the 2026-10-06 rule. Option (a) of 2026-10-06: pre-registered first-party clients; third-party CIMD clients only after an admin approves the exact `client_id` URL, bound to a fingerprint of its security metadata; DCR as deprecated compatibility that creates a pending public client (`none`) until approved; service-account clients pre-registered with `private_key_jwt`; no client secrets; no third-party client trusted at bootstrap | (was Wave 3B) | decided |
| OD-6 | Verified provenance for production migrations | **resolved 2026-10-12** | not in V1; add repository integration or signed artifacts after Wave 10 | Wave 6 (production policy), later | yes |
| OD-7 | Manage REOSA's current databases before the move | **resolved 2026-10-21** (split by the owner's Wave 9 order) | OD-7a (staging, already self-managed on `db-01`): **yes**, registered, imported and migrated through ExponetDB after Part A of Wave 9; OD-7b (production, still on the hosted provider until Wave 11): **no applies before Wave 11**, at most read-only observation | (was Wave 10) | decided |
| OD-8 | Audit retention and personal data | **technical default decided 2026-10-26** (option (a)); **legal review open** (EXTERNAL LEGAL REVIEW, NOT PROVEN) | option (a) as the technical default: append-only, hash-chained audit kept permanently and pseudonymously; personal data in clear text outside the chain, resolved only with permission; IP addresses as installation-keyed HMAC, no raw user agents; a configured finite period never below 400 days. This is a technical default, **not legal advice**: the data-protection and erasure review is open and must pass before productive use | productive use of the audit with personal data (not Wave 9 development) | yes (legal) |
| OD-9 | Approval model for a one-person organization | **resolved 2026-10-05** | option (a): agent proposes, a human approves in the Web App; human-initiated plans may be self-approved with fresh re-authentication; `critical` self-approvals add an explicit acknowledgement, a 10-minute cooling period and a fresh re-authentication at apply | (was Waves 3A, 6) | decided |
| OD-10 | Future identity architecture | open | ExponetDB stays authorization server for its resources; federates login to the Exponet identity service later | later wave | yes |
| OD-11 | Exponet brand input for the Web App | **resolved 2026-10-13** (placeholder) | option (b) until the owner supplies a brand: neutral placeholder tokens (an indigo-blue hue near 255, clearly not Supabase green), the wordmark is the text "ExponetDB" in the UI font, Inter and Source Code Pro (OFL, self-hosted); replaceable through the token inputs only | (was Wave 8); a real brand replaces the placeholder later | yes (brand values, when they exist) |
| OD-12 | High availability and failover for managed clusters | **resolved 2026-12-22** | option (b): a second server that follows by streaming replication, switched over by hand; no automatic failover ([ADR-0043](../01-architecture/adr/0043-second-server-and-switchover.md)) | (was Wave 11 stance) | decided |
| OD-13 | Data reads by AI agents on production | **resolved 2026-10-12** | option (a): `dataRead: humans_only` by default per production target, `enabled` by default for nonprod, changed per target by an administrator; masking wherever reads are allowed; an agent is every non-human caller | (was Wave 7) | decided |
| OD-14 | Strictness of fingerprint lineage for production | **resolved 2026-10-12** | warn for imported legacy projects, require approval after reconciliation | Wave 6 | yes |
| OD-15 | Policy probes in verification | **resolved 2026-10-12** | not in V1; keep RLS behavior tests in consumer test suites | Wave 6 (scope), later | yes |
| OD-16 | Shadow apply before production | **resolved 2026-10-12** | not in V1; staging is the shadow | Wave 6 (scope), later | yes |
| OD-17 | CA strategy for PostgreSQL server certificates | **resolved 2026-10-07** | option (a): an ExponetDB-managed PostgreSQL server CA per installation; the server's TLS key is generated on the host and never leaves it | (was Wave 5) | decided |
| OD-18 | Agent gateway exposure | **resolved 2026-10-07** | option (a): the node gateway listens on the private network only in V1 | (was Wave 5) | decided |
| OD-19 | ExponetDB license | **resolved 2026-10-05, amended 2026-10-23** | source-available: ExponetDB Source-Available License 1.0 (was: proprietary, all rights reserved) | (was Wave 1) | decided |
| OD-20 | PostgreSQL configuration ownership strategy | **resolved 2026-10-07** | option (b): a dedicated ExponetDB-managed include for its own parameters; no `ALTER SYSTEM` as the normal writer; foreign `postgresql.auto.conf` values never removed automatically; a missing include is reported as a bootstrap need and added by the local administrator in Wave 5 | (was Wave 5) | decided |
| OD-21 | Delivery channel for invitations and security notifications | open | an EU-hosted transactional e-mail provider over SMTP submission with TLS, configured per installation; links never in logs | production use of notifications (lockout, recovery); not Wave 4 | yes |
| OD-22 | Authority needed to register a database whose intended tier is unknown | **resolved 2026-10-12, extended 2026-10-13, implemented 2026-10-13** (Wave 6 workflows; on 2026-10-13 the owner decided that both the declared-tier field on clusters and a tier-aware `registry.manage` are built in Wave 8; implemented in Wave 8 part 2, which closes [G6 record §10](../14-roadmap/gates/6.md#10-acceptance-2026-10-12) O7; the OAuth scope stays one `registry.manage` because the frozen scope catalog pins its tiered scopes, see the entry) | a declared intended tier per cluster (optionally per database), set with `registry.manage` of that tier; registering any database of a cluster declared `prod` needs `registry.manage:prod` whatever environment it is placed in | first production registrations by people with nonprod authority only; Wave 5 or 6 | yes |
| OD-23 | Node trust model (Wave 5) | **resolved 2026-10-07** | option (a), ADR-0024 §1 to §3: job-signing keys anchored by the enrollment token; long-term node keys bound through the token secret and verified by the worker; node-signed results; secrets sealed with `ns1` (HPKE); Ed25519 agent PKI with EKU separation; PostgreSQL server CA held by the worker | (was Wave 5 phases 1 to 5) | decided |
| OD-24 | Job identity and retries (Wave 5) | **resolved 2026-10-07** | option (a), ADR-0024 §4: one signed envelope executes at most once; a re-dispatch repeats the identical envelope; an operation retry is a new job with `attempt + 1` | (was Wave 5 phases 1, 2, 5) | decided |
| OD-25 | Evidence environment for systemd (Wave 5) | **resolved 2026-10-07** | option (c): a privileged disposable Ubuntu 24.04 systemd container during development; a VM or self-hosted runner the owner provides for the G5 record (until then the systemd items may stay `NOT PROVEN`) | G5 items 2 to 4 (runner from the owner) | decided |
| OD-26 | Who may read a plan or an operation (`read_of_kind`) | **resolved 2026-10-12** | (c) within the subject limits: the kind's domain read permission at a scope covering the subject, or `plans.approve` at a scope covering it; an id grants nothing | (was `GET /plans/{id}`, `GET /operations/{id}`; Wave 8 screens) | decided |
| OD-27 | Moving the agent gateway to a new address | open | a gateway certificate naming the old and the new server name during the move, a `node-pki gateway` command that records the new address next to the old one, and `node.config.update` sending it to each node; the old name dropped once no live node uses it | the move to `exponet-01`; not Wave 5 | yes |
| OD-28 | Node exports stored before the confidentiality correction (F1) | **resolved 2026-10-12** (G5 acceptance: nothing to do on this installation) | keep them quarantined (no reader serves them), rotate every credential a retired major may have exported, and scrub the stored bodies only by the owner-run procedure with provenance | nothing in Wave 5 (fail closed meanwhile); an owner action on installations that ran Wave 5 before the correction | yes |
| OD-29 | Node changes by machine callers through MCP (G5 follow-up F9) | **resolved 2026-10-12** | option (c) for Wave 7: no MCP tool plans or applies a node change (`node_plan` is not listed); `nodes_list` and `node_status` read; REST and CLI unchanged | (was Wave 7 entry condition) | decided |
| OD-30 | Request id in every tool result | open (**built** by `4755298`, confirmation wanted) | keep: `_meta["cloud.exponet.db/requestId"]` and a last server line on every result | nothing | yes |
| OD-31 | Duration of a tool call in its result | open (**built** by `4755298`, wider than recommended) | durations on successful reads only, never on a refusal | nothing | yes |
| OD-32 | Concealment of servers and clusters | open | conceal them like targets and the registry levels above them | nothing built; a security decision | yes |
| OD-33 | Session ids in the audit view | open | decide that `ses_` is a public identifier or a secret; store and show only a keyed hash of it in new events and mask the historic raw ones in the read view | nothing | yes |
| OD-34 | Classification and audit of `drift_check` | open | a control-record write with its own scope, and an audit event for record writes | nothing | yes |
| OD-35 | A grant describing itself over MCP | open | a read-only resource `exponetdb://me/grant` | nothing | yes |
| OD-36 | The `toolCallMs` limit | open | enforce it (or remove the declaration and the document line) | nothing | yes |
| OD-37 | The lab client under open registration | open | the G7 record's sentence is corrected; the lab keeps `review` where an explicit approval is wanted | G7 wording | yes |
| OD-38 | License basis of copied Supabase UI files (Apache-2.0 repository vs MIT package declarations) | open | comply with the superset: Apache-2.0 text, retained copyright line, prominent change notice in every header, and the MIT notice text ([ADR-0030](../01-architecture/adr/0030-supabase-ui-source-adoption.md) §4) | release of the Wave 8 Web App (not its development) | yes |
| OD-39 | Hosting of the design-system app | open | (a) not deployed: built and checked locally and in CI only, until a reader outside the repository needs it | publishing `apps/design-system`; not G8 | yes |
| OD-40 | The SQL editor component under the Web App's CSP | **resolved 2026-10-13** | option (a): CodeMirror 6 mounted in a shadow root behind the editor interface, built to work and look like Supabase's SQL editor (tabs, completion, formatting, results grid, shortcuts); the CSP stays strict; Monaco is not used | (was the SQL section and the diff viewers) | decided |
| OD-41 | Connection details for people without `registry.manage` | open | (a) keep endpoint addresses to registry administrators; the Connect panel (secret-free) is built for them; revisit with option (c) (non-production only) when a consumer team asks. Maturation UXT-1 F-04 (2026-12-05) is that ask; MIG recommends (c) now | a Connect panel for other readers | yes |
| OD-42 | How the read-only table browser reads rows | open | (a) one data-read path: the Web App sends a `SELECT` built from catalog identifiers (always quoted) and bind parameters through the existing query endpoint, which admits, masks, caps and audits it | nothing (built on (a)) | yes |
| OD-43 | A read of a cluster's PostgreSQL roles and its permission | open | (b) `nodes.read`, the permission that already shows the cluster's desired roles; attributes, connection limits and memberships, never verifiers | the Roles page of the schema browser | yes |
| OD-44 | Server-side DDL generated for display | open | (a) not in V1: definitions are shown as the catalog stores them; no generated `CREATE` text and no migration drafted from a schema diff | table definitions, ERD "copy as SQL", "draft from this diff" | yes |
| OD-45 | A person's own activity without `audit.read` | open | (b) every person reads their own events (`actor=self`) with a reduced field set | the activity page for viewers and developers | yes |
| OD-46 | Host metrics history and a PostgreSQL log tail | open | (a) neither in V1: host values stay latest-only; a log tail waits for a redaction and retention decision | Studio-like report charts and a log page | yes |
| OD-47 | Changing a person's sign-in address | open | (a) as today: erase and invite again; an address change needs a verified delivery channel (OD-21) | an address change on the account page | yes |
| OD-48 | A SQL formatter in the Web App, given its license closure | open | (c) no formatter until one without a Python-2.0 dependency exists or the owner allows it; (a) would allow `Python-2.0` for the formatter's `argparse` (used only by its command line) | "Format SQL" in the SQL editor | yes |
| OD-49 | The server provider enum and `/api/v1` GA | open | (a) mark `ServerProvider` open (`x-extensible-enum`) before GA, so a provider added later is additive | the GA decision of `/api/v1` | yes |
| OD-50 | What the CLI may learn about the scopes an account could hold | open | (b) a CLI read action returning the scopes the person could be granted, computed like the consent page | "could get" in `whoami` and `doctor` | yes |
| OD-51 | An execution role with `BYPASSRLS` for adopted schemas | **resolved 2026-10-21** (Wave 9 order default D-A1; stands unless the owner overrules it) | a declared, audited, revocable exception per (project, environment, PostgreSQL role) that excuses exactly `BYPASSRLS` and nothing else; declared and revoked by people only (never MCP), production with an approval and a re-authentication; a warn rule in every plan that uses it; on production at least `high` and agent applies still need a human approval ([ADR-0034](../01-architecture/adr/0034-execution-roles-for-adopted-schemas.md)) | Wave 9 Part A (A4) | decided |
| OD-52 | Adopting a running, hand-made pgBackRest setup | **resolved 2026-10-21** (Wave 9 order default D-B2; stands unless the owner overruled it) | adopt, then own: first observe the existing stanza, repositories and schedules without changing them, then take ownership of configuration and scheduling through a planned, verified hand-over that stays reversible until confirmed; an ADR in Wave 9 B0 | Wave 9 Part B (B0, B2) | decided |
| OD-53 | Fingerprint lineage when environments use different owner roles | **resolved 2026-10-26** | option (a): fail closed; a lineage mismatch caused by owner names needs an approval (the legacy-project warning stays); fp1 unchanged; option (b) later only with an ADR and tests | nothing | decided |
| OD-54 | How an external cluster gains the node agent | **resolved 2026-10-26** | option (a): a controlled, one-way operation `registry.cluster.adopt_agent` (human only, production authority also while the tier is unknown, fresh re-authentication, audited, idempotent; the `system_identifier` pinned at registration must be reported exactly once by an enrolled node of the same server, checked at plan and again at apply); an additive bundle allows exactly external → agent and nothing else; targets keep placement, generation and marker | node capabilities on a cluster first registered external | decided |
| OD-55 | Procedural code in a migration session can act as any role the migrator holds | **resolved 2026-10-26** | options (c) and (d): a person approves every agent-initiated plan with procedural statements (`DO`, created and called routines, dynamic SQL where detectable) on **every** tier; the executor compares the `exponetdb` schema's ledger and marker state before and after each authored statement inside the transaction and refuses a change it did not make; fail closed where the check cannot run; cross-project role reach on one cluster stays a recorded residual risk | agent applies of procedural bundles without a person | decided |
| OD-56 | An excused value outside the fingerprint that changes after the review | **resolved 2026-10-26** | option (a): a keyed digest (HMAC-SHA-256 under a server-side installation key, never a plain hash) of the observed value of open-domain kinds is recorded with the excused failure and compared at every later verification; a changed value fails closed even with the same aspect; a missing or rotated key fails closed; values never appear in UI, API, audit or logs | nothing | decided |
| OD-57 | `advisors_run` records a run, but its scope `diagnostics.read` is a read scope | **open** | (a) a new additive oauth bundle makes `diagnostics.read` a write scope (consent shows it; clients that auto-approve read tools stop doing so); (b) a separate record scope for advisor runs (`diagnostics.record`), `diagnostics.read` stays read-only; (c) an advisor run over MCP records nothing (findings only from Web App, CLI and the worker) | nothing in Part B; the MCP annotation stays `readOnlyHint` until decided | open |
| OD-58 | How an operation in `needs_attention` is closed | **open** (built with option (a) by the test campaign fixes) | (a) the recovery plan that names it closes it as `verification_failed`, `unknown` becomes `partially_applied`; (b) (a) plus the planned `operation.force_release` for operations no recovery plan covers; (c) (a) with `verification_failed` admitting an `unknown` apply outcome | option (a) is in the code on the branch; the owner confirms or changes it | open |
| OD-59 | Flagging ledger rows as untrusted (`ledger.reconcile` with `flag_untrusted`) | **open** | (a) leave it unbuilt: `adopt_target` is the only decision, `flag_untrusted` is refused as `not_built`; (b) record the decision and a finding while the divergence keeps refusing plans; (c) remove it from the contract | (a) is in the code on the branch; the owner decides | open |
| OD-60 | How strict a restore drill is about `amcheck` | **decided** 2026-11-02 ((a), and an optional data check, VC-004) by the test campaign fixes) | (a) a check the node could not run everywhere (`not_run`) does not fail a drill and stays recorded; `failed` and `error` do; (b) strict: a drill is refused at planning unless the extension is known to exist in every database of the restored cluster; (c) the node creates `amcheck` in the disposable scratch cluster with the host's contrib package, so the check runs everywhere | (a) is in the code on the branch; the owner confirms or changes it | open |
| OD-61 | What an empty or missing drift baseline means, how large a read-lane result may be, and what counts toward the findings headline | **open** (nothing built; test campaign TC-017, TC-037) | (a) a target without a usable baseline reports one `no_baseline` finding and no `object_added` flood; roll-ups leave the severity counters; MCP results are capped (64 KB with a cursor) and repeated codes grouped; (b) keep the counts and only present them better (group by target and code, "rehearsal drift" separate); (c) leave as is | (a) together with OD-57 (b), as one change to the recording path |
| OD-62 | Node certificate expiry: a distinct refusal reason, findings and thresholds | **open** (the agent's `status` text is built; test campaign TC-042) | (a) reason `certificate_expired`, findings `node_certificate_near_expiry` (warning from 12 h before the end without a renewal, critical after) and `node_certificate_expired`; (b) findings only; (c) documentation only (built) | (a) with a 12 h warning |
| OD-63 | Who may withdraw a node plan, and whether withdrawing a revoke plan needs a fresh passkey | **open** (test campaign TC-020) | (a) the plan's creator withdraws it with the scope that created it, without a fresh passkey (withdrawing is the safe direction); (b) as (a), but a `node.revoke` or `node.decommission` plan still needs re-authentication to withdraw; (c) keep `nodes.operate` | (a) |
| OD-64 | How long an operation may wait for approval | **decided** 2026-11-02 (4 h window, VC-057) | (a) an `awaiting_approval` operation whose plan expired is canceled (`plan_expired`, audited) and the approval page says so; (b) a separate deadline for approvals (for example 24 h); (c) no deadline (today) | (b), with (a) as the floor |
| OD-65 | E16 and E18 waivers: detection before more imports | **decided** 2026-11-03: (a) for both, by the owner's Wave 10 order (W10-D2) | (a) the OD-7a staging import counts as real REOSA data: build `hotfix_without_evidence` and `applied_not_in_source` before the next import; (b) it does not: keep the waivers until Wave 10 | (a) for E16 (a break-glass hotfix is reachable once a channel is set), (b) for E18 |
| OD-66 | G10.3 wording against OD-7b | **decided** 2026-11-03: (a), by the owner's Wave 10 order (W10-D1) | (a) "at least five REOSA migrations applied staging-first; production evidence checked by a plan only until Wave 11"; (b) keep the wording and treat it as a Wave 11 gate | (a) |
| OD-67 | Step-up for enrolling a node | **open** (test campaign TC-053) | (a) one combined step-up whose receipt covers the plan apply and the token reveal of that plan only; (b) a longer receipt (5 min) for those two actions; (c) keep two receipts | (a) |
| OD-68 | Memory of a data read on the target: the residual after the size rule | **decided** 2026-11-02 (b), P1 (verification campaign VC-002, D2-D1) | (a) accept the residual: the size rule (built) bounds one built value, rows times values stays possible; (b) also require a memory-limited target (cgroup or `vm.overcommit_memory=2`) as a registry fact for any target that allows `data.read`, warn otherwise; (c) also refuse accumulating aggregates (`array_agg`, `string_agg`, `json_agg`, …) in agent reads | (b), and count a cluster restart by an authorized read as P1 |
| OD-69 | Audit chain and clock skew | **decided** 2026-11-02 (b), bounded to 24 h (verification campaign VC-003) | (a) keep refusing (built: typed `AUDIT_CLOCK_SKEW`, readiness warning, RB-16) and wait for the clock; (b) clamp: write an event at the head's time with a skew marker while the head is ahead (new additive guard bundle); (c) an audited, human-only repair operation that appends a `clock_reset` event the guard accepts once | (b) with a bound (for example 24 h), else (c) |
| OD-71 | Wave 11: from an observed target to a managed one | **open** (reviews of ADR-0039, 2026-11-04); nothing is built | (a) a one-way adoption `observed → managed` of the same target onto a new placement: the marker is stamped and the generation raised, so the path and the target id stay (C-4); (b) reuse of the path only when every earlier target at it is observed and decommissioned | Wave 11 (entry condition) | yes, (a) recommended |
| OD-72 | A production baseline that covers bundles applied outside ExponetDB | **resolved 2026-11-04** (owner, REOSA production session) | build it: the baseline of a target can name stored bundles whose effect the imported history already holds; they become ledger rows of their own, checked by the baseline's verification | REOSA production as a managed target (P2 below) | decided |
| OD-73 | The worker's own catalog refresh | **resolved 2026-11-09** (owner) | the worker plans and accepts `backup.catalog.refresh` as the system every 5 minutes per cluster with an observed repository, one open refresh at a time | the protection state of REOSA production (no longer `unknown` for want of a refresh); `BACKUP_REQUIRED` at production approvals | decided |
| OD-74 | Break-glass without an external notification channel (maturation BG) | **open**; provisional decision D-2 built | (a) allow an acknowledged degraded mode: only in-product notification, capped at 30 minutes and 3 uses whatever the tier, independent review; an owner may require an external channel by policy parameter; (b) require an enabled external channel (webhook, later e-mail, OD-21) for every activation | nothing blocked; default (a) is built | yes, (a) recommended |
| OD-75 | Co-sign or veto window for `critical` break-glass grants with two or more owners (maturation BG) | **open**; provisional decision D-3 (none) built | (a) none: activation proceeds, independent review after; (b) a veto window: the other owners are told, any may approve at once or veto, without a veto the activation proceeds after 10 minutes; (c) a required second owner's approval | nothing blocked; default (a) is built | yes, (b) recommended for `critical` |
| OD-76 | The set of rules break-glass may override (maturation BG) | **open**; provisional decision D-4 built | (a) the code's set (five tagged rules), never an approval requirement, never the critical cooling period, the documents corrected to the code; within it D-19: no grant for connection plans, the terminate statement never ends replication or backup sessions; (b) a wider set | nothing blocked; default (a) is built | yes, (a) recommended |
| OD-77 | Numeric defaults of break-glass (maturation BG) | **open**; provisional decision D-5 built as policy parameters | (a) as built: risk tiers elevated 120 min / 10 uses, high 60 / 5, critical 30 / 3, degraded 30 / 3; default 1 use (D-17); one active grant per person and target; 4 activations and 360 grant-minutes per day; review due at the end, overdue after 7 days; escalation after 15 minutes; (b) other values (owner-only parameter changes) | nothing blocked; default (a) is built | yes |
| OD-86 | Verify-check details are target data | **open** (provisional default taken 2026-12-05, D-MIG-5) | on production a failing check's `detail` only for a person who may read production rows (`data.read`, `humans_only` for agents, no sensitive columns on the target); a marker for everyone else; nonprod unchanged | nothing (the default is built) | yes |
| OD-87 | The promotion stream for a person bound to one target | **decided** 2026-12-07 by the orchestrating session under the owner's delegation ([D-26](../14-roadmap/maturation/decisions.md)): (b); implementation is a follow-up (raised 2026-12-06, maturation round 2, UXT-1 N-03) | (a) as built: a project read, NOT_FOUND without project access, the Web App explains; (b) the stream filtered to the targets the caller reads; (c) PERMISSION_DENIED with who may promote, for a caller who reads a target of the project | nothing | yes |
| OD-70 | Control Store disk and bundle ingest | **decided** 2026-11-02, see the section (verification campaign VC-001, S6-D2, C1-D2) | built for confirmation: every ingest audited, 64 MiB per identity per 24 h; open: the quota value, disk thresholds and a disk component in installation health, restart policy and a WAL volume, an audited purge of never-planned revisions despite the append-only rule, a general REST rate limit, P0 or P1 | confirm the built part; warn at 80 % and refuse ingest at 90 % from a configured volume size; purge only revisions no plan references, human-only with re-authentication; P1 |
| OD-78 | Four eyes through one's own agent (maturation SEC-03) | open (2026-12-05); nothing is built | (a) with `approval.self-approval` set to `allowed: false`, the plan's person counts as self whatever client proposed the plan (a new `same_person` column in an additive bundle, rule version 2); the default `allowed: true` and OD-9 stay as they are | nothing (only an owner who sets `allowed: false` is affected) | yes |
| OD-79 | Targeted lockout of a known account (maturation SEC-09) | open (2026-12-05); nothing is built | (b) a lockout bars only the password factor: an enrolled passkey still signs in during the 15 minutes; recheck with OD-21 | nothing | yes |
| OD-80 | Maximum lifetime of production-capable API keys and machine grants (maturation SEC-08) | open (2026-12-05); nothing is built | (b) 90 days at most for a key or machine grant holding any `:prod` scope, 365 days for the others; existing keys keep their expiry | nothing | yes |
| OD-81 | Node scopes at MCP consent (maturation SEC-02) | open (2026-12-05); the engine part is built | (a) mark `nodes.plan` and `nodes.operate:*` not MCP-grantable, so consent no longer offers an MCP client scopes the engine refuses it anyway; scope names stay | nothing | yes |
| OD-82 | Refusing an unverified Control Store connection by default (maturation SEC-07) | open (2026-12-05); the staged part is built | (a) refuse by default in the first release after every known installation set `EXPONETDB_CONTROL_STORE_TLS=disable` or `sslmode=verify-full`, announced in the release notes as a breaking change | nothing (a planned breaking change) | yes |
| OD-83 | Worker concurrency lanes (maturation STB-07, ADR-0041) | open (2026-12-05); nothing is built | (c) one operation at a time, as today (default if undecided) | nothing | yes |
| OD-84 | Retention of system refresh operations (maturation STB-10) | open (2026-12-05); nothing is built | (c) nothing is deleted (default if undecided) | nothing | yes |
| OD-85 | A dispatch re-check for the access kinds (maturation STB-05) | open (2026-12-05); the exemption is pinned by a test | the exemption stays, pinned by `dispatch-coverage.test.ts` (default if undecided) | nothing | yes |
| OD-90 | Class of declaring a **non-production** cluster tier (maturation APR, walkthrough UXT-2 F5) | **open**, proposal | `registry.cluster.declare_tier` is `high` (typed confirmation of the cluster, 15-minute plan) whatever tier is declared; proposal: `standard` when declaring `nonprod` on a cluster without a live production target, `high` otherwise. Lowers a requirement: owner only, not done | nothing blocked | yes |
| OD-91 | Class of decommissioning a **non-production** target (UXT-2 F5) | **open**, proposal | `target.decommission` is `critical` (two typed strings, human only) on every tier although its page says it changes nothing in the database; proposal: `high` for a nonprod target, `critical` stays for production. Lowers a requirement: owner only, not done | nothing blocked | yes |
| OD-92 | A plan for credential submissions (UXT-2 F5) | **open**, proposal | submitting a role password through the write-only endpoint needs no plan and no confirmation although a wrong value can cut the worker off; proposal: show what it replaces and confirm in the Web App (raising only; a plan would change the write-only flow, so it is asked first) | nothing blocked | yes |
| OD-93 | Typing the same subject at apply and at approve (UXT-4 F10) | **open**, proposal | two persons each type the target path; the server binds the plan hash, the typed text is a misclick guard; proposal: the approver confirms with the checklist and the shown hash and types nothing when the approver is not the applier. Lowers a UI guard: owner only, not done | nothing blocked | yes |
| OD-94 | Recovery after a failed or expired approved operation (UXT-4 task 3) | **decided** 2026-12-07 by the orchestrating session under the owner's delegation of 2026-12-07 ([D-27](../14-roadmap/maturation/decisions.md)): yes, the proposal; implementation is a follow-up | after a failure the whole ceremony repeats (new plan, new approval, new typed confirmation); the approval cannot carry over to a new plan hash (operations-engine.md §6). Proposal: a "Plan this again" action that re-plans the same content against the current state; the person may apply and self-approve in one step (D-7) and use one authorization window (D-8) for several re-plans; a second approver still decides anew | nothing blocked | yes |
| OD-97 | The requester's display name on the approval queue for approvers without `access.read` (OD-8 (a); REV-APR round 4) | **decided** 2026-12-07 by the orchestrating session under the owner's delegation ([D-29](../14-roadmap/maturation/decisions.md)): (a), as built | `GET /approvals` gives every approver (`plans.approve`, Web App session) the requester's display name (never an email) beside the pseudonym `human #n`, also an approver who lacks `access.read`; every other read shows names only with `access.read` in a Web App session. Options: (a) keep the name for approvers, (b) label only, like the other reads. **Default (a), as built**: an approver must know whose change they approve. Not changed silently; see [§ OD-97](#od-97-the-requesters-name-on-the-approval-queue) | nothing blocked | yes |
| OD-98 | Lock risk of a metadata-only `ADD COLUMN` on production | **decided** 2026-12-07 by the orchestrating session under the owner's delegation ([D-30](../14-roadmap/maturation/decisions.md)): (a), as built (raised 2026-12-06, maturation round 2, UXT-5 N8; D-MIG-7) | (a) keep `high` and the approval (default, built); (b) `medium` when the column is metadata-only and the bundle's `lockTimeout` is short; (c) `medium` for every metadata-only `ADD COLUMN` | nothing | yes |
| OD-101 | Scope of the session conditions of target health (maturation CI-ROOT) | **decided** 2026-12-07 by the orchestrating session under the owner's delegation ([D-32](../14-roadmap/maturation/decisions.md)): (b); implementation is a follow-up | conditions from the sessions of the whole server, as built; recommendation (b): judge `idle_in_transaction`, `long_running`, `stalled_sessions` and `lock_waits` on the target's own database and keep the server-wide ones (connections, a transaction that holds back the server's horizon) as their own conditions; `xid_age_high` is already per database | nothing | yes |
| OD-103 | An old primary that comes back after a forced takeover | open | (a) ask the other server first, start anyway after one minute without an answer, and stop as soon as the takeover is known | the forced takeover (ADR-0043 piece 7); not the switchover by hand | yes |
| OD-104 | Handing a marked database to a new installation | open (2026-12-24); nothing is built | (a) an operation of its own: an administrator of the cluster confirms it, the operation sets new passwords first, ExponetDB checks what it can see, a person answers for the rest | taking databases over after a lost keyring or a lost Control Store; registration stays refused until then | yes |

---

## OD-1. Web App language

- **Status.** RESOLVED
- **Decision date.** 2026-10-13
- **Decision.** Option (c): every user-facing string of the Web App is English
  (US spelling) behind a typed message key (`t('plan.apply.button')`); error
  text shows the catalog message plus the stable error code; a German catalog
  can be added later without touching components.
- **Source.** the owner's Wave 8 order (2026-10-13, D4, a default the owner
  issued unchanged; [`../14-roadmap/orders/wave-8-order.md`](../14-roadmap/orders/wave-8-order.md) §3,
  [G8 record §3](../14-roadmap/gates/8.md#3-owner-decisions-of-the-wave-8-order)).

History:

- **Question.** Are the Web App's user-facing strings English or German?
- **Why it matters.** Copy is written once per surface; switching later costs a
  pass over every screen. The owner's other product (REOSA) is German-only for
  end users; ExponetDB's users are internal engineers and AI agents.
- **Options.** (a) English; (b) German; (c) English with i18n keys from day one,
  German translation later.
- **Recommendation.** (c): English strings behind message keys. PostgreSQL,
  OAuth and MCP vocabulary is English, error codes are English, and agents read
  the same texts.
- **Blocks.** Wave 8.
- **Owner decision needed.** Yes.

## OD-2. Node agent implementation language

- **Status.** RESOLVED (accepted)
- **Decision date.** 2026-10-05
- **Decision.** Go. `exponetdb-node` (the unprivileged daemon) and
  `exponetdb-node-helper` (the local privileged helper) are written in Go.
  Reasons as recommended below: small static binary, no JavaScript runtime on
  database hosts, mature TLS/mTLS and system-level ecosystem, a clean fit for
  systemd and Unix sockets, and a clear separation from the TypeScript Control
  Plane. Cross-language contracts are secured through generated types and
  golden vectors.

History:

- **Question.** Is the node agent (daemon and root helper) written in Go or in
  TypeScript (compiled to a single binary)?
- **Why it matters.** The agent runs on every database host, partly as root. Its
  size, dependencies and memory safety define the host attack surface.
- **Options.** (a) Go; (b) TypeScript with a single-binary compiler (Bun or
  Node SEA); (c) Rust.
- **Recommendation.** (a) Go: static binary, no runtime on hosts, mature TLS and
  systemd tooling, small footprint. The cost is a second language; contracts are
  shared through generated types and golden vectors
  ([`../07-node-agent/architecture.md` §5](../07-node-agent/architecture.md#5-implementation-language)).
- **Blocks.** Wave 5 (and Wave 1 golden vectors in Go).
- **Owner decision needed.** Yes (given on 2026-10-05).

## OD-3. Toolchain and runtime

- **Status.** RESOLVED (accepted)
- **Decision date.** 2026-10-05
- **Decision.** Bun workspaces, Turborepo, Vitest, Biome and TypeScript. Bun is
  the package manager, workspace tool and development tooling. Node.js 24 LTS is
  the production runtime target for the TypeScript server processes. No
  production design may depend on Bun-only runtime features.

History:

- **Question.** Which workspace tooling and server runtime?
- **Why it matters.** Every package, CI job and developer workflow depends on it.
- **Options.** (a) Bun workspaces + Turborepo + Vitest + Biome, servers on
  Node.js 24 LTS; (b) the same with Bun as server runtime; (c) pnpm + Turborepo +
  Vitest + ESLint/Prettier.
- **Recommendation.** (a). It matches the owner's existing tooling knowledge
  (REOSA) while running production processes on the LTS runtime with the widest
  library support (PostgreSQL drivers, OpenTelemetry, WebAuthn libraries).
  Confirmed in a Wave 2 spike.
- **Blocks.** Waves 1 and 2.
- **Owner decision needed.** Yes (given on 2026-10-05).

## OD-4. Backup engine

- **Status.** ENGINE DECIDED, STORAGE OPEN
- **Decision date.** 2026-10-21 (engine)
- **Decision.** The L1 engine (physical backups and WAL archive) is
  **pgBackRest** (the Wave 9 order's default D-B1, which stands unless the
  owner overrules it). Reasons: the owner already runs pgBackRest 2.59.3 on
  `db-01` with client-side encryption, scheduled full, differential and
  monthly backups to S3-compatible storage and passed PITR drills (also on a
  freshly built host); this document recommended pgBackRest as well. The
  version is pinned per [`backup-engines.md` §3](../09-backups-and-restore/backup-engines.md),
  after the 2026-10-04 advisory is checked against the project's release
  notes in Wave 9 B0. The **storage** choice is not decided: it stays open
  until the measured storage spike of Wave 9 B0 (disposable buckets only)
  and is then put to the owner with the measurements (Cloudflare R2 with
  bucket lock rules, Hetzner Object Storage with S3 Object Lock, or both in
  different layers). The logical layer (`pg_dump` + restic to a second
  provider) is part of Wave 9 (D-B4). An existing hand-made setup is adopted,
  not replaced ([OD-52](#od-52-adopting-a-running-hand-made-pgbackrest-setup)).
- **Source.** the owner's Wave 9 order, §3.2 D-B1, D-B4
  ([`../14-roadmap/orders/wave-9-order.md`](../14-roadmap/orders/wave-9-order.md)).
- **Status (2026-10-26, the owner's Wave 9 Part B order).** The storage
  part (`OD-4-storage`) is **not decided** and stays `OPEN — BLOCKS G9 FULL
  ACCEPTANCE`. The owner wants to understand what each choice means in
  operation before choosing between Hetzner Object Storage and Cloudflare R2
  as the primary target. Part B therefore builds a provider-neutral
  architecture with several repositories per cluster
  ([ADR-0036](../01-architecture/adr/0036-backup-repositories-and-providers.md)):
  existing repositories (the owner's R2 repository on `db-01`) are
  first adopted read-only, nothing is migrated between buckets, and no lock
  capability is assumed from a provider label. **Provisional recommendation
  of the implementing session, not an owner decision:** for new managed
  installations Hetzner Object Storage with S3 Object Lock as the L1
  candidate and Cloudflare R2 as the independent L3 candidate; for the
  existing installation R2 adopted read-only with its PITR chain untouched.
  Both are unproven until the restore and lock experiments of
  [`PRE-WAVE-11-REVIEW.md` W9-03](../14-roadmap/PRE-WAVE-11-REVIEW.md#w9-03-storage-choice-spike)
  ran on disposable buckets. Nothing in the repository says the owner
  decided Hetzner (or R2).

History:

- **Question.** Which engine takes physical backups and archives WAL, and where
  do repositories live?
- **Why it matters.** It determines RPO, verification strength, recovery
  procedures and the dependency on one open-source project's maintenance.
- **Options.** (a) pgBackRest; (b) WAL-G; (c) Barman; (d) native
  PostgreSQL incremental backups with ExponetDB managing chains. Storage: Hetzner
  Object Storage (S3 object lock), Cloudflare R2 (bucket locks), Hetzner Storage
  Box.
- **Recommendation.** (a) to Hetzner Object Storage with object lock, plus daily
  `pg_dump` + restic to a different provider. Note pgBackRest's 2026 maintenance
  interruption and the 2026-10-04 security advisory; the logical layer keeps
  recovery independent of the engine. Whichever engine is chosen, the deployed
  version is selected at deployment against the then-current stable release and
  advisories, pinned reproducibly, and never "always latest"
  ([`../09-backups-and-restore/backup-engines.md`](../09-backups-and-restore/backup-engines.md)).
- **Blocks.** Wave 9.
- **Owner decision needed.** Yes.

## OD-5. MCP client registration policy

- **Status.** RESOLVED (accepted), **revised 2026-10-13**
- **Revision (owner decision 2026-10-13).** "No one asks to approve each
  client URL first; not Supabase, not MongoDB." The default becomes open
  registration, close to option (b) below but with the consent and the
  kill switch kept:
  - `EXPONETDB_OAUTH_CLIENT_REGISTRATION=open` (the default): an unknown
    CIMD `client_id` at the authorization endpoint is fetched (the hardened
    fetcher, the same validation, 10 new clients per address and hour and
    100 per hour in total, shared with DCR) and recorded as **approved
    automatically** (no approver; the approval binds the fingerprint of the
    fetched metadata). A DCR registration is active at once. A pending
    client is approved automatically at its next authorization request. A
    changed CIMD document is approved again with its new fingerprint and
    keeps its grants. An unused automatically approved DCR registration is
    pruned after a week.
  - Unchanged: every person signs in with a passkey and consents to the
    client, the scopes and the tiers (production is its own opt-in); the
    client's name stays "not verified" with the lookalike warning; an
    administrator can **disable** a client (every grant ends at once) or
    reject a pending one, and a rejected or disabled client is never
    approved automatically; agents still need a human approval for
    production applies and read no production rows by default (OD-13 (a)).
  - `review`: the decision of 2026-10-06 below, unchanged.
  Implemented in `packages/auth/src/oauth/registry.ts`
  (`discoverCimdClient`, `approveAutomatically`) and the Control Store
  bundle `oauth-open-registration`; tested in
  `packages/auth/test/oauth-clients.int.test.ts` ("open registration").
- **Decision date.** 2026-10-06
- **Decision.** Option (a), with this semantics:
  - **First-party clients** are pre-registered: the ExponetDB Web App and
    the ExponetDB CLI. The CLI is a public native client (loopback
    authorization code with PKCE and the device authorization grant); both
    CLI flows use the same registered client. Clients of service accounts
    (CI, backends) are created administratively for a service identity,
    never through DCR; there is no built-in CI superclient.
  - **Third-party clients through CIMD** (preferred for modern external
    clients): the `client_id` is an HTTPS URL of a Client ID Metadata
    Document. **Discovery is not trust**: an unknown CIMD client cannot
    obtain consent until an administrator approves the **exact `client_id`
    URL** (no domain wildcard, no product name, no guessed vendor identity:
    nothing like "`*.example.com` approved"). The approval binds a
    fingerprint of the client's security-relevant metadata
    (`redirect_uris`, `token_endpoint_auth_method`, `application_type`,
    grant and response types, key material); when any of it changes, the
    client returns to review and needs a new approval. A change of display
    data alone (name, logo, links) is untrusted presentation data and never
    changes authority.
  - **No silent pre-trust.** Third-party clients are not trusted at
    installation bootstrap. Known clients may later appear as suggestions
    once their current official client ids are verified; even then the
    installation needs one deliberate admin approval (known client: one
    approval; unknown client: no consent until approved).
  - **DCR** (RFC 7591) is a deprecated compatibility path only. A
    registration creates a **pending** client, never a trusted one; while
    pending there is no consent, no authorization code and no token. An
    admin approves the exact registration (with re-authentication).
  - **No shared client secrets in V1.** Public clients (MCP, desktop, CLI,
    every DCR registration) use `token_endpoint_auth_method = none`;
    confidential clients (service accounts) are pre-registered and use
    `private_key_jwt`. `client_secret_basic` and `client_secret_post` are
    not supported; DCR never mints a `client_secret`.
  Implemented in Wave 3B ([`../05-mcp/oauth.md` §3](../05-mcp/oauth.md#3-client-registration)).
  This replaces the earlier working assumption that the known MCP clients'
  CIMD URLs would be pre-approved at bootstrap.

History:

- **Question.** How do MCP clients become known to ExponetDB's authorization
  server?
- **Why it matters.** Open registration lets any software ask a person for
  database scopes; closed registration excludes useful clients.
- **Options.** (a) CIMD allowlist + approval-gated DCR + pre-registered
  first-party clients; (b) open CIMD (any HTTPS client id) + open DCR;
  (c) pre-registration only.
- **Recommendation.** (a). The known clients work after one admin click; unknown
  clients cannot obtain consent until approved
  ([`../05-mcp/oauth.md`](../05-mcp/oauth.md)).
- **Blocks.** Wave 3B.
- **Owner decision needed.** Yes (given on 2026-10-06).

## OD-6. Verified provenance for production migrations

- **Status.** RESOLVED
- **Decision date.** 2026-10-12
- **Decision.** Option (a): no provenance requirement in V1. A bundle's source reference is recorded as `claimed` and shown as a claim; ExponetDB holds no Git credentials, fetches no repository and verifies no artifact signature in Wave 6. The security binding is the checksum ExponetDB computes over the bytes it received, staging evidence and approvals. Branch, tag and short commit ids are never called immutable provenance.
- **Source.** the owner's Wave 6 order ("Wave 6: Migration Engine und vollständiger CLI", 2026-10-12, issued as this session's implementation prompt; [G6 record §3](../14-roadmap/gates/6.md#3-owner-decisions-of-the-wave-6-order)).

History:

- **Question.** Must production migrations be proven to come from the protected
  branch of the consumer's repository?
- **Why it matters.** Without it, a bundle's source reference is a claim. With it,
  ExponetDB needs repository access or a signing pipeline.
- **Options.** (a) no provenance requirement (claims recorded); (b) ExponetDB
  fetches from Git at the commit (repository integration); (c) CI signs bundle
  artifacts that ExponetDB verifies.
- **Recommendation.** (a) in V1; staging evidence, checksum binding and human
  approval already bind what runs. Add (c) after Wave 10, because it needs no
  repository credentials in ExponetDB
  ([`../04-migrations/authoring-and-ci.md`](../04-migrations/authoring-and-ci.md)).
- **Blocks.** Production policy settings in Wave 6; feature in a later wave.
- **Owner decision needed.** Yes.

## OD-7. Manage REOSA's current hosted databases before the move

- **Status.** RESOLVED (split into OD-7a and OD-7b)
- **Decision date.** 2026-10-21
- **Decision.** The question is overtaken by events: REOSA staging no
  longer runs on the hosted provider. It is split:
  - **OD-7a (staging): yes.** REOSA staging already runs on `db-01`
    (self-managed, an external cluster without a node agent). After Part A
    of Wave 9 the owner registers it, imports its history and lets sessions
    apply staging migrations through ExponetDB. This is the owner's explicit
    authorization for exactly one real nonprod target set: REOSA staging and
    its scratch database on `db-01`. It does not close the G2 off-host
    evidence and authorizes no production target.
  - **OD-7b (production): no applies before Wave 11.** REOSA production
    still runs on the hosted provider and moves only in Wave 11; until then
    ExponetDB at most observes it read-only.
  The REOSA-side deliverables of Wave 10 (bundle roots in REOSA's
  repository, REOSA Admin `/database`, the runtime schema contract) stay in
  Wave 10; the product capabilities Wave 10 needs (import of a real
  Supabase-origin history, per-environment execution roles, external-cluster
  onboarding) are brought forward into Part A of Wave 9.
- **Source.** the owner's Wave 9 order, §3.1 items 2 and 4
  ([`../14-roadmap/orders/wave-9-order.md`](../14-roadmap/orders/wave-9-order.md)).

History:

- **Question.** Does ExponetDB register and manage REOSA's Supabase-hosted
  databases (as external clusters) before REOSA moves to `db-01`, or only
  after?
- **Why it matters.** The legacy import, evidence chain and drift detection are
  most valuable on the real history; but hosted providers limit roles and grants,
  and the effort could be spent twice.
- **Options.** (a) yes, read-only first, then import and staging migrations;
  (b) read-only only; (c) wait for the move.
- **Recommendation.** (a), with an explicit check in step 10.1 that the migrator
  design works on the hosted service; fall back to (b) otherwise. It also settles
  the open `0014` effect with evidence before the move
  ([`../13-integrations/reosa-integration.md` §3](../13-integrations/reosa-integration.md#3-wave-10-integration-on-the-current-databases)).
- **Blocks.** Wave 10.
- **Owner decision needed.** Yes.

## OD-8. Audit retention and personal data

- **Question.** How long are audit events kept, and how are data-protection
  requests handled for people named in them?
- **Why it matters.** Audit must be immutable and complete to be useful; personal
  data must be erasable or minimized under data-protection law.
- **Options.** (a) permanent audit, pseudonymous labels in events, identities
  pseudonymized on erasure; (b) fixed retention (for example 10 years) then
  deletion of partitions after checkpoint export; (c) shorter retention.
- **Recommendation.** (a), with IP addresses hashed and names resolved at read
  time, so erasure does not touch the audit chain
  ([`../02-control-plane/audit.md`](../02-control-plane/audit.md)). Needs a legal
  check of the owner's obligations.
- **Blocks.** Final setting before Wave 9; design already in Wave 2.
- **Owner decision needed.** Yes (legal).
- **Status (2026-10-05, with the authorization of Wave 2).** Wave 2 design
  resolved; the legal and final retention setting remains **open** and must
  be decided before Wave 9 starts. This is not a resolution of OD-8: no legal
  question is answered here. What is settled is only the technical design that
  Wave 2 builds, which keeps every legal option open:
  - audit events carry identity ids and pseudonymous stable labels, never names
    or e-mail addresses; names are resolved at read time from mutable identity
    data, so erasing or pseudonymizing an identity never touches the chain;
  - no raw IP addresses and no raw user agents; where stored at all, they are
    keyed hashes (HMAC-SHA-256 with an installation-specific key that lives
    outside the audit rows, envelope-encrypted under the keyring, never in
    plaintext in the Control Store); plain SHA-256 over a small input domain
    such as IP addresses is not used;
  - free-text reasons are length-capped, stored as untrusted data, never
    interpreted and never copied into logs;
  - audit is partitioned, so a later finite period can be applied by dropping
    whole partitions; a partition is dropped only after a covering checkpoint
    was exported off-host, and the drop is itself an audit event;
  - the retention default is `permanent`; a configured finite period is never
    below the documented minimum of 400 days; with the default nothing is ever
    removed.
  Text elsewhere that depends on the legal choice stays marked
  `[OPEN: OD-8]`.
- **Status (2026-10-21, at the start of Wave 9).** Still **open**. The owner's
  Wave 9 order recommends option (a) (D-B3) and makes the decision a
  stop-and-ask point: Part B of Wave 9 (backups, restores, retention of the
  new records) does not start before the owner decides it. Part A (the
  migration engine for imported schemas) does not depend on it.
- **Status (2026-10-26, the owner's Wave 9 Part B order).** **Technical
  default decided: option (a).** The append-only, hash-chained audit is
  kept long-term (default `permanent`) and pseudonymously; personal data in
  clear text lives outside the hash chain and is resolved only for a reader
  with the permission; IP addresses are stored as installation-keyed HMAC
  values, raw user agents are not stored; a configured finite period is
  never below 400 days. This settles the setting Wave 9 builds against
  (retention of the new backup, restore and statistics records follows
  [`../02-control-plane/data-retention.md`](../02-control-plane/data-retention.md)).
  **It is not a legal decision and not legal advice.** Whether permanent
  pseudonymous retention is lawful for the owner's processing, and how
  erasure requests are answered, is an **EXTERNAL LEGAL REVIEW** that is
  `NOT PROVEN` and must pass before productive use with personal data
  ([`PRE-WAVE-11-REVIEW.md` W9-00](../14-roadmap/PRE-WAVE-11-REVIEW.md#w9-00-decision-registry)).
  Nothing in ExponetDB claims that permanent retention is always lawful.

## OD-9. Approval model for a one-person organization

- **Status.** RESOLVED (accepted)
- **Decision date.** 2026-10-05
- **Decision.** Option (a), with this semantics:
  - **Agent-initiated plans.** An AI agent proposes; a human reviews the plan
    and approves it in the Web App, with a Web App session, the permission
    `plans.approve` at the plan's scope and a fresh re-authentication. The
    human may be the same person on whose behalf the agent works: the
    distinction is the client, not the person (agent client ≠ human approval
    ceremony). An agent can never approve anything, including its own plan.
  - **Human-initiated plans.** A human may approve their own plan
    (self-approval) when the policy allows it, always with a fresh
    re-authentication. Self-approval is an explicit, recorded case
    (`selfApproval: true`, an acknowledgement in the request, audit), never
    a silent "approver equals creator".
  - **`critical` self-approval** additionally requires the explicit
    acknowledgement, a **cooling period** (V1 default **10 minutes**) and
    prominent audit evidence. The cooling period starts at the self-approval
    of the unchanged plan hash; another plan hash is a new plan with a new
    approval and a new cooling period. Applying a `critical` plan keeps its
    5-minute re-authentication window at the moment of apply, so the
    sequence is approve, wait 10 minutes, re-authenticate, apply. That is
    intended.
  - When several trusted approvers exist, policy may require a distinct
    human; the switch is a policy setting, never derived from the number of
    accounts.
  Implemented in Wave 3A as explicit policy rules
  ([`../02-control-plane/operations-engine.md` §6](../02-control-plane/operations-engine.md#6-approvals-and-re-authentication),
  [`../08-auth-and-security/authorization.md`](../08-auth-and-security/authorization.md)).

History:

- **Question.** How do approvals work when the owner is the only human?
- **Why it matters.** "A second person approves" is a strong control, but with
  one person it either blocks everything or becomes a formality.
- **Options.** (a) agent-initiated production plans need the human's approval
  (creator ≠ approver holds, because the agent created the plan);
  human-initiated plans may be self-approved with fresh re-authentication and a
  cooling period for `critical` actions; (b) always require a second human;
  (c) no approvals, re-authentication only.
- **Recommendation.** (a) now; switch `critical` actions to (b) as soon as a
  second trusted person exists. Self-approvals are marked in the audit
  ([`../02-control-plane/operations-engine.md`](../02-control-plane/operations-engine.md)).
- **Blocks.** Waves 3A and 6.
- **Owner decision needed.** Yes (given on 2026-10-05).

## OD-10. Future identity architecture

- **Question.** When an Exponet identity service exists, who issues tokens for
  ExponetDB's resources?
- **Why it matters.** It decides where consent, scopes and grants live, and how
  much ExponetDB depends on another Exponet service. Related: a central secrets
  service or KMS.
- **Options.** (a) ExponetDB stays the authorization server for its resources and
  federates login (OIDC); (b) the central service becomes the authorization
  server for all Exponet resources.
- **Recommendation.** (a) until several Exponet products need a shared consent
  model; the data model is prepared either way
  ([`../08-auth-and-security/federation.md`](../08-auth-and-security/federation.md)).
- **Blocks.** A later wave; not V1.
- **Owner decision needed.** Yes.

## OD-11. Exponet brand input for the Web App

- **Status.** RESOLVED (placeholder until the owner supplies brand values)
- **Decision date.** 2026-10-13
- **Decision.** Option (b) for now: no Exponet brand input exists (REOSA has
  none for ExponetDB, and `exponet.cloud` names the plant, not a brand).
  The Web App uses neutral placeholder tokens: a hue clearly different from
  Supabase green (indigo-blue around hue 255), the wordmark is the text
  "ExponetDB" set in the UI font (no logo mark), fonts Inter (UI) and Source
  Code Pro (mono), both SIL OFL 1.1, self-hosted from pinned packages with
  their license files. Everything is swappable through the token inputs
  only ([`../11-ui/design-system.md` §2](../11-ui/design-system.md#2-tokens)).
  Real brand values replace the placeholder when the owner supplies them.
- **Source.** the owner's Wave 8 order (2026-10-13, D5, a default the owner
  issued unchanged; [`../14-roadmap/orders/wave-8-order.md`](../14-roadmap/orders/wave-8-order.md) §3).

History:

- **Question.** What are the Exponet brand basics (primary hue, fonts, logo,
  naming of the product in the UI)?
- **Why it matters.** The token model derives the whole palette from a few
  inputs; fonts must be licensed for self-hosting.
- **Options.** (a) the owner provides brand basics; (b) ExponetDB defines a
  neutral technical identity that Exponet adopts later.
- **Recommendation.** (a) if brand work exists; otherwise (b) with OFL fonts and
  a neutral hue, replaceable through token inputs only
  ([`../11-ui/design-system.md`](../11-ui/design-system.md)).
- **Blocks.** Wave 8.
- **Owner decision needed.** Yes.

## OD-12. High availability and failover for managed clusters

- **Question.** Does ExponetDB provide replicas and automated failover for
  managed clusters?
- **Why it matters.** Failover tooling (Patroni-class) is a large, risky
  component; a single cluster per environment is a single point of failure.
- **Options.** (a) no automated failover in V1; backups, PITR and drills cover
  recovery; replication observed if present; (b) streaming replica without
  automatic failover; (c) full HA.
- **Recommendation.** (a) for the REOSA move, matching REOSA's own stage plan
  ("with a reason", for example a customer commitment); (b) as the next step.
- **Blocks.** Stance for Wave 11; feature later.
- **Decision.** RESOLVED 2026-12-22 under the owner's delegation, not by the
  owner in person: option (b), with a switchover by hand and the way back. The
  reason: one server is a single point of failure, a restore takes as long as
  the database is large, and a standby by streaming replication adds no system
  that writes depend on. Automatic failover is only examined; the
  recommendation is against it with two servers
  ([ADR-0043 §9](../01-architecture/adr/0043-second-server-and-switchover.md#9-automatic-failover-not-built-and-not-recommended-with-two-servers)).

## OD-13. Data reads by AI agents on production

- **Status.** RESOLVED
- **Decision date.** 2026-10-12
- **Decision.** Option (a). Each target has the setting `dataRead: enabled | humans_only | disabled`, held as the per-target setting of the new policy rule `data.read` in `policy.rule_settings` (no change to a frozen registry bundle); the default is `humans_only` for production targets and `enabled` for nonprod targets, and an administrator changes it per target through a policy settings plan. An **agent** is every caller that is not a person acting through the Web App or the first-party CLI: an MCP client (client kind `mcp`), a service account, an API key, CI. A **human** is a Web App session or the CLI under a person's identity. On a target with `humans_only` an agent reads no rows, whatever scopes its grant holds (`data.read:prod` included); the REST route refuses the same way. For agents `EXPLAIN` runs without `ANALYZE` only. Caps: 500 rows, 5 MiB and a 60 s statement timeout for agents (5 000 rows for humans). Masking follows the project configuration and applies wherever reads are allowed.
- **Source.** the owner's Wave 7 order ("ExponetDB — Wave 7: MCP-Server", 2026-10-12, issued as this session's implementation prompt), confirmed by the owner in the session on 2026-10-12 as an entry condition of Wave 7 ([G7 record §3](../14-roadmap/gates/7.md#3-owner-decisions-of-the-wave-7-order)).

History:

- **Question.** May AI agents read production rows?
- **Why it matters.** Production contains personal data; agents can be steered by
  injected text and their outputs leave ExponetDB's control.
- **Options.** (a) `humans_only` default per production target, enabled per
  target by an admin; (b) allowed with masking; (c) never.
- **Recommendation.** (a), with masking applied wherever reads are allowed
  ([`../03-database-model/sql-execution-security.md`](../03-database-model/sql-execution-security.md)).
- **Blocks.** Wave 7.

## OD-14. Strictness of fingerprint lineage for production

- **Status.** RESOLVED
- **Decision date.** 2026-10-12
- **Decision.** Option (a): a lineage mismatch (or unknown lineage) on a project with imported legacy history is a visible warning; after a documented reconciliation of the project's environments it requires an explicit approval. Missing or wrong staging evidence never becomes valid through this rule.
- **Source.** the owner's Wave 6 order ("Wave 6: Migration Engine und vollständiger CLI", 2026-10-12, issued as this session's implementation prompt; [G6 record §3](../14-roadmap/gates/6.md#3-owner-decisions-of-the-wave-6-order)).

History:

- **Question.** Must production's schema equal staging's pre-migration schema
  before a production apply?
- **Why it matters.** Lineage proves that staging evidence is about the same
  starting point. REOSA's environments are known to differ today.
- **Options.** (a) warn on mismatch for imported projects, require approval
  after reconciliation; (b) always require approval on mismatch; (c) deny on
  mismatch.
- **Recommendation.** (a)
  ([`../04-migrations/staging-production-policy.md`](../04-migrations/staging-production-policy.md)).
- **Blocks.** Wave 6.
- **Owner decision needed.** Yes.

## OD-15. Policy probes in verification

- **Status.** RESOLVED
- **Decision date.** 2026-10-12
- **Decision.** Option (a): RLS behavior tests with role or tenant switches stay in the consumer's own test suite. `verify.sql` gets no `SET ROLE`, no settings probe and no sandbox mode.
- **Source.** the owner's Wave 6 order ("Wave 6: Migration Engine und vollständiger CLI", 2026-10-12, issued as this session's implementation prompt; [G6 record §3](../14-roadmap/gates/6.md#3-owner-decisions-of-the-wave-6-order)).

History:

- **Question.** Should verification be able to test RLS behavior by switching
  to application roles with tenant settings?
- **Why it matters.** RLS mistakes are silent (empty reads); verification that
  only checks structure misses them. Role switching inside verification widens
  what verification may execute and how much rests on review.
- **Options.** (a) not in V1; behavior tests in the consumer's test suite;
  (b) an engine-controlled probe capability with declared roles and settings,
  read-only, rolled back.
- **Recommendation.** (a) in V1, (b) designed after Wave 10 with REOSA's
  isolation probe as the first case
  ([`../04-migrations/verification.md`](../04-migrations/verification.md)).
- **Blocks.** Scope of Wave 6; feature later.
- **Owner decision needed.** Yes.

## OD-16. Shadow apply before production

- **Status.** RESOLVED
- **Decision date.** 2026-10-12
- **Decision.** Option (a): staging is the V1 evidence environment. No automatic copy of production and no shadow or restore platform before Wave 9.
- **Source.** the owner's Wave 6 order ("Wave 6: Migration Engine und vollständiger CLI", 2026-10-12, issued as this session's implementation prompt; [G6 record §3](../14-roadmap/gates/6.md#3-owner-decisions-of-the-wave-6-order)).

History:

- **Question.** Should ExponetDB apply production plans to a scratch copy of
  production first?
- **Why it matters.** It catches data-dependent failures (constraint violations
  on real data, long rewrites) that staging misses; it costs time, disk and a
  copy of production data.
- **Options.** (a) not in V1, staging is the shadow; (b) optional per plan using
  a restored scratch copy; (c) mandatory for destructive classes.
- **Recommendation.** (a) in V1; (b) after Wave 9, since restores to scratch
  exist then ([`../04-migrations/analysis.md`](../04-migrations/analysis.md)).
- **Blocks.** Scope of Wave 6; feature later.
- **Owner decision needed.** Yes.

## OD-17. CA strategy for PostgreSQL server certificates

- **Status.** RESOLVED (accepted)
- **Decision date.** 2026-10-07
- **Decision.** Option (a): an ExponetDB-managed PostgreSQL **server** CA per
  installation. The server certificate's key pair is generated on the
  database host by the node agent and never leaves the host (not even
  encrypted); the Control Plane signs a CSR. The PostgreSQL server PKI is
  separate from the agent PKI of [`../07-node-agent/enrollment.md`](../07-node-agent/enrollment.md)
  (the details, lifetimes and the binding to cluster names are designed in
  Wave 5). Given by the owner with the Wave 5 implementation order.

History:

- **Question.** Who issues the TLS server certificates of managed PostgreSQL
  clusters?
- **Why it matters.** An expired certificate takes the platform down; clients
  must trust the issuing CA; rotation must be routine.
- **Options.** (a) ExponetDB-managed CA per installation, issued and rotated by
  the node agent; (b) a separate private CA operated by hand (REOSA's plan:
  825-day certificates and a calendar reminder); (c) public certificates.
- **Recommendation.** (a), with 90-day certificates, automatic rotation planning
  and expiry findings
  ([`../03-database-model/credentials-and-roles.md`](../03-database-model/credentials-and-roles.md)).
- **Blocks.** Wave 5.
- **Owner decision needed.** Yes.

## OD-18. Agent gateway exposure

- **Status.** RESOLVED (accepted)
- **Decision date.** 2026-10-07
- **Decision.** Option (a): in V1 the node gateway listens on the private
  network only; it is not published through Traefik or any public address.
  A host outside the private network needs a new decision (options (b) or
  (c) below). Given by the owner with the Wave 5 implementation order.

History:

- **Question.** Is the node agent gateway reachable only over the private
  network, or also publicly?
- **Why it matters.** Database hosts outside the Exponet private network need a
  path; a public listener increases exposure.
- **Options.** (a) private network only; (b) public endpoint with mTLS and TLS
  passthrough; (c) WireGuard per remote host.
- **Recommendation.** (a) in V1; decide (b) or (c) when the first host outside
  the private network appears
  ([`../01-architecture/control-plane-and-data-plane.md`](../01-architecture/control-plane-and-data-plane.md)).
- **Blocks.** Wave 5.
- **Owner decision needed.** Yes.

## OD-19. ExponetDB license

- **Status.** RESOLVED (accepted)
- **Decision date.** 2026-10-05
- **Amendment (2026-10-23).** The repository is public. The owner replaced the
  proprietary notice with a custom source-available license, the ExponetDB
  Source-Available License 1.0 (`LICENSE`): reading and public forks are
  allowed; production use, commercial use, hosting and private copies need
  the owner's written permission or a commercial license; contributions
  come with a license-back so a commercial license stays possible. It is not
  an open-source license, and no text may call it one. Third-party files keep
  their own licenses (OD-38 still governs the Supabase-derived UI files). The
  owner should have the license checked by a lawyer before relying on it
  commercially. The text below is the original decision.
- **Decision.** ExponetDB stays proprietary, internal, all rights reserved for
  now. No public open-source release in V1. The decision must not make a later
  opening architecturally impossible: no secrets in the repository, and direct
  reuse of third-party source follows the file-specific license rule in
  [`../01-architecture/repositories-and-boundaries.md`](../01-architecture/repositories-and-boundaries.md).

History:

- **Question.** Under which license is ExponetDB's own code?
- **Why it matters.** It determines file headers, third-party notice handling and
  whether code can ever be shared.
- **Options.** (a) proprietary, all rights reserved; (b) source-available;
  (c) open source (for example Apache-2.0).
- **Recommendation.** (a) for now; it keeps every later option open
  ([`../01-architecture/repositories-and-boundaries.md`](../01-architecture/repositories-and-boundaries.md)).
- **Blocks.** Wave 1 (headers, notices).
- **Owner decision needed.** Yes (given on 2026-10-05).

## OD-20. PostgreSQL configuration ownership strategy

- **Status.** RESOLVED (accepted)
- **Decision date.** 2026-10-07
- **Decision.** Option (b): a dedicated ExponetDB-managed include for
  ExponetDB's own parameters (GUCs), replaced atomically by the local
  helper. `ALTER SYSTEM` is not ExponetDB's normal writer. Values found in
  `postgresql.auto.conf` (and in files read later) are detected and shown
  as overrides; foreign entries are never removed automatically. A host
  whose configuration does not include the managed fragment is reported as
  a bootstrap need and the apply is refused; in Wave 5 the local
  administrator adds the include by hand. ExponetDB owns the content of its
  fragment, not the server's whole configuration, and never edits the main
  `postgresql.conf`. Adopting the include remotely later needs a separate,
  explicit decision. Given by the owner with the Wave 5 implementation
  order.

History:

- **Added.** 2026-10-05 (Wave 0 hardening review).
- **Question.** How does ExponetDB own the PostgreSQL configuration it manages on
  agent-managed clusters?
- **Why it matters.** Configuration changes need clear ownership, a readable
  diff, a reliable revert and no silent mixing with changes made by hand. The
  choice decides how `postgres.config.plan/apply` work and how existing hosts
  are adopted.
- **Options.**
  (a) `ALTER SYSTEM` / `postgresql.auto.conf`;
  (b) an ExponetDB-managed include fragment, for example
  `conf.d/99-exponetdb.conf`, explicitly included and replaced atomically by
  the local helper;
  (c) a hybrid or adoption model (for example the fragment for ExponetDB's own
  parameters and a planned adoption step for values found elsewhere).
- **Recommendation.** (b) for ExponetDB's own parameters: clear ownership, a
  clean diff per plan, plan/apply that is easy to follow, an atomic
  file-replacement strategy, simpler revert, no invisible mixing with manual
  `ALTER SYSTEM` changes; the existing `postgresql.conf` stays bootstrap or
  foreign configuration; `pg_file_settings` still validates. Before the decision
  is applied, Wave 5 checks real Debian/Ubuntu/PGDG configuration and the
  PostgreSQL semantics on the hosts. Existing values in `postgresql.auto.conf`
  must be detected and must not be silently overwritten (they are read last and
  would override the fragment)
  ([`../07-node-agent/capabilities.md`](../07-node-agent/capabilities.md)).
- **Blocks.** Wave 5 (configuration capabilities). Not Wave 1.
- **Owner decision needed.** Yes.

## OD-21. Delivery channel for invitations and security notifications

- **Added.** 2026-10-05 (Wave 3A).
- **Question.** Which channel delivers invitations and security
  notifications (lockout, recovery code used, out-of-band recovery, factors
  changed, identity disabled)?
- **Why it matters.** identity.md decides that e-mail is used for
  invitations and security notifications, and that a lockout notifies the
  owners. Wave 3A records every notification truthfully but ships no
  channel: notifications are `unavailable`, invitations report
  `not_configured` and the inviting person passes the link on. Until a
  channel exists, nobody is told about a lockout or a recovery as it
  happens; the audit is the only trace.
- **Options.** (a) an EU-hosted transactional e-mail provider over SMTP
  submission (TLS, credentials as a Coolify secret, the provider sees
  recipient addresses and link-free texts); (b) a provider HTTP API (same
  data, one more client library); (c) no e-mail: notifications stay in the
  Web App only (a person locked out never sees them).
- **Recommendation.** (a): one small, provider-neutral SMTP channel behind
  the existing `NotificationChannel` port; invitation links travel by e-mail
  only when the inviting person chooses it; delivery outcomes stay truthful
  (`sent`, `failed`), never assumed.
- **Blocks.** Production reliance on notifications (before real production
  logins on `db.exponet.cloud` are opened to more than the owner). Not
  Wave 4.
- **Owner decision needed.** Yes (provider and sender domain).
- **Maturation pointer (2026-12-05, not a resolution).** Break-glass no
  longer depends on this decision: decisions
  [D-1 and D-2](../14-roadmap/maturation/decisions.md) of the maturation
  initiative made "never silent" an in-product notification written with the
  grant plus a durable outbox (webhook channel first), and allow an
  acknowledged degraded activation without any external channel. E-mail stays
  behind this decision as a second channel of the same outbox
  (`notify.channels.kind = 'email'`); the other notifications of this entry
  are unchanged.

## OD-22. Authority needed to register a database whose intended tier is unknown

- **Status.** RESOLVED
- **Decision date.** 2026-10-12
- **Decision.** For the registry workflows of Wave 6 and the CLI: the intended tier of a cluster (and of a target) is declared explicitly and checked against `registry.manage` of that tier; a production registration is never allowed with nonprod authority alone. Option (a) of the recommendation, applied to the new workflows; existing Wave 4 rows keep their recorded tier.
- **Source.** the owner's Wave 6 order ("Wave 6: Migration Engine und vollständiger CLI", 2026-10-12, issued as this session's implementation prompt; [G6 record §3](../14-roadmap/gates/6.md#3-owner-decisions-of-the-wave-6-order)).
- **Extended.** 2026-10-13 by the owner in the Wave 8 session: build both
  the declared intended tier on clusters (an additive nullable field in a new
  Control Store bundle) and a tier-aware `registry.manage`
  (`registry.manage:prod` and `registry.manage:nonprod`, like the other tiered
  permissions), so that setting the tier and registering a database of a
  cluster declared `prod` both need production authority. A change to a
  frozen artifact goes through a new version and an ADR, as always.
- **Implemented.** 2026-10-13, Wave 8 part 2 **[DECIDED]**: the bundle
  `01M4V2CT4N8PJ6GZ3YQ1RWK7HD_cluster-declared-tier` adds
  `registry.clusters.declared_tier` (`prod`, `nonprod`, NULL while
  undeclared); `POST /clusters/{id}/declared-tier` plans
  `registry.cluster.declare_tier` (production authority whichever value);
  the cluster view shows `declaredTier`. Every `registry.manage` action
  has a registry tier ([authorization.md §5.1](../08-auth-and-security/authorization.md#51-the-registry-tier-of-registrymanage-od-22)):
  registering a database of a cluster declared `prod` needs production
  authority whatever environment; on a cluster declared `nonprod` the
  environment decides; an **undeclared cluster counts as `prod`** (this
  decision's rule for an unknown tier, fail closed). Production authority
  is a role binding that spans or holds the production tier (`global`,
  `product`, `project`, or an environment or target binding of a
  production environment) and, for the CLI, a grant whose tiers include
  `prod`. Existing bindings are unchanged and keep their access.
  **Deviation from the wording "`registry.manage:prod` and
  `registry.manage:nonprod`" (owner to confirm):** no new OAuth scope
  strings were added, because the frozen bundle `oauth-delegation`
  verifies the stored scope catalog exactly (four `:prod` and four
  `:nonprod` scopes, fifteen with explicit consent) and a new row would
  fail that frozen verification on every new installation; the grant's
  tier restriction carries the delegated tier. Adding the tiered scope
  strings needs an owner decision on a new verification version (an ADR).

History:

- **Added.** 2026-10-07 (G4 review finding F5, recorded with the G4
  acceptance; [G4 gate record §9.2](../14-roadmap/gates/4.md#92-findings-and-their-disposition)).
- **Question.** Should registering a database (`target.register`) require
  the authority of a tier declared for its cluster or for the database
  itself, rather than only the tier of the environment it is placed in?
- **Why it matters.** `target.register` is authorized by the tier of the
  path it creates. A person who holds `registry.manage:nonprod` only can
  place an unplaced database of a registered cluster (one named
  `app_production`, say) under a nonprod environment; nonprod rules
  (policy, approvals, agent writes) then govern it. The registry cannot
  know a database's intended tier before registration. The G4 checklist
  items hold (markers, Control Store and foreign-installation refusal);
  this is an authorization gap around them, not one of them, and it is
  recorded here instead of being waived.
- **Options.** (a) a declared intended tier per cluster (optionally per
  database), set with `registry.manage` of that tier; registering any
  database of a cluster declared `prod` needs `registry.manage:prod`
  whatever environment it is placed in; (b) every registration of a
  database on a cluster that already hosts a production target needs
  `registry.manage:prod`; (c) keep the current rule and rely on review of
  the registration audit.
- **Recommendation.** (a): the tier becomes a registry fact with its own
  authority, consistent with "production is its own tier" (principle 6);
  (b) is a stopgap that misses a cluster's first production database.
- **Blocks.** Registrations by people who hold nonprod authority only on
  clusters that host production data; Wave 5 or 6 (a contract and Control
  Store change: a new, additive bundle). Not G4.
- **Owner decision needed.** Yes.

## OD-23. Node trust model (Wave 5)

- **Added.** 2026-10-07 (Wave 5 Phase 0; [ADR-0024](../01-architecture/adr/0024-node-trust-model.md), [G5 record](../14-roadmap/gates/5.md)).
- **Question.** Accept the trust model of ADR-0024 §1 to §3, which changes
  accepted baseline decisions of `07-node-agent`?
- **Why it matters.** As accepted, an agent learns its job-signing keys from
  the gateway at enrollment, so a compromised gateway chooses the keys a new
  agent trusts and can then forge any job for it; secrets would cross the
  TLS-terminating gateway in plaintext; results are unsigned; the
  gateway-held issuing CA can mint any node. The baseline's own claim
  ("the gateway cannot forge or alter jobs") does not hold.
- **Options.** (a) ADR-0024 as proposed: the token carries the job-key
  fingerprints (out-of-band anchor); the host generates long-term signing
  and encryption keys bound through a token-derived key only the worker
  holds; node results are signed (`nr1`); secrets are sealed to the node with
  HPKE (`ns1`); the agent PKI is Ed25519 with EKU separation; the PostgreSQL
  server CA is worker-held. (b) As (a), but job-key statements signed by the
  offline root (one offline ceremony per key rotation). (c) Keep the
  baseline and record the gateway as trusted for first contact (weaker than
  the baseline claims).
- **Recommendation.** (a); (b) stays the upgrade path.
- **Decision.** 2026-10-07, by the owner in the Wave 5 session: **option
  (a)**, ADR-0024 §1 to §3 as proposed. ADR-0024 is accepted.

## OD-24. Job identity and retries (Wave 5)

- **Added.** 2026-10-07 (Wave 5 Phase 0; [ADR-0024 §4](../01-architecture/adr/0024-node-trust-model.md)).
- **Question.** How are re-dispatch and retries identified?
- **Why it matters.** The accepted protocol says both "a `jobId` executes at
  most once" and "retries are new attempts of the same job id"; with a
  journal that records `claimed`, a re-dispatch after a lost claim is either
  refused or executed twice depending on the reading.
- **Options.** (a) One envelope per `jobId`, executed at most once; a
  re-dispatch repeats the identical envelope; an operation retry is a new job
  (`attempt + 1`, signed, informational), only for idempotent capabilities
  by an explicit decision. (b) `(jobId, attempt)` as the execution key
  (rejected by the Wave 5 order).
- **Recommendation.** (a).
- **Decision.** 2026-10-07, by the owner in the Wave 5 session: **option
  (a)**, ADR-0024 §4.

## OD-25. Evidence environment for systemd (Wave 5)

- **Added.** 2026-10-07 (Wave 5 Phase 0; [G5 record §5](../14-roadmap/gates/5.md#5-evidence-environment-od-25)).
- **Question.** Where does G5 get real systemd evidence on Ubuntu 24.04?
- **Options.** (a) a privileged, disposable Ubuntu 24.04 container running
  systemd as PID 1 in the session or in CI; (b) a VM or self-hosted runner
  the owner provides (no production data, reachable only by CI); (c) both:
  (a) during development, (b) for the G5 record.
- **Recommendation.** (c); without (b) the systemd items may end `NOT PROVEN`
  if (a) is not accepted as real systemd evidence.
- **Decision.** 2026-10-07, by the owner in the Wave 5 session: **option
  (c)**. The container serves development; the G5 record needs the owner's
  VM or runner, and the systemd items stay `NOT PROVEN` until it exists.

## OD-26. Who may read a plan or an operation (`read_of_kind`)

- **Status.** RESOLVED
- **Decision date.** 2026-10-12
- **Decision.** Option (c) within the existing subject limits: `plan.get`, `operation.get` and `operation.list` need the read permission of the kind's domain (`targets.read` for target and registry kinds, `migrations.read` for migration kinds, `nodes.read` for node and cluster kinds, `access.read` for access kinds, `backups.read` for backup and restore kinds) at a scope that covers the plan's or operation's subject, with the delegated scope of that permission and the grant's restrictions; holders of `plans.approve` at a scope covering the subject may read the plans and operations they could approve. The creator reads through the same rule with their current identity, scope and delegation; holding a plan or operation id grants nothing. `plans.approve` on one project opens nothing of another. Lists filter by these rules before pagination.
- **Source.** the owner's Wave 6 order ("Wave 6: Migration Engine und vollständiger CLI", 2026-10-12, issued as this session's implementation prompt; [G6 record §3](../14-roadmap/gates/6.md#3-owner-decisions-of-the-wave-6-order)).

History:

- **Added.** 2026-10-07 (Wave 5 Phase 5; [G5 record](../14-roadmap/gates/5.md), [`control-plane.md` §9](../07-node-agent/control-plane.md#9-capability-operations)).
- **Question.** Which read permission and scope govern `GET /plans/{planId}`,
  `GET /operations/{operationId}` and `GET /operations` for each operation
  kind? The action catalog says `read_of_kind` (the read scope of the plan's
  or operation's kind) without naming the read permission of a kind, so the
  three routes have had no handler since Wave 2.
- **Why it matters.** Capability operations through a node (Wave 5) end
  asynchronously: a person sees the acceptance in the `plan.apply` response
  and the node's observations, but not the operation's final apply and
  verification outcome over REST. The Web App (Wave 8) needs these reads.
- **Options.** (a) The kind's own domain read permission: `targets.read` for
  target and registry kinds, `migrations.read` for migration kinds,
  `nodes.read` for node and cluster kinds, `access.read` for `access.*`,
  `backups.read` for backup and restore kinds; the creator of a plan may
  also read it. (b) The permission that planned the
  kind (`nodes.plan`, `registry.manage`, …), so only who may plan it may read
  it. (c) As (a), and `plans.approve` holders may read every plan.
- **Recommendation.** (c): reads follow the domain, and approvers must see
  what they approve.
- **State before the decision.** Open until 2026-10-12; until then the
  operation outcome was visible in the Control Store and the audit chain only.

## OD-27. Moving the agent gateway to a new address

- **Added.** 2026-10-08 (Wave 5 Phase 6; [G5 record](../14-roadmap/gates/5.md), [`control-plane.md` §9.8](../07-node-agent/control-plane.md#98-job-key-rotation-nodeconfigupdate)).
- **Question.** How does an installation move its private agent gateway to a
  new address and server name (the move to `exponet-01`,
  [`deployment.md` §7](../12-operations/deployment.md#7-later)) without
  losing a node?
- **Why it matters.** The agent supports a new gateway address in
  `config.update@1` and connects to it at its next reconnect, pinning the
  same root. But `node-pki init` records one address and server name, the
  gateway mints its TLS certificate for that one name, and a node told the
  new address before the gateway answers to it, or one that misses the
  update, is cut off until a local operator re-enrolls it. Wave 5 therefore
  changes job keys only and always sends `gateway: null`.
- **Options.** (a) A `node-pki gateway --add <url> --server-name <name>`
  command records a second address; the gateway certificate names both
  server names during the move; `node.config.update` sends the new address
  to each node and verifies it by the node's next hello on the new
  listener; the old name is dropped once no live node uses it. (b) Re-enroll
  every node against the new gateway (no new mechanism; every node needs a
  local operator and a new token). (c) Keep the gateway's address stable
  (a DNS name that moves with it) and never change the server name.
- **Recommendation.** (c) for the planned move, since it needs nothing new
  when the server name stays; (a) when a name must change.
- **Decision.** Open; for the owner. Not a Wave 5 blocker.

## OD-28. Node exports stored before the confidentiality correction

- **Added.** 2026-10-08 (Wave 5 correction F1; [`capabilities.md` §6](../07-node-agent/capabilities.md#6-confidentiality-of-node-exports-wave-5-correction-f1), [G5 record](../14-roadmap/gates/5.md)).
- **Question.** What happens to the node statements (`nodes.jobs.completion`
  and the signed arguments in `nodes.jobs.envelope`), observations
  (`nodes.observations.result`) and plan bodies (`operations.plan_bodies`)
  that a retired capability major stored before the correction? They can
  hold host values the node did not classify: configuration and role
  settings (a token in a custom parameter, a password in
  `primary_conninfo`), `pg_hba` options (`ldapbindpasswd`,
  `radiussecrets`), PostgreSQL error text and log lines.
- **Why it matters.** The corrected code serves none of them (quarantine,
  fail closed), but they stay in the Control Store and in every backup of
  it. The tables are append-only, a statement is node-signed (`nr1`) and a
  plan body is bound to its plan hash, so scrubbing them is an irreversible
  change of evidence that only the owner may authorize; the audit chain is
  never rewritten. A value already exported cannot be un-exported: only
  rotating the credential it held removes the exposure.
- **Options.** (a) Keep the rows quarantined and unchanged; rotate every
  credential a retired major may have exported. (b) As (a), and scrub the
  stored bodies once with the owner-run procedure, which records for each
  scrubbed row the SHA-256 of the original body and the procedure's version
  (provenance), keeps the row and its identifiers, and leaves the audit
  chain untouched. (c) Delete the affected rows (breaks the evidence links
  of operations and the append-only guarantees; not recommended).
- **Recommendation.** (b) on an installation that ran Wave 5 before the
  correction; nothing to do on one that did not (no retired major ever ran).
- **Procedure.** Ready, not run anywhere: a read-only census and the scrub
  of option (b) (`packages/nodes/maintenance/od28/`, [`node-runbook.md` §10](../12-operations/node-runbook.md#10-od-28-node-exports-stored-before-the-correction-owner-only)),
  proven on a fixture store with canary values
  (`apps/server/test/od28-remediation.int.test.ts`: no table holds the
  canary afterwards, current rows and the audit chain are unchanged, every
  bundle's verification passes, a second run changes nothing). Since the
  correction no new such row is stored: the agent parks statements an
  earlier release held, and the gateway refuses a retired major's
  completion ([`capabilities.md` §6](../07-node-agent/capabilities.md#6-confidentiality-of-node-exports-wave-5-correction-f1)).
- **Decision.** Resolved 2026-10-12 at the G5 acceptance: the owner adopted the recommendation. Nothing to do on the owner's installation, which ran Wave 5 only after the corrections ([deployment record](../12-operations/deployments/2026-10-12-app-01-wave6.md)); where such rows exist the procedure above applies and they stay quarantined until then.

## OD-29. Node changes by machine callers through MCP (G5 follow-up F9)

- **Status.** RESOLVED
- **Decision date.** 2026-10-12
- **Decision.** Option (c) for Wave 7: no MCP tool plans or applies a node change. `node_plan` is not listed in `exponetdb.mcp/v1`; `nodes_list` and `node_status` (reads) are. REST and the CLI keep their Wave 5 behavior (service accounts with `nodes.plan` and `nodes.operate:nonprod` may plan and apply nonprod node changes there). A later wave that wants node planning over MCP brings this question back with option (a) or (b) and a policy rule.
- **Source.** the owner's Wave 7 order (2026-10-12), confirmed by the owner in the session on 2026-10-12 as an entry condition of Wave 7 ([G7 record §3](../14-roadmap/gates/7.md#3-owner-decisions-of-the-wave-7-order)).

History:

- **Added.** 2026-10-12, from [G5 record §11.2](../14-roadmap/gates/5.md#11-acceptance-2026-10-12) item 16 (finding F9 of the Wave 5 correction order), an entry condition of Wave 7.
- **Question.** May service accounts and MCP clients holding `nodes.plan` and
  `nodes.operate:nonprod` plan and apply nonprod node changes (including
  `pg_hba` and critical roles) without an approval?
- **Options.** (a) yes, as implemented in Wave 5; (b) an approval for
  critical classes on nonprod (a new policy rule); (c) never through MCP.
- **Recommendation.** (c) for Wave 7.

## Decisions of the Wave 7 order (2026-10-12)

The owner's Wave 7 order listed fourteen proposed decisions that bind when the
order is issued unchanged; the owner issued it unchanged and confirmed OD-13
and F9 in the session. **[DECIDED]** 2026-10-12, source: the Wave 7 order
([G7 record §3](../14-roadmap/gates/7.md#3-owner-decisions-of-the-wave-7-order)).
OD-13 (decision 1) and OD-29 (decision 6, the F9 entry condition of Wave 7: no node planning through MCP) are above; the others:

| # | Topic | Decision |
|---|---|---|
| 2 | Tool scope of Wave 7 | the tools of the Wave 7 part of `exponetdb.mcp/v1` ([`tool-catalog.md`](../05-mcp/tool-catalog.md)); the Wave 9 tools stay unlisted; `node_plan` follows OD-29 |
| 3 | Protocol versions and the legacy promise | modern `2026-07-28`; legacy `2025-11-25` and `2025-06-18`; `2025-03-26` and `2024-11-05` are refused with the supported versions named. The specification sets no sunset date for a revision; ExponetDB's own promise (legacy removed no earlier than twelve months after an announcement and only after checking the client matrix) is the owner's and is stated so in [`versioning.md`](../01-architecture/versioning.md) |
| 4 | Legacy session model | stateless: no `Mcp-Session-Id` is issued or returned; the approval link is always in the result for legacy clients; no legacy URL elicitation |
| 5 | Approval link and the G7 wording | `approvalUrl` is `<public origin>/approvals#operation=op_…` (the existing page, ADR-0026); the gate wording "land on the plan review page" can only be met literally with Wave 8: the G7 record lists it as partial by design and the owner decides at G7 |
| 7 | Redirect URIs with a custom scheme | no loosening of the Wave 3B rule (`https` or loopback `http`, exact match); a narrow mechanism is proposed to the owner and not built without a decision |
| 8 | Tasks extension | not in Wave 7; the operation is the durable handle with polling |
| 9 | Rate limits and bounds | token bucket per grant (per identity twice the rate), in process: reads 20/s (burst 100), plan creation 2/s (burst 5), apply 1/s (burst 2), data reads 5/s (burst 10); concurrent data reads at most 2 per grant, 3 per target, 8 overall (agents at most 2 per target and 6 overall, so agents alone never hold every slot; owner, 2026-10-13); concurrent streams at most 4 per grant; header and body read 10 s and 30 s, a whole request 90 s; numbers in one configuration table, tested and documented |
| 10 | Standing-access findings | producer in Wave 9, "last used" display in Wave 8; Wave 7 records the last use per grant only |
| 11 | The target flag `protected` | removed from [`staging-production-policy.md`](../04-migrations/staging-production-policy.md); nonprod applies by agents need no approval (as implemented since Wave 6) |
| 12 | Evals with a model | optional: the harness and tasks are delivered; the owner runs them with their own key; without model access the run is `NOT RUN` |
| 13 | The acceptance branch | Wave 7 is based on `fix/g5-g6-acceptance-record` (`c701e2e`), which the owner pushed on 2026-10-12; its commits are not changed |
| 14 | GA of `/api/v1` | not declared in Wave 7; a readiness report is delivered and the owner decides at G7 |

## Open decisions of the Wave 7 follow-up (2026-10-13)

An external agent tested the live endpoint on 2026-10-13 against an empty
registry; the findings were checked against the repository. The items that
needed no decision are in the follow-up change of the same date (branch
`feat/mcp-refusal-contract`); the eight below need the owner. G7 itself is
not touched by it.
Nothing here is decided and, except where an entry says it is already built,
nothing is implemented. Line references are to commit `1966cf4`.

## OD-30. Request id in every tool result

- **Added.** 2026-10-13 (Wave 7 follow-up).
- **Question.** Does every `tools/call` result, success or refusal, carry the
  request id of the server log?
- **Why it matters.** [`error-model.md`](../02-control-plane/error-model.md)
  §1 gives the request id to refusals. A successful read left no id the
  caller could quote, so an operator could not find that call in the log.
- **Status of the code.** Already built by `4755298` (merged before this
  follow-up): every result carries `_meta["cloud.exponet.db/requestId"]` and
  ends with the server line `Request req_…, N ms.`
  (`apps/server/src/interfaces/mcp/server.ts`, `timed`). `_meta` on a result
  is the specification's own extension point in both served revisions (M-5 of
  the [protocol baseline](../05-mcp/protocol-baseline.md) already puts
  `io.modelcontextprotocol/serverInfo` there); the output schemas are
  unchanged, so no tool version moved.
- **Options.** (a) keep both: `_meta` for programs, the last line for models
  that read only the text; (b) `_meta` only; (c) refusals only, as before.
- **Recommendation.** (a). The line costs one text line and is the only form
  a model that ignores `_meta` can quote to its person.
- **Blocks.** Nothing. **Owner decision needed.** Yes, to confirm what is built.

## OD-31. Duration of a tool call in its result

- **Added.** 2026-10-13 (Wave 7 follow-up).
- **Question.** May a result carry how long the call took, and which results?
- **Why it matters.** A duration helps a model and a person see a slow read.
  It is also a clock: the existence floor
  (`apps/server/src/interfaces/existence.ts`, one time class for "not
  there") exists so the timing of a refusal says nothing about what exists.
- **Status of the code.** Built by `4755298`, wider than the recommendation
  below: `_meta["cloud.exponet.db/durationMs"]` and the number in the last line
  are on **every** result except a "not there" answer (`*_NOT_FOUND`), which
  carries the request id only. A refusal such as `PERMISSION_DENIED` or
  `VALIDATION_FAILED` therefore carries an exact duration. The spec of the
  result envelope allowed none. `durationMs` also exists on `sql_explain`
  results (`packages/contracts/src/rest/resources.ts`).
- **Options.** (a) as built; (b) durations on successful reads only, never on a
  refusal; (c) none.
- **Recommendation.** (b). A refusal that is not a "not there" answer still
  runs the authorization path, and its exact duration is a measurement of that
  path that a caller can repeat; a successful read's duration is the caller's
  own business.
- **Blocks.** Nothing. **Owner decision needed.** Yes. A change touches
  `timed` in `server.ts`, its tests and the replay transcripts, not the tool
  digests.

## OD-32. Concealment of servers and clusters

- **Added.** 2026-10-13 (Wave 7 follow-up).
- **Question.** Does a caller who may not see a server or a cluster get the
  same answer as for an unknown one?
- **Why it matters.** [`error-model.md` §4](../02-control-plane/error-model.md)
  conceals a hidden object like an unknown one. The engine does it for targets
  and for the registry levels above them (`CONCEALED_LEVELS`: product, project,
  environment, `packages/auth/src/authorization/engine.ts:110`); servers and
  clusters are not in the set. An unknown server id answers `NOT_FOUND`
  (`subject_unresolved`, `engine.ts:679`); an existing one the caller cannot
  read answers `PERMISSION_DENIED` (`engine.ts:749`). The difference tells a
  caller that an id exists.
- **Options.** (a) add `server` and `cluster` to the concealed levels; (b)
  leave: the ids are random (80 bits), so an id is learned only from a
  response the caller was entitled to; (c) conceal only for MCP and agent
  callers.
- **Recommendation.** (a). The cost is one set entry and its tests, the rule
  stays uniform, and (b) is the position the R2 decision (2026-10-07) moved
  away from for targets. This is a security decision; no code is changed
  before the owner answers.
- **Blocks.** Nothing. **Owner decision needed.** Yes.

## OD-33. Session ids in the audit view

- **Added.** 2026-10-13 (Wave 7 follow-up).
- **Question.** Is a `ses_` id a public identifier or a secret, and does the
  audit store and show it raw?
- **Why it matters.** The documents disagree. [`audit.md`](../02-control-plane/audit.md)
  shows `client.sessionId` (`ses_…`) in the envelope but says "session ids in
  raw form never appear"; [`secrets.md`](../08-auth-and-security/secrets.md)
  says session ids are stored as "hashes only", while
  [`resources.md`](../06-rest-api/resources.md) lists "public `ses_` ids" in
  `GET /me/sessions`. The code writes the raw `ses_` id of a Web App caller
  into the audit event (`packages/application/src/application.ts`,
  `denialParties` and `readParties`), the schema accepts it
  (`packages/contracts/src/audit.ts`, `sessionId: entityId('ses')`) and the
  read view projects it. The session **token** (the cookie secret) is stored
  only as a hash (`packages/auth/src/sessions.ts`, `token_hash`); a `ses_` id
  alone grants nothing. Audit rows are immutable, so historic raw values stay.
- **Options.** (a) `ses_` is a public identifier, not a credential: keep the
  raw id, and correct the two statements that say "session id" where they mean
  the session token; (b) new events record only a keyed hash of the id (a new
  audit member, so a new schema version through an ADR, because events are
  hashed as they are shaped), and the read view masks the historic raw values
  and shows the hash for listed sessions; (c) drop `sessionId` from the audit.
- **Recommendation.** (b), after the owner states that a `ses_` id is not
  public (then (a) is wrong); if the owner calls it public, (a) is enough and
  costs documents only. Either way the three statements are fixed with the
  decision; they are left alone until then.
- **Blocks.** Nothing. **Owner decision needed.** Yes.

## OD-34. Classification and audit of `drift_check`

- **Added.** 2026-10-13 (Wave 7 follow-up).
- **Question.** Is a drift check a read or a write of ExponetDB's own records,
  and is it audited?
- **Why it matters.** `drift_check` writes `observation.drift_checks`,
  `observation.schema_snapshots` and `observation.findings` in one
  transaction (`packages/diagnostics/src/drift.ts`, `snapshots.ts`,
  `findings.ts`) and changes no database. Its action `drift.check` has
  class `read` and effect `control_record` (`packages/contracts/src/actions.ts`,
  `record(...)`), its scope is `schema.read`, which the schema tools share, and
  `isWriteScope` (any effect other than `read`) makes the consent flow treat
  `schema.read` as a write scope: re-authentication when production is chosen
  (`packages/auth/src/oauth/consent.ts`). The write leaves no audit event, and
  [`audit.md`](../02-control-plane/audit.md) is silent on record writes. The
  consent page and the tool descriptions now say what it does
  ([`tool-catalog.md` §2](../05-mcp/tool-catalog.md)).
- **Options.** (a) keep: it is a read of the target with a cache in the
  Control Store; document that explicitly; (b) a scope of its own for the
  record-writing action (and an audit event for record writes), so a grant
  that only reads schemas never writes; (c) do not persist the result of an
  agent's check.
- **Recommendation.** (b), or (a) with the semantics written down. Under (b)
  `drift_check` leaves `schema.read` (a grant that holds it loses the tool
  until it is consented again), the tool definition changes (a new
  `toolVersion` and pin) and `audit.md` gains the event.
- **Blocks.** Nothing. **Owner decision needed.** Yes.

## OD-35. A grant describing itself over MCP

- **Added.** 2026-10-13 (Wave 7 follow-up).
- **Question.** May an MCP client learn which scopes, tiers, expiry and grant
  it holds?
- **Why it matters.** No MCP tool or resource says it
  ([`tool-catalog.md` §11, §12](../05-mcp/tool-catalog.md)); the REST route
  `GET /me/grants` (`resources.md`) and the CLI `whoami` exist outside MCP. An
  agent that is refused for a scope can only guess what it holds. Since
  `4755298` an empty `targets_list` names the grant's scopes (the one place).
- **Options.** (a) a read-only resource `exponetdb://me/grant` with the scopes,
  the grant id, the expiry and the client kind of the calling grant, and no
  list of other grants and no project names of a restricted grant; (b) a tool
  (a new tool, so a pin and a rate class); (c) nothing.
- **Recommendation.** (a): a resource needs no tool pin, shows only what the
  caller already holds, and is cacheable `private`.
- **Blocks.** Nothing. **Owner decision needed.** Yes.

## OD-36. The `toolCallMs` limit

- **Added.** 2026-10-13 (Wave 7 follow-up).
- **Question.** Is a tool call bounded at 50 s, or only the request at 90 s?
- **Why it matters.** `MCP_REQUEST_LIMITS.toolCallMs` (50 s,
  `packages/contracts/src/mcp/protocol.ts`) is declared but not enforced
  ([`client-matrix.md`](../05-mcp/client-matrix.md) item 8); the edge's
  deadline is `requestTimeoutMs` (90 s). A declared number nothing uses is a
  promise a reader may rely on.
- **Options.** (a) enforce it: a tool call ends at 50 s with the same answer
  as the 90 s deadline (a read ends; an accepted operation continues); (b)
  remove the declaration and the document line; (c) keep it as documentation.
- **Recommendation.** (b) unless a client is known to time out between 50 s
  and 90 s: every slow path has its own bound (`operation_get` waits at most
  20 s, a data read its 60 s statement timeout).
- **Blocks.** Nothing. **Owner decision needed.** Yes.

## OD-37. The lab client under open registration

- **Added.** 2026-10-13 (Wave 7 follow-up).
- **Question.** What does "the lab client is approved once by its owner" mean
  now that the default is open registration?
- **Why it matters.** The [G7 record](../14-roadmap/gates/7.md) (decisions of
  2026-10-13) keeps the lab client "as built": it "registers like any client
  and is approved once by its owner with a passkey (OD-5 (a), no silent
  pre-trust)". Since the same day the default is
  `EXPONETDB_OAUTH_CLIENT_REGISTRATION=open` (`apps/server/src/config/env.ts`,
  [OD-5](#od-5-mcp-client-registration-policy)): a new client is approved
  **automatically**, and the person still signs in and consents. The sentence
  describes `review` and is wrong under the default.
- **Options.** (a) correct the sentence: under `open` the lab client is
  approved automatically and its owner consents with a passkey; (b) run the
  lab with `review` so that an administrator still approves its client
  explicitly; (c) a lab-only approval path (the owner rejected it on
  2026-10-13).
- **Recommendation.** (a) for the record, and (b) for a lab that wants to
  exercise the explicit approval, which the owner test package then says.
- **Blocks.** The wording of the G7 record only. **Owner decision needed.**
  Yes.

## OD-38. License basis of copied Supabase UI files

- **Number.** Named OD-30 in the Wave 8 order and in `davdxpx/ExponetDB#24` until the merge with `main`, where the Wave 7 follow-up had taken OD-30 to OD-37 the same day.

- **Added.** 2026-10-13 (Wave 8 Phase 0, [ADR-0030](../01-architecture/adr/0030-supabase-ui-source-adoption.md)).
- **Question.** Which license governs a file copied from Supabase's
  `packages/ui`, `packages/ui-patterns` or `packages/config`: the
  repository's Apache-2.0, or the MIT that each package declares in
  `package.json` without a license file?
- **Why it matters.** The obligations differ in form (Apache-2.0 §4: the
  license text, retained notices, prominent change notices; MIT: the
  copyright and permission notice). The source does not settle it: there is
  no `NOTICE` and no package license file, and shadcn/ui-derived files carry
  no notice of their own.
- **Options.** (a) comply with the superset: ship the Apache-2.0 text, keep
  "Copyright 2024 Supabase", mark every file as modified in its header, and
  also ship the MIT notice text; (b) treat the MIT declaration as governing
  and ship only the MIT notice; (c) ask Supabase for a statement.
- **Recommendation.** (a): it satisfies either reading and costs one header
  line per file plus three license texts.
- **Blocks.** Release of the Wave 8 Web App (the copy work proceeds under
  (a) meanwhile; if the owner does not accept it, the abort criterion of
  Wave 8 applies).
- **Owner decision needed.** Yes.
- **Files flagged by the file-specific reviews** (Wave 8 Phases 2 to 4;
  each register row names the point):
  - `packages/tokens/src/utilities.css`: its source comment says the
    shimmer utility inlines shadcn/ui's; MIT (shadcn/ui) is applied.
  - `packages/ui-patterns/src/date-picker/date-picker.tsx`: the composition
    follows shadcn/ui's documented date-picker example; MIT (shadcn/ui) is
    listed as a precaution.
  - `packages/ui-patterns/src/multi-select/multi-select.tsx` and its test:
    names and Backspace behavior look like the community "shadcn-extension"
    multi-select (MIT); the source carries no notice and the shallow source
    history cannot confirm it. State, markup, keyboard handling and ARIA
    were rewritten. Question for the owner: add a notice for that project
    to `THIRD_PARTY_NOTICES.md`, or rewrite the component from scratch.
  - Handled without a question: `packages/ui/src/lib/clipboard.ts` (its
    source credited a blog post of unknown license: rewritten natively, not
    a copy) and `packages/ui-patterns/src/info-tooltip.tsx` (an inline icon
    path that looked like Heroicons was replaced).

## OD-39. Hosting of the design-system app

- **Number.** Named OD-31 in the Wave 8 order until the merge with `main` (see OD-38).

- **Added.** 2026-10-13 (Wave 8 Phase 0).
- **Question.** Where, if anywhere, is `apps/design-system` (a static site
  with guidance, demos and an agent-readable index) published?
- **Why it matters.** The documents name the app but no host. Publishing it
  adds a deployable resource; not publishing it keeps it a repository tool.
- **Options.** (a) not deployed: built and checked locally (and in CI once
  a runner starts); agents read its Markdown index from the repository;
  (b) a separate static resource on `app-01` behind the same sign-in;
  (c) served by `serve` under a path of the Web App.
- **Recommendation.** (a) until somebody outside the repository needs it;
  (c) would put demo code in the product's origin.
- **Blocks.** Publishing the app; not G8.
- **Owner decision needed.** Yes.

## OD-40. The SQL editor component under the Web App's CSP

- **Number.** Named OD-32 in the Wave 8 work until the merge with `main` (see OD-38).

- **Added.** 2026-10-13 (Wave 8 Phase 1, the CSP and library spike; [G8 record §5.1](../14-roadmap/gates/8.md#51-phase-1-tooling-server-seam-spike)).
- **Question.** Which editor powers the SQL section (query and draft modes)
  and the text diff viewers, given that the Web App's CSP stays
  `script-src 'self'; style-src 'self'` (order D9)?
- **Why it matters.** The order planned Monaco and said: if it cannot work
  without relaxing `style-src`, or a different editor strategy is forced,
  ask the owner. The spike measured, in Chromium 141 under the exact policy:
  Monaco 0.57.0 creates `<style>` elements in `createStyleSheet()` (no
  option for constructable stylesheets) and writes `style="…"` through
  thirteen `innerHTML`/`insertAdjacentHTML`/`setAttribute('style')` sinks;
  unpatched it is degraded (no syntax colors, no glyph font, selections and
  the diff layout broken, 160 and 106 violations); with three build-time
  patches to its own modules it reaches zero violations, but the patches
  fork Monaco internals and its bundle carries a 6.9 MB TypeScript worker.
  CodeMirror 6 mounted inside a shadow root uses constructable stylesheets
  and reaches zero violations with no patch (editor, completion, search,
  merge view).
- **Options.** (a) CodeMirror 6 in a shadow root; (b) Monaco with the
  build-time patches, re-verified on every Monaco upgrade; (c) Monaco
  unpatched with a relaxed `style-src` (`'unsafe-inline'` for styles):
  rejected by the order's default D9 and the threat model.
- **Recommendation.** (a): it keeps the policy, needs no fork, is smaller,
  and the editor sits behind an interface in `packages/ui-data`, so (b)
  stays possible later.
- **Blocks.** Nothing until the SQL section (Phase 11); the session builds
  on (a) behind the interface meanwhile and changes course if the owner
  chooses (b).
- **Owner decision needed.** Yes.
- **Status.** RESOLVED
- **Decision date.** 2026-10-13
- **Decision.** Option (a). The owner asked for the SQL editor to be built on
  the same infrastructure and in the same way as Supabase's; asked whether
  that meant Monaco with a relaxed CSP, a patched Monaco or CodeMirror built
  like Supabase's editor, the owner chose CodeMirror built like Supabase's
  editor: the same workflow and look (query tabs, completion, formatting,
  run and results grid, shortcuts), CodeMirror 6 in a shadow root behind the
  editor interface of `packages/ui-data`, and the CSP of D9 unchanged.
- **Source.** the owner, in the Wave 8 session on 2026-10-13
  ([G8 record §3](../14-roadmap/gates/8.md#3-owner-decisions-of-the-wave-8-order)).

## OD-41. Connection details for people without `registry.manage`

- **Added.** 2026-10-20 (Wave 8 completion, Studio parity audit;
  [`../11-ui/studio-parity.md`](../11-ui/studio-parity.md)).
- **Question.** May people who read a target (`targets.read`) but do not
  administer the registry see how to reach its database: endpoint host,
  port, database name and TLS server name (never a credential), as Studio's
  Connect sheet shows them?
- **Why it matters.** Applications connect to databases directly, never
  through ExponetDB, so the people who configure them need the address; but
  [`resources.md`](../06-rest-api/resources.md) shows endpoint addresses
  only to `registry.manage`, and an address list of production databases
  helps an attacker map the fleet. The Wave 8 completion builds a secret-free
  Connect panel for registry administrators only (URI and `psql` line with a
  password placeholder, `sslmode=verify-full`).
- **Options.** (a) keep: registry administrators only; (b) a new read
  `GET /targets/{id}/connection` for `targets.read` on every tier; (c) (b)
  for non-production tiers only. Each option leaves the CA certificate that
  `verify-full` needs ([OD-17](#od-17-ca-strategy-for-postgresql-server-certificates))
  to the operator's channel.
- **Recommendation.** (a) until a consumer team asks, then (c).
- **Evidence (maturation UXT-1 F-04, 2026-12-05).** In the walkthrough a
  developer bound to staging could not find out how their application
  connects to staging: the Connect sheet's "Direct connection" and
  "Application" tabs were locked ("Only registry administrators can see
  endpoint addresses"), with no definition of who that is (the roles
  `owner` and `admin` hold `registry.manage`) and no way to ask. This is the
  "consumer team asks" condition of the recommendation. The maturation
  session MIG did not implement a change: this entry is still the owner's.
- **Updated recommendation (MIG, 2026-12-05).** (c): a new read
  `GET /targets/{id}/connection` (action `target.connection.get`,
  `targets.read` at the target, **nonprod tier only**; production keeps
  `registry.manage`) answering the non-secret facts of the target's live
  placement: endpoint host and port per endpoint kind, database name, TLS
  server name and the `sslmode` the product expects, pooler mode and login
  suffix; never a credential, and never for an observed target's observer
  login. The refusal on production (and for anyone without the read) names
  the roles that can see it (`owner`, `admin`) and says to ask one of them;
  the driver settings that need no address (TLS mode, pooler mode, the
  `psql` and URI templates with placeholders) are shown to every reader
  (Web App, WEB-1). Until the owner decides, the refusal text is the only
  change, and it belongs to the Web App and to the structured refusal work
  of the AGT session (`PERMISSION_DENIED` names no permission or role
  today).
- **Blocks.** A Connect panel for readers who are not registry administrators.
- **Owner decision needed.** Yes.

## OD-42. How the read-only table browser reads rows

- **Added.** 2026-10-20 (Wave 8 completion, Studio parity audit).
- **Question.** Studio's most used page is the table editor. ExponetDB has
  no row editing, but a read-only browser of a table's rows is in reach: does
  the Web App build the `SELECT` and send it through the existing data-read
  query endpoint, or does a typed rows endpoint build it on the server?
- **Why it matters.** Through the query endpoint there is one data-read
  path: the server parses and admits the statement, masks sensitive
  columns, caps rows and bytes and audits each read; the browser only quotes
  catalog identifiers and passes filter values as bind parameters. A typed
  endpoint would add a distinct audit action and server-side paging, at the
  cost of a second data-read path to review and keep equal.
- **Options.** (a) the query endpoint (as built); (b) a typed
  `GET /targets/{id}/tables/{name}/rows`.
- **Recommendation.** (a).
- **Blocks.** Nothing; the browser is built on (a) and changes course if the
  owner chooses (b).
- **Owner decision needed.** Yes.

## OD-43. A read of a cluster's PostgreSQL roles and its permission

- **Added.** 2026-10-20 (Wave 8 completion, Studio parity audit).
- **Question.** Studio lists a database's roles with their attributes and
  connection limits. ExponetDB reads them only into the cluster fingerprint
  and shows the desired roles of a cluster; should a read of the actual
  roles (attributes, connection limit, memberships; never verifiers) exist,
  and which permission covers it?
- **Options.** (a) none (the schema browser's Roles page stays "not
  supported"); (b) `nodes.read`, which already shows a cluster's desired
  roles; (c) `schema.read` per target.
- **Recommendation.** (b): roles are cluster-wide, like the desired state.
- **Blocks.** The Roles page of the schema browser.
- **Owner decision needed.** Yes.

## OD-44. Server-side DDL generated for display

- **Added.** 2026-10-20 (Wave 8 completion, Studio parity audit).
- **Question.** Studio shows a table's `CREATE` statement, copies an ERD as
  SQL and turns a branch diff into a migration. Should ExponetDB generate
  DDL text on the server (a clean-room deparse; DDL generation is a
  clean-room area under C-2) for display, and later as a migration draft?
- **Options.** (a) not in V1; (b) display only (definition tab, "copy as
  SQL"); (c) (b) plus "draft a migration from this diff", always a draft
  that goes through lint, plan, approval and the evidence rule.
- **Recommendation.** (a): drafts written by people stay the only source of
  migrations until the migration engine has run in production.
- **Blocks.** A definition tab for tables, ERD "copy as SQL", drafting from
  the environment comparison.
- **Owner decision needed.** Yes.

## OD-45. A person's own activity without `audit.read`

- **Added.** 2026-10-20 (Wave 8 completion, Studio parity audit).
- **Question.** The account page's activity (`actor=self`) needs
  `audit.read`, so viewers and developers see "not permitted" for their own
  actions. Should every person read their own events?
- **Options.** (a) keep `audit.read`; (b) `actor=self` for every person,
  with the pseudonymized field set `audit.read` already gives.
- **Recommendation.** (b).
- **Blocks.** The activity page for people without `audit.read`.
- **Owner decision needed.** Yes.

## OD-46. Host metrics history and a PostgreSQL log tail

- **Added.** 2026-10-20 (Wave 8 completion, Studio parity audit).
- **Question.** Studio's reports chart CPU, memory, disk and connections over
  time and show PostgreSQL logs. ExponetDB keeps the latest host values from
  the node agent and health samples with their conditions; should it store
  host metrics over time, and read redacted PostgreSQL log lines through the
  node's log inspection?
- **Options.** (a) neither in V1; (b) connection counts in the health
  history only (no new store; the samples already measure them); (c) (b) plus
  a metrics store and a redacted log tail.
- **Recommendation.** (a) for host metrics and logs; (b) can follow without
  a new store.
- **Blocks.** Report charts beyond health states, a log page.
- **Owner decision needed.** Yes.

## OD-47. Changing a person's sign-in address

- **Added.** 2026-10-20 (Wave 8 completion, Studio parity audit).
- **Question.** Studio lets a person change their email address. In
  ExponetDB the address anchors the invitation and sign-in; should a person
  (or an administrator) be able to change it?
- **Options.** (a) as today: erase the identity and invite again;
  (b) an address change by plan, confirmed through the new address, which
  needs a delivery channel ([OD-21](#od-21-delivery-channel-for-invitations-and-security-notifications)).
- **Recommendation.** (a) until OD-21 is decided.
- **Blocks.** An address change on the account page.
- **Owner decision needed.** Yes.

## OD-48. A SQL formatter in the Web App, given its license closure

- **Added.** 2026-10-20 (Wave 8 completion, Studio parity; the SQL editor's
  "Format SQL").
- **Question.** Studio formats SQL with `sql-formatter` (MIT). Every release
  of it since 3.1.0 depends on `argparse` 2.0.1, which is licensed
  Python-2.0; the dependency license scan (`bun run licenses`, ADR-0030 §5)
  allows Python-2.0 only for development tools, so the formatter cannot
  ship in the browser bundle. May the Web App format SQL, and how?
- **Options.** (a) allow `Python-2.0` in the shipped closure for this one
  package (it is used only by the formatter's command line, never in the
  browser); (b) another formatter (`@sqltools/formatter` is MIT without
  dependencies but unmaintained since 2022 and has no PostgreSQL dialect);
  (c) no formatter; (d) a native formatter written for ExponetDB.
- **Recommendation.** (c) for now; (a) is defensible but changes the license
  policy for a convenience.
- **Blocks.** "Format SQL" in the SQL editor.
- **Owner decision needed.** Yes.

## OD-49. The server provider enum and `/api/v1` GA

- **Added.** 2026-10-21 (the owner's long provider list, S11 below).
- **Question.** `provider` of a server is the closed enum `ServerProvider`.
  Before GA a new value is a change with notice
  ([`../06-rest-api/ga-readiness.md` §7](../06-rest-api/ga-readiness.md#7-update-2026-10-21-the-server-provider-list));
  after GA a new value of a closed enum needs `/api/v2`
  ([`../01-architecture/versioning.md` §2](../01-architecture/versioning.md#2-rules-for-additive-changes)).
  The list is expected to grow. Should it become an open enum before GA?
- **Options.** (a) mark it open (`x-extensible-enum`): known values are
  listed, clients accept others, the SDK type becomes `string` and the Web
  App and the CLI show an unknown value by its id; (b) keep it closed and
  add providers only with a new major version; (c) keep it closed and
  replace it later by an additive open member.
- **Recommendation.** (a), decided together with GA.
- **Blocks.** The GA decision of `/api/v1` (G7).
- **Owner decision needed.** Yes.

## OD-50. What the CLI may learn about the scopes an account could hold

- **Added.** 2026-10-21 (CLI scope presets,
  [`../15-cli/README.md` §3](../15-cli/README.md#sign-in-scopes-and-presets)).
- **Question.** `exponetdb whoami` and `doctor` show the granted scopes and
  what each preset lacks, but not what the account could be granted: the
  effective permissions are in `GET /me`, whose action `me.get` is a Web App
  action (scope `api`, client kind `web`). Should the CLI read them?
- **Options.** (a) as today: the consent page shows it, the CLI shows the
  requested scopes that were not granted; (b) a new read action for the
  `cli` client kind under `targets.read` (or no scope) that returns the
  scopes the person could be granted now, as the consent page computes them;
  (c) open `me.get` to the CLI (it returns bindings and the session too,
  more than the question needs).
- **Recommendation.** (b): additive, one read, the same computation as the
  consent page, so the CLI never guesses from role names.
- **Blocks.** "Could get" in `whoami` and `doctor`.
- **Owner decision needed.** Yes.

## OD-51. An execution role with `BYPASSRLS` for adopted schemas

- **Status.** RESOLVED
- **Decision date.** 2026-10-21
- **Decision.** The Wave 9 order's default D-A1, which stands unless the
  owner overrules it: a declared, audited, revocable **execution-role
  exception** per (project, environment, PostgreSQL role) that excuses
  exactly the `BYPASSRLS` attribute of an execution role and nothing else.
  `SUPERUSER`, `CREATEROLE`, `CREATEDB`, `REPLICATION`, `LOGIN` and any reach
  into `pg_*` or `exponetdb_*` roles are never excusable. People declare and
  revoke it (`registry.manage` at the environment's tier, never through MCP);
  production needs an approval and a re-authentication. Every plan that uses
  it shows the warn rule `migration.execution-role-exception`; on production
  the plan is at least `high` and an agent's apply still needs a human
  approval (OD-13 unchanged). A plan binds the exception and its revision; a
  revoked or changed exception makes the plan `PLAN_STALE`. Design, threat
  analysis and the recommended target state for adopters (a dedicated
  definer role, so the owner can drop `BYPASSRLS` later):
  [ADR-0034](../01-architecture/adr/0034-execution-roles-for-adopted-schemas.md).
- **Source.** the owner's Wave 9 order, §3.2 D-A1 and §7 A4
  ([`../14-roadmap/orders/wave-9-order.md`](../14-roadmap/orders/wave-9-order.md)).

History:

- **Question.** May an execution role carry `BYPASSRLS`?
- **Why it matters.** Wave 6 refuses it (`privileged_attribute`). Supabase's
  `postgres` role has `BYPASSRLS`, and Supabase-origin schemas use
  `SECURITY DEFINER` functions owned by it on `FORCE ROW LEVEL SECURITY`
  tables; removing the attribute silently turns their reads into empty
  results and their writes into policy errors (measured on the first real
  adopter on 2026-10-21: 159 `FORCE` tables, 48 definer functions, 41 of
  them on `FORCE` tables). A product that can only manage greenfield
  schemas cannot adopt real ones.
- **Options.** (a) keep refusing it; adopters rewrite their role model
  first; (b) a declared, audited, revocable exception for `BYPASSRLS` only;
  (c) accept any attribute the project declares.
- **Recommendation.** (b).
- **Blocks.** Part A of Wave 9 (A4) and every Supabase-origin adopter.

## OD-52. Adopting a running, hand-made pgBackRest setup

- **Status.** RESOLVED
- **Decision date.** 2026-10-21
- **Decision.** The Wave 9 order's default D-B2, which stands unless the
  owner overrules it: **adopt, then own.** ExponetDB first observes an
  existing pgBackRest stanza (catalog, archive status, verify, drills)
  without changing its configuration or schedules, then takes ownership of
  configuration and scheduling through a planned, verified hand-over that
  stays reversible until confirmed. The rule "repository configuration
  written by the agent, never edited by hand"
  ([`backup-engines.md`](../09-backups-and-restore/backup-engines.md)) applies
  from the hand-over on. Foreign values are shown, never overwritten (OD-20).
  The ADR is written in Wave 9 B0.
- **Source.** the owner's Wave 9 order, §3.2 D-B2
  ([`../14-roadmap/orders/wave-9-order.md`](../14-roadmap/orders/wave-9-order.md)).

History:

- **Question.** How does ExponetDB take over a backup chain it did not
  create?
- **Why it matters.** The documents only knew an ExponetDB-owned setup,
  which would force a destructive re-setup of a working, drilled chain.
- **Options.** (a) re-create the setup under ExponetDB; (b) observe only,
  never own; (c) adopt, then own through a planned hand-over.
- **Recommendation.** (c).
- **Blocks.** Wave 9 B0 and B2.

## OD-53. Fingerprint lineage when environments use different owner roles

- **Status.** RESOLVED (found in Wave 9 Part A, A5, 2026-10-21)
- **Decision date.** 2026-10-26
- **Decision.** Option (a): the lineage check stays fail closed; a
  production plan whose fingerprint differs from its evidence environment
  only by owner or grantee names still needs an approval; the imported
  legacy project's warning rule is unchanged; fp1 stays frozen. Option (b)
  may come later, only with an ADR and tests. Consequence: production plans
  of a non-legacy project with per-environment owner roles need an approval
  each.
- **Source.** the owner's Wave 9 Part B order (2026-10-26), §1 item 2.
- **Question.** Should a production plan count as following its evidence
  environment when the only difference between the two schemas is which
  execution role owns the objects?
- **Why it matters.** Per-environment execution roles (ADR-0034 §5) let
  staging and production of one project own their objects with different
  roles on one cluster. fp1 includes object owners (and grantees), so the
  two fingerprints are never equal, and `migration.fingerprint-lineage`
  fails for every production plan of such a project: each needs an
  approval. An imported legacy project only sees the lineage warning
  (`migration.fingerprint-lineage-legacy`), so REOSA's import is not
  blocked by this. fp1 is frozen and does not change in any option.
  **[OBSERVED]** `packages/migrations-engine/test/execution-roles.int.test.ts`
  (the production plan of the definer migration).
- **Options.** (a) keep it fail closed: an approval per production plan,
  as today; (b) a second lineage comparison over the two stored documents
  with the execution roles mapped by alias (fp1 unchanged; needs both
  documents stored and a reviewed mapping rule); (c) treat a mismatch only
  in owners and grantees that are execution roles as a warning.
- **Recommendation.** (a) until a project needs it, then (b); (c) hides a
  real difference behind a role name.
- **Blocks.** Nothing in Part A; production plans of a non-legacy project
  with per-environment owner roles need an approval until it is decided.

## OD-54. How an external cluster gains the node agent

- **Status.** RESOLVED (found in Wave 9 Part A, A8, 2026-10-22)
- **Decision date.** 2026-10-26
- **Decision.** Option (a): a new, controlled operation
  `registry.cluster.adopt_agent`. Human only, with production authority
  (also while the cluster's tier is undeclared or unknown), a fresh
  re-authentication, audited and idempotent. The plan binds the cluster's
  pinned `system_identifier`, its server, the node and the node's latest
  report; the apply checks all of them again under the row lock. The node
  must be enrolled, served and on the cluster's server (or the cluster has
  no server yet and the node's server becomes it), and its report must name
  the pinned `system_identifier` exactly once; anything else fails closed.
  An additive Control Store bundle allows exactly the transition
  `external → agent` by this operation and nothing else; targets keep their
  placement, generation and identity marker, and the cluster keeps its id
  and history. Never an uncontrolled change from `external` to `agent`.
- **Source.** the owner's Wave 9 Part B order (2026-10-26), §1 item 3.
- **Question.** When a cluster that was registered as external (no agent)
  later runs on a host with an enrolled node agent, how does its registry
  record become agent-managed?
- **Why it matters.** **[OBSERVED]** `cluster register` always creates an
  external cluster (`packages/registry/src/kinds.ts`), and a cluster
  record keeps its id, server, management mode and CA bundle for good
  (Control Store guard `EXG07`, Wave 4 registry bundle, frozen). Every node
  capability on an external cluster is `CAPABILITY_UNAVAILABLE`
  (`packages/nodes/src/mapping.ts`), and no operation creates an
  agent-managed cluster record (the agent-managed flow of registry.md §2.1
  ends at the node's cluster report). REOSA staging on `db-01` is to
  be registered as an external cluster after Part A (OD-7a); Part B's node
  capabilities (backups through pgBackRest, role and `pg_hba` desired
  state) need that cluster to be agent-managed.
- **Options.** (a) an additive, one-way operation
  `registry.cluster.adopt_agent` (human only, production authority,
  re-authentication, audited): the cluster's server record has an
  enrolled, served node whose last report carries the cluster's pinned
  `system_identifier` exactly once; the record gains that server and
  `management_mode = agent`; targets keep their placement, generation and
  marker; a new, additive Control Store bundle allows exactly this
  transition (external with no server or the same server → agent) and
  nothing else; (b) register a second cluster record in agent mode and
  move every target to it (registry.md §3: a new generation, the marker
  re-stamped, active plans stale), then retire the external record; (c)
  external stays external in V1: an agent-managed cluster is only one
  registered through the agent flow (which then has to be built).
- **Recommendation.** (a): the cluster is the same physical cluster
  (`system_identifier` pinned), so its identity, targets and history stay;
  (b) costs a generation change and a marker re-stamp of every target for
  no change in what is managed.
- **Blocks.** Node capabilities on a cluster first registered external
  (Part B's B2 on `db-01` if staging is registered external first).
  Nothing in Part A.

## OD-55. Procedural code in a migration session can act as any role the migrator holds

- **Status.** RESOLVED (found in Wave 9 Part A, review round 3, 2026-10-22;
  the engine has worked this way since Wave 6)
- **Decision date.** 2026-10-26
- **Decision.** Options (c) and (d) together. (c) A person approves every
  agent-initiated migration plan whose bundle contains procedural
  constructs (`DO` blocks, routines the bundle creates and calls, dynamic
  SQL where it can be detected) on **every** tier, nonprod included; a
  plan whose procedural content cannot be classified counts as procedural.
  (d) The executor protects the `exponetdb` ledger and identity-marker
  tables by a transactional before/after comparison around each authored
  statement, instead of trusting the session's current role, and refuses
  and rolls back a change it did not make itself. Only a mechanism whose
  behavior under concurrency, locks and TOCTOU is demonstrated is
  acceptable; where the check cannot run, the apply fails closed and the
  gap is a gate blocker. Existing non-procedural behavior is not forbidden.
  Cross-project role reach inside one cluster (option (a)'s concern) stays
  a **recorded residual risk**; nothing claims full containment.
- **Source.** the owner's Wave 9 Part B order (2026-10-26), §1 item 4.
- **Implementation.** **[DECIDED]** (Wave 9 Part B) (c): the plan fact
  `facts.procedural` with `facts.proceduralReasons` and the rule
  `migration.agent-procedural` ([`../04-migrations/planning-and-apply.md` §2](../04-migrations/planning-and-apply.md#2-plan-content),
  [`../02-control-plane/policy-engine.md` §4](../02-control-plane/policy-engine.md#4-rule-catalog-v1));
  (d): the executor's ledger guard and, where it cannot roll back, the deny
  rule `migration.procedural-nontransactional`
  ([`../04-migrations/planning-and-apply.md` §4.3, §4.4](../04-migrations/planning-and-apply.md#43-transactional-migration));
  the residual is threat T38.
- **Question.** How is code a migration runs kept to the project's
  execution role when that code is procedural?
- **Why it matters.** **[OBSERVED]** (PostgreSQL 17, 2026-10-22) An
  authored statement runs in the migrator's session under `SET LOCAL ROLE
  <execution role>`. The parser refuses `SET ROLE`, `RESET ROLE` and
  `set_config('role', …)` at the top level, and the executor compares
  `current_user` before and after each statement. Procedural code is
  opaque to both: a `DO` block, or a routine the migration creates and
  calls, can run `EXECUTE 'SET ROLE exponetdb_ledger_owner'`, `RESET ROLE`
  (the migrator itself) or `SET ROLE` to another project's execution role
  on the same cluster, act, and switch back before it returns. Proven: a
  block went from `app_owner` to the ledger owner, to the migrator, to
  another project's owner, and back, unseen by the guard. As the ledger
  owner it can write the target's ledger and identity marker inside the
  migration's transaction; as another project's owner it can change that
  project's objects in the same database. The ledger is written in the
  same transaction as the change (C-19, `ledger.md`), so the migrator's
  session must be able to become the ledger owner, and execution roles
  are `NOLOGIN` by rule. That is why no session-level containment exists
  in the current design. An agent can plan and apply such a bundle on
  nonprod without a person; production needs a person's approval and the
  evidence of another environment, which Control Store records hold (a
  forged target ledger does not create verification runs, and a ledger
  that diverges from the Control Store mirror is reported as drift and
  blocks schema changes, C-19). Part A's legacy
  replay runs adopted files the same way, on the scratch target only.
  Part A closed the one path from there to superuser code: the reset
  script now reads the scratch marker only once the catalog shows it as
  ExponetDB made it (Part A record §6.4, threat T37).
- **Options.** (a) per-project migrator logins that hold `SET` on one
  project's execution roles only (more credentials per cluster; the ledger
  owner is still reachable, so this addresses cross-project use, not the
  ledger); (b) parse the PL/pgSQL bodies of `DO` blocks and of routines a
  migration creates (the PL/pgSQL parser of `libpg_query` 18, as in A6) and
  refuse role switches and dynamic `EXECUTE` (Supabase-origin histories use
  `EXECUTE format(…)` widely, and SQL-language bodies need their own
  check); (c) a person approves every agent-initiated plan whose
  statements are procedural, on every tier (a new, stricter policy rule);
  (d) the executor compares the `exponetdb` schema's tables (rows and
  relation shapes) before and after each authored statement in the
  transaction, and refuses and rolls back a change it did not make itself
  (closes ledger and marker forging without changing the model).
- **Recommendation.** (d) together with (c): both fail closed, need no new
  role or credential and relax nothing; (a) and (b) stay for a later wave.
  Cross-project use inside one shared database remains a residual risk
  until (a); projects normally have their own database.
- **Blocks.** Nothing in Part A. It should be decided before agents apply
  bundles with procedural statements without a person on targets whose
  ledger is trusted.

## OD-56. An excused value outside the fingerprint that changes after the review

- **Status.** RESOLVED (found in Wave 9 Part A, the independent review of
  follow-up 3, 2026-10-24, finding P3-1)
- **Decision date.** 2026-10-26
- **Decision.** Option (a): for open-domain kinds the checks return a keyed
  digest of the observed value (HMAC-SHA-256 under a server-side
  installation key, never a plain hash), recorded with the excused failure
  at the analysis and compared at every later verification. A changed value
  fails closed even when the aspect is the same; a missing, unreadable or
  rotated key fails closed (a person reviews again). Neither values nor
  digests appear in UI, API, MCP output, audit or logs beyond the stored
  comparison record.
- **Source.** the owner's Wave 9 Part B order (2026-10-26), §1 item 5.
- **Implementation.** **[DECIDED]** (Wave 9 Part B) the installation's
  excused-value key (a worker secret), the digests recorded at the analysis
  and compared at every verification, `value_changed` and
  `value_unverifiable` ([`../04-migrations/legacy-import.md` Step 7](../04-migrations/legacy-import.md#step-7-verify));
  bundle `01M5X840BP8JXGEQGS0PHPTB58_excused-value-digests`.
- **Question.** Must an excused failure of a baseline's verification also
  prove that the failing value is still the one the person accepted?
- **Why it matters.** **[OBSERVED]** (PostgreSQL 17, 2026-10-24) A review
  decision excuses a failing expectation while it fails the same way (the
  same file, statement, kind, object and aspects; [`legacy-import.md` Step
  7](../04-migrations/legacy-import.md#step-7-verify)). Inside the managed
  scope any later change also changes the fingerprint and fails the run.
  Outside it (roles, objects in other schemas) the aspect alone is
  compared: a history's `ALTER ROLE r CONNECTION LIMIT 5` that found 3 at
  the analysis, accepted, still passed with 100 later (`value` in both). The
  checks return no observed value, and a role setting can hold a secret, so
  the value itself is never recorded.
- **Options.** (a) the checks return a keyed digest (HMAC under an
  installation key the worker holds) of the observed value for open-domain
  kinds (role settings, connection limits, comments, function bodies and
  definitions outside the scope), recorded with the failure at the analysis
  and compared at the verification; (b) the drift check covers cluster-global
  state and reports such a change after the baseline; (c) keep the rule, the
  residual documented.
- **Recommendation.** (a): it fails closed and records nothing a reader
  could reverse; (b) is useful on its own and later.
- **Blocks.** Nothing in Part A; the reviewed baseline on `db-01` is
  not affected beyond this residual.

## OD-57. `advisors_run` records a run, but its scope is a read scope

- **Status.** OPEN (found on 2026-10-27 by the Wave 9 Part B review F-4)
- **Question.** How is an advisor run over MCP classified, given that it
  writes Control Store records?
- **Why it matters.** **[OBSERVED]** (Wave 9 Part B) `advisors_run`
  inserts an `observation.advisor_runs` row, opens, counts and resolves
  subject findings and appends an `advisor.run` audit event; since the
  review fix these commit in one transaction. The tool is annotated
  `readOnlyHint` and `advisor.run` has the effect `read`, so an MCP client
  that auto-approves read-only tools can loop it under the read rate
  limit, growing runs and audit and churning finding states. `drift.check`,
  which records the same way, is a `record` action with the `RECORDS`
  annotation. Making `advisor.run` a `record` action turns
  `diagnostics.read` into a write scope; the frozen G3B bundle
  `01M47XQ56MW0JQX3J715X2GDB8_oauth-delegation` stores that scope with
  `write=false`, and `checkScopeCatalog` compares the row with the release.
- **Options.** (a) a new additive oauth bundle makes `diagnostics.read` a
  write scope (a consent screen change for every grant holding it); (b) a
  separate scope for recording advisor runs, `diagnostics.read` stays
  read-only and `advisors_run` needs the new scope; (c) an advisor run
  through MCP evaluates without recording (findings come from the Web App,
  the CLI and the worker only).
- **Recommendation.** (b): the read scope keeps its meaning and an agent's
  grant shows the record right separately.
- **Blocks.** Nothing in Part B; the residual is listed in
  [`../14-roadmap/PRE-WAVE-11-REVIEW.md`](../14-roadmap/PRE-WAVE-11-REVIEW.md) W9-04.

## OD-58. How an operation in `needs_attention` is closed

- **Status.** OPEN (found on 2026-10-27 by the test campaign, TC-005 / MIG-01;
  built with option (a) by the fixes of 2026-10-28, for the owner to confirm)
- **Question.** An operation in `needs_attention` keeps its exclusivity
  domains and is never claimed, so the documented recovery of a verify.sql
  that errors (a verify revision, then `migration.verify`) and of a killed
  non-transactional bundle (`migration.resume`) waited for ever behind the
  operation it was meant to recover. How does such an operation leave?
- **Why it matters.** **[OBSERVED]** The target was blocked for every schema
  change, production hotfixes included, until someone edited the Control Store
  by hand. The existing suites missed it because their partial failure ends in
  `verification_failed`, which holds no domain.
- **Options.** (a) **built**: the recovery plan names the operation; when it
  starts, the worker closes the named operation (still in `needs_attention`
  and holding one of its domains) as `verification_failed` in the same
  transaction, with `supersededBy` in the event; an apply outcome of `unknown`
  is recorded as `partially_applied`, the verification outcome as `failed`.
  (b) (a), and also build `operation.force_release` (its own kind, the
  `operations.recover` permission, human only, tier of the operation that owns
  the lock, [operations-engine.md §2](../02-control-plane/operations-engine.md#2-operation-kinds))
  for an operation no recovery plan covers (a node or registry operation that
  reaches `needs_attention`). (c) (a), but `verification_failed` admits an
  `unknown` apply outcome, so the closed record keeps the truth that nobody
  knows; every reader of the state (views, CLI, Web) must then handle it.
- **Recommendation.** (a) now, as built; (b) before Wave 11 if a kind other
  than the migration kinds can end in `needs_attention` on a real target;
  (c) only with a review of the readers.
- **Blocks.** Nothing.

## OD-59. Flagging ledger rows as untrusted

- **Status.** OPEN (found on 2026-10-28 while building `ledger.reconcile`,
  TC-007; built with option (a), for the owner to confirm)
- **Question.** The contract of `ledger.reconcile.plan` takes a decision of
  `adopt_target` or `flag_untrusted`
  ([`../04-migrations/ledger.md` §5](../04-migrations/ledger.md#5-mirror-and-reconciliation)
  says the operator "records the decision (adopt target as truth, or flag
  rows as untrusted)"). Only the first is built. What should the second do?
- **Why it matters.** `adopt_target` is the recovery of a restore (E25). A
  decision that the target's rows are untrusted keeps the divergence in
  place by definition (plans stay refused), so on its own it only leaves a
  record; whether that record is worth a plan, an audit event and a finding
  depends on how the owner wants a tampered ledger handled.
- **Options.** (a) built: `flag_untrusted` is refused at planning as
  `VALIDATION_FAILED` (`/decision`, `not_built`), the contract keeps the
  value. (b) build it: the plan records the decision and the note, raises a
  critical finding for the listed ids, changes no mirror row, and the
  divergence keeps refusing schema plans until it is undone or adopted.
  (c) remove the value from the contract (a contract change, generated
  files).
- **Recommendation.** (a) until a real tampered ledger needs it; then (b).
- **Blocks.** Nothing.

## OD-60. How strict a drill is about `amcheck`

- **Status.** DECIDED on 2026-11-02 under the owner's delegation to the fix session of the
  verification campaign: (a) confirmed for `amcheck`, and S2-D2 answered: a drill may carry a
  data check (`rowCounts`, bounds per table, check `row_counts`), and one without it passes on
  replay, probes and `amcheck` only and records `row_counts` as not configured (superseded
  on 2026-12-22 for the data check: every drill counts every table, check `census`,
  [`restore.md` §3](../09-backups-and-restore/restore.md#3-execution-phases)); a replay that
  stops at the start of the newest archived segment fails the drill (VC-004). Found on
  2026-10-27 by the test campaign, TC-010 / D-02.
- **Question.** The node's `amcheck` check reports `not_run` when a database of the
  restored cluster lacks the extension (a template, an application database, any
  backup older than the extension). The Control Plane required every configured
  check to be `passed`, so such a drill ended `verification_failed` although the
  recovery target was reached and the probes passed. Is "the integrity check could
  not run everywhere" a failed drill?
- **Why it matters.** **[OBSERVED]** On a real host no drill could pass unless the
  extension existed in every database of every backup. RB-08 and ADR-0038 say
  "`amcheck` where installed, otherwise recorded `not_run`, never `passed`": the
  node already followed that; the drill verification did not.
- **Options.** (a) **built**: `not_run` of `amcheck` does not fail the drill; the check
  keeps its outcome and detail in the drill record and the restore list, and
  `failed` or `error` still fail it. (b) strict: refuse the drill plan up front when
  the extension is not known to exist in every database (the Control Plane has no
  such fact today; a node observation would have to carry it). (c) the node creates
  the extension in the disposable scratch cluster (the host's contrib package is
  needed; the restored data is not changed beyond the extension).
- **Recommendation.** (a) now; (c) when a real cluster's drills keep reporting
  `not_run` and the host has the package. (b) only if the owner wants a drill to be
  a proof of index integrity.
- **Blocks.** Nothing.

## OD-61. Empty drift baselines, the size of a read result and the findings headline

- **Status.** OPEN (found on 2026-10-27 by the test campaign, TC-017 and TC-037; nothing
  built, so that the numbers keep meaning what the CLI and the Web App say today)
- **Question.** (1) A rehearsal copy has no ledger and an empty baseline: is a drift check
  against an empty baseline `no_baseline`, or 13,741 `object_added` findings? (2) How large
  may a read-lane result be (131,395 and 229,168 characters were answered)? (3) Do roll-ups
  such as the advisor `drift_open` and `drift_overflow` count in the severity counters, and
  do findings of a target without a baseline belong in the headline "Critical findings"?
- **Why it matters.** **[OBSERVED]** The Overview showed "520 critical of 14,184 open": 518
  expected drift rows of a scratch copy, one roll-up counting them again and one real finding.
  An empty baseline is also a legitimate state (an empty database that someone then fills out
  of band is drift), so reading it as `no_baseline` has a cost.
- **Options.** (a) a baseline without objects, on a target that has objects, is reported once as
  `no_baseline` with what to do (accept the schema as the baseline), roll-ups leave the counters,
  MCP results are capped at 64 KB with a cursor and repeated finding codes grouped; (b) keep the
  recording and the counts, and present them better (group by target and code, show findings of
  targets without a baseline apart); (c) leave as is.
- **Recommendation.** (a), built together with [OD-57](#od-57-advisors_run-records-a-run-but-its-scope-is-a-read-scope)
  (b), because both change what the recording path writes. (b) alone is the smaller step if (a)'s
  trade-off is unwanted.
- **Blocks.** Nothing.

## OD-62. Node certificate expiry: the signal and its thresholds

- **Status.** OPEN (found on 2026-10-27 by the test campaign, TC-042 / GAP-11; the agent's
  `status` text is built)
- **Question.** The gateway answers an expired node certificate like any refused one (`403
  NODE_CERTIFICATE_REFUSED`), the node row stays `active` and nothing warns before the renewal
  window closes (the last third of the 72 hours). Should the Control Plane raise a signal, and
  from when?
- **Why it matters.** An agent down for the whole window needs RB-13; nothing warns before it
  closes. The live node's certificate ends 2026-10-30T05:57:35Z.
- **Options.** (a) a distinct refusal reason `certificate_expired` and node findings
  `node_certificate_near_expiry` (warning from 12 hours before the end without a renewal, critical
  after) and `node_certificate_expired`; (b) the findings only; (c) documentation and the agent's
  `status` only (built).
- **Recommendation.** (a), with the 12-hour warning proposed by the campaign.
- **Blocks.** Nothing.

## OD-63. Withdrawing a node plan

- **Status.** OPEN (found on 2026-10-27 by the test campaign, TC-020)
- **Question.** A user with `nodes.plan` cannot withdraw their own node plans
  (`INSUFFICIENT_SCOPE`, needs `nodes.operate`), and withdrawing a `node.revoke` plan asks for a
  fresh passkey (`REAUTH_REQUIRED`) although creating it did not. May the creator withdraw, and
  with what proof?
- **Why it matters.** Ten plans made by the campaign could not be cleaned up and waited for their
  expiry (15 or 30 minutes); withdrawing is the safe direction.
- **Options.** (a) the plan's creator withdraws it with the scope that created it and without a
  fresh passkey; (b) as (a) but a revoke or decommission plan still needs re-authentication to
  withdraw; (c) keep `nodes.operate`.
- **Recommendation.** (a).
- **Blocks.** Nothing.

## OD-64. How long an operation may wait for approval

- **Status.** DECIDED on 2026-11-02 under the owner's delegation to the fix session: an apply request waits for an approval at most four hours (the documented approval window); a later approval is refused (`APPROVAL_EXPIRED`) and the worker cancels the operation (VC-057). The plan's lifetime ends when it is accepted; dispatch re-checks every binding. Previously: OPEN (found on 2026-10-27 by the test campaign, TC-034)
- **Question.** An `access.identity.erase` operation (`op_01M00000000000000000000001`, created
  2026-10-26T23:01Z) is `awaiting_approval` with a live approval URL although its plan was
  consumed, approved 1 of 1 and expired about 20 hours before the campaign. Is that the designed
  cooling flow, and may an operation wait for ever?
- **Why it matters.** An erasure left dangling is dangerous if it can still be approved later,
  and each waiting operation uses one of the 20 approval places of its actor.
  **The owner is asked to look at that operation and decide whether to cancel it.**
- **Options.** (a) an `awaiting_approval` operation whose plan expired is canceled (`plan_expired`,
  audited), and the approval page and the CLI say when a cooling self-approval can run; (b) a
  separate deadline for approvals (for example 24 hours); (c) no deadline (today).
- **Recommendation.** (b), with (a) as the floor.
- **Blocks.** Nothing.

## OD-65. E16 and E18: detection before the next import

- **Status.** DECIDED 2026-11-03: option (a) for both E16 and E18 (the owner's Wave 10 order,
  W10-D2; the waivers expire in Wave 10). Found on 2026-10-27 by the test campaign, TC-023 and TC-024
- **Question.** The G6 waivers of E16 (`hotfix_without_evidence`) and E18
  (`applied_not_in_source`) expire "before the first import of real REOSA data (Wave 10)"; the
  live staging target already carries 555 `legacy_import` ledger rows from the OD-7a import. Is
  that import "real data", and must detection exist before more imports?
- **Why it matters.** A break-glass grant on `migration.staging-evidence` can be activated once a
  notification channel is set, and nothing marks the production ledger row afterwards; a plan
  whose source omits an applied migration is `allow` with no finding.
- **Options.** (a) the import counts as real data: build both detections first (E16 at the
  ledger mirror write, E18 as a lint or stream finding); (b) it does not: the waivers run to
  Wave 10.
- **Recommendation.** (a) for E16, (b) for E18.
- **Blocks.** Nothing. Built on 2026-11-04 (Wave 10 W10-3): E16 in the worker task `ledger.watch`
  (production mirror against the evidence target's live ledger), E18 on a migration plan of the
  whole source (`sourceComplete`) rather than as a lint; [`gates/6.md`](../14-roadmap/gates/6.md) §5.

## OD-66. G10.3 against OD-7b

- **Status.** DECIDED 2026-11-03: option (a) (the owner's Wave 10 order, W10-D1); G10 row 3 is
  reworded. Found on 2026-10-27 by the test campaign, TC-063
- **Question.** `acceptance-gates.md` G10 row 3 requires "at least five REOSA migrations applied
  staging-first, production with evidence", while OD-7b forbids production applies before Wave 11.
- **Options.** (a) reword: staging-first, with the production evidence checked by a plan only until
  Wave 11; (b) keep the wording as a Wave 11 gate.
- **Recommendation.** (a).
- **Blocks.** Nothing.

## OD-67. Step-up receipts for enrolling a node

- **Status.** OPEN (found on 2026-10-27 by the test campaign, TC-053 / E10)
- **Question.** Applying the `node.enroll` plan and revealing the token each need their own
  step-up receipt (120 seconds): two passkey prompts within about two minutes.
- **Options.** (a) one combined step-up whose receipt covers both actions for that plan only; (b)
  a longer receipt (5 minutes) for those two actions; (c) keep two receipts.
- **Recommendation.** (a).
- **Blocks.** Nothing.

## OD-68. Memory of a data read on the target

- **Status.** DECIDED on 2026-11-02 under the owner's delegation to the fix session ("I confirm the decisions, you can decide as expert"): option (b) and P1. A target that allows `data.read` records whether its PostgreSQL runs under a memory limit (a registry fact); where the fact is missing or false, every data read of that target carries a warning and agent reads are refused. (c) is not taken: it would refuse ordinary reporting queries of people. `verify.sql` is brought under the size rule too. Found on 2026-10-28 by the verification campaign, VC-002 and decision D2-D1.
- **Question.** One allowlisted read, `SELECT array_agg(repeat('x', 100000000)) FROM
  generate_series(1, 100)`, asked for about 10 GB within a second; on a memory-limited server
  the kernel killed the backend and the postmaster restarted every session of the cluster
  (about 4 s, no data loss). PostgreSQL has no per-query memory limit and `work_mem` does not
  bound an aggregate. The fix of 2026-11-02 refuses a size argument of `repeat`, `lpad`, `rpad`,
  `array_fill`, the widths of `format` and the length of a `char(n)` or `bit(n)` cast that is
  not a constant of at most 10,000 (`size_argument`), and a read whose backend dies now ends at once (VC-012). What remains: rows
  times values (`array_agg` of ordinary column values over a large join, a recursive CTE that
  doubles a string) can still exhaust the target's memory. Is that residual accepted, and does
  such a restart count as P0 (outage) or P1?
- **Not built, and why.** The finding also proposed refusing "unbounded `generate_series`". A
  row-count rule on `generate_series` does not bound memory (any table or self-join is a row
  source of the same size), and the existing long-read tests use it as their slow statement;
  the rule is left to this decision. `verify.sql` checks are reviewed bundle content with their
  own receive bound and are not under the size rule; the receive bound limits what the worker
  holds, not the server's memory, so an `array_agg(repeat(…))` in a `verify.sql` on staging (where
  no approval is required) has the same effect on the verifier's cluster. Extending the rule to
  `verify.sql` (code `VERIFY_CONSTRUCT_UNSUPPORTED`) is part of this decision.
- **Options.** (a) accept the residual; (b) also record a memory limit of the target's
  PostgreSQL (cgroup limit or `vm.overcommit_memory=2`) as a registry fact for every target that
  allows `data.read`, and warn (or refuse agent reads) where it is missing, so an exhaustion
  ends one backend with an error instead of a cluster restart; (c) also refuse accumulating
  aggregates in agent reads.
- **Recommendation.** (b); P1 (no data loss, no gate bypass; agent reads of production are
  `humans_only` by default, OD-13).
- **Built.** 2026-11-02 on `fix/verification-campaign-group-a-followups`: the size rule refuses a `verify.sql` check (`VERIFY_CONSTRUCT_UNSUPPORTED`, `size_argument`); the cluster's declared memory limit (`cgroup`, `overcommit`, `none`; bundle `cluster-memory-limit`, `POST /clusters/{id}/memory-limit`, production authority); a row read of a cluster without a declared limit warns a person (`warnings: ["target_memory_unlimited"]`) and refuses an agent (`DATA_READ_NOT_PERMITTED`, `details.reason`); `sql_query` at toolVersion 2. Until the owner declares the limits of existing clusters, agents read no rows of them.
- **Blocks.** Nothing.

## OD-69. Audit chain and clock skew

- **Status.** DECIDED on 2026-11-02 under the owner's delegation to the fix session ("I confirm the decisions, you can decide as expert"): option (b), bounded to 24 hours; beyond the bound the refusal of the fix (503 `AUDIT_CLOCK_SKEW`) holds and RB-16 applies. Found on 2026-10-28 by the verification campaign, VC-003 (section 5 "certificate and clock policy").
- **Question.** The chain guard (`audit-chain` bundle, frozen) refuses an event whose time is
  before the head's or more than a minute ahead of the database clock. A clock step forward
  (+3 h on the stack) while events are written, then back, leaves the head in the future: every
  audited change, sign-in included, is refused until the clock passes the head (2 h 54 min on
  the stack); reads keep working. The fix of 2026-11-02 names it (503 `AUDIT_CLOCK_SKEW` with
  `headAt` and `databaseNow`, readiness check `audit_clock` warns `audit_clock_skew`, RB-16).
  Should the chain tolerate or clamp such a skew, and is a repair needed?
- **Why it matters.** On one host (as `app-01` runs it) the Control Store's clock and the
  roles' clocks step together, so the events of the skew are accepted and the wedge follows the
  correction. Nothing detects a forward step while it happens (that needs another time source,
  the skew check of VC-040).
- **Options.** (a) keep refusing and wait for the clock (as built); (b) clamp: while the head is
  ahead, write the event at the head's time and mark it `clockSkew` (a new additive bundle
  replacing the guard function; partitions keep contiguous `seq` ranges); bounded, for example
  to 24 h, beyond which (a) holds; (c) an audited, human-only offline repair that appends one
  `audit.clock_reset` event naming both times, which the guard accepts once, after which time
  continues from the real clock (monthly partitions then hold an overlapping range).
- **Recommendation.** (b) with the bound; (c) only if the owner wants no event time that is not
  the real time.
- **Built.** 2026-11-02 on `fix/verification-campaign-group-a-followups`: the additive bundle `audit-clock-clamp` (the guard accepts the head's time while the head is at most 24 h ahead, with a row in the new append-only `audit.clock_skew_marks`; ac1 and `exponetdb.audit/v1` do not change, so the mark is a row, not an event member); the writer writes the mark and the event in one transaction; `AUDIT_CLOCK_SKEW` beyond 24 h.
- **Blocks.** Nothing.

## OD-70. Control Store disk and bundle ingest

- **Status.** DECIDED on 2026-11-02 under the owner's delegation to the fix session ("I confirm the decisions, you can decide as expert"): (1) to (3) confirmed as built; (a) 64 MiB per identity and 24 hours; (b) a Control Store volume component from a configured volume size, warning at 80 % and refusing ingest at 90 %; (c) the deployment record names the restart policy and a WAL volume; (d) the purge is built: human-only, with re-authentication, for revisions that no plan references and that are older than 90 days; (e) no general REST rate limit now (the quota and the existing per-grant limits suffice); (f) P1. Found on 2026-10-28 by the verification campaign, VC-001 (decisions S6-D2 and C1-D2).
- **Question.** A holder of the plain `migrations.plan` scope filled the Control Store's
  disk with five ingests (29 MB, then 4 x 24 MB, about 1 s each, no audit event, no limit);
  PostgreSQL then stopped with a PANIC and did not restart until the volume grew. Revisions
  cannot be deleted (append-only, even for the superuser). Nothing committed was lost and the
  managed databases kept serving applications. What is the disk policy, and does such a stop
  count as P0?
- **Built on 2026-11-02, for confirmation.** (1) Every ingest through
  `POST /projects/{id}/bundles` writes `migration.bundle.ingested` in its transaction, so the
  audit gate covers it (C1-D2's first question, answered by the fail-closed rule C-31); a plan
  that stores bundles was audited already. (2) One identity stores at most 64 MiB of new bundle
  bytes in 24 hours, across ingest and plan requests; more answers `RATE_LIMITED` with
  `retryAfterSeconds`; bytes already stored cost nothing. (3) RB-17 in
  `control-store-runbook.md`.
- **Open.** (a) the quota value; (b) a Control Store volume component in installation health:
  the roles cannot see the volume, so it needs a configured volume size (or the platform's
  disk metric) against `pg_database_size` plus WAL, warn at 80 %, refuse ingest at 90 %;
  (c) restart policy and a separate WAL volume in the deployment record; (d) an audited,
  human-only purge of revisions no plan references (the 90-day class of `data-retention.md`),
  which needs a new bundle that relaxes the append-only trigger for exactly that path; (e) a
  general REST rate limit per identity; (f) P0 or P1.
- **Recommendation.** Confirm (1) to (3); (b) with a configured size; (d) with re-authentication;
  (e) only if (2) is not enough; P1 (control plane, not data plane), but the owner may weigh
  `app-01`, where the Control Store shares a host with other services.
- **Built.** 2026-11-02 on `fix/verification-campaign-group-a-followups`: (b) `EXPONETDB_CONTROL_STORE_VOLUME_BYTES`, the installation health component `control_store_volume` and the refusal `CONTROL_STORE_VOLUME_FULL` (507) at 90 %, measured as the database's own size (a lower bound: WAL and other files are not counted); (c) the restart policy `unless-stopped` and a WAL volume in the deployment rules (`deployment.md` §1); (d) the planned operation `migration.revisions.purge` (`POST /projects/{id}/bundle-revisions/purge`, permission `operations.recover`, human only, re-authentication; REST only, no CLI command or Web App page yet) and the additive bundle `migration-revision-purge`, whose guard refuses every other delete of a revision.
- **Blocks.** Nothing.

## OD-71. Wave 11: from an observed target to a managed one

- **Status.** OPEN. Added on 2026-11-04 by the reviews of ADR-0039. Nothing is built for it.
  It does not arise for REOSA production: that database moved to `db-01` and is registered
  as a managed target directly ([P1](#owner-decisions-of-the-reosa-production-session-2026-11-04)).
- **Question.** ADR-0039 registers REOSA production as an **observed** target until the Wave 11
  cutover. After the move the same logical target (`reosa/platform/production`) must become a
  managed one. The Control Store forbids reusing a path (`target_guard`, `EXG10`: "a target path
  is never reused"; C-4 stable target identity), and an observed target never becomes `active`.
  So the earlier wording "Wave 11 registers the moved database as a new managed target and
  decommissions the observed one" cannot happen as written.
- **Options.** (a) A one-way adoption `observed → managed` of the same target onto a new
  placement (the moved database): a planned operation that stamps the identity marker and the
  empty ledger on the new database, records the new placement, raises the generation and
  changes the mode once; the target id, the path and the history stay. Consistent with C-4.
  (b) Reuse of the path by a new managed target only when every earlier target at that path is
  observed and decommissioned (a relaxed `target_guard` for exactly that case); the history is
  split between two target ids.
- **Recommendation.** (a): one identity across the cutover, the observed history (health,
  drift, the registration snapshot as the comparison source) stays with the target.
- **Blocks.** Wave 11 (entry condition): the cutover step that makes production managed.

## OD-72. A production baseline that covers bundles applied outside ExponetDB

- **Status.** RESOLVED on 2026-11-04 by the owner (REOSA production session, decision P2
  below): build it. Not built yet.
- **Question.** **[OBSERVED]** (code at `6a9c840c`) Planning counts only ledger rows of origin
  `exponetdb` as applied bundles; rows of origin `legacy_import` are skipped
  (`packages/migrations-engine/src/planner.ts`, `planOrder`). REOSA production received the
  effect of 40 bundles of its project stream (staging applied them through ExponetDB) as plain
  legacy files before it was registered. With the project's baseline id
  (`baseline:reosa-platform-2026-10`) every one of the 40 is pending on production and every new
  bundle pulls them into its plan; prod-tier lint blocks 13 of them, and re-running them would be
  wrong anyway. A different baseline id on production breaks every bundle that depends on the
  shared one (`MIGRATION_DEPENDENCY_UNKNOWN`). Nothing built marks a stored bundle as applied
  on a target: no cover list, `migration.rebaseline` is an action without a kind, and
  materialization (`legacy-import.md` §4) is not built.
- **Options.** (a) A baseline that covers bundles: the import analysis relates legacy files and
  ledger entries to stored bundle revisions by content, a person reviews "bundle X is present",
  and the baseline writes one ledger row per covered bundle (its id and `c1` checksum, an
  origin or provenance planning counts as applied) in the same transaction; the baseline's
  verification runs each covered bundle's `verify.sql`. (b) New bundles depend on the baseline
  only and production plans name ids: the 40 stay pending on production for good and the graph
  loses its order. (c) Leave production unmanaged until a later wave.
- **Decision.** (a). Hand-written ledger rows are not an option (they bypass the engine and the
  mirror).
- **Blocks.** The legacy import and baseline of REOSA production.

## OD-73. The worker's own catalog refresh

- **Status.** RESOLVED on 2026-11-09 by the owner ("ja wenn du empfiehlst", on the session's
  recommendation to let the worker refresh the catalog on its own). Built in this change.
- **Question.** **[OBSERVED]** (2026-11-09, REOSA production cluster
  `cls_01M00000000000000000000001`) The host's pgBackRest runs its backups on schedule and they
  verify, yet the Web App shows the cluster's protection as `unknown` most of the time: nothing
  refreshes the catalog mirror unless a person does (the VC-038 decision), the protection state
  reads only repositories reconciled in the last 30 minutes, and plan acceptance of a
  destructive migration needs a catalog reconciled in the last 10 minutes (P6), so every
  production apply first needed a manual refresh (`BACKUP_REQUIRED` otherwise). The VC-038
  reason was that a scheduled refresh plans and applies as the system on a production cluster
  with no one to approve it.
- **Options.** (a) The worker plans and accepts `backup.catalog.refresh` as the system actor on
  a schedule, like its own suspension of a target (`identity_mismatch`): the kind is `low` and
  read-only on the host (nothing on the host or in storage changes), it is audited and listed
  as an operation of `system:worker`, and it goes through the worker's dispatch re-check.
  (b) Keep the manual refresh and make the state honest in the Web App only (a "refresh to
  see" hint). (c) A read path outside operations (a node job without an operation), which the
  node model forbids.
- **Decision.** (a), every **5 minutes** per cluster (the task `backups.catalog_refresh`), one
  open refresh per cluster at a time, for every cluster with a repository that is neither
  retired nor `external`. 5 minutes and not the 10 named in the session: a 10-minute cadence
  would leave the catalog just over the policy hooks' 10-minute window for part of every cycle,
  so an approval could still meet `BACKUP_REQUIRED`. Refreshes a person or a client starts stay
  as they are. The system only ever refreshes: backup runs, verifications, drills and every
  repository or policy change stay plans a person or a client starts.
- **Consequence.** About 288 refresh operations a day per cluster in the operations list and the
  audit (each a few node reads); pruning of old operations is not built (VC-041). The
  protection state of a cluster whose repositories are read without errors is no longer
  `unknown` for want of a refresh; its ceiling stays `at_risk` until a lock probe and the
  sub-key check exist ([`protection.ts`](../../packages/backups/src/protection.ts)).

## OD-96. A built-in incident role that reads rows and nothing more

- **Status.** DECIDED 2026-12-07 by the orchestrating session under the owner's delegation of
  2026-12-07 ([D-28](../14-roadmap/maturation/decisions.md); the owner's words in the
  initiative's `status.md`): option (a), a built-in `data_reader` role (`targets.read`,
  `schema.read`, `diagnostics.read`, `data.read`) in an additive bundle, offered by the incident
  preset. Reason: least privilege for reading rows during an incident. Until it ships, (b) with
  the disclosure applies, as built. Implementation is a follow-up. (Raised 2026-12-06 by the
  maturation workstream ACC, round-2 walkthrough UXT-3 N-1.)
- **Question.** **[OBSERVED]** The only built-in role below `admin` that reads rows is
  `developer`. It also carries `migrations.plan` and `migrations.apply`. So the incident preset
  "read the failing rows on production" grants schema-change authority on that production target
  as well. A production migration still needs the evidence rule, approvals and the operations
  engine, but the grant is wider than the task.
- **Done now (maturation round 2).** The binding plan states what the chosen role allows on that
  scope (`confirmation.summary` fact "What the role allows there", from the role catalog). The
  Web form will say the same before planning.
- **Options.**
  - (a) Add a built-in role `data_reader` (`targets.read`, `schema.read`, `diagnostics.read`,
    `data.read`). This needs a new Control Store bundle seeding it, the role matrix in
    `authorization.md` §3.1, `RoleId` in the contracts (additive), and the incident preset
    offering it.
  - (b) Keep the built-in roles. The incident preset offers `developer` only with the disclosure,
    and points to `viewer` when rows are not needed.
  - (c) Custom roles (planned later, authorization.md §3) and the incident preset built on them.
- **Default if undecided.** (b), with the disclosure.

## OD-100. Rotation of ExponetDB's own password on an external cluster

- **Status.** DECIDED 2026-12-07 by the orchestrating session under the owner's delegation of
  2026-12-07 ([D-31](../14-roadmap/maturation/decisions.md)): option (a), as built. Reason: (b),
  self-rotation by the worker, would add a network write path (role DDL) from the Control Plane
  to targets, which is declined for V1 (C-4); the staged rotation already removes the outage
  window for ExponetDB's own reads to at most one verification round.
- **Question.** **[OBSERVED]** (UXT-2 F7) On an external cluster (no node agent) a person
  rotates the password of an ExponetDB role by hand in two steps (change it in PostgreSQL, then
  hand it over), and ExponetDB's logins as that role fail in between. The role's password is a
  secret ExponetDB must hold (the worker signs in with it), so unlike consumer role verifiers it
  cannot be replaced by a browser-derived verifier alone. How should a rotation without an
  outage window work?
- **Options.** (a) **Staged rotation** (built): the person hands the new password over first;
  while another password of the role is active, a refused login keeps the new one `pending`
  ("waiting for the change on the cluster", at most a day) instead of failing it; the Web App
  shows `ALTER ROLE exponetdb_<role> PASSWORD '<SCRAM verifier>'` derived in the browser from
  the password just typed; the first verification round after the person ran it (every 30 s)
  activates the new password and retires the old one. Outage for ExponetDB's own reads: at
  most one round. No new write path to the target. (b) **Self-rotation by the worker**: the role
  changes its own password (`ALTER ROLE CURRENT_USER PASSWORD '<verifier>'`, which PostgreSQL
  allows every login role), as an operation `credential.rotate` for external clusters, planned
  and applied like the node path, generated by ExponetDB; no person runs SQL, the gap is the
  time between the commit and the next login (milliseconds), and scheduled rotation becomes
  possible. It is a new write by the Control Plane to a target over the network (role DDL,
  though only on the role itself) and needs the owner's yes (C-4, the "no direct DDL" rule).
  (c) Two login roles per ExponetDB role that alternate; changes the role model and every
  bootstrap script.
- **Default taken.** (a), in [`credentials-and-roles.md` §5](../03-database-model/credentials-and-roles.md#5-exponetdbs-own-credentials-lifecycle).
  A first password (no active one) still fails at once when it is wrong.
- **Consequence.** Rotations of external clusters need a person with a superuser or `CREATEROLE`
  login to run one statement; ExponetDB's reads as the role can fail for up to 30 s after it.
## OD-101. Scope of the session conditions of target health

- **Status.** DECIDED 2026-12-07 by the orchestrating session under the owner's delegation of
  2026-12-07 ([D-32](../14-roadmap/maturation/decisions.md); the owner's words in the
  initiative's `status.md`): option (b). `idle_in_transaction`, `long_running`,
  `stalled_sessions` and `lock_waits` are judged on the target's own database; connections and a
  horizon-holding session stay server-scoped, as their own condition; `datname` is added to the
  session notes. Reason: a target's page must point at its own database, while connection slots
  and the cleanup horizon really are the server's. Until it is implemented (a follow-up), (a)
  applies with the scope named. (Raised 2026-12-07 by the maturation workstream CI-ROOT,
  [report](../14-roadmap/maturation/reports/CI-ROOT.md) §1.)
- **Question.** **[OBSERVED]** The activity read of the health sampler
  (`packages/postgres/src/probes.ts`, `ACTIVITY`) reads `pg_stat_activity` of the whole server,
  every database. A target is a database, but `idle_in_transaction`, `long_running`,
  `stalled_sessions`, `lock_waits` and `connections_high`/`connections_critical` count the
  sessions of every database on its server ([`health.md` §3](../10-observability/health.md#3-named-conditions)
  does not state the scope). Should a target's health judge the sessions of other databases on
  the same server?
- **Why it matters.** A busy neighbor database makes every target on the server `degraded`
  (or `unhealthy`), with the same condition on each. For an operator that can be right (the
  connection slots are the server's; a long transaction in any database holds back the cleanup
  horizon of the shared catalogs; a lock wait on a shared object reaches every database) or
  wrong (a long-running report in another product's database is not this target's problem, and
  the target's page sends the operator to look in the wrong place). The terminate action is
  per target, so a condition caused by another database cannot be acted on from the page that
  shows it. On the shared test servers the cluster-wide read made the `http-registry` health
  test flaky; the tests now sample on a quiet server, which is not a product change.
  **[OBSERVED]** (review REV-CIR P3-4) The session notes a condition lists (pid, user,
  application, state, ages) carry no database name, so on a server that hosts several targets
  the operator cannot tell from the page whether a listed session belongs to this target's
  database or a neighbor's; any option keeps or adds `datname` to the notes.
- **Options.**
  (a) **Server-wide, as built**: every condition counts every database; the condition says so
  (the scope named in the text and in `values`), so the operator knows it may be a neighbor.
  (b) **Split by nature**: `idle_in_transaction`, `long_running`, `stalled_sessions` and
  `lock_waits` count only sessions connected to the target's database; `connections_high`,
  `connections_critical` stay server-wide (they are); `xid_age_high` already reads only the
  target's database (`age(datfrozenxid)` of `current_database()`) and stays so; a session of another
  database that holds back the server's horizon (an old `backend_xmin`) becomes its own
  server-scoped condition, shown on the cluster and, as a warning, on its targets.
  (c) **Per database, with a cluster view**: the target judges only its own database; every
  server-wide condition moves to the cluster's health (`health.md` §1 already names a cluster
  level), and the target shows "cluster degraded" as a link instead of degrading itself.
- **Recommendation.** (b): it keeps what is truly shared on every target and stops a
  neighbor's work from reading as this target's fault; (c) is cleaner but needs the cluster
  health view first.
- **Default if undecided.** (a), unchanged.
- **Blocks.** Nothing.
- **Owner decision needed.** Yes.

## OD-74. Break-glass without an external notification channel

- **Status.** OPEN (raised 2026-12-05 by the maturation workstream BG; discovery report
  [`break-glass.md` §8.2 (e)](../14-roadmap/maturation/discovery/break-glass.md)). The
  provisional decision [D-2](../14-roadmap/maturation/decisions.md) is built; OD-21 (the e-mail
  provider) is independent of break-glass once this is decided.
- **Question.** May a person activate break-glass when no external channel (webhook, e-mail) is
  enabled, so that only the in-product notification, the banner and the audit chain record it?
- **Options.** (a) Yes, in an acknowledged degraded mode: the person acknowledges that only the
  in-product notification exists, the grant is capped at 30 minutes and 3 uses whatever its
  tier, and its review must be done by another owner or admin when one exists; an owner can
  require an external channel with the parameter `degradedAllowed` of rule
  `breakglass.notification-minimum`. (b) No: every activation needs an enabled external channel.
- **Default if undecided.** (a), as built (D-2): refusing break-glass because a webhook is not
  configured would recreate the circular dependency it exists to break.
- **Owner check.** Confirm (a) or switch to (b) by the policy parameter (owner-only).

## OD-75. Co-sign or veto window for critical break-glass grants

- **Status.** OPEN (raised 2026-12-05 by the maturation workstream BG; discovery report
  [`break-glass.md` §8.4](../14-roadmap/maturation/discovery/break-glass.md)). The provisional
  decision [D-3](../14-roadmap/maturation/decisions.md) (none) is built.
- **Question.** Where two or more owners exist, should a `critical` grant need a second owner
  before it takes effect?
- **Options.** (a) None: the activation proceeds; the review afterwards must be independent.
  (b) A veto window: the other owners are told, any of them may approve at once or veto; without
  a veto the activation proceeds after 10 minutes. (c) A required approval of a second owner.
- **Default if undecided.** (a), as built (D-3): break-glass is the path for when others are
  unreachable. (b) is the recommended later option for `critical` grants; it is not built.
- **Owner check.** Choose (a), (b) or (c); (b) and (c) need new work.

## OD-76. The set of rules break-glass may override

- **Status.** OPEN (raised 2026-12-05 by the maturation workstream BG; discovery report
  [`break-glass.md` §5](../14-roadmap/maturation/discovery/break-glass.md)). The provisional
  decision [D-4](../14-roadmap/maturation/decisions.md) is built and the documents were corrected
  to the code; [D-19](../14-roadmap/maturation/decisions.md) is an owner question within it.
- **Question.** Which policy rules may a break-glass grant override?
- **Options.** (a) The code's set: the five rules tagged with a risk tier
  (`migration.staging-evidence`, `migration.staging-verify-digest`,
  `migration.dependencies-verified`, `migration.destructive-backup`,
  `connections.replication-protect`); never an approval requirement, never the critical cooling
  period. Within it (D-19): connection plans take no grant, because the terminate statement never
  ends replication or backup sessions, so overriding `connections.replication-protect` could not
  take effect; whether a person may ever end such a session under break-glass is part of this
  question. (b) A wider set.
- **Default if undecided.** (a), as built (D-4, D-19).
- **Owner check.** Confirm (a), and decide the connection-plan part of D-19.

## OD-77. Numeric defaults of break-glass

- **Status.** OPEN (raised 2026-12-05 by the maturation workstream BG; discovery report
  [`break-glass.md` §8.6 and §8.7](../14-roadmap/maturation/discovery/break-glass.md)). The
  provisional decisions [D-5](../14-roadmap/maturation/decisions.md) and
  [D-17](../14-roadmap/maturation/decisions.md) are built as policy parameters.
- **Question.** Are the built numeric defaults right?
- **Options.** (a) As built: risk tiers elevated 120 minutes / 10 uses, high 60 / 5, critical
  30 / 3, the degraded mode 30 / 3 whatever the tier; a grant's default is 1 use; one active
  grant per person and target; at most 4 activations and 360 grant-minutes per person and target
  a day; review due when the grant ends and overdue after 7 days, which refuses new activations
  of that person; escalation to every owner and admin after 15 minutes without an
  acknowledgement. (b) Other values, set by the owner as policy parameters.
- **Default if undecided.** (a), as built (D-5, D-17).
- **Owner check.** Confirm (a) or name other values; a change that lowers safety is owner-only.

## OD-78. Four eyes through one's own agent

- **Status.** OPEN (2026-12-05, maturation initiative, security workstream SEC, finding SEC-03).
  Nothing is built; the numbers OD-74 to OD-77 are left to the break-glass report's proposals.
- **Question.** **[OBSERVED]** `self_approval` is computed only when the plan's actor client is
  `web` or `cli` (bundle `plan-approvals`, `packages/auth/src/approvals.ts` `isSelfApproval`); a
  plan an agent proposed is never a self-approval ([OD-9](#od-9-approval-model-for-a-one-person-organization)
  makes "my agent proposed, I approve" legitimate, and `access.int.test.ts` pins it). With the
  rule `approval.self-approval` set to `allowed: false` ("another human must approve"), admin A
  can still approve their own production change by letting their own MCP client propose it:
  the trigger records `self_approval = false` and the rule never fires. A `critical` plan is not
  affected (dispatch refuses a critical plan whose actor is an agent). Should the stricter
  setting also catch a plan of the same person's agent?
- **Options.**
  - (a) When `allowed` is `false`, "approver identity = plan actor identity" counts as self
    whatever the client: a new trigger column `same_person` in an additive Control Store bundle
    and the rule at version 2. The default (`allowed: true`) and OD-9 are unchanged.
  - (b) Keep it as is and document that `allowed: false` covers plans made in the Web App and
    the CLI only.
  - (c) Make "same person" the rule for every setting, including the default: reverses OD-9.
- **Recommendation.** (a): the owner who asks for four eyes gets four eyes; nobody else notices.
- **Regression test once decided.** In `access.int.test.ts`, with `allowed: false`, a plan an MCP
  client of person A proposed and A approves is refused.

## OD-79. Targeted lockout of a known account

- **Status.** OPEN (2026-12-05, maturation SEC-09). Nothing is built.
- **Question.** **[OBSERVED]** Ten failed sign-ins within 15 minutes lock the account's `acct`
  and `idn` buckets for 15 minutes (`packages/auth/src/ratelimit.ts`); the address bucket trips
  only at 100. Anyone who knows the owner's address can keep the owner signed out from a few
  addresses, and the lockout notification reaches no one while OD-21 is open
  (`failures.ts` records it as `unavailable`). The trade-off is documented
  ([`identity.md`](../08-auth-and-security/identity.md) §2). Should a lockout bar every factor?
- **Options.**
  - (a) As today: the whole account is locked.
  - (b) A lockout bars only the password factor; an enrolled passkey (phishing-resistant, not
    guessable) still signs in while the password is locked.
  - (c) (b) plus a lockout counted per address and account pair, so a distant attacker locks
    only their own attempts.
- **Recommendation.** (b) now, recheck (c) once OD-21 gives the lockout notification a channel.
- **Regression test once decided.** A locked account signs in with its passkey and is refused
  with its password until the lock ends.

## OD-80. Maximum lifetime of production-capable API keys and machine grants

- **Status.** OPEN (2026-12-05, maturation SEC-08). Nothing is built.
- **Question.** **[DECIDED]** today ([`identity.md`](../08-auth-and-security/identity.md) §5):
  a machine grant and an API key live at most 365 days (default 90), whatever their scopes. A
  key holding `migrations.apply:prod` or `nodes.operate:prod` is a one-year production
  credential stored in a CI system. Production writes by a non-human still need an approval
  (`migration.agent-production`, `node.prod-apply-approval`), but the low-class production
  actions without approval (D-D1-2: `connections.cancel`, `backup.verify`,
  `backup.catalog.refresh`, `node.inspect`) do not. Should a production-capable key live
  shorter?
- **Options.**
  - (a) As today: 365 days at most for every key and machine grant.
  - (b) 90 days at most for a key or machine grant holding any `:prod` scope; 365 for the
    others. Keys that exist keep their expiry; the creation form explains the limit.
  - (c) (b) with 30 days.
- **Recommendation.** (b): a quarterly rotation of production credentials is common practice and
  is the default already.
- **Regression test once decided.** Creating a key with a `:prod` scope and an expiry beyond the
  limit is refused with `VALIDATION_FAILED`; without a `:prod` scope it is accepted.

## OD-81. Node scopes at MCP consent

- **Status.** OPEN (2026-12-05, maturation SEC-02). Built in the same change: the engine
  refuses an MCP client `node.plan` and every `nodes.operate` kind, also through `plan.apply`,
  `plan.withdraw` and `operation.cancel` (**[DECIDED]** by
  [OD-29](#od-29-node-changes-by-machine-callers-through-mcp-g5-follow-up-f9) (c), now enforced
  by the engine), and `node.inspect`, a read job (**[OPEN: D-SEC-2]**, a provisional [decision](../14-roadmap/maturation/decisions.md): OD-29 (c) names plans and
  applies; no MCP tool calls `node.inspect`, the owner confirms the tightening). Open is the
  consent side.
- **Question.** `nodes.plan` (`delegable`) and `nodes.operate:nonprod`/`:prod` (`tiered`) are
  still MCP-grantable, so the consent page can offer an MCP client scopes that now grant it
  nothing on a node. Should consent stop offering them?
- **Options.**
  - (a) Mark `nodes.plan` and `nodes.operate:*` `mcpGrantable: false`: consent no longer offers
    them to an MCP client and existing MCP grants that list them keep a scope without effect.
    Scope names stay stable.
  - (b) Keep them grantable (a future wave may serve node reads through `nodes.plan`).
- **Recommendation.** (a): a scope a person consents to should mean something; a later wave that
  serves node work through MCP reopens OD-29 anyway.

## OD-82. Refusing an unverified Control Store connection by default

- **Status.** OPEN (2026-12-05, maturation SEC-07). **[OPEN: D-SEC-3]** for this release, built
  (staged, taken by the orchestrating session after its review; owner check pending): a Control Store URL to another host that does not
  verify the server starts with a startup warning and the readiness finding
  `control_store_plaintext` or `control_store_unverified`; `EXPONETDB_CONTROL_STORE_TLS=require`
  refuses it, `disable` acknowledges plaintext on a private network
  ([deployment.md §2](../12-operations/deployment.md#2-configuration)).
- **Question.** When does refusal become the default, given that it is a breaking change: an
  installation that set neither `disable` nor `verify-full` stops starting?
- **Options.**
  - (a) In the first release after every known installation (today `app-01`) set `disable`
    or `verify-full` and its readiness no longer shows the finding; announced in the release
    notes as a breaking change.
  - (b) At a fixed date or wave (for example Wave 11), whatever the installations show.
  - (c) Never: keep the warning as the default and `require` as an opt-in.
- **Recommendation.** (a): the finding tells the owner when it is safe; nobody is surprised.
- **Regression test once decided.** The default case of `config.test.ts` turns from "starts,
  marked plaintext" into "refused with `tls_required`".

## OD-83. Worker concurrency lanes

- **Status.** OPEN (raised 2026-12-05 by the maturation workstream STAB, finding STB-07; numbered
  after OD-74 to OD-77 (break-glass) and OD-78 to OD-82 (SEC) of the same initiative).
- **Question.** The worker runs one operation at a time; a node job or a catalog refresh holds
  every other operation of the installation, on every target, for minutes. Should the worker
  run several lanes, with long node and backup kinds kept out of at least one lane?
- **Options.** (a) N lanes in one worker (default 4), a `long` lane filter by kind, pool raised
  ([ADR-0041](../01-architecture/adr/0041-worker-lanes-and-refresh-growth.md) §1). (b) Run
  several worker processes instead (no code change; more containers and logins). (c) Keep one
  operation at a time and shorten the waits.
- **Default if undecided.** (c) as today: nothing changes.

## OD-84. Retention of system refresh operations

- **Status.** OPEN (raised 2026-12-05 by the maturation workstream STAB, finding STB-10).
- **Question.** Since OD-73 about 288 system refresh operations per cluster per day are
  recorded, each with a plan, events and audit; `data-retention.md` keeps operations that
  changed something permanently, and nothing prunes them (VC-041). How are they bounded?
- **Options.** (a) A retention class for succeeded system refreshes (30 days, bounds 7 to 400;
  audit kept). (b) Record a refresh that changes nothing as an aggregated observation instead
  of an operation. (c) Keep everything and size the Control Store disk for it (OD-70)
  ([ADR-0041](../01-architecture/adr/0041-worker-lanes-and-refresh-growth.md) §2).
- **Default if undecided.** (c): nothing is deleted.

## OD-85. A dispatch re-check for the access kinds

- **Status.** OPEN (raised 2026-12-05 by the maturation workstream STAB, finding STB-05, kept
  open by the review REV-STAB F2). Pre-existing: these kinds never had a dispatch re-check.
- **Provisional decision.** Option (a) is adopted provisionally by the orchestrating session's
  [D-25](../14-roadmap/maturation/decisions.md) (2026-12-05, review REV-ACC R-1), because
  time-bound and incident access make a lapsed applier routine: the access kinds re-check the
  applier's live authority (`planAuthorityHolds`) and the approvals at dispatch, without the
  registry policy re-check, and fail `GRANT_REVOKED` before anything runs. The exemption list is
  empty. Stays open for the owner's confirmation. **Remainder** (REV-ACC R-11): the dispatch
  re-check holds the kind's base permission (`access.manage`, `policy.manage`) only; the
  access engine's owner-only and anti-escalation rules (`access.owner-only`,
  `access.no-self-escalation`, `access.policy-safety`) run at plan and apply, not again at
  dispatch, so an applier demoted from owner to admin between apply and dispatch still has an
  owner-only change run. Closing it needs `reevaluateAccessPlan` for the recorded actor in the
  dispatch transaction.
- **Question.** The worker's dispatch admission re-checks authority, policy and approvals for
  every kind it runs except the five `access.*` kinds (`access.role_binding.create`,
  `access.role_binding.delete`, `access.identity.enable`, `access.identity.erase`,
  `access.policy_settings.update`), which the access engine accepts with its own policy
  (`reevaluateAccessPlan`, reauthentication, the database's last-owner invariant); the registry
  re-check refuses every access plan. So a role binding accepted by a person who then loses
  `access.manage`, or whose approver withdraws, is still created. These are the
  privilege-granting kinds.
- **Options.** (a) A dispatch admission for the access kinds through the access engine
  (`reevaluateAccessPlan` for the recorded actor, plus the approval recount), failing
  `GRANT_REVOKED` or `PLAN_STALE` before anything runs. (b) Keep the exemption and document it
  as accepted risk (access plans start within seconds of acceptance unless they wait for an
  approval).
- **Default if undecided.** The exemption stays, pinned by
  `apps/server/test/dispatch-coverage.test.ts`; that test fails when the list changes, and the
  acceptance criterion of (a) is an empty exemption list with an integration case that revokes
  `access.manage` between accept and dispatch.


## OD-86. Verify-check details are target data

- **Added.** 2026-12-05 (maturation initiative, review REV-MIG round 2 of the
  MIG workstream; pre-existing since Wave 6).
- **Question.** Who may read the `detail` of a failing `verify.sql` check?
  It is a value read from the target's rows (the first failing row), and it
  was returned to everyone with `targets.read` (the operation view, REST,
  Web App, MCP `operation_get` and the other tools that return an
  operation, `migration.get`) on every tier, production included: a viewer
  or an agent could read production values that `sql_query` would refuse
  them (OD-13 (a)) or mask.
- **Options.** (a) on production, only to a caller who may read the
  target's rows as `sql_query` would, and only when the target has no
  sensitive columns; a marker for everyone else; nonprod unchanged;
  (b) (a) on every tier; (c) never store a `detail` (only the check name and
  outcome), on every tier.
- **Provisional default (D-MIG-5, built).** (a), see
  [`verification.md` §4.4](../04-migrations/verification.md#44-result-contract).
- **Recommendation.** (a); revisit (b) if nonprod targets hold copies of
  real data.
- **Blocks.** Nothing.
- **Owner decision needed.** Yes.

## OD-87. The promotion stream for a person bound to one target

**[DECIDED]** 2026-12-07 by the orchestrating session under the owner's
delegation of 2026-12-07 ([D-26](../14-roadmap/maturation/decisions.md); the
owner's words in the initiative's `status.md`): option (b). The stream is
given to any caller who reads a target of the project, filtered to the
targets the caller reads; environments without a visible target read as
having none, without a count. Until it is implemented (a follow-up), (a)
applies as built.

- **Added.** 2026-12-06 (maturation round 2, walkthrough UXT-1 N-03).
- **Question.** A developer bound to the staging target only gets
  `NOT_FOUND` for the project's promotion stream
  (`GET /projects/{id}/migrations`), so the Web App's Promotion page cannot
  show what is ready for production or who can promote it. The rule is a
  pinned spec (`http-wave8.int.test.ts`: a person who reads one target only
  does not see the stream; restored on 2026-12-06 after PR #88): the stream
  names every environment of the project and its migration state.
- **Options.** (a) as built: the stream stays a read of the project; the Web
  App says the page needs access to the whole project and names who can
  promote from what it can read; (b) the stream for any caller who reads a
  target of the project, filtered to those targets (the stream is already
  filtered per target; environments without a visible target read as
  having none, without a count); (c) (a), but `PERMISSION_DENIED` with a
  hand-off for a caller who reads a target of the project (its existence is
  no secret to them).
- **Not part of it.** The draft form's execution role: the aliases a target
  resolves are already readable on the target (`POST
  /targets/{id}/migrations/validate`, `executionRoleAliases`, names only),
  so the Web App can fill the field without the project's execution-roles
  read, which shows every environment's bindings and exceptions and stays a
  project read.
- **Recommendation.** (b): it gives the staging developer their own column
  and reveals nothing about environments they cannot read.
- **Blocks.** Nothing.
- **Owner decision needed.** Yes.
## Decisions of the verification campaign fixes (2026-11-02, under the owner's delegation)

On 2026-11-02 the owner told the fix session of the verification campaign of 2026-10-28
"I confirm the decisions, you can decide as expert". The session records every decision it took
under that delegation here, with the option and the reason; the owner can revisit any of them.

| Source | Decision | Reason |
|---|---|---|
| OD-68, D2-D1 | (b): a registry memory fact, a warning and refused agent reads where it is missing; `verify.sql` under the size rule; P1 | the guard cannot bound rows times values; a memory-limited server ends one backend instead of the cluster |
| OD-69 | (b): clamp a skewed audit event to the head's time, bounded to 24 h | keeps the chain writable through a short step without bridging it |
| OD-70, S6-D2, C1-D2 | the built audit and quota confirmed; a configured volume component; restart policy and WAL volume in the deployment record; a human-only purge of unreferenced revisions older than 90 days; no general REST rate limit; P1 | the disk is the control plane's, not the data plane's; the quota closes the low-privilege path |
| OD-70 (d), permission | the purge uses `operations.recover` (human only), not a new permission | it is recovery of the Control Plane's own state like `operation.force_release`; a new permission would change every role definition for one admin action |
| VC-011 (RB-14) | a lost keyring with no copy is a new installation; custody in three places and a yearly restore test; a missing key answers 503 `SECRET_KEY_UNAVAILABLE` | the job key and the node CA key are wrapped by the same keyring, so no node job can rotate credentials without it; an audited offline reset would add a tool that rewrites wrapped secrets, a larger risk than a documented new installation |
| OD-64, B1-D3 | four hours from the apply request; later approvals refused, the worker cancels | the documented window; dispatch re-checks bindings anyway |
| B1-D4 | `operation.force_release`, as defined before G1 (a `high` planned operation, a person, re-authentication at apply), as the exit of `needs_attention` for every kind, with a stated outcome and a reason, rather than per-kind retry rules | one action closes the dead end for every kind, present and future |
| D0-01 | a production `migration.verify` that names a stuck operation needs an approval and a fresh re-authentication | closing an operation on production is a recovery like `migration.resume` |
| OD-60, S2-D2 | (a) for `amcheck`; a drill may carry row-count bounds (`row_counts`); without them it passes without a data check and says so; a short replay fails it | a mandatory data check needs bounds only the person knows; the replay end catches the deleted segment without one |
| OD-102 | Where the private key that signs agent releases lives (ADR-0042) | **decided** 2026-12-22 by the owner: (a); the signing step is built and waits for the keys | (a) in a GitHub environment of its own that only `main` can use, plus a second key kept offline | the first signed agent release and with it agent updates through ExponetDB | decided; the owner creates the keys |
| S2-D1, D-R1-2 | the node computes WAL gaps itself (a `repo-ls` listing) and `backup.verify` fails on a gap after the start of the backups it verifies | pgBackRest's verify does not report a missing segment between two others; nothing else can see it |
| VC-079, VC-153 (evidence) | an evidence row counts only when an operation of the evidence target listed the migration, the evidence target's ledger agrees with its mirror and the verification is mirrored; no override | the mirror exists to catch tampering; a hand-written row quoting a genuine operation id passed every earlier check |
| VC-023 (generation) | a mirror of another generation is a divergence; nothing is mirrored for it until `ledger.reconcile` adopts the ledger; the bump itself stays unbuilt | a restore that bumps the generation must not switch the divergence check off or re-adopt the restored ledger |
| VC-045 (mirror) | the mirror is revert-only by trigger (`EXM03`); the worker archives rows only inside a running `ledger.reconcile` that lists them | "insert-and-revert-only" was code convention that a compromised worker role could ignore |
| VC-022 (watch) | the ledger watch runs every 10 minutes per active or suspended target and opens a critical `health` finding `ledger_divergence`; it does not suspend the target | plans already refuse on divergence, so a suspension would only turn a stale mirror into an outage; a finding and an audit event make it visible |
| VC-074 (endpoint add) | the plan probes the address with the cluster's observer credential and is refused `CLUSTER_IDENTITY_MISMATCH` naming both identifiers; an unreachable address is planned and shows `probe: unreachable`; a pending cluster is not probed (no identity yet); the apply does not probe again | a reachable address of another instance suspends targets within seconds; an address that is down (maintenance) is a legitimate thing to register, and the plan expires in minutes |
| VC-071, VC-073 (clone, standby) | a copy of the registered database (another database oid) is `TARGET_IDENTITY_MISMATCH` and a primary in recovery is `TARGET_READ_ONLY`, both at plan and at apply; no health condition for either | the typed refusal stops every write; a health condition and a surfaced clone are display work left for the Web App group |
| VC-075 (database move) | the sentence that a restore "re-stamps the marker" is removed; a moved database is imported and registered as a new target (history imported, baseline accepted) | a `target.rehome` kind would take an adopted marker and a generation bump, the exact thing VC-023 shows the store cannot yet handle safely; import-after-move works today |
| VC-087 (hotfix follow-up) | deferred: the `hotfix_without_evidence` finding and the break-glass ledger mark are not built | needs a ledger-row source column on frozen target schema (a new ledger version) and the break-glass flow is itself waived until OD-21; recorded, not silently dropped |
| VC-136 (comments) | `fp1` does not cover comments; documented as a known blind spot; a check that counts them is `fp2` through an ADR | `fp1` is frozen; comments reach agents as untrusted text, so the gap is stated where agents read |
| VC-013, VC-068 (hostile SQL) | block comments nest at most 32 deep and start at most 32 times inside one run of operator characters, a migration file holds at most 10,000 statements, all refused before the parser or the classifier with a named `limit`; no worker-thread deadline | a 160 KB file held the serving thread for 38 s; the byte and token bounds ignore comments; real files have a nesting of 0 to 2 and far fewer statements |
| VC-014 (request memory) | the bundles of one lint or plan request share 400,000 parse tokens (two largest files); a bundle over it is a blocking `parse_error` naming `request_tokens` and the others are still linted | the analysis of each bundle is kept in the report (about 650 bytes per token); the legacy import keeps its own 1,000,000 because it keeps compact facts |
| VC-046, VC-078 (large bodies) | a route with a body over 64 KiB authenticates and asks for the action's permission anywhere before reading the body; at most four such bodies at once per process; 1,024 connections per listener | an authenticated viewer could make the process buffer and parse 32 MiB per request; the flood figures are in the finding; the validation detail stays after authorization |
| VC-146 (lint) | `pg_read_file`, `pg_read_binary_file`, `pg_ls_dir`, `pg_stat_file`, `lo_import`, `lo_export` and the languages `plpythonu`, `plpython2u`, `plpython3u`, `plperlu`, `pltclu`, `c`, `internal` are `forbidden_statement`, found lexically (also in bodies) | a more privileged migrator role (a Supabase-origin schema) would have run them; the lexical check is a guard for honest authors, not a barrier (a string passed to `EXECUTE`, `EXECUTE format(…)` and a third body level are not scanned; the migrator role's missing privileges stop those) and has no exception path; the languages are an allowlist (`sql`, `plpgsql`, `plperl`, `pltcl`, `plv8`) |
| VC-028, VC-030, VC-032 (lint precision) | stable defaults (`now()`, `statement_timestamp()`, `transaction_timestamp()`) are no rewrite; a validated `CHECK (column IS NOT NULL)` of the target (read from the catalog) or of the same request proves a `SET NOT NULL`; a new rule `lock_held_across_slow_statement` | catalog facts and in-request state make the rules precise without a way to wave a finding through; the lint stays the same code in CLI, REST and MCP |
| Lint false positives (decisions-B3, S5 D1) | **catalog facts, not a per-finding acknowledgement** | an acknowledgement is a reason typed by the person who wants the bundle through, checked by no one; precise rules do not need one. VC-029 (column types) and VC-070 (dependent views) need two more facts (old column types, views that read a column) and a lint-level override of the parser's statement class; recorded, not built |
| Project settings home (VC-020, VC-024, decisions-B1 D-1) | **the registry project record** holds `lintProfile`, `lint` and `invariants`; the plan request's copy is not trusted for a production plan; a lowered blocking rule on production needs an approval | the server cannot tell the CLI's working-tree file from the reviewed one; **not built** (a registry record, an audited change route and a policy rule are a change of their own) |
| VC-037 (operational metrics), VC-040 (time bases), VC-041 (writes) | **built in part:** the route label; the worker task `metrics.refresh` (operations by state and the oldest waiting, nodes by state, the soonest node certificate as a Unix time, targets by health, when the gauges were last set); plan times, token windows and node offline in database time, a monotonic lease belief and the readiness warning `clock_skew`; an unchanged open finding is written once a day | the eight metrics that need instrumentation of the engine are marked [PLANNED] in self-observability.md §3 and a test keeps the table honest; the gauges have to be refreshed by a task because no request records them |
| VC-039 (findings for an expiring certificate), VC-041 (pruning), VC-152 (target TLS classes) | **recorded, not built** | a finding for a node or a gateway certificate needs a new subject kind in `observation.subject_findings` (an additive Control Store bundle, its guard and REST/Web exposure); the pruning of the documented retention classes needs a job per class with its own audit and tests; both are changes of their own. Meanwhile `exdb_node_certificate_not_after_timestamp_seconds` makes an expiring node certificate alertable and `agent.refused` is a warning with its reason |
| Catalog refresh on a schedule (VC-038) | **not built; the documents say so**: a refresh is the operation `backup.catalog.refresh`, started by a person or a client. **Superseded by OD-73** (owner, 2026-11-09): the worker refreshes every 5 minutes | a scheduled one would plan and apply as the system on a production cluster with no one to approve it; `catalog_stale` after 30 minutes is the signal; the drill and scratch findings are computed by the worker task `backups.findings` |
| `idempotency_in_progress` (VC-053 review) | stays a plain CONFLICT 409 | a retryable code for "this key is still in progress" is a contract addition; clients retry after a pause |
| `migration lint` scope (TC-041) | **selectors and `--since`, findings of the others skipped**; `--exclude-applied` not built | an applied bundle cannot change, so the red is permanent for a project with one old blocking bundle; excluding applied bundles needs the server's ledger, the CLI lint is offline by design |
| Response tolerance (TC-040) | **the CLI ignores unknown fields and judges the rest**; the contract keeps strict objects and closed enums | a field added within a major is normal (versioning.md §2); a value outside a closed enum is the CLI being behind, and it says so; `minCliVersion` lets the server name the oldest CLI it serves; making 175 enums extensible is a contract-wide change of its own |
| Scratch environment (TC-065) | **an environment slug `scratch` or with `scratch` as a dash-separated word** | the registry has no scratch flag; the slug is the one thing the registry records about the purpose; a project that names it otherwise cannot use the script, which is the safe direction |
| Presets (TC-074) | **no new preset**; the declared scopes are corrected and `--preset` takes several | `operator:*` already holds `nodes.plan`; a fleet preset would be a policy statement about who administers nodes |
| Owned repositories (TC-047) | **adopted only; RB-06 says so** | the hand-over to `owned` and the expire route need the storage decision of OD-4 |
| Empty managed hba block (TC-071) | **the marker pair stays** | the readback of a write reads the block; a block that vanished would look like a lost write |
| Plural forms in the Web App (TC-066 W-08) | **`{n, plural, one {…} other {…}}` in the message catalog, Intl.PluralRules** | one rule for every count message instead of an "s" appended in each |
| Finding writes (VC-041) | **an unchanged open finding is read, and written at most once a day**; `occurrences` counts those writes, the Web App says "Recorded N times" | 13,968 open findings were 1.3 million row updates a day |
| Recorded, not built (first campaign) | TC-016/E2 (the agent does not report `pendingRestart` or the server certificate end), TC-021 (quadratic `survivingExpectations`, unbounded across files), TC-027 and TC-028 (regression artifacts and local evidence of W9-04/W9-02), TC-038 (390 px node page), TC-048/E6 (enrollment tokens listed and revoked: an additive bundle, a sweep and routes), TC-054 (a refusal before pixels on an unrecorded platform), TC-058/E5 (a read route for job keys), TC-059, TC-060 (a busy code for lock contention on catalog reads), TC-061/MIG-11 (the documented cleanup-migration alternative), TC-062 (`exponetdb.missing_migrations` in the ledger bootstrap, which the frozen ledger guard set does not hold), TC-064 (twelve of fourteen items), TC-066 (nine of ten items), TC-067 (axe routes), TC-069 (a message naming the host clock), TC-070 (the torn helper-ledger tail), TC-072 (unit hardening, to be proven on a host), TC-075 (the rest) | each needs a change of its own (a Control Store bundle, a route and a client, a Go change proven on a systemd host, a web layout test in a browser) that a pass over the whole list cannot honestly verify; none hides a defect in what runs: the readers of the record see them here, in the review document and in `R/verdicts.md` |
| Branch protection of `main` (VC-018) | **owner action**: protect `main` with the required `typescript`, `go` and browser jobs and a pull request before merge | it is a repository setting, not a file; the workflow no longer cancels a run on `main` and runs the three checks `verify` runs |

## Owner decisions of the REOSA production session (2026-11-04)

REOSA production moved from the hosted provider to `db-01` on 2026-11-04 (18:54 UTC,
database `reosa_production` on cluster `cls_01M00000000000000000000001`, the cluster that
already holds `reosa/platform/staging`). The observed-target plan for production on the hosted
provider (ADR-0039, W10-D3) therefore no longer fits REOSA production. The owner decided the
following in the session that connects production to ExponetDB. **[DECIDED]** 2026-11-04,
source: the owner's answers in that session (each with the session's recommendation).

| # | Topic | Decision | Consequence |
|---|---|---|---|
| P1 | OD-7b, W10-D3 for REOSA production | REOSA production on `db-01` is registered as a **managed** target `reosa/platform/production` (identity marker, `exponetdb` schema, ledger), not observed and never observed first (a path is never reused, OD-71) | OD-7b is amended for this one target: applies through ExponetDB are allowed once its baseline verification passed, each step with the owner's yes; W10-D3 and W10-D4 are superseded for REOSA production; ADR-0039 stays in force for other hosted targets; OD-71 does not arise for REOSA production |
| P2 | The 40 bundles already effective on production | OD-72 option (a): build a baseline that covers bundles, then import and baseline production | the import of production waits for that change, its review and its deploy (on the owner's word, W10-D10) |
| P3 | Legacy ledgers of production | the import reads `supabase`, `drizzle` and `applied_migrations` (the last is absent on production and contributes nothing) through the project's hints file | one hints file for both environments |
| P4 | Scratch for the production import | its own empty database `reosa_production_scratch` (owner `reosa_prd_owner`) with its own nonprod environment and target; the staging scratch stays as it is | the scratch owner resolves to the production owner (`differs_from_target` otherwise) |
| P5 | OD-4 storage (W10-D9) | adopt the running pgBackRest repositories on Cloudflare R2 (repo1 and repo2, read-only first: `adopted_observed`) and bind them **before** the production target exists, with a nonprod drill through ExponetDB | the first production target makes the whole cluster prod tier; `EXPONETDB_BACKUP_EXECUTION=nonprod` then refuses backup runs on it |
| P6 | Backup requirement at plan acceptance | **[OBSERVED]** (code reading) `registryAcceptDependencies.requirementMet` (`packages/registry/src/apply.ts`) meets only `break_glass` and `reauth`, so `migration.destructive-backup` cannot be met by a verified backup; prove it, then fix it in a separate small pull request | until then a destructive production migration needs break-glass. **[OBSERVED]** Fixed: plan acceptance asks the backup catalog of the plan's cluster (`backupRequirementMet`, a verified off-host backup newer than the rule's age in a catalog reconciled within 10 minutes) |
| P7 | Deploys | unchanged: only on the owner's word (W10-D10) | |

## Owner decisions of the Wave 10 order (2026-11-03)

The owner's Wave 10 order ([`../14-roadmap/orders/wave-10-order.md`](../14-roadmap/orders/wave-10-order.md))
was confirmed by the owner on 2026-11-03 with every default of its §3 ("Ja, alle so").
**[DECIDED]** 2026-11-03, source: that order §3 and its confirmation row. OD-65 and OD-66 are
above. They change no other DECIDED rule; OD-7b stays in force.

| # | Topic | Decision | Consequence |
|---|---|---|---|
| W10-D1 | OD-66 | option (a) | G10 row 3: staging-first applies, production evidence checked by a plan only until Wave 11 |
| W10-D2 | OD-65 | option (a) for E16 and E18 | both detections are built in Wave 10 (W10-3); the G6 waivers close with them |
| W10-D3 | Observing REOSA production on the hosted provider | a target `reosa/platform/production` in state `registered` with an observer credential only; no identity marker, no `exponetdb` schema, no other write | OD-7b's "at most read-only observation"; the target is never `active` before Wave 11 |
| W10-D4 | The observer role on hosted production | created only after the owner's GO in chat for the exact statement list the session prepares (observer part of the bootstrap SQL), with a read-back query | the one permitted change on production in Wave 10 |
| W10-D5 | `reosa/status/production` | later, not in Wave 10 | G10 covers the platform stream |
| W10-D6 | SDK and CLI for REOSA | packed tarballs pinned by commit and checksum, committed in REOSA under `vendor/exponetdb/` | no package registry, no token in CI |
| W10-D7 | Runtime schema contract | REOSA's health compares a bundle list baked into the build with the target's ledger directly (works when ExponetDB is down, C-29); production compares with the legacy ledgers until Wave 11 | no runtime dependency of REOSA on ExponetDB |
| W10-D8 | Track B | the open G9 host items on `db-01` are part of Wave 10 as a separate pull request, each host step with the owner's GO | the repository binding waits for OD-4-storage |
| W10-D9 | OD-4 storage | **not decided** (the order had no default) | `OPEN — BLOCKS G9 FULL ACCEPTANCE`, unchanged |
| W10-D10 | Deploys | only on the owner's word | merged packages are not live until the owner says so |

## Owner decisions of the Wave 9 Part B order (2026-10-26)

The owner's Wave 9 Part B implementation order of 2026-10-26 (backup,
restore, performance, security hardening; run in parallel to the UI/UX
session of `davdxpx/ExponetDB#42`) takes these decisions after an explicit
discussion with the owner. **[DECIDED]** 2026-10-26, source: that order §1.
They change no other DECIDED rule.

| # | Topic | Decision | Consequence |
|---|---|---|---|
| P1 | OD-8 | technical default option (a); the legal review is open (EXTERNAL LEGAL REVIEW, `NOT PROVEN`) | Wave 9 records follow the retention rules; productive use with personal data waits for the legal review |
| P2 | OD-53 | option (a), fail closed | an approval per production plan with an owner-name lineage mismatch |
| P3 | OD-54 | option (a), `registry.cluster.adopt_agent` | the only path from `external` to `agent` |
| P4 | OD-55 | options (c) and (d) | procedural agent plans need a person on every tier; ledger and marker protected transactionally; cross-project reach a residual |
| P5 | OD-56 | option (a), HMAC under a server-side key | changed excused values fail closed |
| P6 | OD-4 storage | **not decided**: `OPEN — BLOCKS G9 FULL ACCEPTANCE`; provider-neutral, several repositories per cluster, adopt read-only first | the provisional recommendation is not a decision |
| P7 | Not closed silently | OD-10, OD-12, OD-21, OD-27, OD-29, OD-41 to OD-50 stay as they are | features that depend on them fail closed |

## Decisions of the Wave 9 order (2026-10-21)

The owner's Wave 9 order ([`../14-roadmap/orders/wave-9-order.md`](../14-roadmap/orders/wave-9-order.md))
lists four **[OWNER]** instructions and seven **[DEFAULT]** proposals that
stand unless the owner overrules them. **[DECIDED]** 2026-10-21, source: the
Wave 9 order ([Part A record §2](../14-roadmap/gates/9-part-a.md#2-decisions-of-the-wave-9-order)).
OD-4 (D-B1), OD-7 (owner item 4), OD-51 (D-A1) and OD-52 (D-B2) are above.

| # | Topic | Decision | Kind |
|---|---|---|---|
| O1 | Order of work | Part A (the migration engine for real, imported schemas) first, as its own pull request and record, then Part B (Wave 9 proper); Part A may be merged before Part B is finished | OWNER |
| O2 | Scope pull-forward | Part A brings forward the product capabilities of Wave 10 (import of a real Supabase-origin history, per-environment execution roles, external-cluster onboarding), not its REOSA-side deliverables | OWNER |
| O3 | Quality over speed | the professional design even when it costs more code: contracts first, additive bundles, ADRs where a DECIDED rule changes, real-PostgreSQL tests, independent review rounds, truthful records | OWNER |
| O4 | OD-7 | split into OD-7a (yes) and OD-7b (no applies before Wave 11), see OD-7 | OWNER |
| D-A2 | Execution roles per environment | the alias → role map is resolved per (project, environment), the project map as default; one resolver, no direct reader of the project map ([ADR-0034](../01-architecture/adr/0034-execution-roles-for-adopted-schemas.md)) | DEFAULT |
| D-B3 | OD-8 | option (a) recommended; **not decided**: a stop-and-ask point before Part B | DEFAULT (recommendation only) |
| D-B4 | L2 and L3 in Wave 9 | `pg_dump` (L2) and restic to a second provider (L3), engine-independent, are part of Wave 9; restic needs an allowlist addition | DEFAULT |
| D-B5 | The G5 waiver | node capabilities are developed and proven only on disposable hosts; closing the waiver needs `node-pg` and `node-host-scenarios` on a disposable Ubuntu 24.04 VM; without one the items stay `NOT PROVEN` and the session asks the owner | DEFAULT |

## Decisions of the Wave 8 order (2026-10-13)

The owner's Wave 8 order ([`../14-roadmap/orders/wave-8-order.md`](../14-roadmap/orders/wave-8-order.md))
lists thirteen decisions. Those marked **[OWNER]** are the owner's briefing;
those marked **[DEFAULT]** are proposals that stand unless the owner overrules
them. **[DECIDED]** 2026-10-13, source: the Wave 8 order
([G8 record §3](../14-roadmap/gates/8.md#3-owner-decisions-of-the-wave-8-order)).
OD-1 (D4) and OD-11 (D5) are above.

| # | Topic | Decision | Kind |
|---|---|---|---|
| D1 | Start | Wave 8 starts on 2026-10-13; the pending G7 acceptance is not a dependency | OWNER |
| D2 | Supabase UI source | adopted by copy under [ADR-0030](../01-architecture/adr/0030-supabase-ui-source-adoption.md), which amends C-2 and ADR-0017 for the Web App UI | OWNER |
| D3 | Never copied | fonts, logos and wordmarks, the brand green scale, third-party and MCP-client logos, `packages/icons` and `build-icons`, `packages/common`, anything importing `@supabase/*`, `next`, `next-themes`, `openai`, `mermaid`, `sql-to-rest`; Studio's data layer; the clean-room areas | OWNER (rule), DEFAULT (list) |
| D6 | The vanilla Web App | deleted once the new app passes the parity oracle; no dual UI; every external URL keeps working | OWNER (discard), DEFAULT (mechanism) |
| D7 | Wave 9 and OD-21 screens | built as pages with a named "not available yet" state and the right navigation entry; never mock data | DEFAULT |
| D8 | Server work | only the additive endpoints of the order §9, contracts first, with tests; anything else is asked first | DEFAULT |
| D9 | CSP | stays `default-src 'none'; script-src 'self'; style-src 'self'` plus `font-src 'self'` and `worker-src 'self'`; no `unsafe-inline`, nonce or `unsafe-eval`; a relaxation is asked first | DEFAULT |
| D10 | Browser transport | an app-local typed client over a browser-safe SDK subpath `@exponetdb/sdk/operations` (the operations table and types only); the SDK's token transport stays Node-only | DEFAULT |
| D11 | Design-system app | a static Vite site; built, not deployed (OD-39) | DEFAULT |
| D12 | Subagent models | Sonnet or Haiku for about 99% of the work, Opus only for an allowlist of security-bearing and decisive tasks, each logged in the G8 record | OWNER |
| D13 | Deployment and acceptance | no deployment, no `app-01` change and no gate acceptance by the session; only the owner accepts G8 | DEFAULT |

## Owner decisions in the Wave 8 session (2026-10-13)

Questions raised by the Wave 8 work (order §13) and answered by the owner in
the session. **[DECIDED]** 2026-10-13, source: the owner
([G8 record §3](../14-roadmap/gates/8.md#3-owner-decisions-of-the-wave-8-order)).

| # | Topic | Decision |
|---|---|---|
| S1 | SQL editor ([OD-40](#od-40-the-sql-editor-component-under-the-web-apps-csp)) | CodeMirror 6 built to work and look like Supabase's SQL editor; the CSP stays strict |
| S2 | Raw statement view (`GET /statements/{digest}/raw`) | the owner left the choice to the session, which takes the **live lookup**: the text is read from the target at request time (the statistics view that still holds the statement) through the read-only adapter path and checked against the digest; no new store of statement text in the Control Store; secrets in statements (passwords, connection strings) are still removed; a statement the target no longer holds, or a target that cannot be reached, is a named "not available" error, never stale or invented text; human only, re-authentication within 15 minutes, per statement, audited (order §9) |
| S3 | Role verifiers (`POST /clusters/{id}/role-verifiers`) | build it: write-only storage for SCRAM verifiers in a new additive Control Store bundle (sealed, never readable back through any interface) and a new operation kind that sets a role's verifier through plan, apply and verify; the password never appears in any log, response or audit record (C-20) |
| S4 | Declared tier on clusters ([OD-22](#od-22-authority-needed-to-register-a-database-whose-intended-tier-is-unknown)) | build both: the declared-tier field and a tier-aware `registry.manage` |
| S5 | Look of the Web App | the adopted Supabase UI is given a light ExponetDB character everywhere, so the product does not look like a one-to-one copy: through the token inputs and small, consistent choices of shape, spacing, density and emphasis, within the neutral placeholder brand of OD-11 (no new brand, no new fonts, no logo) |
| S6 | Delivery | Wave 8 is delivered in two pull requests: `davdxpx/ExponetDB#24` (part 1: foundation, design system, the new Web App beside the old one, first server batch) is merged by the owner before G8; a new session continues with a new pull request; G8 is judged on the complete wave and stays the owner's |
| S7 | Audit export (`GET /audit-events/export`) | asked by the part 2 session: `ac1` hashes the whole stored event, while `audit.read` shows a minimized view, so an export that verifies offline needs the full event. Decided: **full events behind a new gate**: each line carries the sequence, the previous hash, the hash and the stored event verbatim; a new human-only action `audit.export` for owners and admins with fresh re-authentication, separate from `audit.read`; the export is itself audited |
| S8 | Scope strings of a tiered `registry.manage` | asked by the part 2 session: the tier of `registry.manage` is enforced through role-binding coverage and grant tiers, but the frozen `oauth-delegation` bundle's `verify.sql` pins the stored OAuth scope catalog exactly, so the literal scopes `registry.manage:prod` and `registry.manage:nonprod` cannot be added without a new verification version. Decided: **keep as is**: one untiered `registry.manage` scope (human sessions only), the tier carried by bindings and grant tiers; recorded as a limit of G8 |
| S9 | Accent color | after seeing screenshots of the Web App the owner chose a **turquoise accent** (the family of `#13A28E`) instead of the placeholder indigo, and no purple: the reserved `production` token moves off purple to a distinct non-error hue. The owner chose the color only because they like it; it is no reference to another product: no name, string, logo or font of any other product is used. This replaces the hue of the OD-11 placeholder and overrides, for this color only, the Wave 8 order's list of colors not to use; fonts, wordmark and the rest of OD-11 stay |
| S10 | Account system | the owner asked for a fully built account area like Supabase's: an account menu in the header with an avatar (initials or an uploaded profile picture), name and email, a direct theme switch, and links to the account pages (profile with display name and profile picture, preferences, security: passkeys, authenticator, recovery codes and sessions, connected applications, the person's own activity), replacing the plain "Account" text button. This includes the server side the profile picture needs (stored same-origin, never a remote image), additive and contracts first |

## Owner decisions after the Wave 8 session

**[DECIDED]** with the date of each row, source: the owner.

| # | Date | Topic | Decision |
|---|---|---|---|
| S11 | 2026-10-21 | Server providers with logos | "Real icons give an application a lot of quality; they are no dependency once copied into the project." The `provider` of a server becomes a long list of well-known providers, each shown with its logo to the left of its name. The selection of the providers and the source of the logos are the implementing session's choice: the list in [`../01-architecture/domain-model.md` §3.2](../01-architecture/domain-model.md#32-physical-layer) (additive; the four Wave 4 values keep their meaning; [OD-49](#od-49-the-server-provider-enum-and-apiv1-ga) for GA) |

## OD-95. Time-bound access defaults

**[OPEN]** (raised 2026-12-05 by the maturation workstream ACC, finding F-2 of
the UXT-3 walkthrough.) Role bindings may now end
([`../08-auth-and-security/authorization.md` §3.2](../08-auth-and-security/authorization.md#32-time-bound-bindings-and-incident-access)).
The workstream took these defaults; each is reversible in code:

1. A binding without an end that reaches production stays allowed (the
   maturation order said so) and is flagged in the access review. Option: an
   owner-only policy parameter that requires an end for production-reaching
   bindings of non-owners.
2. The incident preset grants `viewer`, `operator` or `developer` on one
   target for at most 24 hours with a reason. A built-in **data reader** role
   (`targets.read`, `schema.read`, `data.read`, nothing else) would make the
   narrowest incident grant possible; it needs a new role, a new Control Store
   bundle seeding it and a contract change of `RoleId`. Not built.
3. Longest end of any binding: 365 days (the Control Store allows 366).
4. The access review shows no last use of a binding: recording it would
   write on every authorized request. Option: a throttled per-binding
   last-use record like the API keys' (5 minutes).
5. Incident access needs no second person; an approval rule for production
   access grants (UXT-3 F-S4) is a separate question for the approvals work.

## OD-97. The requester's name on the approval queue

**[DECIDED]** 2026-12-07 by the orchestrating session under the owner's
delegation of 2026-12-07 ([D-29](../14-roadmap/maturation/decisions.md)):
option (a), as built. Reason: an approver must know whose change they decide,
and the queue is limited to people who may decide it; never an email.
(Raised 2026-12-06 by the maturation workstream APR, REV-APR round 4;
OD-8 (a).) Since round 2 of the walkthroughs (UXT-5 N3) each card
of the approval queue (`GET /approvals`, `ApprovalQueueItem.requester`)
names who asked for the change: the pseudonym `human #n`, the client acting
for them, and the person's display name (never an email). Everywhere else a
person's name is shown only to a person holding `access.read` in a Web App
session; operation and plan reads give everyone else, including every
delegated principal (agents, service accounts, the person's own CLI), the
pseudonym only ([`../06-rest-api/resources.md`](../06-rest-api/resources.md)).
The queue is read only by approvers (`plans.approve`, Web App session), but
an approver need not hold `access.read`, so such an approver sees a name the
other reads would withhold.

- **(a) Keep the name for approvers** (default, as built): whoever approves
  must be able to tell whose change it is, and the queue is already limited
  to people who may decide the plan.
- **(b) Label only**, like the other reads: an approver without
  `access.read` sees `human #n` and opens the person through Access only if
  they may.

The behavior stays (a) as built. Nothing is blocked.

## OD-98. Lock risk of a metadata-only `ADD COLUMN` on production

**[DECIDED]** 2026-12-07 by the orchestrating session under the owner's
delegation of 2026-12-07 ([D-30](../14-roadmap/maturation/decisions.md); the
owner's words in the initiative's `status.md`): option (a), as built. Every
`ADD COLUMN` on production keeps lock severity `high` and the approval.

- **Added.** 2026-12-06 (maturation round 2, walkthrough UXT-5 N8;
  [D-MIG-7](../14-roadmap/maturation/decisions.md)).
- **Context.** Every `ADD COLUMN` on production is lock severity `high` and
  so needs an approval (`migration.lock-risk`). PostgreSQL 16 to 18 take
  `ACCESS EXCLUSIVE` for every `ADD COLUMN` variant; a nullable column, or
  one with a non-volatile default, is a catalog change only and holds the
  lock briefly, but while it waits behind an open transaction every later
  reader and writer of the table queues behind it, bounded by the bundle's
  `lockTimeout`. The plan now names the statement, lock and duration
  (`facts.lockDetail`), so the approver sees why; the requirement is
  unchanged.
- **Options.** (a) keep `high` and the approval for every `ADD COLUMN`;
  (b) `medium` (no approval) when the column is metadata-only (no volatile
  default, not serial or identity, no stored generated column) and the
  bundle's `lockTimeout` is at most a set value (for example 5 s), so the
  queue it can cause is bounded; (c) `medium` for every metadata-only
  `ADD COLUMN`, whatever the lock timeout.
- **Default.** (a), built: lowering an approval requirement is the owner's
  decision (D-20).
- **Blocks.** Nothing.
- **Owner decision needed.** Yes.

## OD-102. The key that signs agent releases

**[DECIDED]** 2026-12-22 by the owner: option (a).

- **Added.** 2026-12-22 ([ADR-0042](../01-architecture/adr/0042-agent-updates-through-exponetdb.md) §2).
- **Context.** A host accepts a new agent only with a signature it can check
  itself. Whoever holds the private key can sign a release; installing it
  still needs a job signed by the worker. The person's approval is enforced by
  the Control Plane and does not hold against a taken-over worker (ADR-0042
  §8).
- **Options.** (a) the key is a secret of a GitHub environment used by one
  release job and restricted to `main`; a second key is created at the same
  time and kept offline by the owner for loss or theft. Releases stay
  automatic; a taken-over build could sign. (b) the owner signs every agent
  release by hand with a key that never leaves their computer: the strongest
  separation, and every release waits for the owner. (c) as (a), and the
  environment asks the owner to release the job each time: a click per
  release, the key still held by GitHub.
- **Default.** (a).
- **Blocks.** The first signed agent release. The check, the switch and the
  return are built and tested with test keys.
- **Owner decision needed.** Decided; only the owner can create the keys.

## OD-103. An old primary that comes back after a forced takeover

- **Added.** 2026-12-22 ([ADR-0043 §6](../01-architecture/adr/0043-second-server-and-switchover.md#6-a-forced-takeover-when-the-old-primary-is-gone)).
- **Question.** The old primary was unreachable, a person made the second
  server the primary, and then the old host starts again and starts PostgreSQL
  by itself. What does it do before its agent has heard of the takeover?
- **Why it matters.** Until it is fenced it accepts writes from every client
  that still reaches it. But a primary that refuses to start whenever it cannot
  ask someone turns a harmless reboot into an outage. A switchover by hand is
  not affected: there the old primary is fenced before the new one is promoted.
- **Options.** (a) A check before PostgreSQL starts asks the other server
  directly. If that is a primary on a later timeline, the old one starts
  read-only. Without an answer it starts normally after one minute, says so,
  and the agent stops it as soon as it learns of the takeover. (b) The same,
  but without an answer it stays read-only until a person releases it on the
  host. (c) No check; the person who forces the takeover answers for the old
  server being off.
- **Recommendation.** (a). For two primaries, three things must then coincide:
  a forced takeover, an old host that comes back although it was reported off,
  and no connection between the two. Under (b) every reboot of the primary
  while the second server is away stops all writes, which is far more likely.
- **Blocks.** The forced takeover only.
- **Owner decision needed.** Yes.

## OD-104. Handing a marked database to a new installation

- **Added.** 2026-12-24.
- **Question.** The keyring or every dump of the Control Store is lost, so a new
  installation takes the place of the old one. The databases carry the identity
  marker of the old one, and `target.register` refuses them
  (`foreign_installation`). What has to be proven before the new installation may
  replace the marker?
- **Why it matters.** The refusal keeps two installations off one database (T34).
  Without a way over, a lost keyring leaves every database unmanaged for good,
  although it lost nothing. The marker stops the old installation inside the
  database as soon as it is replaced, but not on the cluster and the host: there
  only its logins and its agent count.
- **Options.** (a) An operation of its own, for people only, `critical`, with an
  approval on production. Its plan covers the whole cluster and lists every database
  that carries the marker of the old installation. An administrator of the cluster
  confirms it outside ExponetDB with a one-time number that belongs to this plan
  only. The operation itself sets new passwords for all ExponetDB logins, and every
  host of the cluster with an agent is enrolled with the new installation. ExponetDB
  checks the owner and the shape of the marker and the ledger, the id of the old
  installation that the person names, the event triggers of the database, and that no
  foreign ExponetDB session is open. The person states that the old installation is
  off. The ledger is then adopted by a second plan (`ledger.reconcile`). (b) The same,
  but only with a release signed by the old installation; it cannot give one when it
  is lost, which is the case at hand. (c) No operation; the refusal stays.
- **Recommendation.** (a).
- **Related, not decided here.** A database of this installation that was restored
  from a logical backup into another cluster (`other_target`) stays the same target and moves: the
  placement move of [`registry.md` §3](../02-control-plane/registry.md#3-changing-where-a-target-lives).
- **Blocks.** Taking databases over after such a loss. Nothing else.
- **Owner decision needed.** Yes.
