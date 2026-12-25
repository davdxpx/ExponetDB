# Fault drills

| | |
|---|---|
| Status | Built 2026-12-22; runs every night (`.github/workflows/nightly-drills.yml`), and for a pull request that changes a drill or what it breaks, after the required checks ([`pull-requests.md`](../12-operations/pull-requests.md) §5) |
| Read before | [`test-strategy.md`](./test-strategy.md), [`../02-control-plane/operations-engine.md`](../02-control-plane/operations-engine.md) §4 |

A fault drill breaks something on purpose while ExponetDB works, and then compares two things: what
ExponetDB **shows** (its REST API, or the answer of the node) and what is **true** (read past
ExponetDB, on the database or the storage itself). A drill passes when every claim about the outcome is
true the moment it is made, and no data is lost. An answer may say "unknown" for a while. It may never say "done" for something that
is not there, or "not applied" for something that is.

All drills run in throwaway containers or on throwaway test runners, never on a real server.

## 1. How the drills work

- **The program is real.** The drills of the Control Plane start the worker, and one file `serve`, as an
  operating-system process of its own, so it can be killed, frozen or given a wrong clock. What is
  shown comes from the REST API with the real authorization.
- **The databases are real** (PostgreSQL 17). A crash kills the server process, a full disk is a small
  file system filled to the last byte.
- **The network is a proxy** in front of the database. It can cut, silence or refuse a connection,
  before or after one exact statement, or show an expired certificate.
- **The object storage of the backup drills is a stand-in** that speaks the part of S3 that pgBackRest
  uses. pgBackRest, PostgreSQL and the node helper are real. In the drills 30 to 37 the helper runs
  without systemd.
- **The groups of the agent alone run without a host**: against a stand-in gateway, or only its journal.
  The host scenarios run the real agent under systemd.

After a drill that ended "not applied", another change must go through: nothing may stay blocked.

## 2. The drills

The list is checked: `tooling/test/fault-drills.test.ts` fails when a drill is missing here, when a
row names no drill, or when the nightly run does not start a file.

### Connection to a managed database, and its certificate

File: `apps/server/test/drills/connection.drill.test.ts`

| No. | Fault | Drill |
|---|---|---|
| 1 | The line is cut before the change starts | `is gone before the change starts: nothing runs, and the answer says so` |
| 2 | The line is cut while the change runs | `breaks in the middle of the change: all of it is rolled back and shown as not applied` |
| 3 | The line goes silent, no side hears anything | `goes silent in the middle of the change, without a word to either side` |
| 4 | The line is cut before the COMMIT arrives | `breaks before the COMMIT arrives: not applied` |
| 5 | The answer to the COMMIT is lost | `breaks after the COMMIT, so its answer is lost: found applied, verified, never run again` |
| 6 | The line is cut during the verification | `is gone while the change is verified: applied, never called verified until it is` |
| 7 | The certificate of the database expired | `has expired before the change starts: nothing runs, and a new certificate is enough` |
| 8 | The certificate expires at the COMMIT | `expires while the answer to the COMMIT is lost: unknown until it is renewed, then applied` |

### The worker of ExponetDB

File: `apps/server/test/drills/worker.drill.test.ts`

| No. | Fault | Drill |
|---|---|---|
| 9 | Killed before it takes the operation | `is killed before it picks the operation up: the next one runs it once` |
| 10 | Killed while the change runs | `is killed in the middle of the change: rolled back, shown as not applied` |
| 11 | Killed right after the COMMIT | `is killed after the COMMIT, before it noted anything: found applied, never run again` |
| 12 | Restarted for an update | `is stopped for an update in the middle of the change: the change ends in a true state` |
| 13 | Killed while it still drains | `is killed by its container before its long drain is over: a true state, and the next worker says so` |
| 14 | Frozen, replaced, then awake again | `freezes until another one took over, then wakes up: its COMMIT and its report count for nothing` |
| 15 | Two workers at once | `runs twice at the same time: every operation runs once` |

### Database servers: crash, no answer, full disk

