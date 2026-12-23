# Database access: who may do what

| | |
|---|---|
| Status | Built: calculation, REST API, CLI and the Web App page, for one database and for two side by side; the standing rules follow |
| Applies to | every target with an observer credential, PostgreSQL 16 to 18 |
| Read before | [`credentials-and-roles.md`](./credentials-and-roles.md), [`sql-execution-security.md`](./sql-execution-security.md) |

A grant list answers "what was granted". The question people have is another
one: **who can read or change this table, by which way, and do the row policies
hold them?** The answer is spread over ownership, access lists, column grants,
memberships with their INHERIT and SET options, `PUBLIC`, predefined roles, role
attributes, row security, views, partitions, functions and default privileges.
ExponetDB joins them the way PostgreSQL does and names the way for each answer.

This is about the roles **of the managed database**. Who may use ExponetDB itself
is [`authorization.md`](../08-auth-and-security/authorization.md).

## 1. What is read

**[DECIDED]** One live, read-only, repeatable-read transaction as the observer,
over the system catalogs only (`packages/diagnostics/src/access/facts.ts`):
`pg_database`, `pg_roles`, `pg_auth_members`, `pg_namespace`, `pg_class`,
`pg_attribute`, `pg_policy`, `pg_rewrite` with `pg_depend`, `pg_inherits`,
`pg_proc` (SECURITY DEFINER only) and `pg_default_acl`. No row of a table is
read, no other role is taken on (OD-15) and no function of the database runs.
Nothing is stored. The expressions of a policy are reduced to a digest in the
database's own transaction, so that two databases can be compared; their text is
in no answer. The schemas are the managed ones of the project; the names of
the others, ExponetDB's own included, are in the answer (`schemasNotCovered`);
`pg_catalog`, `information_schema` and temporary schemas are never covered.

## 2. The rules

The calculation is a pure function over those facts
(`packages/diagnostics/src/access/resolve.ts`).

- **Using and becoming are two things.** A role *uses* the privileges of every
  role it reaches through memberships with INHERIT. It may *become* (SET ROLE)
  every role it reaches through memberships with SET, and then uses what that
  role uses. The answer keeps them apart: `asItself` and `bySwitching`; the
  second lists only what goes beyond the first.
- **Attributes are not inherited.** SUPERUSER, BYPASSRLS and REPLICATION work for
  the role that has them, or after becoming it.
- The owner of the database is a member of `pg_database_owner` without a row in
  the catalog.
- `pg_read_all_data` gives SELECT, `pg_write_all_data` gives INSERT, UPDATE and
  DELETE, both give USAGE on every schema; `pg_maintain` gives MAINTAIN (since
  PostgreSQL 17). None of them passes a row policy.
- An owner can revoke its own privileges. It stays the owner and can give them
  back: `owner` is true and `privileges` is what it holds today.
- A privilege on a table in a schema the role has no USAGE on cannot be used by
  name: `schemaUsage` is false. A role can combine what two roles it may take on
  hold: a temporary function with a parsed body (`BEGIN ATOMIC`), created as the
  one with USAGE, runs as the one with the privilege. `usableByName` says whether that is so, and the counts of
  what is read and changed follow it.
- **Row security.** It does not hold a superuser, a role with BYPASSRLS, or
  whoever has the rights of the owner unless the table forces it. For everybody
  else the policies that name the role, a role it uses, or `PUBLIC` apply.
  Without a permissive one the command reaches no row (`noRows`). TRUNCATE,
  REFERENCES and TRIGGER are never held back by a policy. An owner whom the
  policies hold can switch them off (`owner` is true).
- **Default privileges** say what a role will get by itself on tables created
  from now on. For one creating role the entry for every schema replaces
  PostgreSQL's own default, the entry of one schema is added to it.
- **ADMIN option.** `canGrantItself` lists the roles a role cannot become today
  and may make itself a member of. One step only: what it could do from there is
  not followed. `canSetPasswordOf` lists the roles whose password it may set:
  that takes CREATEROLE and the ADMIN option over any chain of memberships, and
  lets it log in as them. `oneStepFromStandingOut` names those of both lists that
  stand out themselves (§4).

### Other ways to the rows of a table

