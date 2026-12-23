# Drift detection

| | |
|---|---|
| Status | Baseline (Wave 0), accepted 2026-10-05 |
| Applies to | Wave 4 (fingerprints), Wave 6 (ledger drift), Wave 8 (UI), Wave 10 (REOSA) |
| Read before | [`schema-fingerprints.md`](./schema-fingerprints.md), [`../04-migrations/ledger.md`](../04-migrations/ledger.md) |

Drift is any difference between two things that should agree. ExponetDB detects
it; it never "fixes" drift automatically. Each drift item becomes a **finding**
with a suggested resolution that is itself a planned operation.

**[DECIDED]** Drift detection is framework-agnostic: it works on PostgreSQL
catalogs, ledgers and bundles. It does not assume Drizzle or any ORM; an ORM
schema is an optional additional reference
([`../04-migrations/authoring-and-ci.md` §7](../04-migrations/authoring-and-ci.md#7-framework-adapters-orm-neutrality)).

## 1. References and the drift kinds between them

```
   source (bundles in the repository)
            │  (A) source ↔ ledger
            ▼
   ledger (what was applied, per target)  ◀── (B) ledger ↔ mirror ──▶  Control Store mirror
            │  (C) expected ↔ actual
            ▼
   actual schema (fingerprint of the target)
            │  (D) environment ↔ environment
            ▼
   actual schema of the evidence environment
            (E) desired cluster state ↔ actual cluster state (roles, settings, extensions)
            (F) ORM schema ↔ expected schema (optional adapter)
```

| Kind | Compares | Finding examples | Severity |
|---|---|---|---|
| **A** source ↔ ledger | bundles in the submitted source vs the target ledger | `pending_in_source` (normal), `applied_not_in_source` (bundle deleted or on an abandoned branch), `checksum_differs_from_source` | info / warn / critical |
| **B** ledger ↔ mirror | target ledger vs Control Store mirror | rows written outside ExponetDB, rows missing after restore, checksum change | critical (blocks schema changes) |
| **C** expected ↔ actual | the target's current fingerprint vs the `fingerprint_after` of its last applied migration (or the baseline) | out-of-band DDL: object added, dropped, altered (incl. ACLs, policies, function bodies) | warn; critical for security-relevant classes (ACL, RLS, policy, security definer, `search_path`) |
| **D** environment ↔ environment | target vs its evidence target (both fingerprints) | staging has an index production lacks; production policy differs (REOSA: `tenant_members_select_own`) | info / warn |
| **E** cluster desired ↔ actual | declared roles, role settings, memberships, extensions, `pg_hba`, configuration vs node/cluster observation | role missing, role attribute changed (`BYPASSRLS`), role setting lost after a move | warn / critical |
| **F** ORM ↔ expected | ORM shape vs fingerprint document of baseline+bundles | column in ORM not in DB (future `42703`) | warn (CI) |

**[DECIDED]** (Wave 10 W10-3, E18; reworked after the review of
2026-11-04) Of kind A, `applied_not_in_source` is built. A migration plan
whose request says its bundles are the whole source (`sourceComplete`; the
CLI sets it when it plans every local bundle, at most 50 bundles per request)
hands the bundle ids to the comparison only after ingest validated every
bundle (manifest, directory name, checksum against what is applied); a plan
refused for a bundle records nothing, a plan refused afterwards (nothing
pending) still does. The ids are compared with the target's Control Store
mirror (migrations this installation applied, not reverted; legacy-import
and baseline rows are no bundle and are not counted). Migration ids are
ULIDs, ordered by creation time: an applied migration older than the
source's newest bundle and not in it opens or keeps one warning finding
`applied_not_in_source` of kind `health` (so a kind-C drift check and
`drift.accept` leave it alone), naming the 64 newest of them, the source's
newest id and the caller; an applied migration newer than the newest bundle
means the source is behind (an old clone): it is shown only in the plan's
`analysis.sourceCheck.behind` and never opens or changes the finding. The
finding clears only when a whole source has every migration it names that
is still applied. The mirror read and the finding write are one transaction
per target at a time (an advisory lock). Opening and clearing are audited
(`ledger.applied_not_in_source.detected`, `.cleared`) with the caller.
**Residual:** a feature branch cut before an older bundle was merged lacks
that older bundle and still opens the finding, until a whole source with it
is planned. A bundle with the id but other bytes is E19
(`MIGRATION_CHECKSUM_MISMATCH`), not E18. `pending_in_source` is the plan
itself; `checksum_differs_from_source` is the plan's refusal; neither is a
finding.

## 2. How C works without a "desired schema file"

ExponetDB does not need a declarative target schema to detect structural drift:
every applied migration records `fingerprint_after`, and the canonical document
for it is stored. **The state the last verified migration left is the expected
state** (§7: the recorded baseline, carried forward through the verified
migrations after it). If the
current fingerprint differs and no ExponetDB operation explains it, something
changed out of band. The diff of the two documents names the objects and
attributes.

## 3. Schedule and triggers

- On every plan (implicit: plans bind to the current fingerprint and ledger).
- After every operation (verification L3).
- Periodically per target (default every 15 minutes for prod tier, 60 minutes for
  nonprod; computing a fingerprint is cheap, see fingerprint doc §7).
- On demand (`drift_check` tool, REST, Web App).
- After restores and placement changes.

## 4. Triage (adopted from the Supabase reference's config-drift UX)

**[DECIDED]** Each compared item lands in exactly one bucket:

| Bucket | Meaning |
|---|---|
| `drifted` | the references disagree |
| `matched` | they agree; also a new partition proven to be built like its siblings (§7) |
| `unmanaged` | outside managed scope, or present but intentionally not tracked (e.g. `unmanaged_but_present` objects accepted during legacy import) |

The Web App shows drifted items first, with "expected" and "actual" side by side,
the time window in which the change happened (between two fingerprints), and
whether an operation explains it. **[OBSERVED]** The Supabase reference's
`ConfigDrift` surface uses the same three-way triage for configuration and
distinguishes "declared in the file" from "equal to a default"; ExponetDB applies
the idea to schema, ACLs and cluster state.

## 5. Resolutions

| Resolution | Operation | Effect |
|---|---|---|
| Adopt actual as expected | `drift.accept` (Wave 8; records the current document as expected, with a reason when the drift is security-relevant) | findings resolved `accepted`; no DDL |
| Restore expected | authored forward migration (bundle) | normal migration path |
| Explain | link to an operation or external change record | finding annotated |
| Ignore class | project configuration (e.g. exclude a schema) | scope change, audited |

`drift.accept` on prod tier requires approval, because it turns an unreviewed
change into the baseline future plans bind to.

**[DECIDED]** (Wave 8, order §9 endpoint 3; `packages/diagnostics/src/drift-accept.ts`)
`drift.accept` as built:

- **Plan.** `POST /api/v1/findings/{finding}/accept` (action
  `drift.accept.plan`, permission and scope `schema.manage`, a person through
  the Web App or the CLI only; an agent, an MCP client or a service account
  is refused, and `schema.manage` is never delegable) answers `201` with a
  plan of kind `drift.accept`, applied through `POST /plans/{id}/apply`. The
  finding must be an open drift finding of an active target: another kind is
  `422 VALIDATION_FAILED` (`/finding`, `not_drift_finding`), a resolved one
  `409 REGISTRY_CONFLICT` (reason `finding_resolved`), an unknown one
  `404 NOT_FOUND`, a target that is not active `REGISTRY_CONFLICT`
  (`target_state`). `serve` takes a live snapshot with the project's managed
  scope on an observer session whose identity marker it checks first; an
  incomplete one is refused (`snapshot_incomplete`). The plan **covers every
  open drift finding of the target** (the new baseline is the whole schema,
  so all of them are absorbed; at most 2,000), whichever one was named.
  When a covered finding is `critical` or security-relevant (§6), the body
  must carry a `reason` (10 to 1,000 characters, stored verbatim in the plan
  and the audit, untrusted); without one the request is `422`
  (`/reason`, `reason_required`). Class `standard` on nonprod, `high` on
  prod.
- **Bindings.** The plan binds the target (id, generation, and the
  installation through the identity marker read with each snapshot), the
  project's managed scope, the target's current baseline, the open drift
  findings it covers and the `fp1` fingerprint it will record. At
  acceptance and again under the locks (the target's schema domain, so no
  migration records a baseline at the same time) a live snapshot is taken:
  a changed fingerprint, an incomplete snapshot, another baseline, a drift
  finding opened since planning, another scope, generation or state is
  `PLAN_STALE` (bindings `schemaFingerprint`, `baseline`, `findings`,
  `scope`, `generation`, `target`). A covered finding resolved meanwhile
  changes nothing.
- **Apply.** The worker takes a new complete snapshot with the plan's scope
  and requires exactly the planned fingerprint; then one Control Store
  transaction, under the drift check's lock and while the worker still holds
  the operation's lease, re-checks the bindings, stores the snapshot
  (purpose `drift_accept`), records it as the baseline (reason
  `drift_accept`, the operation id), resolves the covered findings that are
  still open as `accepted` and appends the `drift.accept` audit event (ids,
  counts, fingerprints, the reason; never object names). Nothing is written
  to the target.
- **Verify** re-reads: the operation's baseline has the planned fingerprint,
  the target's live fingerprint equals it, and every covered finding is
  resolved. **Reconcile** reads the operation's baseline row. The next drift
  check compares with the accepted schema.
- Production: policy rule `drift.accept-prod` (approval and re-authentication,
  [`../02-control-plane/policy-engine.md`](../02-control-plane/policy-engine.md)),
  re-checked by the worker before it starts. Proven by
  `apps/server/test/http-drift-accept.int.test.ts` (PostgreSQL 17) and
  `packages/diagnostics/test/drift-accept.test.ts`.

## 6. Security-relevant drift

**[DECIDED]** Drift in these classes is `critical` and pages the owner (when
alerting exists, Wave 9): ACL changes on tables, columns, functions, schemas;
default privileges; RLS disabled or no longer forced; policy added, removed or
changed; function `SECURITY DEFINER` or `proconfig` changes; role attribute
changes (`SUPERUSER`, `BYPASSRLS`, `CREATEROLE`); new login roles; `pg_hba`
changes.

**[DECIDED]** (G4 correction, 2026-10-07) Also `critical`: an extension's
member set (an object moved into or out of an extension with `ALTER
EXTENSION … ADD/DROP`, which takes it out of or back into the fingerprint),
a view's options (`security_invoker`, `security_barrier`, `check_option`),
and the body (`bodyDigest`, `sqlBody`) or argument defaults of a function
that is `SECURITY DEFINER` before or after the change (`criticalDrift` in
`packages/postgres`). The `securityRelevant` flag of a diff keeps the
classification frozen in `tooling/golden/schema-diff.json`; the severity of a
drift finding follows this section, so such a finding is `critical` with
`securityRelevant: false`.

**[OBSERVED]** REOSA's August 2026 incident (same migrations, different effective
privileges on staging and production due to `pg_default_acl`) and the missing
`0014` policy fix on production are exactly class C/D security drift that went
unnoticed for weeks.

### 6.1 What the fingerprint does not cover

**[DECIDED]** (verification campaign VC-136, 2026-11-02) `fp1` is frozen and
hashes object definitions, ownership, privileges, security settings and
dependencies, not their **comments**: a `COMMENT ON` change made outside the
migrations is not drift, which the fingerprint tests pin
(`packages/postgres/test/adapter.test.ts`, "omits absent and default values":
the comment moves the documentation hash, not the entry's). Comments are also
the channel through which untrusted text reaches an agent
([`../08-auth-and-security/ai-agent-safety.md`](../08-auth-and-security/ai-agent-safety.md)),
so an unseen comment change is a known blind spot, not a clean check. A check
that counts comments is `fp2` through an ADR, not a change to `fp1`. The same
holds for data, sequence values, statistics and anything outside the managed
scope (counted as `unmanaged`).

## 7. Wave 4 implementation (kind C)

**[DECIDED]** (Wave 4, `packages/diagnostics`; order §137 to §142) Until the
migration engine exists (Wave 6), the expected schema of a target is its
latest **baseline** (since 2026-12-22 only its start, see below): the registration snapshot (taken by `target.register`
after the identity read-back, stored as the baseline only when it is
complete) or an accepted drift (`drift.accept`, Wave 8, §5). The provenance is
recorded (`reason`, operation). Wave 6 supersedes it with the last verified
`fingerprint_after`. The current schema is never taken as expected.
**[DECIDED]** (VC-069, 2026-11-02) That includes an operation that stopped
part-way: the last bundle of its verified prefix (applied and verified without a
gap from the first) becomes the expected schema, from the plan's start, so the
next plan starts from a baseline it knows; a bundle that changed the schema
before it failed is not adopted (the snapshot must still equal that bundle's
`fingerprint_after`), and a change made between two plans stays drift.

- A check takes the current snapshot with the **baseline's** managed scope,
  so the two fingerprints are comparable; schemas outside that scope are
  counted as `unmanaged`, never as matched. A project scope change takes
  effect for drift with the next baseline.
- Statuses: `clean`, `drifted`, `no_baseline` (no complete registration
  snapshot), `incomplete` (the snapshot has a visibility gap),
  `not_comparable` (another canonicalizer or PostgreSQL major: the structure
  is still diffed, nothing is called drift) and `failed` (the read failed;
  the check records the error code). Only `clean` and `drifted` change
  findings; a failed or partial view is never "clean".

**[DECIDED]** (Wave 6, `MigrationBaselineStore` in `packages/diagnostics`,
recorded by the migration kinds) Once a migration operation's verification
passed (or a rollback's), the worker takes a snapshot with the project's
managed scope and, when it is complete and has exactly the fingerprint the
verification saw (the last migration's `fingerprint_after`, or the
rollback's verified fingerprint), stores it and records it as the target's
baseline (reason `migration`). A drift check compares with that baseline (since
2026-12-22 carried forward, below), so
ExponetDB's own migrations are never drift and a change outside them is. A
snapshot that differs or is incomplete is not adopted: the earlier baseline
stays and the next check reports the difference; the operation's outcome
never depends on it. Proven by `apps/server/test/http-migrations.int.test.ts`
(clean after the migration, one drifted object after an out-of-band
column, clean again once it is undone; the assertion fails without the
baseline).

**[DECIDED]** (test campaign TC-006, MIG-02) A change made outside the
migrations before a migration is not adopted with it. The migration kinds
(apply, resume, rollback) hand the baseline store the fingerprint their plan
started from (a resume plan's is the original plan's, since its own is the
partial schema). When the target's baseline is another fingerprint, the schema
had drifted already: the baseline and the open findings stay
(`MigrationBaselineOutcome` `drift_open`) until a person accepts the drift
(`drift.accept`), which takes the whole current schema, and the next check
reports the migration's own change with the rest. Before this, the next
verified migration recorded the live schema, out-of-band `GRANT ... TO
PUBLIC` included, as expected: the critical finding was resolved `cleared`
with nothing accepted. A baseline that adopts a schema as it is (the legacy
import, `baseline:<slug>`) names no starting fingerprint and is unchanged,
except after an interrupted migration without proof (2026-12-22, below).
Proven by `packages/diagnostics/test/diagnostics.int.test.ts` ("the expected
schema after a verified migration") and
`packages/migrations-engine/test/recovery.int.test.ts` (the kinds pass it).

**[DECIDED]** (Wave 9 Part A, follow-up 3, F4, 2026-10-23) The baseline of a
legacy import is recorded the same way once its verification passes, in the
baseline operation itself or in a planned re-verification of
`baseline:<slug>` ([`legacy-import.md` Step
7](../04-migrations/legacy-import.md#step-7-verify)): the snapshot the
verification saw becomes the target's baseline (reason `migration`, the
operation that verified it). **[OBSERVED]** Before this change the baseline
kind never recorded one, so every migration applied between the
registration and the import analysis stayed a drift finding although the
import reviewed it (348 open findings, 17 critical, on `db-01`). Once a
baseline's verification passes, the next drift check compares with the
reviewed schema and those findings resolve `cleared`, by that check. The
operation that explains them is the one the new baseline names
(`schema_baselines.operation_id`, shown with the check's
`baselineFingerprint`); a finding's `explainedByOperationId` names an
operation only for what an unverified migration left ("Where a deviation comes
from" below). **[DECIDED]**
(follow-up 4, 2026-10-24) After migrations applied on top of the baseline,
a baseline verification that passes (through the chain of those verified
migrations) records the end of that chain, the newest verified schema, so
the reference never moves back to an older state; it catches up a
migration verified later through `migration.verify`, which records none.

**[DECIDED]** (2026-12-22, `packages/diagnostics/src/expected-schema.ts`) The
expected schema follows the verified migrations. A migration whose verification
failed records no baseline, and neither does the `migration.verify` that
corrects it later. Until this change the baseline then stood still for good:
each later migration started from a schema that was not the baseline, was
refused as `drift_open`, and added its own objects to the findings.

- The expected schema is the baseline, carried forward through the ledger
  mirror: over each migration applied after it that is ExponetDB's own, that
  passed its verification (a later failure is about the schema of that day, not
  about the one the migration left), that was not changed around while it was
  interrupted (below), and whose
  `fingerprint_before` is exactly the
  schema reached so far. It ends at the first migration that does not fit. A
  rolled back migration is passed over; if the rollback did not bring the
  schema back, the next migration does not fit.
- **A change made outside before, between or after operations is not adopted.**
  Before the first or between two of them it breaks the chain, because the next
  migration did not start where the one before ended; after the last one the
  current schema is not the end of the chain. The target then stays `drifted`
  until a person accepts the drift or undoes the change. Undoing a verified
  migration by hand is such a change, also when the next migration starts from the schema before it.
- **One change made outside is one deviation**, however many migrations follow.
  Behind a gap the expected schema moves on object by object: of each later
  run of verified migrations without a gap, the check compares the schema it
  started from with the one it left. An object the run changed becomes
  expected in its new form if the run found it exactly as expected; of an
  object somebody had changed before, only the attributes that were still as
  expected move on, so it stays a deviation, whatever the run did to it.
  Undoing what one of these migrations changed is a deviation as well, also when the
  schema is then the recorded baseline again.
- When the change made outside is undone, the target is `clean`, and the next
  verified migration records a baseline, which closes the gap. That does not
  hold where the two depend on each other: when a migration changed the very
  attribute of an object, or an object as a whole, that was changed outside
  before, nobody can
  say what it would have left otherwise (all grants of an object are one
  attribute). Such an object stays a deviation, or `expected_schema_unknown`
  when it does not differ, until a person accepts it. So does a column that was
  added behind a column added by hand: it keeps the later position, and
  positions are structure.
- **Renames.** The schemas know objects by name. When a migration changed or
  removed an object that was changed outside, and the same run left another of
  its class (table, column, index, …) new or changed and not as expected, or
  removed the object while another looks exactly like it, the two may be one object
  under a new name. The schema is then not known (`expected_schema_unknown`)
  until a person accepts it. This is asked on purpose without looking at names or
  definitions, so it is sometimes said without need. An object the run removed
  without such another one is settled. Not known either is what a
  migration created or granted something on while default privileges for its
  schema, or for all schemas, were changed outside.
- **Known limit [PLANNED].** What a migration copied or derived from a change
  made outside is taken as the migration's own (`CREATE TABLE … (LIKE …)`, a
  partition of a table with a column added by hand), and so is what was missing:
  a table that had lost a part by hand, was archived under a new name and made
  anew with that part, shows no deviation any more. The statements of a bundle
  would tell; the schemas before and after it do not. The same goes for an index,
  constraint, trigger or rule renamed onto the name of one that a migration
  dropped and that had the definition the change made outside gave it.
- The worker stores the schema an operation starts from when no snapshot saw it
  before. Where one of the documents a run needs is missing, or was taken in
  another scope or version, beyond 20 runs, and after an interrupted migration
  that was resumed and verified without proof, the expected schema is not known
  completely: the objects of those migrations are listed as drift too and no
  finding is resolved. The check then has the finding `expected_schema_unknown`
  next to those it can name, and is never `clean`: something
  could be missing. It ends when the schema is known again or a person accepts
  it.
  `baselineFingerprint` of a check stays the state of the chain it started
  from; the schema carried past a gap is not stored and has no fingerprint.
- A migration that finishes during a check is compared as the snapshot saw it;
  when the snapshot shows none of the new states, it is taken once more.
- **A resumed migration** is adopted only when nothing changed while it stood
  still: the worker stores a snapshot when a migration stops part-way, and the
  partial schema the resume starts from must be that one. When a resume stopped
  as well, the same holds for each attempt in turn (2026-12-23). Without one of
  these snapshots, or when another resume had started from the same
  interruption, the target stays `drifted`
  until a person accepts it; the re-verification of a legacy import
  (`baseline:<slug>`) does not adopt it either. Before this, everything done by hand between the
  interruption and the resume was adopted with it.
- **A migration that never passed its verification** was never expected. If
  somebody removes its objects by hand, the schema is back where it was
  expected, so drift detection has nothing to report; the migration status keeps
  showing it as applied and not verified.
- **A change another session commits while an operation runs** ends a
  transactional migration before its `COMMIT`
  ([`planning-and-apply.md` §4.3](../04-migrations/planning-and-apply.md#43-transactional-migration)),
  so it is never recorded as the migration's. The schema a transactional
  migration left is stored as its own transaction read it: a change made right after it is a
  deviation of its own, and does not turn the migration's objects into one.
  **Known limit:** during a non-transactional migration such a change is still
  not told apart from the operation's own.
- **Known limit [PLANNED].** A migration that finds its change already made by
  hand (`CREATE INDEX IF NOT EXISTS` after the same index was created by hand,
  `DROP … IF EXISTS`) changes nothing, so the schemas before and after it do not
  show that it wanted the object as it is. The object stays a deviation. Accept
  it: undoing it by hand instead ends the finding, although the migration's
  object is then missing. This was so before this change as well; closing it
  takes the objects a bundle's statements name.
- "Applied after the baseline" is judged by the operation: a baseline that a
  migration operation recorded stands right behind the migration that left it;
  behind any other (registration, `drift.accept`) come the migrations whose
  operation started running after it was recorded. An accepted drift is
  therefore never undone by replaying older migrations.
- **A migration that was given up** (`migration.give_up`, 2026-12-23) left the
  statements that had finished. The person who approved the plan saw them, so
  the schema after it becomes the baseline, but only when the expected schema
  was exactly the one the migration started from, the give-up found exactly
  what the last attempt recorded when it stopped, and since then nothing went
  but the index that it removed. Otherwise the deviations stay open until a
  person accepts them or undoes them. A change of another session while the
  migration itself ran is not told apart from the migration's own.
- **New partitions an application makes itself** (2026-12-23,
  `packages/diagnostics/src/partitions.ts`). An application that keeps a table by
  month adds a partition every month; nobody writes a migration for it. A new
  partition is no deviation when it is **proven** to be one more of the same:
  - its parent is expected and nothing about the parent is changed;
  - it lies in the same schema as a partition of that parent that is expected and unchanged too,
    and is built like it: columns, constraints, indexes, extended statistics, triggers, policies,
    rules, owner, rights, row security, storage options, listing in publications, and the foreign
    keys PostgreSQL repeats for each partition in the tables that point at the parent. Only the
    bound may differ, and the names of indexes, constraints and statistics;
  - all expected partitions of the parent, the default one included, agree about owner, rights, row security and policies.
    Where one of them is laxer than the others, nobody can say which is the rule.

  It is told as one open finding `partition_added` of severity `info` in the bucket `matched`, and
  counts neither as drifted nor as open drift for an advisor, a production plan or the numbers of
  open findings of a target and of the fleet; the check is
  `clean` when there is nothing else. Everything else stays a deviation with all its objects: a
  partition with one right, index, trigger or default more or less than its
  siblings, a default partition or one whose range is open on a side (`MINVALUE`, `MAXVALUE`, `infinity`), one that is partitioned itself, the
  first partition of a parent, a
  partition whose parent or whose only siblings deviate. ExponetDB does not know who made the
  partition and does not say so. The proof is made anew in every check, so a later change to the
  partition is a deviation. A later migration does not make such a partition expected: the
  check compares it with what the migration made of its siblings. What was done to all of them
  keeps it calm; one that was left out, or changed alone, is a deviation. It stays outside the expected
  schema until a person accepts it, so nothing is reported when it is dropped again.
  **Known limits:**
  - Not seen by any drift check, so not compared here either: the internal triggers that enforce
    foreign keys (`DISABLE TRIGGER ALL`) and the storage options of the TOAST table.
  - Never proven, so reported as a deviation: a partition whose `REPLICA IDENTITY` names an index
    and one with a policy whose text names the partition.
  - A range that ends in a far year (`TO ('9999-01-01')`) takes all later rows like an open one, and
    is not told apart from any other range.
  - When a migration changes an object of the partition that already deviated, nobody can tell
    the two changes apart, and the partition stays a deviation until a person accepts it. That holds
    for every object changed by hand.
  - A migration can rename, move or copy a table that was changed by hand, and the names do not show
    it. So a partition that a migration made while any table of the database deviated is no pattern
    for a new one, until a person accepts the schema. The partitions from before stay patterns,
    unless a migration renamed or moved them or their parent, or changed them while it took a table
    that deviated away. One exception is not seen: a migration that drops an expected partition and
    builds it again under the same name and range as a copy (`LIKE`) of a table changed by hand
    leaves a pattern with that change. The table it was copied from stays reported.
  - When a migration drops the last expected partition of a parent, there is no pattern left, and the
    ones the application made are deviations until a person accepts them.
  - Each of them leaves a gap in the chain of migrations above; after 20 such gaps the expected
    schema is not known completely until a person accepts the drift.
- The check computes this on each run and stores no baseline (`serve` runs
  checks too and may not write one). `baselineFingerprint` of a check is the
  state of the chain it started from. Findings that are explained this way resolve
  `cleared`; findings a person accepted keep their resolution `accepted`.
- The next verified migration records a baseline again when the chain ends at
  the schema it left, or when it started at the end of the chain (a rollback);
  behind a gap, when the schema is exactly what all verified migrations led to.
  Otherwise the outcome is `drift_open` as in TC-006.
- To name objects the document of the expected schema is needed. The worker
  therefore stores the snapshot after a migration also when its verification
  did not pass or its baseline is refused. When the last states of the chain
  have no stored document, a target that is not at the end of the chain is compared
  with the newest one that has (with `expected_schema_unknown` as above). An ordinary case is a plan whose
  first migration passed and whose second did not: only the second one's schema
  is stored, and until it is corrected the first one's objects are listed as well.
  A target whose schema equals the end of the chain needs no document
  and is `clean`, when nothing lies behind a gap and nothing is unknown.

**[DECIDED]** (2026-12-22, `packages/diagnostics/src/origin.ts`) **Where a
deviation comes from.** When a check finds a deviation for the first time, it
goes back through the stored schemas of the target (the last 2,000 snapshots, at
most five different schemas) to the newest one in which the object was as
expected, and says between which two the deviation began, what made it and what
can be done. The finding's summary carries this in words, so every interface
shows it. `details.origin` keeps it while the finding is open; it is dated anew
when something else deviates, or when it names an operation and the object is
not as that one left it any more, or none of its migrations is unverified.

- Made **outside ExponetDB**: no operation that changes schemas was at work in
  that time. Look at what it is now, then accept or undo it. When one ran since, the summary says so
  instead of advising to undo it (`operationsSince`): the object can be that
  operation's by now, for example removed by hand and created by a migration.
- Left by an **operation**: only that one ran, its ledger rows lead from the one
  schema to the other, a migration of it did not pass its verification, and the
  object is still as it left it.
  A table and its columns are objects of their own here: a table made again by
  hand with other columns can keep the operation, while its columns do not.
  `explainedByOperationId` names it. Verify it again, roll it back, or accept it.
- **Unclear**: anything else, for example an operation that has not ended, that
  ended within two minutes before (a snapshot is stored a little after its
  read), or whose rows do not fit; or the object was changed again after the
  operation; or no stored schema shows the object as
  expected. Neither of the other two is ever guessed.

Which person or login made a change outside ExponetDB is not known: PostgreSQL
does not record it.

Proven by `packages/diagnostics/test/expected-schema.test.ts` (the rule) and
`packages/migrations-engine/test/expected-schema.int.test.ts` (the real engine
and store: a corrected verification, a change by hand before, between and after
migrations and during an interruption, a migration undone by hand, a rollback, an
accepted drift, 6,000 findings ended by one check).

- Each drifted object is one finding (`object_added`, `object_removed`,
  `object_changed`), deduplicated by kind, code and object (`C:<code>:<class>:`
  SHA-256 of the canonical key): seen again it is the same row, written again
  only when its text or severity changed or when its last sighting is a day old
  (**[DECIDED]** VC-041: `occurrences` and `last_seen_at` advance at most once a
  day for an unchanged finding; every check used to rewrite every open finding); gone, it is resolved `cleared`, or `superseded` when the same
  object now drifts another way. Resolved findings stay as history.
- Severity follows §6, conservatively: a changed `acl` or `owner` of any
  object; default privileges, policies and event triggers added, removed or
  changed; a table's row security flags changed (disabled or no longer
  forced, and also enabled or forced, which is equally unexplained); a
  function's `securityDefiner` or `config` changed; a `SECURITY DEFINER`
  function added or removed. These are `critical`; other drift is `warning`
  (pinned by `tooling/golden/schema-diff.json`). Role attributes are cluster state (kind E) and are not part of
  a target fingerprint; they are not checked in Wave 4.
- Finding details hold the object's class, canonical key, label, the changed
  attribute names and the entry hashes, never attribute values (function
  bodies, settings text); the drift check response, which needs `schema.read`,
  shows the expected and actual values of the changed attributes.
- At most 500 new findings per check; the rest is one `drift_overflow`
  finding with the count, and nothing open is resolved because it was left
  out. The overflow is `critical` when any item it leaves out is critical
  (§6, also critical only by severity, such as a view's options); its
  details' `securityRelevant` keeps the diff contract's classification
  (G4 correction review, 2026-10-07).
- Schedule: every 15 minutes for production targets and every 60 minutes for
  nonprod (§3), plus on demand (`POST /targets/{id}/drift-checks`). Drift
  never changes the database.
- **[OBSERVED]** (Wave 8 completion) The history of the checks is readable:
  `GET /targets/{id}/drift-checks` lists the rows of `observation.drift_checks`
  of the target, newest first (`finished_at`, then the check id, on the index
  `drift_checks_latest`), whatever started them (the worker's schedule or an
  identity), with the status, both fingerprints, the six counts, the error
  code of a failed check and the start and end times
  ([`../06-rest-api/resources.md`](../06-rest-api/resources.md#schema-and-drift)).
  The findings a check saw are not stored per check, so the list has none; a
  finding names the checks that opened and resolved it. It needs
  `diagnostics.read` at the target, like the findings. No MCP tool.