File: `apps/server/test/drills/servers.drill.test.ts`

| No. | Fault | Drill |
|---|---|---|
| 16 | The managed server crashes in the change | `crashes in the middle of the change and comes back: not applied, nothing left behind` |
| 17 | The managed server crashes after the COMMIT | `crashes right after the COMMIT: the change survived and is shown as applied` |
| 18 | The disk of the managed server is full | `has no disk space left: not applied, and the same change goes through once there is space` |
| 19 | The Control Store is unreachable | `is unreachable for the worker in the middle of the change: the end is found out later` |
| 20 | The Control Store is gone from the COMMIT on | `is gone from the COMMIT on: applied on the target, and shown so once it is back` |
| 21 | The Control Store crashes | `crashes in the middle of the change and comes back: the shown state is the true one` |
| 22 | The disk of the Control Store is full | `has no disk space left when the change is recorded: never lost, never claimed too early` |

### Operators, cancellation, clock

File: `apps/server/test/drills/operators.drill.test.ts`

| No. | Fault | Drill |
|---|---|---|
| 23 | Two operators apply at once | `apply two plans for the same database at the same moment: one runs, the other is refused as stale` |
| 24 | The same request many times | `send the same request many times at once: one operation, one change` |
| 25 | Canceled before the start | `before the start: nothing runs, also when a worker comes later` |
| 26 | Canceled while the change runs | `in the middle of the change: refused, and the change ends as shown` |
| 27 | Canceled at the moment of the start | `races the start of the worker: canceled and untouched, or applied, never both` |
| 28 | The clock of the worker is a day ahead, then a day behind | `of the worker, %s: the change runs once and is shown truthfully` |
| 29 | One of two workers has a wrong clock | `of one of two workers: it takes no operation away from the other` |

### Backup storage, with the real pgBackRest

File: `agent/node/internal/helper/storage_drill_test.go`

| No. | Fault | Drill |
|---|---|---|
| 30 | Away before the backup | `the storage is away before the backup` |
| 31 | Away in the middle of the backup | `the storage goes away in the middle of the backup` |
| 32 | Full | `the storage is full` |
| 33 | Slow | `the storage is slow` |
| 34 | The backup is canceled | `the backup is canceled halfway` |
| 35 | The backup program is killed | `the backup program is killed halfway` |
| 36 | Away while the database keeps writing | `the storage is away while the database keeps writing` |
| 37 | Back with an old state: a finished backup is missing, and a check of it fails | `the storage comes back with an old state` |

### Node agent: partition

File: `apps/server/test/host/partition.host.test.ts`

| No. | Fault | Drill |
|---|---|---|
| 38 | The agent is cut off and the worker replaced | `gateway gone and lease taken over: outcome unknown, nothing decided, the late statement decides` |
| 39 | The worker stops while a job runs | `the worker stops while the job runs: a restarted worker takes the operation over; one job, one effect` |

### Node agent: killed at every step

File: `apps/server/test/host/crash-points.host.test.ts`

| No. | Fault | Drill |
|---|---|---|
| 40 | Killed after it accepted a job | `accepted: the job never runs; its one statement says so` |
| 41 | Killed before the host changed | `effect, before the host changed: nothing is decided before the settle time, then not applied` |
| 42 | Killed after the host changed | `executed, after the effect and before the statement: the journaled steps prove the reload (ADR-0025)` |
| 43 | Killed at each of five points of the report | `the one stored statement decides; one job, one effect, never signed again` |

### Node agent: the helper killed at its effect

File: `apps/server/test/host/helper-crash-points.host.test.ts`

| No. | Fault | Drill |
|---|---|---|
| 44 | The helper killed before its effect | `helper admitted: the helper recorded the effect and died before it: not applied, and the job is spent` |
| 45 | The helper killed after its effect | `helper performed: the fragment was written and the agent never heard; applied, not proven, never run again` |

### Node agent: journal lost or damaged

File: `apps/server/test/host/journal.host.test.ts`