One graph of views, copies, parents and partitions
(`packages/diagnostics/src/access/ways.ts`) answers it from both sides. For a
role, `leadsPast` names on each relation the *other* tables whose rows it can show
without any policy of that table applying, and `readsPastPoliciesElsewhere`
counts those tables. The relation's own policies may still hold rows back; which
ones is not judged. For a table, `views`, `parents`, `children`,
`sharesChildren` and `functions` list the ways.

- **Views.** A view reads with the rights of its owner; a `security_invoker` view
  with those of the role that runs the query, also when another view stands above
  it. What counts is the view that names the table (`runsAs`, `rightsOf`). An
  owner the policies do not hold makes the view a way past them. A view with
  several ways to the table is listed once for each.
- **Materialized views** hold a copy, and no policy of the table covers it. Which
  rows it was filled with is **not known**: the owner or the policies can have
  changed since. The answer says `copy`, never that policies hold.
- **Partitions and inheritance.** A query of the parent is checked by the
  privileges and policies of the parent only, a query that names a partition by
  those of the partition only. That holds in both directions, also when both have
  policies: a wider policy on a partition shows rows that the parent's policy
  holds back, so each names the other in `leadsPast`. A child with several parents
  makes each parent show rows of the others (`sharesChildren`). The views and
  functions listed for a table include those that read any of these.
- **Changes** are not followed through a view, a parent, a partition or a table that
  shares a child: who may change rows through one is in its `writers`, and `limits`
  says that the policies of the table may not apply.
- **SECURITY DEFINER functions** run with the rights of their owner. The answer
  lists the ones whose owner reaches the table, a parent, a partition or a view on
  it, and who holds EXECUTE. Without USAGE on the schema a function cannot be
  called by name, but a view or a default that refers to it still runs it. A
  **trigger function** cannot be called; whoever holds EXECUTE can attach it to a
  table of its own, so it is listed too.

## 3. What is not known

Every answer carries what it does not cover (`limits`), so a short list never
reads as "nobody else":

| Code | Not known |
|---|---|
| `policy_text_not_judged` | whether a policy lets through the right rows; policies are named, never called safe |
| `code_not_read` | what a function, a trigger or a rewrite rule does with the rights of its owner |
| `connection_rules_not_read` | whether `pg_hba.conf` lets the role connect |
| `indirect_changes_not_followed` | a change through a view, a parent, a partition or a table that shares a child, a foreign key that deletes or changes rows of another table, and dropping a table as the owner of its schema or of the database, are not counted as a change |
| `indirect_reads_not_named` | which tables a view, a copy, a parent or a partition shows to a role: the answer for the role counts and names the relation it asks for, and names a table behind it only when that has row security and none of its policies applies (`leadsPast`). The answer for the table lists every way to it |
| `system_catalogs_not_covered` | grants on the tables of PostgreSQL itself (`pg_catalog`, `information_schema`), some of which hold samples of data |
| `creating_not_covered` | whether a role may create schemas, tables or databases (CREATE on a schema or the database, CREATEDB) |
| `other_rights_not_covered` | rights on functions that run with the rights of the caller (those of PostgreSQL itself included, `pg_read_file` for one), on sequences, large objects, types, foreign servers and server settings; default privileges on anything but tables; whether a role may pass a right on (GRANT OPTION); what is set on the role itself (`ALTER ROLE … SET`, `VALID UNTIL`) |
| `content_of_copies_not_known` | which rows a materialized view still holds, also of tables its query no longer names (only when there is one) |
| `schemas_not_covered` | anything in the schemas outside the managed ones, ways that lead through them included |
| `list_incomplete` | the catalog holds more than is read (2000 roles, 20,000 relations and similar caps in `ACCESS_CAPS`; over 1,000,000 entries in all access lists, or 200,000 roles named by all policies, the answer is refused instead) |

Lists that are shown shortened carry their full number (`total`). The server checks and
writes an answer in one go, so the relations of a role and the roles of a relation end
early when their entries are long, and an answer of more than 30 million characters is
refused with `CATALOG_TOO_LARGE` (`size.ts`). The lists of who
uses a view, a partition or a function leave superusers out, because every list
would name them.

