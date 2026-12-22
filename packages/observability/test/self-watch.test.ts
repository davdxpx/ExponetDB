import { describe, expect, it } from 'vitest'
import {
  type ArchiveFacts,
  AUDIT_BROKEN_KEY,
  type DatabaseFacts,
  type DatabaseProblem,
  duration,
  evaluateWatch,
  type NodeFacts,
  type RepositoryFacts,
  WATCH_LIMITS,
  type WatchFacts,
} from '../src/index.ts'

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0)
const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const NODE = 'nod_01M0000000000000000000000A'
const REPOSITORY = 'bkr_01M0000000000000000000000A'

function node(over: Partial<NodeFacts> = {}): NodeFacts {
  return {
    nodeId: NODE,
    name: 'db-host-01',
    lastHeartbeatMs: NOW - 10 * SECOND,
    boundMs: NOW - 30 * DAY,
    lastHelloMs: NOW - 5 * DAY,
    certificateExpiresMs: NOW + 2 * DAY,
    clockSkewMs: 12,
    journalReportedFull: false,
    mounts: [
      { path: '/var/lib/postgresql', usedBytes: 40e9, totalBytes: 100e9, inodesUsedPercent: 3 },
    ],
    newestStatement: {
      capability: 'backup.list@1',
      outcome: 'succeeded',
      rejectionReason: null,
      completedMs: NOW - 2 * MINUTE,
    },
    waitingJobSinceMs: null,
    expiredUnfetchedMs: null,
    jobRunning: false,
    automatic: [
      {
        capability: 'backup.list@1',
        about: '17/main',
        failuresInARow: 0,
        lastFinishedMs: NOW - 2 * MINUTE,
        lastSuccessMs: NOW - 2 * MINUTE,
      },
    ],
    ...over,
  }
}

function repository(over: Partial<RepositoryFacts> = {}): RepositoryFacts {
  return {
    repositoryId: REPOSITORY,
    name: 'main (repository 1)',
    nodeId: NODE,
    registeredMs: NOW - 30 * DAY,
    lastReadMs: NOW - 2 * MINUTE,
    lastOutcome: 'ok',
    lastError: null,
    incompleteReason: null,
    lastCompleteReadMs: NOW - 2 * MINUTE,
    newestBackupMs: NOW - 8 * HOUR,
    nextBackupDueMs: NOW + 16 * HOUR,
    ...over,
  }
}

const CLUSTER = 'cls_01M0000000000000000000000A'

function archive(over: Partial<ArchiveFacts> = {}): ArchiveFacts {
  return {
    clusterId: CLUSTER,
    name: 'main',
    nodeId: NODE,
    observedMs: NOW - 2 * MINUTE,
    off: false,
    failing: false,
    failedBefore: false,
    lastArchivedMs: NOW - 5 * MINUTE,
    ...over,
  }
}

function database(over: Partial<DatabaseFacts> = {}): DatabaseFacts {
  return {
    targetId: 'tgt_01M0000000000000000000000A',
    path: 'shop/web/production',
    clusterId: CLUSTER,
    clusterName: 'main',
    lastSampleMs: NOW - 10 * SECOND,
    sinceMs: {},
    unjudged: [],
    ...over,
  }
}

/** A database with a problem that lasts. */
const troubled = (
  problem: DatabaseProblem,
  over: Partial<DatabaseFacts> = {},
  since = NOW - 3 * MINUTE,
) => database({ sinceMs: { [problem]: since }, ...over })

const NO_OPERATIONS: WatchFacts['operations'] = {
  oldestQueuedMs: null,
  executing: false,
  oldestLostLeaseMs: null,
  needPerson: [],
}

function facts(over: Partial<WatchFacts> = {}): WatchFacts {
  return {
    nowMs: NOW,
    watchingSinceMs: NOW - DAY,
    processClockSkewMs: 40,
    web: { lastSeenMs: NOW - 5 * SECOND, liveSinceMs: NOW - DAY, crashes: 0 },
    gateway: { lastSeenMs: NOW - 5 * SECOND, liveSinceMs: NOW - DAY, crashes: 0 },
    nodes: [node()],
    repositories: [repository()],
    unprotected: [],
    drills: [],
    archives: [archive()],
    databases: [database()],
    operations: NO_OPERATIONS,
    tasks: [
      {
        task: 'health.sample',
        failuresInARow: 0,
        hangingForMs: null,
        failuresTolerated: 12,
      },
    ],
    audit: { broken: false, provenSince: false },
    failingChannels: [],
    openKeys: new Set(),
    ...over,
  }
}

const codes = (f: WatchFacts) => evaluateWatch(f).conditions.map((c) => c.code)
const only = (f: WatchFacts) => {
  const { conditions } = evaluateWatch(f)
  expect(conditions).toHaveLength(1)
  const [first] = conditions
  if (first === undefined) throw new Error('no condition')
  return first
}