| No. | Fault | Drill |
|---|---|---|
| 46 | The journal is damaged | `a corrupted journal: every job is refused and nothing runs; restored, the node works` |
| 47 | The journal is missing | `a missing journal after enrollment: every job is refused, none is created again by the agent` |
| 48 | The record of effects is lost | `a lost helper ledger: every effect is refused, reads stay available, the host is unchanged` |

### Node agent: jobs, journal and clock, against a stand-in gateway

File: `agent/node/internal/agent/agent_test.go`

| No. | Fault | Drill |
|---|---|---|
| 49 | The same job is delivered twice | `TestJobRunsOnceAndIsSigned` |
| 50 | The clock of the host cannot be trusted | `TestUntrustedClockRefusesJobs` |

### Node agent: a clock that jumps

File: `agent/node/internal/agent/clock_test.go`

| No. | Fault | Drill |
|---|---|---|
| 51 | The clock of the host is two days ahead, then right again | `TestAClockDaysAheadRenewsOnceNotAtEveryTurn` |
| 52 | The clock is so far ahead that a new certificate counts as expired | `TestARenewalThatFailsIsNotRepeatedAtEveryTurn` |
| 53 | A renewed certificate cannot be stored | `TestARenewalThatCannotBeStoredIsSpacedToo` |
| 54 | The clock makes the certificate of the gateway invalid | `TestAClockThatBreaksTheConnectionHealsByItself` |

### Node agent: two on one state directory

File: `agent/node/cmd/exponetdb-node/main_test.go`

| No. | Fault | Drill |
|---|---|---|
| 55 | A second agent is started beside the first | `TestASecondAgentOnTheSameStateRefusesToStart` |

### Node agent: journal at its size limit

File: `agent/node/internal/journal/journal_test.go`

| No. | Fault | Drill |
|---|---|---|
| 56 | The journal is full | `TestFullJournalRefusesWithoutBreaking` |

### The Control Store is gone and comes back from an older save

File: `apps/server/test/drills/restored-store.drill.test.ts`

Three changes meet the save: one runs, one waits for its approval, one comes after it. All three are
applied before the store is deleted.

| No. | Fault | Drill |
|---|---|---|
| 57 | The save shows a change as running that ended since | `finds out that the change it knew as running was applied, and runs it no second time` |
| 58 | The save waits for an approval that was given since | `does not run an approved change again that production already has` |
| 59 | The save does not know the newest changes of a database | `refuses every new change until the ledger of the database is adopted` |
| 60 | The way back | `is usable again after the adoption, and knows what happened without it` |

### Node agent: its disk is full

File: `agent/node/internal/agent/diskfull_test.go`

The agent's files lie on a filesystem of 16 MiB of their own, filled to the last byte.

| No. | Fault | Drill |
|---|---|---|
| 61 | The disk fills while a job runs, and has room again later | `TestAFullDiskHealsWithoutARestart` |
| 62 | The journal lost records while the disk was full | `TestAJournalThatLostRecordsIsNotHealed` |

### Node agent: the disk of its root helper is full

File: `agent/node/internal/helper/ledger_test.go`

| No. | Fault | Drill |
|---|---|---|
| 63 | The disk of the root helper is full when it records an effect | `TestAFullDiskHealsTheLedger` |

### Node agent: many jobs under faults

File: `agent/node/internal/agent/load_test.go`

Ten thousand jobs a night, one after the other through the whole agent. The gateway is a stand-in and the
effect only counts; the journal and the statements are real files.

| No. | Fault | Drill |
|---|---|---|
| 64 | Failed deliveries, lost answers, envelopes that come twice, an agent that dies and starts again | `TestManyJobsUnderFaults` |

### Node agent: replaced by another version in the middle of a job

File: `apps/server/test/host/agent-in-place.host.test.ts`

The newest released agent is installed file by file, as its operator did it. Then the agent of this
commit takes its place on the same host, and the released one comes back, twice. Each time the earlier
agent is killed at a point of a change. The next one ends that change without running it again, does new
work, and has forgotten no job, no nonce and no effect.