A role reads `NOT_FOUND` only when the whole catalog was read. The calculation runs
in the server's process, and whoever may create roles or views in a target decides
how large its catalog is. So it gives way to other requests every 15 ms, refuses
with `CATALOG_TOO_LARGE` after 10 s of its own time (`work.ts`; 20 s for two
databases; waiting for the target does not count, but no further statement starts after
20 s of it), and bounds the names an answer spells out and what it keeps in memory
(differences are told apart by a digest, not by their text). One answer for each
target and three in all are worked out at once, up to eight wait at most 20 s, and
more are refused with `RATE_LIMITED` (`turns.ts`); a comparison takes the places of
both its targets, and takes them at once. Measured with made-up
catalogs: 300 roles and 10,000 partitions take 0.5 s, 2,000 roles and 20,000
tables with an owner each at most 4 s. Comparing two databases of 300 roles and
10,000 tables takes 1 to 3 s; two of 2,000 roles and 20,000 tables are refused.
Catalogs built to blow it up are in
`packages/diagnostics/test/access-load.test.ts`.

Large objects, foreign servers and their user mappings, sequences, and logical
replication are not part of the answer; a role with REPLICATION stands out
because it can copy the whole cluster. Of the predefined roles only those named in
§4 stand out; the others are shown as memberships where the role may take them on,
and not judged. One it only uses (INHERIT without SET) is named by the comparison
(§6), not by the answers about one database.

## 4. Who may ask

**[DECIDED]** The answer joins what `GET /targets/{id}/roles` shows
(`diagnostics.read`) with the owners, grants and policies of
`GET /targets/{id}/schema/objects/…` (`schema.read`). A caller needs **both** at
the target, in the grant and in its role; without one of them the refusal is a
403, and a target the caller may not see reads as `TARGET_NOT_FOUND`. There is no
new permission and no MCP tool.

A role given in one product, project, environment or target
([authorization.md §3.4](../08-auth-and-security/authorization.md)) opens the
answers for the targets inside it and for no other. Every built-in role holds both
permissions, so nobody who can open a target is led to a refusal. The names in the
answers are roles of PostgreSQL, never people of ExponetDB. PostgreSQL keeps its
roles for a whole cluster: whoever may read one database sees the names of all
roles of its cluster, as `GET /targets/{id}/roles` has always shown them, but no
table, grant or policy of another database.

| Question | REST | CLI | Web App (`/t/<product>/<project>/<environment>`) |
|---|---|---|---|
| every role at a glance, the ones that stand out first | `GET /targets/{id}/access` | `exponetdb schema access <target>` | `/access` |
| one role | `GET /targets/{id}/access/roles/{role}` | `exponetdb schema access role <target> <role>` | `/access?role=<role>` |
| one table or view | `GET /targets/{id}/access/relations/{schema.name}` | `exponetdb schema access table <target> <schema.name>` | `/access?relation=<schema.name>` |
| two databases side by side (§6) | `POST /access-comparisons` | `exponetdb schema access compare <left> <right> [--role-pair <left>=<right>]` | `/access/compare?to=<environment>` |

The page and the command use the same words for what stands out and for what is not
known (`tooling/test/database-access-words.test.ts`). The page reads once and again
on request, because every answer reads the whole catalog.

Roles that ExponetDB itself logs in with are marked (`usedByExponetdb`) and stand
behind the others. The mark comes from the active credentials the registry holds
for the target's cluster, never from a name; a role without one is not marked, so
its absence proves nothing.

"Stands out" has an order, the furthest first: superuser; server programs, server
files; replication; BYPASSRLS; the owner of tables whose policies do not hold the
owner; `pg_write_all_data`; `pg_read_all_data`; `pg_read_all_stats`, which shows the
statements of every role.

## 5. How it is proven

`packages/diagnostics/test/access.int.test.ts` builds random roles, memberships
with every combination of options, owners, column grants, policies, functions and
default privileges on PostgreSQL 16, 17 and 18 and compares every answer with
`has_table_privilege`, `has_column_privilege`, `has_schema_privilege`,
`has_database_privilege`, `has_function_privilege`, `pg_has_role` and
`row_security_active`. It then takes each role on in the test database and
counts what it really reads, inserts, updates and deletes, creates a table as
each creating role, and tries every self-grant and every password change. Random
views, copies and inheritance on top of those tables are read as each role: every
table holds one row that no policy lets through, so whoever sees it reads the
table past its policies, and the answer must have said so. For tables that share
rows it also compares what is really seen with what the policies of each of them
would let through. Hand-made cases count
the rows for each way of §2, trigger functions included.

