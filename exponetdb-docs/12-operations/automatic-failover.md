# Automatic failover: examined, not recommended

**[DECIDED]** 2026-12-22, under the owner's delegation (OD-12). ExponetDB does
not decide by itself that a primary is dead. This page gives the reasons and says
when to look again. The switchover by hand is
[ADR-0043](../01-architecture/adr/0043-second-server-and-switchover.md).

## 1. The question a program cannot answer with two servers

The second server stops hearing from the first. Either the first one is dead, or
only the line between them is. From the second server both look the same.

- It takes over, and the first one was alive: both accept writes. The database
  now has two histories, and one of them has to be thrown away.
- It does not take over, and the first one was dead: nothing accepts writes, as
  without automatic failover.

No timeout and no number of repeated checks changes that. A second line makes the
wrong answer rarer, not impossible.

## 2. What the third witness is for

Three voters in three places can form a majority: two of them that see each other
know that the third one, alone, cannot. That gives two rules, and both are needed:

1. a server becomes the primary only with the majority's consent;
2. a primary that no longer reaches the majority **stops accepting writes by
   itself**, before anybody else may take over.

The witness holds no data. It has to be on a host of its own, with a network path
of its own to both servers. On one of the two servers it is no third voter: when
that host goes, two votes go.

**ExponetDB cannot be the witness.** As the only judge it would have to give the
primary a permission that runs out, and every restart, update or outage of
ExponetDB would stop the writes. The Control Plane is not in the data path (C-1).

The known answer is [Patroni](https://patroni.github.io/latest/) with a
consensus store such as etcd on three hosts. Its rule is the second one above:
when the primary cannot renew its lock, PostgreSQL
[is demoted and becomes read-only](https://patroni.github.io/latest/dcs_failsafe_mode.html).
Should Patroni itself crash or hang, nobody demotes PostgreSQL. For that case it
supports a [watchdog](https://patroni.github.io/latest/watchdog.html) that
restarts the host.
Its failsafe mode keeps the primary going without the store, but only while it
reaches **all** other members. With two servers that means: the store and the
second server gone together stop the writes of a healthy primary.

## 3. What it would change

| What happens | By hand (ADR-0043) | Automatic, with a third voter |
|---|---|---|
| The primary's host is lost | writes stop until a person takes over | writes stop for about a minute, depending on how long the lock is valid |
| PostgreSQL crashes and starts again | goes on after its recovery | the same, or a failover nobody needed |
| The line between the two servers is cut | nothing: the primary goes on | nothing, while the primary reaches the witness |
| The primary loses the line to both others | the primary goes on for the clients that reach it | the primary stops; the other one takes over |
| The consensus store is down | does not exist | the primary stops, or goes on only in failsafe mode |
| A wrong change, deleted rows | the same on both servers | the same on both servers |

- **Rows can be lost without anybody having agreed.** With asynchronous
  replication, what the primary confirmed in its last moments and had not sent is
  gone after a failover. By hand, a person sees how much it may be, and may first
  try to bring the old host back. Patroni's synchronous mode closes most of that
  gap: it promotes only a standby that has every confirmed row, and lets the
  primary go on alone when the standby is gone. Every write then waits for the
  second server.
- **The writes depend on more parts.** Three members of the consensus store and two
  of Patroni, which have to be updated and watched, and whose failure can stop a
  healthy database.
- **It helps when a host or its PostgreSQL is lost.** It does not help against the
  last row of the table, for which backups and restores are needed in any case.

## 4. Recommendation

No automatic failover. What shortens an outage instead, in this order:

1. an alarm outside ExponetDB when the primary does not answer
   ([`self-observability.md`](../10-observability/self-observability.md));
2. the takeover as one prepared, rehearsed operation, that names what may be lost
   (ADR-0043 §6 and §8, piece 7, **[PLANNED]**);
3. a rehearsal of it on a fixed day, with the real people.

Then an outage lasts as long as it takes a person to see the alarm and to
confirm.

## 5. When to look again

When one of these is true:

- somebody was promised an availability that a person on call cannot keep, for
  example less than 15 minutes of outage at night;
- nobody can be reached for hours on a regular basis, and an outage of that
  length costs more than the third host and its care.

Then adopt Patroni with three voters on three hosts, instead of writing our own,
with a watchdog on both servers. ExponetDB observes it then, and leaves starts,
stops and promotions to it alone.
It has to be rehearsed like the switchover by hand: cut lines at random, clients
that write to both servers, and a count of the confirmed rows afterwards.