| No. | Fault | Drill |
|---|---|---|
| 65 | An update after the change, before its report | `the new agent takes over a change the released one made and did not report` |
| 66 | The way back with a report that was never sent | `the released agent takes over a statement the new one stored and did not send` |
| 67 | An update with a report that was never sent | `the new agent takes over a statement the released one stored and did not send` |
| 68 | The way back after the change, before its report | `the released agent takes over a change the new one made and did not report` |

### The part of ExponetDB that takes the requests

File: `apps/server/test/drills/requests.drill.test.ts`

`serve` dies or is replaced while it answers a person, who then does not know whether the request
counted. The next `serve` must show what is true, and the same request sent again must do no harm.

| No. | Fault | Drill |
|---|---|---|
| 69 | It dies before a change is accepted | `dies before a change is accepted: nothing runs, and the same request starts it once` |
| 70 | It dies after a change was accepted, the answer is lost | `dies after a change was accepted, before it said so: the change runs once, and the same request finds it` |
| 71 | It dies before a cancellation counts | `dies before a cancellation counts: the change is still waiting, and runs` |
| 72 | It dies after a cancellation counted, the answer is lost | `dies after a cancellation counted, before it said so: nothing runs, and it shows as canceled` |
| 73 | It is stopped for an update in the middle of a request | `is stopped for an update while it accepts a change: the request still gets its answer` |

### Backup storage, and what ExponetDB shows of it

File: `apps/server/test/host/backup-storage.host.test.ts`

The drills 30 to 37 ask the node. These go through ExponetDB: a real host with the shipped units, the
real pgBackRest, and an object storage that fails on command. After every fault the backups that
ExponetDB shows are compared with the ones that lie in the storage.

| No. | Fault | Drill |
|---|---|---|
| 74 | Away | `is away: nothing starts, its backups stay listed but count for nothing until it is back` |
| 75 | The access key is refused | `refuses the access key: unreadable, never shown as empty` |
| 76 | Away in the middle of a backup | `goes away in the middle of a backup: the backup failed, and none is claimed` |
| 77 | Full | `is full: the backup failed, and the ones before it are still there` |
| 78 | Slow | `is slow: the backup is shown as running, and as done only when it lies there` |
| 79 | Away right after a backup ended | `goes away right after a backup ended: not called done, and found later without a second one` |
| 80 | Away in the middle of a check | `goes away in the middle of a check: the backup was not read, which is not called damaged` |
| 81 | Back with an old state | `comes back with an old state: a checked backup that is missing counts for nothing` |
| 82 | Away while the database keeps writing | `is away while the database writes: the archive is shown as failing until it has caught up` |

### Node agent: stopped in good order in the middle of a job

File: `apps/server/test/host/agent-stop.host.test.ts`

As before an update by hand or a restart of the host. The agent carries a change it began to its end and
reports it before it is gone, so a short change is not left halfway and nobody has to decide anything.

| No. | Fault | Drill |
|---|---|---|
| 83 | Stopped before the job started | `before the job started: it never runs, and shows as not applied` |
| 84 | Stopped while the root helper writes the file | `while its root helper writes the file: the new value is also loaded, and reported at once` |
| 85 | Stopped together with the root helper | `together with its root helper, as before an update by hand: the change is complete` |
| 86 | Stopped with the root helper before that was asked | `together with its root helper, right before it needs it: the change is complete` |
| 87 | Stopped after the change, before its report | `after the change, before its report: the report still arrives` |
| 88 | Stopped while ExponetDB cannot be reached | `while ExponetDB cannot be reached: it stops in time, and the report comes after the start` |
| 89 | Stopped while the root helper does not run | `while its root helper does not run yet: the change is complete` |
| 90 | Stopped together with a root helper that does not run | `together with a root helper that does not run yet: the change is complete` |
| 91 | Stopped after the root helper died, its request still open | `after its root helper went away: nothing changes once the agent is gone` |

## 3. Running them