The comparison of §6 is proven the same way
(`packages/diagnostics/test/access-compare.int.test.ts`): two random databases with
the same names, and for each pair of a role and a table the answer has to report a
difference exactly when the two servers answer differently. Hand-made cases change
one thing at a time and expect that one thing and nothing else.

## 6. Two databases side by side

Staging and production are meant to protect the same things. The comparison says
where they do not. It answers first what weighs most, for each side (`weaker`): tables
whose row security is off here and on there, roles that read past the policies here
and not there, and roles without a counterpart that read past policies here. A zero
says nothing about a table without a counterpart.

- **Names decide what belongs together**: a relation by schema and name, a function
  also by its argument types, a role by its name. A role that is called differently on
  the other side is named as a pair by the caller (`rolePairs`, at most 50); that
  holds wherever the role appears, also as an owner and in a policy. Whatever has no
  counterpart is listed as such and not compared. A relation or a function in a
  schema that the other side does not cover is left out instead, and so is everything
  without a counterpart when the other catalog was cut: nobody knows whether it is
  there.
- **What a role may do is compared, not the way.** A right held through a membership
  on one side and through a grant on the other is no difference, and neither is the
  reason why no policy holds a role. Memberships are compared for themselves,
  because they give more than rights on tables: which roles it may take on, whose
  rights it uses as itself (also where the other side can only take that role on),
  whose only after SET ROLE, which roles it may hand out and whose password it may
  set, also of roles it takes on already. A superuser can do all of it: where the
  role is one on either side, these lists are empty and what stands out says why.
- **Default privileges** are compared by what the role ends up with on a new table of
  a creating role both sides have, schema by schema, not by which entry gives it, and
  beyond what it holds on every table through a predefined role on the other side.
- Roles with the same difference on the same relations are one entry, and so are the
  relations of one role: a grant to `PUBLIC` that is missing on 200 tables is one
  difference.
- **Who reads past the policies** is compared over tables with row security on both
  sides. A table with it on one side only is a difference of the table and of the
  rights on it.
- **Schemas** are compared by owner and by who holds USAGE, also those without a
  table. One that only one side has is listed: what is granted on tables created in
  it from now on has nothing to be compared with.
- **Parents** of a table are compared: whoever may read a parent or a partitioned
  table reads the rows of its children, whatever is granted on them.
- **Functions** are compared by owner, by who holds EXECUTE and by who of them has
  USAGE on the schema.
- **Policies** are compared by command, kind, roles and the digest of their
  expressions. The answer says *that* the condition differs, never how. PostgreSQL
  locks every table a condition names while it writes the condition out, so the
  digests are read for a comparison only, in small groups with a transaction each
  (`policy-texts.ts`), for at most a few seconds. What somebody else's lock holds up
  with its group, or what is too long, is not read: `policy_texts_not_read`.
- Between two versions of PostgreSQL a privilege that one of them does not know
  (MAINTAIN before 17) is left out, and `versions_differ` says so.
- `same` is true only when nothing differs, neither catalog was cut, every condition
  was read and nothing was left out because the other side does not cover its schema
  (`notCompared` counts that for each side). A side that
  was cut says so (`complete`): a policy, a grant or a membership shown as missing
  there can be only unread, and what only the other side has is not listed at all.

Besides the limits of both answers (§3) it names its own:

| Code | Not known |
|---|---|
| `matched_by_name` | whether something under another name on the other side is the same: it shows as missing there |
| `ways_not_compared` | through which grant or membership a role got a right, only that it has it; for USAGE on a schema and EXECUTE on a function also not whether it takes SET ROLE |
| `text_not_compared` | whether views and functions of the same name have the same query, code and settings (`search_path` of a SECURITY DEFINER function, for one); the schema comparison answers that |
| `policy_texts_not_read` | whether the condition of a policy is the same where it could not be read, for example because a table it names was locked |
| `versions_differ` | MAINTAIN, and whether a policy differs only in how the two versions write it |

The two databases are read one after the other, so not at the same moment; the
answer carries both times. A caller needs both permissions of §4 at **both** targets,
and is refused before either is read. The Web App offers the environments of one
project; REST and the command compare any two targets.