const refused = (over: Partial<NodeFacts> = {}, reason = 'journal_corrupt') =>
  node({
    newestStatement: {
      capability: 'wal.archive_status@1',
      outcome: 'rejected',
      rejectionReason: reason,
      completedMs: NOW - MINUTE,
    },
    ...over,
  })

describe('the self-watch', () => {
  it('says nothing about a healthy installation', () => {
    expect(evaluateWatch(facts())).toEqual({ conditions: [], undecided: new Set() })
    expect(codes(facts({ nodes: [], repositories: [] }))).toEqual([])
  })

  describe('known silent failures', () => {
    it('a connected node whose journal is full refuses every job', () => {
      const c = only(facts({ nodes: [refused({ journalReportedFull: true })] }))
      expect(c).toMatchObject({
        code: 'node_refuses_jobs',
        severity: 'critical',
        title: 'The server db-host-01 is connected but refuses every job.',
        cause:
          'Its agent refused the last job at 2026-01-15 11:59 UTC because its job journal is full.',
      })
      expect(c.nextStep).toContain('Never delete the journal')
    })

    it('a channel through which nothing goes out, and a watcher that is not reached', () => {
      const channel = {
        channelId: 'nch_1',
        name: 'Ops mail',
        kind: 'email' as const,
        sinceMs: NOW - 12 * MINUTE,
        errorCode: 'mail_login',
      }
      const c = only(facts({ failingChannels: [channel] }))
      expect(c).toMatchObject({ code: 'channel_failing', severity: 'critical' })
      expect(c.title).toBe('Nothing goes out through the channel Ops mail.')
      expect(c.cause).toBe(
        'No message got through since 2026-01-15 11:48 UTC: the mail server refused the user name or the password.',
      )
      const beat = { ...channel, kind: 'heartbeat' as const, errorCode: 'http_4xx' }
      expect(only(facts({ failingChannels: [beat] })).cause).toBe(
        'No call got through since 2026-01-15 11:48 UTC: the other side refused it.',
      )
    })

    it('a backup storage that cannot be read', () => {
      const c = only(
        facts({
          repositories: [
            repository({
              lastOutcome: 'failed',
              lastError: 'BACKUP_REPOSITORY_UNAVAILABLE',
              lastCompleteReadMs: NOW - 5 * HOUR,
            }),
          ],
        }),
      )
      expect(c).toMatchObject({ code: 'backup_storage_unreadable', severity: 'critical' })
      expect(c.cause).toContain('last read completely at 2026-01-15 07:00 UTC')
    })

    it('a job ExponetDB runs by itself that keeps failing', () => {
      const run = {
        capability: 'wal.archive_status@1',
        about: '17/main',
        failuresInARow: 2,
        lastFinishedMs: NOW - MINUTE,
        lastSuccessMs: NOW - 6 * HOUR,
      }
      expect(only(facts({ nodes: [node({ automatic: [run] })] }))).toMatchObject({
        code: 'capability_failing',
        severity: 'warning',
      })
      expect(
        codes(facts({ nodes: [node({ automatic: [{ ...run, failuresInARow: 1 }] })] })),
      ).toEqual([])
    })
  })

  describe('one cause, one alert', () => {
    const staleRepository = repository({ lastReadMs: NOW - HOUR })

    it('a silent node explains its unread backup list and keeps what was open', () => {
      const f = facts({
        nodes: [node({ lastHeartbeatMs: NOW - 10 * MINUTE })],
        repositories: [staleRepository],
        openKeys: new Set([
          `node_refuses_jobs:${NODE}`,
          `disk_filling:${NODE}:/`,
          `backup_list_stale:${REPOSITORY}`,
          'operations_stuck',
        ]),
      })
      const { conditions, undecided } = evaluateWatch(f)
      expect(conditions.map((c) => c.code)).toEqual(['node_unreachable'])
      expect([...undecided].sort()).toEqual([
        `backup_list_stale:${REPOSITORY}`,
        `disk_filling:${NODE}:/`,
        `node_refuses_jobs:${NODE}`,
      ])
    })

    it('a stopped gateway explains every silent node', () => {
      expect(
        codes(
          facts({
            gateway: { lastSeenMs: NOW - 5 * MINUTE, liveSinceMs: null, crashes: 0 },
            nodes: [node({ lastHeartbeatMs: NOW - 5 * MINUTE })],
            repositories: [staleRepository],
          }),
        ),
      ).toEqual(['gateway_down'])
    })

    it('a refusing node explains its stale list; an unreadable storage its failing list job', () => {
      expect(codes(facts({ nodes: [refused()], repositories: [staleRepository] }))).toEqual([
        'node_refuses_jobs',
      ])
      const failingList = node({
        automatic: [
          {
            capability: 'backup.list@1',
            about: '17/main',
            failuresInARow: 3,
            lastFinishedMs: NOW - MINUTE,
            lastSuccessMs: null,
          },
        ],
      })
      expect(
        codes(
          facts({ nodes: [failingList], repositories: [repository({ lastOutcome: 'failed' })] }),
        ),
      ).toEqual(['backup_storage_unreadable'])
      expect(codes(facts({ nodes: [failingList], repositories: [staleRepository] }))).toEqual([
        'capability_failing',
      ])
    })
  })

  it('a list that stays incomplete, with what is missing from it and its own next step', () => {
    const partial = (incompleteReason: string | null) =>
      evaluateWatch(
        facts({
          repositories: [
            repository({
              lastOutcome: 'partial',
              lastCompleteReadMs: NOW - HOUR,
              incompleteReason,
            }),
          ],
        }),
      ).conditions
    const words = [
      'backups_over_limit',
      'entries_not_understood',
      'too_many_archives',
      'list_changed_while_read',
      'list_too_long',
      null,
    ].map((reason) => {
      const conditions = partial(reason)
      expect(conditions.map((c) => c.code)).toEqual(['backup_list_incomplete'])
      return conditions[0]?.cause
    })
    expect(new Set(words).size).toBe(6)
    expect(partial('a_later_reason')[0]?.cause).toBe(words[5])

    // The newest backup may be what is missing: then nobody can say that it is overdue.
    // But only for a while: backups that stopped must not stay hidden behind the list.
    const overdue = (incompleteReason: string, completeMs = NOW - 5 * MINUTE) =>
      evaluateWatch(
        facts({
          repositories: [
            repository({
              lastOutcome: 'partial',
              incompleteReason,
              lastCompleteReadMs: completeMs,
              nextBackupDueMs: NOW - DAY,
            }),
          ],
        }),
      ).conditions
    expect(overdue('list_too_long')).toEqual([])
    expect(overdue('backups_over_limit').map((c) => c.code)).toEqual(['backup_too_old'])
    const lasting = overdue('entries_not_understood', NOW - DAY)
    expect(lasting.map((c) => c.code)).toEqual(['backup_list_incomplete', 'backup_too_old'])
    expect(lasting[1]?.cause).toContain('a newer one may exist')
  })

  it('a newer agent whose list job fails over an unreadable storage: one alert', () => {
    const run = {
      capability: 'backup.list@2',
      about: '17/main',
      failuresInARow: 3,
      lastFinishedMs: NOW - MINUTE,
      lastSuccessMs: null,
    }
    expect(
      codes(
        facts({
          nodes: [node({ automatic: [run] })],
          repositories: [repository({ lastOutcome: 'failed' })],
        }),
      ),
    ).toEqual(['backup_storage_unreadable'])
    // The update of an agent whose job goes on failing keeps the same alert.
    const keys = (capability: string) =>
      evaluateWatch(
        facts({ nodes: [node({ automatic: [{ ...run, capability }] })] }),
      ).conditions.map((c) => c.key)
    expect(keys('backup.list@2')).toHaveLength(1)
    expect(keys('backup.list@2')).toEqual(keys('backup.list@1'))
  })

  it('a process that crashes again and again, although it looks alive each time', () => {
    const looping = { lastSeenMs: NOW - SECOND, liveSinceMs: NOW - 5 * SECOND, crashes: 12 }
    expect(codes(facts({ web: looping }))).toEqual(['web_down'])
    expect(
      codes(facts({ gateway: looping, nodes: [node({ lastHeartbeatMs: NOW - HOUR })] })),
    ).toEqual(['gateway_down'])
  })

  it('names the cluster whose job keeps failing, one alert each', () => {
    const run = {
      capability: 'wal.archive_status@1',
      failuresInARow: 4,
      lastFinishedMs: NOW - MINUTE,
      lastSuccessMs: null,
    }
    const automatic = [
      { ...run, about: '17/main' },
      { ...run, about: '17/other', failuresInARow: 0 },
      { ...run, about: '16/old' },
    ]
    expect(
      evaluateWatch(facts({ nodes: [node({ automatic })] })).conditions.map((c) => c.key),
    ).toEqual([
      `capability_failing:${NODE}:wal.archive_status:17/main`,
      `capability_failing:${NODE}:wal.archive_status:16/old`,
    ])
  })

  describe('no false alarms', () => {
    it('after its own start, or a Control Store that was away, it waits for signs of life', () => {
      const old = NOW - 20 * MINUTE
      const f = facts({
        watchingSinceMs: NOW - 30 * SECOND,
        web: { lastSeenMs: old, liveSinceMs: null, crashes: 0 },
        gateway: { lastSeenMs: old, liveSinceMs: null, crashes: 0 },
        nodes: [node({ lastHeartbeatMs: old })],
        repositories: [repository({ lastReadMs: old })],
        operations: { ...NO_OPERATIONS, oldestQueuedMs: old, oldestLostLeaseMs: old },
      })
      expect(codes(f)).toEqual([])
      expect(codes({ ...f, watchingSinceMs: NOW - DAY })).toEqual([
        'web_down',
        'gateway_down',
        'operations_stuck',
      ])
    })

    it('a gateway that just stopped to beat is not yet gone, and its nodes are not blamed', () => {
      const f = facts({
        gateway: { lastSeenMs: NOW - 130 * SECOND, liveSinceMs: null, crashes: 1 },
        nodes: [node({ lastHeartbeatMs: NOW - 130 * SECOND })],
      })
      expect(codes(f)).toEqual([])
      expect(codes({ ...f, nowMs: NOW + 30 * SECOND })).toEqual(['gateway_down'])
    })

    it('a job that ran out behind a long one is not unanswered', () => {
      const ranOut = { expiredUnfetchedMs: NOW - MINUTE }
      expect(codes(facts({ nodes: [node({ ...ranOut, jobRunning: true })] }))).toEqual([])
      expect(codes(facts({ nodes: [node(ranOut)] }))).toEqual(['node_jobs_unanswered'])
    })

    it('after an outage a list gets the time to be read again', () => {
      const old = { repositories: [repository({ lastReadMs: NOW - HOUR })] }
      const recent = NOW - 5 * MINUTE
      expect(codes(facts(old))).toEqual(['backup_list_stale'])
      expect(codes(facts({ ...old, watchingSinceMs: recent }))).toEqual([])
      expect(codes(facts({ ...old, nodes: [node({ lastHelloMs: recent })] }))).toEqual([])
      const gateway = { lastSeenMs: NOW, liveSinceMs: recent, crashes: 0 }
      expect(codes(facts({ ...old, gateway }))).toEqual([])
    })

    it('an agent that just came back is not blamed for the jobs that waited for it', () => {
      const back = node({ waitingJobSinceMs: NOW - 10 * MINUTE, lastHelloMs: NOW - 20 * SECOND })
      expect(codes(facts({ nodes: [back] }))).toEqual([])
    })

    it('nodes get time to come back after a new gateway started', () => {
      const f = facts({
        gateway: { lastSeenMs: NOW - SECOND, liveSinceMs: NOW - MINUTE, crashes: 0 },
        nodes: [node({ lastHeartbeatMs: NOW - 4 * MINUTE })],
        openKeys: new Set([`node_unreachable:${NODE}`]),
      })
      expect(evaluateWatch(f)).toEqual({
        conditions: [],
        undecided: new Set([`node_unreachable:${NODE}`]),
      })
    })

    it('a refusal before the newest session of the agent is neither held against it nor forgotten', () => {
      const key = `node_refuses_jobs:${NODE}`
      const f = facts({ nodes: [refused({ lastHelloMs: NOW })], openKeys: new Set([key]) })
      expect(evaluateWatch(f)).toEqual({ conditions: [], undecided: new Set([key]) })
      const laterMs = NOW + WATCH_LIMITS.refusalForgottenMs + 2 * MINUTE
      const later = refused({ lastHelloMs: NOW, lastHeartbeatMs: laterMs })
      expect(evaluateWatch({ ...f, nowMs: laterMs, nodes: [later] }).undecided.size).toBe(0)
    })

    it('a refusal of one job is not a refusal of every job', () => {
      expect(codes(facts({ nodes: [refused({}, 'args_invalid')] }))).toEqual([])
    })

    it('a job that waits behind a running one is not unanswered', () => {
      const waiting = { waitingJobSinceMs: NOW - 10 * MINUTE }
      expect(codes(facts({ nodes: [node({ ...waiting, jobRunning: true })] }))).toEqual([])
      expect(codes(facts({ nodes: [node(waiting)] }))).toEqual(['node_jobs_unanswered'])
    })

    it('an operation that waits behind a running one is not stuck', () => {
      const queued = { ...NO_OPERATIONS, oldestQueuedMs: NOW - HOUR }
      expect(codes(facts({ operations: { ...queued, executing: true } }))).toEqual([])
      expect(codes(facts({ operations: { ...queued, executing: false } }))).toEqual([
        'operations_stuck',
      ])
    })
  })

  describe('backups', () => {
    it('is overdue two hours after the next one was due, whatever the rhythm', () => {
      const due = (ms: number) =>
        codes(facts({ repositories: [repository({ nextBackupDueMs: NOW - ms })] }))
      expect(due(HOUR)).toEqual([])
      expect(due(3 * HOUR)).toEqual(['backup_too_old'])
    })

    it('a storage without any backup is told a day after it was registered', () => {
      const empty = { newestBackupMs: null, nextBackupDueMs: null }
      expect(codes(facts({ repositories: [repository(empty)] }))).toEqual(['backup_too_old'])
      expect(
        codes(facts({ repositories: [repository({ ...empty, registeredMs: NOW - HOUR })] })),
      ).toEqual([])
    })

    it('a list that stays cut off, and a storage of another cluster', () => {
      const partial = { lastOutcome: 'partial' as const }
      expect(
        codes(
          facts({ repositories: [repository({ ...partial, lastCompleteReadMs: NOW - HOUR })] }),
        ),
      ).toEqual(['backup_list_incomplete'])
      expect(
        codes(
          facts({
            repositories: [
              repository({ lastOutcome: 'failed', lastError: 'RESTORE_TARGET_MISMATCH' }),
            ],
          }),
        ),
      ).toEqual(['backup_storage_mismatch'])
    })

    it('an unread list, and a restore drill that failed', () => {
      expect(
        codes(facts({ repositories: [repository({ lastReadMs: NOW - 16 * MINUTE })] })),
      ).toEqual(['backup_list_stale'])
      const drill = { clusterId: 'cls_01M0000000000000000000000A', name: 'main' }
      expect(only(facts({ drills: [{ ...drill, problem: 'failed' }] })).severity).toBe('critical')
      expect(only(facts({ drills: [{ ...drill, problem: 'overdue' }] })).severity).toBe('warning')
    })
  })

  it('a production database without any backup storage, after a day to set one up', () => {
    const unprotected = (sinceMs: number) =>
      facts({ unprotected: [{ clusterId: CLUSTER, name: 'main', agent: true, sinceMs }] })
    expect(codes(unprotected(NOW - 23 * HOUR))).toEqual([])
    expect(only(unprotected(NOW - 25 * HOUR))).toMatchObject({
      code: 'backup_storage_missing',
      severity: 'warning',
      subject: { kind: 'cluster', id: CLUSTER },
    })
  })

  describe('the archive of the change log', () => {
    const failing = { failing: true }

    it('warns at the first failure and is critical when nothing was archived until the next answer', () => {
      const first = only(facts({ archives: [archive(failing)] }))
      expect(first).toMatchObject({ code: 'wal_archive_failing', severity: 'warning' })
      expect(first.cause).toContain('the last one that succeeded was at 2026-01-15 11:55 UTC')
      expect(first.consequence).toContain('until its disk is full')
      const again = only(facts({ archives: [archive({ ...failing, failedBefore: true })] }))
      expect([again.key, again.severity]).toEqual([first.key, 'critical'])
    })

    it('says when archiving is turned off', () => {
      expect(only(facts({ archives: [archive({ off: true })] })).title).toContain('is not archived')
    })

    it('judges nothing from an old answer or while the server is silent', () => {
      const key = `wal_archive_failing:${CLUSTER}`
      const old = archive({ ...failing, observedMs: NOW - 20 * MINUTE })
      const f = facts({ archives: [old], openKeys: new Set([key]) })
      expect(evaluateWatch(f)).toEqual({ conditions: [], undecided: new Set([key]) })
      const silent = facts({
        nodes: [node({ lastHeartbeatMs: NOW - 10 * MINUTE })],
        archives: [archive(failing)],
      })
      expect(codes(silent)).toEqual(['node_unreachable'])
    })
  })

  describe('databases', () => {
    const B = { targetId: 'tgt_01M0000000000000000000000B', path: 'shop/web/staging' }
    const C = { targetId: 'tgt_01M0000000000000000000000C', path: 'shop/web/test' }
    const judge = (databases: DatabaseFacts[], ...open: string[]) =>
      evaluateWatch(facts({ databases, openKeys: new Set(open) }))
    const run = (...databases: DatabaseFacts[]) => judge(databases).conditions
    const away = `database_unreachable:${CLUSTER}:away`
    /** The keys of the alerts about the first and the second database. */
    const [aKey, bKey] = [`${away}:${database().targetId}`, `${away}:${B.targetId}`]

    it('one that cannot be reached, with the reason and what it means', () => {
      const [gone] = run(troubled('away'))
      expect(gone).toMatchObject({ code: 'database_unreachable', severity: 'critical', key: aKey })
      expect(gone?.title).toBe('The database shop/web/production cannot be reached.')
      expect(gone?.consequence).toContain('Applications that use it most likely fail too')
      const [login] = run(troubled('login'))
      expect(login?.title).toContain('cannot log in')
      expect(login?.consequence).toContain('Applications may still reach it')
      const [tls] = run(troubled('certificate'))
      expect(tls?.title).toContain('no trusted encrypted connection')
    })

    it.each([
      ['away', 'database_unreachable', 'critical'],
      ['login', 'database_unreachable', 'critical'],
      ['certificate', 'database_unreachable', 'critical'],
      ['path', 'database_unreachable', 'critical'],
      ['partial', 'database_unreachable', 'critical'],
      ['replaced', 'database_replaced', 'critical'],
      ['connections', 'database_at_limit', 'critical'],
      ['transactions', 'database_at_limit', 'critical'],
      ['unverified', 'database_unwatched', 'warning'],
      ['unwatched', 'database_unwatched', 'warning'],
      ['unread', 'database_unwatched', 'warning'],
    ] as const)(
      '%s: an alert for each database, or for the server if it is the cause',
      (problem, code, severity) => {
        const [one, two, ...more] = run(troubled(problem), troubled(problem, B))
        expect([one, more]).toMatchObject([{ code, severity }, []])
        // The connections are those of the whole server.
        expect(two?.code).toBe(problem === 'connections' ? undefined : code)
      },
    )

    it('one that fails later is told of by itself, whether the first is away or just back', () => {
      const old = troubled('away', {}, NOW - 10 * MINUTE)
      const later = troubled('away', B)
      const both = judge([old, later], aKey)
      expect(both.conditions.map((c) => [c.key, c.title])).toEqual([
        [aKey, 'The database shop/web/production cannot be reached.'],
        [bKey, 'The database shop/web/staging cannot be reached.'],
      ])
      // The first one is back: its alert may end, whatever becomes of the other one.
      const starting = judge([database(), troubled('away', B, NOW - MINUTE)], aKey)
      expect(starting).toEqual({ conditions: [], undecided: new Set() })
      const swapped = judge([database(), later], aKey)
      expect(swapped.conditions.map((c) => c.key)).toEqual([bKey])
      expect(swapped.undecided).toEqual(new Set())
    })

    it('what failed together is told in one round, what only just failed is not', () => {
      const old = troubled('away', {}, NOW - 130 * SECOND)
      const alike = troubled('away', B, NOW - 115 * SECOND)
      const fresh = troubled('away', C, NOW - 30 * SECOND)
      expect(run(old, alike, fresh).map((c) => c.key)).toEqual([aKey, bKey])
      // One came back: its alert may end, and it is told again when it fails again.
      const back = judge([old, database(B)], aKey, bKey)
      expect(back.conditions.map((c) => c.key)).toEqual([aKey])
      expect(back.undecided).toEqual(new Set())
    })

    it('different reasons are told apart, and a change of the reason calls nothing over', () => {
      const login = `database_unreachable:${CLUSTER}:login:${database().targetId}`
      const both = run(troubled('login'), troubled('away', B))
      expect(both.map((c) => c.key).sort()).toEqual([bKey, login])
      const other = troubled('away', { unjudged: ['login', 'certificate'] })
      expect(judge([other], login).undecided).toEqual(new Set([login]))
      expect(judge([database()], login).undecided).toEqual(new Set())
    })

    it('what the newest sample cannot tell stays as it is', () => {
      const [told] = run(troubled('connections'), troubled('connections', B))
      const full = told?.key ?? ''
      const unread = database({ unjudged: ['connections', 'transactions'] })
      expect(judge([unread], full)).toEqual({ conditions: [], undecided: new Set([full]) })
      // Another database of the same server tells as well.
      expect(judge([unread, database(B)], full).undecided).toEqual(new Set())
      // No free connection is left: it cannot be reached, and the reason is not over.
      const next = judge([troubled('away', { unjudged: ['connections'] })], full)
      expect(next.conditions.map((c) => c.code)).toEqual(['database_unreachable'])
      expect(next.undecided).toEqual(new Set([full]))
    })

    it('a restart or a short burst raises nothing and ends nothing', () => {
      const openKeys = new Set([aKey])
      const undecided = { conditions: [], undecided: openKeys }
      expect(judge([troubled('away', {}, NOW - 90 * SECOND)], aKey)).toEqual(undecided)
      // Nobody looked at it for a while, or the watch only just began.
      const old = troubled('away', { lastSampleMs: NOW - 2 * MINUTE })
      expect(judge([old], aKey)).toEqual(undecided)
      const begun = { watchingSinceMs: NOW - MINUTE, openKeys }
      expect(evaluateWatch(facts({ ...begun, databases: [troubled('away')] }))).toEqual(undecided)
    })

    it('nobody looks at them any more: one alert, also about the task that does it', () => {
      const old = { lastSampleMs: NOW - 4 * MINUTE }
      const task = {
        task: 'health.sample',
        failuresInARow: 9,
        failuresTolerated: 3,
        hangingForMs: null,
      }
      const databases = [database(old), database({ ...B, ...old })]
      const all = facts({ databases, tasks: [task] })
      expect(only(all)).toMatchObject({ key: 'database_unwatched:all', severity: 'critical' })
      // The watch itself was away until a moment ago: the samples may just begin again.
      expect(codes(facts({ databases, watchingSinceMs: NOW - 130 * SECOND }))).toEqual([])
      // Only one of them: the others are still watched.
      const [one, ...more] = run(database(old), database(B))
      expect(more).toEqual([])
      expect(one).toMatchObject({ code: 'database_unwatched', severity: 'warning' })
      expect(one?.title).toBe('ExponetDB fails to look at the database shop/web/production.')
      // A fresh sample proves that the sampler works; without one only the sampler is in question.
      expect(judge([database(old), database(B)], 'database_unwatched:all').undecided).toEqual(
        new Set(),
      )
      const stopping = database({ ...B, lastSampleMs: NOW - 170 * SECOND })
      expect(judge([database(old), stopping], 'database_unwatched:all')).toEqual({
        conditions: [],
        undecided: new Set(['database_unwatched:all']),
      })
    })
  })

  it('a change without a clear result that blocks others, and each further one', () => {
    const waiting = (since: number[], ...open: string[]) =>
      facts({
        operations: {
          ...NO_OPERATIONS,
          needPerson: since.map((sinceMs, i) => ({ operationId: `op_${i}`, sinceMs })),
        },
        openKeys: new Set(open),
      })
    expect(codes(waiting([NOW - 3 * MINUTE]))).toEqual([])
    const first = only(waiting([NOW - 5 * MINUTE, NOW - MINUTE]))
    expect(first).toMatchObject({
      code: 'operation_needs_person',
      title: 'A change ended without a clear result and waits for somebody.',
    })
    const later = evaluateWatch(waiting([NOW - HOUR, NOW - 5 * MINUTE], first.key)).conditions
    expect(later).toHaveLength(2)
    expect(later[0]?.key).toBe(first.key)
  })

  describe('machines', () => {
    const disk = (percent: number, path = '/') => ({
      path,
      usedBytes: percent * 1e9,
      totalBytes: 100e9,
      inodesUsedPercent: 1,
    })

    it('a filling disk warns, a full one is critical, one file system is told once', () => {
      const at = (percent: number, open: string[] = []) =>
        evaluateWatch(
          facts({
            nodes: [node({ mounts: [disk(percent, '/var/lib/postgresql'), disk(percent)] })],
            openKeys: new Set(open),
          }),
        ).conditions
      expect(at(89)).toEqual([])
      expect(at(91)).toMatchObject([
        {
          key: `disk_filling:${NODE}:/`,
          severity: 'warning',
          cause: expect.stringContaining('91 %'),
        },
      ])
      expect(at(96)).toMatchObject([{ severity: 'critical' }])
      // An open alert ends well below the limit only.
      expect(at(89, [`disk_filling:${NODE}:/`])).toHaveLength(1)
      expect(at(87, [`disk_filling:${NODE}:/`])).toEqual([])
    })

    it('files can run out before space does', () => {
      const mounts = [{ ...disk(20), inodesUsedPercent: 97 }]
      expect(only(facts({ nodes: [node({ mounts })] })).cause).toBe(
        '97 % of the files that fit under / exist already.',
      )
    })

    it('a certificate that is not renewed, also of a silent node', () => {
      expect(
        codes(
          facts({
            nodes: [
              node({ certificateExpiresMs: NOW - MINUTE, lastHeartbeatMs: NOW - 5 * MINUTE }),
            ],
          }),
        ),
      ).toEqual(['node_unreachable', 'node_certificate_expiring'])
    })

    it('a wrong clock says in which direction', () => {
      expect(only(facts({ nodes: [node({ clockSkewMs: -45_000 })] })).cause).toBe(
        'It is 45 seconds behind the clock of the Control Store.',
      )
      expect(only(facts({ processClockSkewMs: 31_000 })).key).toBe('clock_skewed')
    })
  })

  it('a background task that fails or hangs, with what stops', () => {
    const task = { failuresInARow: 0, hangingForMs: null, failuresTolerated: 3 }
    const f = facts({
      tasks: [
        { ...task, task: 'notify.deliver', failuresInARow: 3 },
        { ...task, task: 'drift.schedule', hangingForMs: 20 * MINUTE },
        { ...task, task: 'plans.expire', failuresInARow: 2 },
        // The check could not run: not a word about the log itself.
        { ...task, task: 'audit.verify_incremental', failuresInARow: 1 },
      ],
    })
    expect(evaluateWatch(f).conditions).toMatchObject([
      { severity: 'warning', consequence: 'Alerts are not sent to the outside.' },
      { severity: 'warning', title: 'The background task drift.schedule hangs.' },
    ])
  })

  it('a broken audit log stays an alert until a check of the whole log passes', () => {
    const broken = facts({ audit: { broken: true, provenSince: false } })
    expect(only(broken)).toMatchObject({ key: AUDIT_BROKEN_KEY, severity: 'critical' })
    // The check that found it is not a second alert.
    const task = { task: 'audit.verify_full', hangingForMs: null, failuresTolerated: 3 }
    expect(codes({ ...broken, tasks: [{ ...task, failuresInARow: 5 }] })).toHaveLength(1)
    const openKeys = new Set([AUDIT_BROKEN_KEY])
    // The hourly check from the newest checkpoint passes, or fails for another reason.
    expect(evaluateWatch(facts({ openKeys }))).toEqual({ conditions: [], undecided: openKeys })
    const proven = facts({ openKeys, audit: { broken: false, provenSince: true } })
    expect(evaluateWatch(proven)).toEqual({ conditions: [], undecided: new Set() })
  })

  it('every text fits the store and names cause, consequence and next step', () => {
    const name = 'x'.repeat(120)
    const everything = [
      facts({ web: { lastSeenMs: null, liveSinceMs: null, crashes: 0 }, processClockSkewMs: 1e9 }),
      facts({ nodes: [refused({ name })] }),
      facts({ nodes: [refused({ name }, 'clock_untrusted')] }),
      facts({ nodes: [refused({ name }, 'signature_invalid')] }),
      facts({ nodes: [node({ name, waitingJobSinceMs: NOW - HOUR, certificateExpiresMs: NOW })] }),
      facts({
        nodes: [
          node({
            name,
            clockSkewMs: 1e9,
            mounts: [
              {
                path: `/${'p'.repeat(1000)}`,
                usedBytes: 99,
                totalBytes: 100,
                inodesUsedPercent: 1,
              },
            ],
          }),
        ],
      }),
      ...[{ failing: true }, { failing: true, lastArchivedMs: null }, { off: true }].map((over) =>
        facts({ archives: [archive({ name, ...over })] }),
      ),
      ...(
        [
          'away',
          'login',
          'certificate',
          'path',
          'partial',
          'replaced',
          'unverified',
          'connections',
          'transactions',
          'unwatched',
          'unread',
        ] as const
      ).flatMap((problem) => [
        facts({ databases: [troubled(problem, { path: 'p'.repeat(117), clusterName: name })] }),
      ]),
      facts({ databases: [database({ lastSampleMs: NOW - HOUR })] }),
      facts({
        databases: [
          database(),
          database({ path: 'p'.repeat(117), clusterName: name, lastSampleMs: NOW - HOUR }),
        ],
      }),
      facts({
        operations: {
          ...NO_OPERATIONS,
          needPerson: [{ operationId: 'op_1', sinceMs: NOW - HOUR }],
        },
      }),
      ...[true, false].map((agent) =>
        facts({ unprotected: [{ clusterId: CLUSTER, name, agent, sinceMs: NOW - DAY * 2 }] }),
      ),
      ...(['failed', 'overdue', 'never_run'] as const).map((problem) =>
        facts({ drills: [{ clusterId: 'cls_01M0000000000000000000000A', name, problem }] }),
      ),
      ...[
        { lastReadMs: NOW - DAY },
        { lastReadMs: null, nodeId: null },
        { lastOutcome: 'failed' as const, lastCompleteReadMs: null },
        { lastOutcome: 'failed' as const, lastError: 'RESTORE_TARGET_MISMATCH' },
        { lastOutcome: 'partial' as const, lastCompleteReadMs: null },
        { nextBackupDueMs: NOW - DAY },
        { newestBackupMs: null },
      ].map((over) =>
        facts({ repositories: [repository({ name: `${name} (repository 1)`, ...over })] }),
      ),
    ]
    for (const f of everything) {
      const { conditions } = evaluateWatch(f)
      expect(conditions.length).toBeGreaterThan(0)
      for (const c of conditions) {
        expect(c.title.length, c.title).toBeLessThanOrEqual(200)
        expect(c.key.length).toBeLessThanOrEqual(256)
        for (const text of [c.cause, c.consequence, c.nextStep]) {
          expect(text.length).toBeGreaterThan(10)
          expect(text.length).toBeLessThanOrEqual(600)
          // Codes are for machines: a person reads what they mean.
          expect(text).not.toMatch(/[A-Z]+_[A-Z]+|journal_corrupt|\bundefined\b|\bnull\b|NaN/)
        }
      }
    }
  })
})

describe('durations', () => {
  it('are whole units', () => {
    expect([30 * SECOND, 90 * MINUTE, 5 * HOUR, 3 * DAY].map(duration)).toEqual([
      '1 minute',
      '90 minutes',
      '5 hours',
      '3 days',
    ])
  })
})