```bash
# The servers of the integration tests first (local-development.md). The server drills crash and fill
# their containers, so nothing else may use them meanwhile.
bun run --cwd apps/server test:drills                  # all, about 20 minutes
bun run --cwd apps/server test:drills connection       # one file

# Backup storage: root, PostgreSQL 17, pgBackRest 2.59.3 or newer.
cd agent/node && go test -tags pglab -count=1 -timeout 20m -run '^TestDrill' -v ./internal/helper

# Backup storage through ExponetDB: the host scenario `backup-storage`, about 10 minutes. It needs
# systemd, root and pgBackRest (../12-operations/local-development.md).

# The full disk of the agent: root, because each drill mounts a small filesystem.
cd agent/node && go test -count=1 -run 'FullDisk|LostRecords' ./internal/agent ./internal/helper
```

The nightly run uses one runner per file. GitHub notifies about a failed scheduled run. A pull
request that changes a file of the drills runs them too. A failed drill is treated as a possible loss of data
until it is explained: it is never repeated until it is green, and never switched off.

## 4. What they do not prove

- The managed databases of a drill are single servers. Failover to a second server is not drilled here.
- A full disk is drilled for PostgreSQL, for the storage and for the agent, not for the host of the worker.
- The wrong clock is the clock of one process. The databases keep the right time. The agent gets its wrong
  clock from the test; its connection is tested with certificates that are not valid now, which is what a
  wrong clock sees.
- A state directory copied to another host is not detected ([`enrollment.md` §6](../07-node-agent/enrollment.md#6-edge-cases)).

## 5. Other nightly runs

**Old and new versions together.** The server is updated by itself and an agent by hand, so a host runs an
older agent for a while, and after a way back the server is the older one. Every night the scenarios of
`apps/server/test/host` run three more times, with systemd: this commit with the agents of the two
newest agent releases (one after the other on one runner), and the newest server release with the agent
of this commit. `tooling/dev/mixed-versions.sh` makes such a checkout from the release tags. The
scenarios are those of the server's side, so the last pair runs the ones that release had. Only the
world around them is always the one of this commit, because an old one does not know the units of a newer
agent: `test/support/host-world.ts` and `installed-agent.ts`, which fit the agent's shipped units to the
test, and `free-port.ts`, which the first one imports. A change to these files must not work around
something a released server really lacks.

A scenario may expect less of an older agent only where that agent cannot do or say something, up to a
named version or without a named commit, and then it checks that nothing is claimed, or that the refusal names the reason
(`EXDB_NODE_AGENT_RELEASE` is set for it). Left out: `update` with agents up to 0.9.0, which cannot update
themselves, `agent-stop` with an agent that cuts a running change off when it is stopped,
`agent-in-place` with the older agents, because it makes its own pair (§2), and
`agent-capabilities.host.test.ts`. What an older agent lacks is not guessed from
its number: `tooling/dev/agent-abilities.txt` names the commit that brought an ability, and only a release
without that commit is excused (`EXDB_NODE_AGENT_LACKS`). `helper-crash-points` then expects what such an
agent does: the new access rules stay in the file, and the operation asks for a person.

**PostgreSQL servers that start late.** The switchover lab (`agent/node/internal/replica`) runs with every
server up 3 s later than usual, in PostgreSQL 16, 17 and 18. That shows time limits that are too short, and steps
that go on beside a start that is still under way. The time passes before the server writes its lock
file, so a server that is there but does not answer yet is not what this run shows. The one minute that
most tests have as a whole grows with the delay (`EXDB_SLOW_PG_SECONDS`); the limits of single steps do not. `tooling/dev/slow-postgres.sh` does that for
any command; nothing outside of it sees the difference. The databases are real; the service manager is `pg_ctl`.

```bash
tooling/dev/mixed-versions.sh old-agent 1 /srv/mixed   # run what it prints, bun install there, then a host scenario
cd agent/node && sudo ../../tooling/dev/slow-postgres.sh 3 go test -tags pglab -run TestPglab ./internal/replica
```
