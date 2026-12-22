/**
 * The rules of the self-watch (self-monitoring, 2026-12; self-observability.md
 * §8): facts the worker read from the Control Store in, what fails silently
 * out, each in words a person understands: what happened, what it means and
 * what to do next.
 *
 * Pure on purpose: no clock, no store, no I/O, so every rule and every
 * threshold is tested without a database. Two principles:
 *
 * - **One cause, one alert.** A node that does not answer explains its unread
 *   backup list, its old disk figures and its unanswered jobs; only the cause
 *   is reported.
 * - **What cannot be judged is not judged.** A condition whose facts are too
 *   old is `undecided`: it opens nothing, and an open alert of it stays open
 *   instead of being called over.
 */

export type WatchAlertCode =
  | 'web_down'
  | 'gateway_down'
  | 'node_unreachable'
  | 'node_refuses_jobs'
  | 'node_jobs_unanswered'
  | 'capability_failing'
  | 'backup_storage_unreadable'
  | 'backup_storage_mismatch'
  | 'backup_list_stale'
  | 'backup_list_incomplete'
  | 'backup_too_old'
  | 'backup_storage_missing'
  | 'wal_archive_failing'
  | 'restore_drill_due'
  | 'node_certificate_expiring'
  | 'clock_skewed'
  | 'disk_filling'
  | 'database_unreachable'
  | 'database_replaced'
  | 'database_at_limit'
  | 'database_unwatched'
  | 'operations_stuck'
  | 'operation_needs_person'
  | 'maintenance_failing'
  | 'channel_failing'

export interface WatchCondition {
  readonly code: WatchAlertCode
  /** `<code>` or `<code>:<subject id>[:<detail>]`: one open alert per key. */
  readonly key: string
  readonly severity: 'warning' | 'critical'
  readonly subject:
    | { readonly kind: 'installation' }
    | { readonly kind: 'node' | 'cluster' | 'repository'; readonly id: string }
  readonly title: string
  readonly cause: string
  readonly consequence: string
  readonly nextStep: string
}

export interface WatchEvaluation {
  readonly conditions: readonly WatchCondition[]
  readonly undecided: ReadonlySet<string>
}

// ----- facts (every time is the database's, in epoch milliseconds) -----

export interface RoleFacts {
  /** When a process of the role last gave a sign of life; null when none is on record. */
  readonly lastSeenMs: number | null
  /** Since when a process of the role that is alive now runs; null when none is alive. */
  readonly liveSinceMs: number | null
  /** Processes of the role that started in the last ten minutes and ended without a clean stop. */
  readonly crashes: number
}

export interface JobFacts {
  readonly capability: string
  readonly outcome: string
  readonly rejectionReason: string | null
  readonly completedMs: number
}

export interface CapabilityRunFacts {
  readonly capability: string
  /** What of the server the job is about: the local name of the database cluster. */
  readonly about: string
  /** How many of the newest finished jobs failed in a row. */
  readonly failuresInARow: number
  readonly lastFinishedMs: number
  /** Null when none of the recent jobs succeeded. */
  readonly lastSuccessMs: number | null
}

export interface MountFacts {
  readonly path: string
  readonly usedBytes: number
  readonly totalBytes: number
  readonly inodesUsedPercent: number
}

export interface NodeFacts {
  readonly nodeId: string
  /** The registered name of the node's server. */
  readonly name: string
  readonly lastHeartbeatMs: number | null
  /** When the node became part of the installation: the reference while no heartbeat came. */
  readonly boundMs: number
  /** When the agent last opened a session (it started, or reconnected). */
  readonly lastHelloMs: number | null
  readonly certificateExpiresMs: number
  readonly clockSkewMs: number | null
  readonly journalReportedFull: boolean
  readonly mounts: readonly MountFacts[]
  /** The newest job statement the node signed. */
  readonly newestStatement: JobFacts | null
  /** Since when the oldest job waits to be fetched; null when none waits. */
  readonly waitingJobSinceMs: number | null
  /**
   * When a job last ran out unfetched although the agent was connected all along, with no job
   * finished after it; null for none.
   */
  readonly expiredUnfetchedMs: number | null
  readonly jobRunning: boolean
  /** The jobs ExponetDB starts by itself (`AUTOMATIC_CAPABILITIES`). */
  readonly automatic: readonly CapabilityRunFacts[]
}

export interface RepositoryFacts {
  readonly repositoryId: string
  /** What a person calls it: the cluster's name and the repository's number or purpose. */
  readonly name: string
  /** The node that reads it; null when no node serves the cluster. */
  readonly nodeId: string | null
  readonly registeredMs: number
  /** The last read the storage itself answered, well or badly; null when none in a week. */
  readonly lastReadMs: number | null
  readonly lastOutcome: 'ok' | 'partial' | 'failed' | null
  readonly lastError: string | null
  /** What is missing from the list, when the newest read was partial and said it. */
  readonly incompleteReason: string | null
  /** Null when no complete read is on record for the last two days. */
  readonly lastCompleteReadMs: number | null
  /** When the newest usable backup finished; null when the repository lists none. */
  readonly newestBackupMs: number | null
  /** When the next backup after the newest one should have finished; null when nothing says. */
  readonly nextBackupDueMs: number | null
}

/** A cluster with a production database for which ExponetDB knows no backup storage. */
export interface UnprotectedFacts {
  readonly clusterId: string
  readonly name: string
  /** Without the server agent no list of backups can be read. */
  readonly agent: boolean
  /** Since the first of these databases is there, or the last storage was retired. */
  readonly sinceMs: number
}

export interface DrillFacts {
  readonly clusterId: string
  readonly name: string
  readonly problem: 'failed' | 'overdue' | 'never_run'
}

/** The last word of a server about the archive of the changes (the log) of its database cluster. */
export interface ArchiveFacts {
  readonly clusterId: string
  readonly name: string
  readonly nodeId: string
  readonly observedMs: number
  /** Archiving is turned off although a storage for physical backups needs it. */
  readonly off: boolean
  /** The last attempt to archive a segment failed. */
  readonly failing: boolean
  /** The answer before said the same, and nothing was archived in between. */
  readonly failedBefore: boolean
  readonly lastArchivedMs: number | null
}

/** What a sample of a database can show. */
export type DatabaseProblem =
  /** No address of it can be reached. */
  | 'away'
  /** The same, and what refuses is its login, or the encryption of the connection. */
  | 'login'
  | 'certificate'
  /** One of its addresses cannot be reached, another one can. */
  | 'path'
  /** It answers simple queries and fails the extended protocol. */
  | 'partial'
  /** Another database, or one without our mark, answers under its address. */
  | 'replaced'
  /** Its mark cannot be read. */
  | 'unverified'
  | 'connections'
  | 'transactions'
  /** ExponetDB has no address or login for it. */
  | 'unwatched'
  /** It answers, but ExponetDB cannot read its limits or its mark. */
  | 'unread'

export interface DatabaseFacts {
  readonly targetId: string
  readonly path: string
  readonly clusterId: string
  readonly clusterName: string
  /** The newest sample; without one, since when there should be samples. */
  readonly lastSampleMs: number
  /** Each problem the newest sample shows, and since when no sample showed the opposite. */
  readonly sinceMs: Readonly<Partial<Record<DatabaseProblem, number>>>
  /** What the newest sample can neither confirm nor rule out. */
  readonly unjudged: readonly DatabaseProblem[]
}

export interface TaskFacts {
  readonly task: string
  readonly failuresInARow: number
  /** How long the task has been running past its budget; null when it is not. */
  readonly hangingForMs: number | null
  /** How many failures in a row are a condition, by the task's interval. */
  readonly failuresTolerated: number
}

export interface ChannelFacts {
  readonly channelId: string
  readonly kind: 'webhook' | 'email' | 'heartbeat'
  readonly name: string
  readonly sinceMs: number
  /** The closed code of the last attempt. */
  readonly errorCode: string
}

export interface WatchFacts {
  readonly nowMs: number
  /** Since when the process that watches runs: what stopped with it is not judged at once. */
  readonly watchingSinceMs: number
  /** The clock of the watching process against the database's. */
  readonly processClockSkewMs: number
  readonly web: RoleFacts
  readonly gateway: RoleFacts
  readonly nodes: readonly NodeFacts[]
  readonly repositories: readonly RepositoryFacts[]
  readonly unprotected: readonly UnprotectedFacts[]
  readonly drills: readonly DrillFacts[]
  readonly archives: readonly ArchiveFacts[]
  readonly databases: readonly DatabaseFacts[]
  readonly operations: {
    /** Not counting requests that wait for another one to give up what both need. */
    readonly oldestQueuedMs: number | null
    /** Whether a worker is executing an operation now (others then wait their turn). */
    readonly executing: boolean
    readonly oldestLostLeaseMs: number | null
    /** Changes that ended without a clear result and block further ones until somebody decides. */
    readonly needPerson: readonly { readonly operationId: string; readonly sinceMs: number }[]
  }
  readonly tasks: readonly TaskFacts[]
  readonly audit: {
    /** A check found the audit log itself changed or damaged (not: the check failed). */
    readonly broken: boolean
    /** Since the open alert about that, a check of the whole log passed. */
    readonly provenSince: boolean
  }
  /** The enabled channels through which nothing goes out. */
  readonly failingChannels: readonly ChannelFacts[]
  /** The keys of the alerts open now (hysteresis, and what stays open while undecided). */
  readonly openKeys: ReadonlySet<string>
}

/** The alert about the audit log itself; it ends only when a check of the whole log passes. */
export const AUDIT_BROKEN_KEY = 'maintenance_failing:audit_log'

// ----- thresholds -----

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

/** What ExponetDB runs by itself: nobody looks at these results, so their failure is silent. */
export const AUTOMATIC_CAPABILITIES = [
  'wal.archive_status@1',
  'backup.list@1',
  'backup.list@2',
] as const

/** Job refusals that speak about the node itself, not about one job. */
const NODE_REFUSALS: ReadonlySet<string> = new Set([
  'journal_corrupt',
  'clock_untrusted',
  'unknown_signing_key',
  'signature_invalid',
])

export const WATCH_LIMITS = {
  /** After its own start the watch waits this long before it calls another part gone or stuck. */
  settleMs: 2 * MINUTE,
  /** A role or a node without a sign of life for this long is gone (a rollout takes less). */
  roleGoneMs: 150 * SECOND,
  /** This many crashes in ten minutes are a crash loop, not one accident. */
  crashLoop: 3,
  nodeSilentMs: 2 * MINUTE,
  /** A refusal older than this that the agent's newer session may have fixed is not held against it. */
  refusalForgottenMs: 30 * MINUTE,
  jobUnansweredMs: 2 * MINUTE,
  expiredJobMs: 10 * MINUTE,
  automaticFailures: 2,
  listStaleMs: 15 * MINUTE,
  listIncompleteMs: 30 * MINUTE,
  backupGraceMs: 2 * HOUR,
  /** A new storage gets a day and two hours for its first backup. */
  firstBackupMs: 26 * HOUR,
  /** Time to set up the backups of a new production database. */
  noStorageMs: 24 * HOUR,
  certificateMs: 12 * HOUR,
  clockSkewMs: 30 * SECOND,
  diskWarnPercent: 90,
  diskCriticalPercent: 95,
  /** An open disk alert ends below this, so a disk at the limit does not alert again and again. */
  diskClearPercent: 88,
  /** A restart of a database, or a short burst of connections, is over sooner. */
  databaseProblemMs: 2 * MINUTE,
  databaseSampleOldMs: 90 * SECOND,
  /** Samples come every 15 seconds; without any for this long nobody watches the database. */
  databaseUnsampledMs: 3 * MINUTE,
  /** What failed within this time of each other failed for one reason. */
  failedTogetherMs: MINUTE,
  /** ExponetDB looks again by itself after 30 seconds (a migration) or 5 minutes (the rest). */
  needsPersonMs: 4 * MINUTE,
  queuedMs: 5 * MINUTE,
  lostLeaseMs: 2 * MINUTE,
} as const

// ----- words -----

/** `2026-01-31 12:45 UTC`. */
export function utcTime(ms: number): string {
  if (Number.isNaN(new Date(ms).getTime())) return 'an unknown time'
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/** `3 minutes`, `5 hours`, `2 days`: whole units, never less than a minute. */
export function duration(ms: number): string {
  const unit = (n: number, name: string) => `${n} ${name}${n === 1 ? '' : 's'}`
  if (ms < 2 * HOUR) return unit(Math.max(1, Math.floor(ms / MINUTE)), 'minute')
  if (ms < 48 * HOUR) return unit(Math.floor(ms / HOUR), 'hour')
  return unit(Math.floor(ms / (24 * HOUR)), 'day')
}

const CAPABILITY_WORDS: Readonly<Record<string, string>> = {
  'backup.list@1': 'reading the list of backups',
  'backup.list@2': 'reading the list of backups',
  'wal.archive_status@1': 'checking the log archive',
}

function capabilityWords(capability: string): string {
  return CAPABILITY_WORDS[capability] ?? `the job ${capability}`
}

interface IncompleteWords {
  readonly cause: string
  readonly nextStep: string
}

const UPDATE_AGENT = 'Update the agent on the server to the newest release.'
const CAPPED: IncompleteWords = {
  cause: 'The list is longer than this release of the server agent can report, so it was cut off.',
  nextStep: UPDATE_AGENT,
}
const INCOMPLETE_UNNAMED: IncompleteWords = {
  cause: 'The last read of the storage did not bring the whole list.',
  nextStep:
    'Open Backups and look at the storage: it names what is missing. An older agent on the server may have to be updated.',
}

/** Why a list was read only in part (`CatalogReadReason`), in words. */
const INCOMPLETE_WORDS: Readonly<Record<string, IncompleteWords>> = {
  backups_over_limit: CAPPED,
  wal_gaps_over_limit: CAPPED,
  archives_over_limit: CAPPED,
  entries_not_understood: {
    cause: 'The storage lists entries that the server agent cannot read.',
    nextStep: `${UPDATE_AGENT} If that does not help, compare with the list on the server itself: pgbackrest info or restic snapshots.`,
  },
  too_many_archives: {
    cause: 'The storage holds the logs of more than 64 earlier database systems.',
    nextStep: 'Remove the log archives of database systems that no longer exist from the storage.',
  },
  list_changed_while_read: {
    cause: 'The storage changed each time while its list was read.',
    nextStep:
      'Look whether something writes to or cleans up the storage all the time, for example a backup that starts again and again.',
  },
  list_too_long: {
    cause: 'The list is longer than ExponetDB reads in one go.',
    nextStep: 'Keep backups for a shorter time, so that the storage holds fewer of them.',
  },
}

/** The newest backups may be among those that are missing (the agent lists the oldest first). */
const NEWEST_MAY_MISS: ReadonlySet<string> = new Set([
  'entries_not_understood',
  'list_changed_while_read',
  'list_too_long',
])

/** What stops when a background task fails, by the first part of its name. */
const TASK_WORDS: Readonly<Record<string, string>> = {
  audit: 'The audit log is not checked, continued or exported as planned.',
  backups: 'What ExponetDB shows about backups and restore drills gets out of date.',
  breakglass: 'Emergency access is not ended or followed up on time.',
  drift: 'Unplanned changes to a database schema go unnoticed.',
  health: 'The health shown for databases gets out of date.',
  ledger: 'Differences between a database and its recorded migrations go unnoticed.',
  nodes: 'Jobs on the servers are not evaluated.',
  notify: 'Alerts are not sent to the outside.',
  operations: 'Requests that wait for an approval too long are not ended.',
  registry: 'New credentials are not checked.',
  secrets: 'Stored secrets are not moved to the current key.',
  statements: 'Query statistics get out of date.',
}

function taskWords(task: string): string {
  return TASK_WORDS[task.split('.')[0] ?? ''] ?? 'Its regular work is not done.'
}

/** Why a channel fails, by the code of its last attempt. */
const CHANNEL_CAUSES: Readonly<Record<string, string>> = {
  mail_login: 'the mail server refused the user name or the password',
  mail_login_later: 'the mail server puts off the login',
  mail_tls: 'the mail server offers no valid encryption',
  mail_refused: 'the mail server refused the message or every recipient',
  mail_later: 'the mail server asks to try again later',
  timeout: 'the other side did not answer in time',
  unreachable: 'the other side could not be reached',
  address_refused: 'its address is not a public one',
}

function channelFailing(channel: ChannelFacts): WatchCondition {
  const beat = channel.kind === 'heartbeat'
  const why = CHANNEL_CAUSES[channel.errorCode] ?? 'the other side refused it'
  return {
    code: 'channel_failing',
    key: `channel_failing:${channel.channelId}`,
    severity: 'critical',
    subject: { kind: 'installation' },
    title: beat
      ? `The watcher outside (channel ${channel.name}) is not reached.`
      : `Nothing goes out through the channel ${channel.name}.`,
    cause: `${beat ? 'No call' : 'No message'} got through since ${utcTime(channel.sinceMs)}: ${why}.`,
    consequence: beat
      ? 'It cannot tell whether ExponetDB still works, or it already reports that it is gone.'
      : 'Whoever relies on this channel does not hear of alerts.',
    nextStep:
      'Open Settings, Notifications and check the channel. Give it new settings, or disable it if it is no longer used.',
  }
}

// ----- the rules -----

/** Something that may be affected: since when, if it can be told, or undefined when it is not. */
interface Affected {
  readonly id: string
  readonly since: number | 'unjudged' | undefined
}

export function evaluateWatch(facts: WatchFacts): WatchEvaluation {
  const out: WatchCondition[] = []
  const undecided = new Set<string>()
  const now = facts.nowMs
  const settled = now - facts.watchingSinceMs >= WATCH_LIMITS.settleMs
  /** Keeps every open alert of a code about a subject as it is. */
  const hold = (code: WatchAlertCode, subjectId?: string) => {
    const key = subjectId === undefined ? code : `${code}:${subjectId}`
    for (const open of facts.openKeys) {
      if (open === key || open.startsWith(`${key}:`)) undecided.add(open)
    }
  }

  /**
   * One alert for each that is affected for long enough, so a later one is never covered by an
   * open alert. What failed together is told in the same round, and so in one message, also when
   * it was seen of one of them a little later.
   */
  const each = <T extends Affected>(
    code: WatchAlertCode,
    group: string,
    seen: readonly T[],
    lastsMs: number,
    tell: (key: string, one: T, sinceMs: number) => void,
  ) => {
    const lasting = seen.flatMap(({ since }) =>
      typeof since === 'number' && now - since > lastsMs ? [since] : [],
    )
    for (const one of seen) {
      const { id, since } = one
      if (since === undefined) continue
      if (since !== 'unjudged' && lasting.some((l) => since - l <= WATCH_LIMITS.failedTogetherMs)) {
        tell(`${code}:${group}:${id}`, one, since)
      } else hold(code, `${group}:${id}`) // Not judged, or not for long enough to tell.
    }
  }

  // ----- ExponetDB's own processes -----

  const gone = (role: RoleFacts) =>
    role.lastSeenMs === null || now - role.lastSeenMs > WATCH_LIMITS.roleGoneMs
  if (!settled) hold('web_down')
  else if (gone(facts.web)) {
    out.push({
      code: 'web_down',
      key: 'web_down',
      severity: 'critical',
      subject: { kind: 'installation' },
      title: 'The ExponetDB web process does not run.',
      cause:
        facts.web.lastSeenMs === null
          ? 'No web process has ever reported to the Control Store.'
          : `Its last sign of life was at ${utcTime(facts.web.lastSeenMs)}.`,
      consequence:
        'The Web App, the REST API and MCP do not answer. The databases themselves keep running.',
      nextStep:
        'Look at the container of the role "serve" where ExponetDB is deployed, read its last log lines and start it again.',
    })
  }

  const crashLoops = (role: RoleFacts) => role.crashes >= WATCH_LIMITS.crashLoop
  if (settled && !gone(facts.web) && crashLoops(facts.web)) {
    out.push({
      code: 'web_down',
      key: 'web_down',
      severity: 'critical',
      subject: { kind: 'installation' },
      title: 'The ExponetDB web process crashes again and again.',
      cause: `It was started and died ${facts.web.crashes} times in the last ten minutes.`,
      consequence:
        'The Web App, the REST API and MCP answer only now and then. The databases themselves keep running.',
      nextStep:
        'Read the last log lines of the container of the role "serve"; they name what stops it.',
    })
  }

  let gatewayDown = false
  if (facts.nodes.length > 0) {
    if (!settled) hold('gateway_down')
    else if (gone(facts.gateway)) {
      gatewayDown = true
      out.push({
        code: 'gateway_down',
        key: 'gateway_down',
        severity: 'critical',
        subject: { kind: 'installation' },
        title: 'The gateway the servers connect to does not run.',
        cause:
          facts.gateway.lastSeenMs === null
            ? 'No gateway process has ever reported to the Control Store.'
            : `Its last sign of life was at ${utcTime(facts.gateway.lastSeenMs)}.`,
        consequence:
          'No server can be reached: no backup check, no restore and no change on a server works.',
        nextStep:
          'Look at the container of the role "gateway" where ExponetDB is deployed, read its last log lines and start it again.',
      })
    } else if (crashLoops(facts.gateway)) {
      gatewayDown = true
      out.push({
        code: 'gateway_down',
        key: 'gateway_down',
        severity: 'critical',
        subject: { kind: 'installation' },
        title: 'The gateway the servers connect to crashes again and again.',
        cause: `It was started and died ${facts.gateway.crashes} times in the last ten minutes.`,
        consequence:
          'The servers lose their connection each time: backup checks, restores and changes on them fail.',
        nextStep:
          'Read the last log lines of the container of the role "gateway"; they name what stops it.',
      })
    }
  }
  /** The nodes had time to reconnect: a gateway runs and the watch does, both for a while. */
  const gatewaySettled =
    settled &&
    !gatewayDown &&
    facts.gateway.liveSinceMs !== null &&
    now - facts.gateway.liveSinceMs >= WATCH_LIMITS.nodeSilentMs

  if (Math.abs(facts.processClockSkewMs) > WATCH_LIMITS.clockSkewMs) {
    out.push(
      clockSkewed({ kind: 'installation' }, 'ExponetDB', facts.processClockSkewMs, 'clock_skewed'),
    )
  }

  // ----- nodes -----

  /** Nodes whose jobs do not get through: what they would report is explained by that. */
  const mute = new Set<string>()
  /** Nodes with an automatic job that keeps failing, by capability. */
  const failing = new Map<string, CapabilityRunFacts>()
  for (const node of facts.nodes) {
    const subject = { kind: 'node', id: node.nodeId } as const
    const seen = node.lastHeartbeatMs ?? node.boundMs
    const silent = now - seen > WATCH_LIMITS.nodeSilentMs
    if (silent) {
      mute.add(node.nodeId)
      if (gatewaySettled) {
        out.push({
          code: 'node_unreachable',
          key: `node_unreachable:${node.nodeId}`,
          severity: 'critical',
          subject,
          title: `The server ${node.name} does not answer.`,
          cause:
            node.lastHeartbeatMs === null
              ? 'Its agent has never sent a sign of life since it was enrolled.'
              : `Its agent sent the last sign of life at ${utcTime(node.lastHeartbeatMs)}.`,
          consequence:
            'ExponetDB does not see backups, disks or the state of this server and can neither back up nor restore there. The database itself may still run.',
          nextStep:
            'Check that the server runs and has network. Then look at the service exponetdb-node on it and start it again if it stopped.',
        })
      } else hold('node_unreachable', node.nodeId)
      for (const code of [
        'node_refuses_jobs',
        'node_jobs_unanswered',
        'capability_failing',
        'clock_skewed',
        'disk_filling',
      ] as const) {
        hold(code, node.nodeId)
      }
    } else {
      const refusal = nodeRefusal(node, now)
      if (refusal === 'undecided') hold('node_refuses_jobs', node.nodeId)
      else if (refusal !== undefined) {
        mute.add(node.nodeId)
        out.push(refusal)
        hold('capability_failing', node.nodeId)
        hold('node_jobs_unanswered', node.nodeId)
      } else {
        const unanswered = settled ? jobsUnanswered(node, now) : undefined
        if (!settled) hold('node_jobs_unanswered', node.nodeId)
        if (unanswered !== undefined) {
          mute.add(node.nodeId)
          out.push(unanswered)
          hold('capability_failing', node.nodeId)
        } else {
          for (const run of node.automatic) {
            if (run.failuresInARow < WATCH_LIMITS.automaticFailures) continue
            // Without the version: an update of the agent does not make another failure of it.
            const key = `${node.nodeId}:${run.capability.split('@')[0]}:${run.about}`
            const worst = failing.get(key)
            if (worst === undefined || worst.failuresInARow < run.failuresInARow) {
              failing.set(key, run)
            }
          }
        }
      }
      if (node.clockSkewMs !== null && Math.abs(node.clockSkewMs) > WATCH_LIMITS.clockSkewMs) {
        out.push(
          clockSkewed(
            subject,
            `the server ${node.name}`,
            node.clockSkewMs,
            `clock_skewed:${node.nodeId}`,
          ),
        )
      }
      out.push(...disksFilling(node, facts.openKeys))
    }
    // A certificate that ends is the cause of a silence to come, so it is told in any case.
    const left = node.certificateExpiresMs - now
    if (left < WATCH_LIMITS.certificateMs) {
      out.push({
        code: 'node_certificate_expiring',
        key: `node_certificate_expiring:${node.nodeId}`,
        severity: 'critical',
        subject,
        title:
          left <= 0
            ? `The certificate of the server ${node.name} has expired.`
            : `The certificate of the server ${node.name} expires soon.`,
        cause: `The agent did not renew it; it ends at ${utcTime(node.certificateExpiresMs)}.`,
        consequence:
          left <= 0
            ? 'The agent can no longer connect, so ExponetDB cannot see or manage this server.'
            : 'After that the agent can no longer connect and must be enrolled again.',
        nextStep:
          left <= 0
            ? 'Enroll the server again: Infrastructure, Servers, then the server.'
            : 'Restart the service exponetdb-node on the server; it renews the certificate when it connects.',
      })
    }
  }

  // ----- backups -----

  const unreadableNodes = new Set<string>()
  for (const repo of facts.repositories) {
    const subject = { kind: 'repository', id: repo.repositoryId } as const
    const codes = [
      'backup_storage_unreadable',
      'backup_storage_mismatch',
      'backup_list_stale',
      'backup_list_incomplete',
      'backup_too_old',
    ] as const
    if (gatewayDown || (repo.nodeId !== null && mute.has(repo.nodeId))) {
      for (const code of codes) hold(code, repo.repositoryId)
      continue
    }
    const read = repo.lastReadMs
    if (read === null || now - read > WATCH_LIMITS.listStaleMs) {
      for (const code of codes) hold(code, repo.repositoryId)
      // While the watch, the gateway or the server was away nothing could be read.
      const server = facts.nodes.find((n) => n.nodeId === repo.nodeId)
      const since = Math.max(
        read ?? repo.registeredMs,
        facts.watchingSinceMs,
        facts.gateway.liveSinceMs ?? 0,
        server?.lastHelloMs ?? 0,
      )
      const explained = [...failing.keys()].some((k) => k.startsWith(`${repo.nodeId}:`))
      if (!explained && now - since > WATCH_LIMITS.listStaleMs) {
        out.push({
          code: 'backup_list_stale',
          key: `backup_list_stale:${repo.repositoryId}`,
          severity: 'warning',
          subject,
          title: `The backups of ${repo.name} have not been checked for ${duration(now - (read ?? repo.registeredMs))}.`,
          cause:
            repo.nodeId === null
              ? 'No connected server agent serves this database cluster.'
              : read === null
                ? 'ExponetDB has not read this backup storage yet, or not in the last week.'
                : `ExponetDB last read this backup storage at ${utcTime(read)}; it does so every few minutes.`,
          consequence:
            'A missing or failed backup would not be noticed, and a restore could start from an old list.',
          nextStep:
            repo.nodeId === null
              ? 'Enroll an agent on the server of this cluster, or retire the backup storage: Backups in the Web App.'
              : 'Open Changes, Operations and look at the last refresh of the backup catalog; it says why it did not finish.',
        })
      }
      continue
    }
    if (repo.lastOutcome === 'failed') {
      if (repo.nodeId !== null) unreadableNodes.add(repo.nodeId)
      const mismatch = repo.lastError === 'RESTORE_TARGET_MISMATCH'
      for (const code of ['backup_list_incomplete', 'backup_too_old'] as const) {
        hold(code, repo.repositoryId)
      }
      out.push(
        mismatch
          ? {
              code: 'backup_storage_mismatch',
              key: `backup_storage_mismatch:${repo.repositoryId}`,
              severity: 'critical',
              subject,
              title: `The backup storage of ${repo.name} belongs to another database cluster.`,
              cause: `At the last check at ${utcTime(read)} the storage named another PostgreSQL system than the registered one.`,
              consequence:
                'ExponetDB counts none of these backups; the registered cluster may have no backup at all.',
              nextStep:
                'Compare the backup configuration on the server with the registered cluster before the next backup runs.',
            }
          : {
              code: 'backup_storage_unreadable',
              key: `backup_storage_unreadable:${repo.repositoryId}`,
              severity: 'critical',
              subject,
              title: `The backup storage of ${repo.name} cannot be read.`,
              cause: `The last check at ${utcTime(read)} failed${
                repo.lastCompleteReadMs === null
                  ? '; it has not been read completely in the last two days.'
                  : `; it was last read completely at ${utcTime(repo.lastCompleteReadMs)}.`
              }`,
              consequence:
                'New backups may fail and a restore is not possible until the storage can be read again.',
              nextStep:
                'Check on the server that the storage is reachable and that its access key and encryption key are the right ones: pgbackrest info or restic snapshots, whichever holds these backups, shows the reason.',
            },
      )
      continue
    }
    const complete = repo.lastCompleteReadMs ?? repo.registeredMs
    const incomplete = INCOMPLETE_WORDS[repo.incompleteReason ?? ''] ?? INCOMPLETE_UNNAMED
    if (repo.lastOutcome === 'partial' && now - complete > WATCH_LIMITS.listIncompleteMs) {
      out.push({
        code: 'backup_list_incomplete',
        key: `backup_list_incomplete:${repo.repositoryId}`,
        severity: 'warning',
        subject,
        title: `ExponetDB sees only a part of the backups of ${repo.name}.`,
        cause: incomplete.cause,
        consequence:
          'Backups that are missing from the list are not offered for a restore, and a deleted backup is not noticed.',
        nextStep: incomplete.nextStep,
      })
    }
    if (
      repo.newestBackupMs === null &&
      repo.lastOutcome === 'ok' &&
      now - repo.registeredMs > WATCH_LIMITS.firstBackupMs
    ) {
      out.push({
        code: 'backup_too_old',
        key: `backup_too_old:${repo.repositoryId}`,
        severity: 'critical',
        subject,
        title: `There is no usable backup of ${repo.name}.`,
        cause: `The storage was read completely at ${utcTime(read)} and holds no finished backup.`,
        consequence: 'After a loss, the data cannot be brought back from this storage.',
        nextStep:
          'Look at the backup timer and its log on the server, fix what it reports and start one backup by hand.',
      })
    }
    const newestMayMiss =
      repo.lastOutcome === 'partial' && NEWEST_MAY_MISS.has(repo.incompleteReason ?? '')
    // For a while the next read may bring them; a list that stays incomplete hides nothing for good.
    if (newestMayMiss && now - complete <= WATCH_LIMITS.listIncompleteMs) {
      hold('backup_too_old', repo.repositoryId)
    } else if (
      repo.newestBackupMs !== null &&
      repo.nextBackupDueMs !== null &&
      now > repo.nextBackupDueMs + WATCH_LIMITS.backupGraceMs
    ) {
      out.push({
        code: 'backup_too_old',
        key: `backup_too_old:${repo.repositoryId}`,
        severity: 'critical',
        subject,
        title: `The backup of ${repo.name} is overdue.`,
        cause: `The newest usable backup finished at ${utcTime(repo.newestBackupMs)}; the next one was expected by ${utcTime(repo.nextBackupDueMs)}.${
          newestMayMiss
            ? ' The list is incomplete, so a newer one may exist without being seen.'
            : ''
        }`,
        consequence: `After a loss, a restore starts from a backup that is ${duration(now - repo.newestBackupMs)} old and may take much longer.`,
        nextStep:
          'Look at the backup timer and its log on the server, fix what it reports and start one backup by hand.',
      })
    }
  }

  // A failing list job of a node whose storage is unreadable is the same story, told once.
  for (const node of facts.nodes) {
    for (const [key, run] of failing) {
      if (!key.startsWith(`${node.nodeId}:`)) continue
      if (run.capability.startsWith('backup.list@') && unreadableNodes.has(node.nodeId)) {
        hold('capability_failing', key)
        continue
      }
      out.push({
        code: 'capability_failing',
        key: `capability_failing:${key}`,
        severity: 'warning',
        subject: { kind: 'node', id: node.nodeId },
        title: `On the server ${node.name}, ${capabilityWords(run.capability)} of ${run.about} keeps failing.`,
        cause: `The last ${run.failuresInARow} attempts failed, the newest at ${utcTime(run.lastFinishedMs)}. ${
          run.lastSuccessMs === null
            ? 'None of the recent attempts succeeded.'
            : `It last succeeded at ${utcTime(run.lastSuccessMs)}.`
        }`,
        consequence: 'What ExponetDB shows about the backups of this server gets out of date.',
        nextStep:
          'Open Changes, Operations and look at the newest failed operation of this server; it names the reason.',
      })
    }
  }

  for (const archive of facts.archives) {
    const subject = { kind: 'cluster', id: archive.clusterId } as const
    const key = `wal_archive_failing:${archive.clusterId}`
    if (
      gatewayDown ||
      mute.has(archive.nodeId) ||
      now - archive.observedMs > WATCH_LIMITS.listStaleMs
    ) {
      hold('wal_archive_failing', archive.clusterId)
    } else if (archive.off) {
      out.push({
        code: 'wal_archive_failing',
        key,
        severity: 'warning',
        subject,
        title: `The change log of ${archive.name} is not archived.`,
        cause: 'Archiving (archive_mode) is turned off in PostgreSQL.',
        consequence:
          'After a loss only the state of the last backup can be brought back, and backups taken while it runs may not be usable.',
        nextStep:
          'Turn on archive_mode, set the archive command of the backup tool and restart PostgreSQL.',
      })
    } else if (archive.failing) {
      out.push({
        code: 'wal_archive_failing',
        key,
        // One failure may be over a minute later; the next answer tells.
        severity: archive.failedBefore ? 'critical' : 'warning',
        subject,
        title: `The change log of ${archive.name} cannot be archived.`,
        cause: `The last attempt failed, seen at ${utcTime(archive.observedMs)}; ${
          archive.lastArchivedMs === null
            ? 'none has succeeded yet.'
            : `the last one that succeeded was at ${utcTime(archive.lastArchivedMs)}.`
        }`,
        consequence:
          'After a loss, changes made since then are gone. The log also piles up on the server until its disk is full and the database stops.',
        nextStep:
          'Look at the log of PostgreSQL on the server for the reason, mostly the backup storage or its access key. Backup runbook RB-06 has every step.',
      })
    }
  }

  for (const cluster of facts.unprotected) {
    if (now - cluster.sinceMs <= WATCH_LIMITS.noStorageMs) continue
    out.push({
      code: 'backup_storage_missing',
      key: `backup_storage_missing:${cluster.clusterId}`,
      severity: 'warning',
      subject: { kind: 'cluster', id: cluster.clusterId },
      title: `ExponetDB knows of no backups of ${cluster.name}, which holds a production database.`,
      cause: `No backup repository of this cluster has been registered since ${utcTime(cluster.sinceMs)}.`,
      consequence:
        'If the server is lost, the data may be gone. Backups made without ExponetDB are not checked by it.',
      nextStep: `Set up a backup repository on the server if there is none. ${
        cluster.agent
          ? ''
          : 'Adopt the cluster with the node agent under Infrastructure, Clusters. '
      }Then open the Backups page of a database on this cluster and choose "Adopt a repository".`,
    })
  }

  for (const drill of facts.drills) {
    out.push({
      code: 'restore_drill_due',
      key: `restore_drill_due:${drill.clusterId}`,
      severity: drill.problem === 'failed' ? 'critical' : 'warning',
      subject: { kind: 'cluster', id: drill.clusterId },
      title:
        drill.problem === 'failed'
          ? `The last test restore of ${drill.name} failed.`
          : drill.problem === 'overdue'
            ? `The test restore of ${drill.name} is overdue.`
            : `The backups of ${drill.name} have never been restored as a test.`,
      cause:
        drill.problem === 'failed'
          ? 'The newest restore drill did not pass and none has passed since.'
          : drill.problem === 'overdue'
            ? 'The last passed restore drill is older than the backup policy allows.'
            : 'The backup policy asks for restore drills, and none has passed yet.',
      consequence: 'It is not proven that these backups can be restored when they are needed.',
      nextStep: 'Open Backups, choose the cluster and start a restore drill.',
    })
  }

  // ----- databases -----

  const unsampledFor = (d: DatabaseFacts) => now - Math.max(d.lastSampleMs, facts.watchingSinceMs)
  /** One fresh sample proves that the sampler works. */
  const sampling = facts.databases.some(
    (d) => now - d.lastSampleMs <= WATCH_LIMITS.databaseSampleOldMs,
  )
  /** The sampler itself stopped: one cause, however many databases there are. */
  const unsampled =
    facts.databases.length > 0 &&
    facts.databases.every((d) => unsampledFor(d) > WATCH_LIMITS.databaseUnsampledMs)
  if (unsampled) {
    out.push({
      code: 'database_unwatched',
      key: 'database_unwatched:all',
      severity: 'critical',
      subject: { kind: 'installation' },
      title: 'ExponetDB no longer looks at the databases.',
      cause: `There has been no result since ${utcTime(
        Math.max(...facts.databases.map((d) => d.lastSampleMs)),
      )}.`,
      consequence: 'If a database fails now, nobody is told.',
      nextStep:
        'Read the log of the role "worker" where ExponetDB is deployed; it names what stops the task health.sample, or for each database why health.sample_failed. Then restart its container.',
    })
  } else if (facts.databases.length > 0 && !sampling) {
    hold('database_unwatched', 'all')
  }
  const clusters = new Map<string, DatabaseFacts[]>()
  for (const database of facts.databases) {
    clusters.set(database.clusterId, [...(clusters.get(database.clusterId) ?? []), database])
  }
  for (const [clusterId, databases] of clusters) {
    for (const kind of DATABASE_ALERTS) {
      const code = DATABASE_CODES[kind]
      const seen = databases.map((d) => ({
        id: d.targetId,
        since: settled ? sinceOf(d, kind, now, sampling ? unsampledFor(d) : null) : 'unjudged',
        d,
      })) satisfies Affected[]
      each(
        code,
        `${clusterId}:${kind}`,
        kind === 'connections' ? ofTheServer(seen, clusterId) : seen,
        WATCH_LIMITS.databaseProblemMs,
        (key, { d }, sinceMs) =>
          out.push({
            code,
            key,
            subject: { kind: 'cluster', id: clusterId },
            ...databaseWords(kind, d, utcTime(sinceMs)),
          }),
      )
    }
  }

  // ----- ExponetDB's own work -----

  each(
    'operation_needs_person',
    'change',
    facts.operations.needPerson.map((o) => ({ id: o.operationId, since: o.sinceMs })),
    WATCH_LIMITS.needsPersonMs,
    (key, _, sinceMs) =>
      out.push({
        code: 'operation_needs_person',
        key,
        severity: 'warning',
        subject: { kind: 'installation' },
        title: 'A change ended without a clear result and waits for somebody.',
        cause: `ExponetDB could not find out by itself whether it worked, since ${utcTime(sinceMs)}.`,
        consequence:
          'Further changes to the same database or server wait until it is clear what became of it.',
        nextStep:
          'Open Changes, Operations and choose the one that needs attention. It says what is unclear and offers what can be done.',
      }),
  )

  if (!settled) hold('operations_stuck')
  else {
    const queued = facts.operations.oldestQueuedMs
    const lost = facts.operations.oldestLostLeaseMs
    const waits =
      queued !== null && !facts.operations.executing && now - queued > WATCH_LIMITS.queuedMs
    const lostLease = lost !== null && now - lost > WATCH_LIMITS.lostLeaseMs
    if (waits || lostLease) {
      out.push({
        code: 'operations_stuck',
        key: 'operations_stuck',
        severity: 'critical',
        subject: { kind: 'installation' },
        title: 'ExponetDB does not work on its requests.',
        cause: waits
          ? `A request has been waiting since ${utcTime(queued)} although nothing else is running.`
          : `The process that worked on a request stopped renewing its claim at ${utcTime(lost ?? now)}.`,
        consequence:
          'Migrations, backups and restores that were asked for do not start or do not finish.',
        nextStep:
          'Open Changes, Operations and look at the oldest unfinished one. If it does not move, restart the container of the role "worker".',
      })
    }
  }

  if (facts.audit.broken) {
    out.push({
      code: 'maintenance_failing',
      key: AUDIT_BROKEN_KEY,
      severity: 'critical',
      subject: { kind: 'installation' },
      title: 'The audit log of ExponetDB was changed or damaged.',
      cause: 'The check of its chain found entries that do not fit together.',
      consequence: 'The record of who did what cannot be trusted from that entry on.',
      nextStep:
        'Treat it as a security incident: change nothing, keep the exported checkpoints and follow incident runbook RB-12.',
    })
  } else if (!facts.audit.provenSince && facts.openKeys.has(AUDIT_BROKEN_KEY)) {
    // The hourly check starts at the newest checkpoint and does not see older damage again.
    undecided.add(AUDIT_BROKEN_KEY)
  }
  for (const task of facts.tasks) {
    // That nobody watches the databases is the alert.
    if (unsampled && task.task === 'health.sample') {
      hold('maintenance_failing', task.task)
      continue
    }
    // The check that found the damage works: the damage is the alert, until it is proven gone.
    const damaged =
      facts.audit.broken || (!facts.audit.provenSince && facts.openKeys.has(AUDIT_BROKEN_KEY))
    if (damaged && task.task.startsWith('audit.verify')) {
      hold('maintenance_failing', task.task)
      continue
    }
    const failed = task.failuresInARow >= task.failuresTolerated
    if (!failed && task.hangingForMs === null) continue
    out.push({
      code: 'maintenance_failing',
      key: `maintenance_failing:${task.task}`,
      severity: 'warning',
      subject: { kind: 'installation' },
      title: failed
        ? `The background task ${task.task} keeps failing.`
        : `The background task ${task.task} hangs.`,
      cause: failed
        ? `It failed ${task.failuresInARow} ${task.failuresInARow === 1 ? 'time' : 'times'} in a row.`
        : `It has been running ${duration(task.hangingForMs ?? 0)} longer than it should.`,
      consequence: taskWords(task.task),
      nextStep:
        'Open Settings, Installation to see the state of the parts, and read the log of the role "worker"; it names the task and the reason.',
    })
  }

  out.push(...facts.failingChannels.map(channelFailing))

  return { conditions: out, undecided }
}

/** The alerts about databases: what a sample shows, or that there is none. */
type DatabaseAlert = DatabaseProblem | 'unsampled'

const DATABASE_CODES: Readonly<Record<DatabaseAlert, WatchAlertCode>> = {
  away: 'database_unreachable',
  login: 'database_unreachable',
  certificate: 'database_unreachable',
  path: 'database_unreachable',
  partial: 'database_unreachable',
  replaced: 'database_replaced',
  connections: 'database_at_limit',
  transactions: 'database_at_limit',
  unverified: 'database_unwatched',
  unwatched: 'database_unwatched',
  unread: 'database_unwatched',
  unsampled: 'database_unwatched',
}
const DATABASE_ALERTS = Object.keys(DATABASE_CODES) as DatabaseAlert[]

/**
 * Since when a database has a problem; undefined when it has not. `unsampledMs`: for how long the
 * watch ran without a sample of it, null when there is no fresh one of any database.
 */
function sinceOf(
  d: DatabaseFacts,
  kind: DatabaseAlert,
  now: number,
  unsampledMs: number | null,
): Affected['since'] {
  const old = now - d.lastSampleMs > WATCH_LIMITS.databaseSampleOldMs
  if (kind === 'unsampled') {
    if (!old) return undefined
    return unsampledMs !== null && unsampledMs > WATCH_LIMITS.databaseUnsampledMs
      ? d.lastSampleMs
      : 'unjudged'
  }
  if (old) return 'unjudged'
  return d.sinceMs[kind] ?? (d.unjudged.includes(kind) ? 'unjudged' : undefined)
}

/** The connections are those of the whole server: its databases tell of one and the same thing. */
function ofTheServer<T extends Affected>(seen: readonly T[], clusterId: string): T[] {
  const since = seen.flatMap((s) => (typeof s.since === 'number' ? [s.since] : []))
  const [first] = seen
  if (first === undefined) return []
  if (since.length > 0) return [{ ...first, id: clusterId, since: Math.min(...since) }]
  return [seen.find((s) => s.since === undefined) ?? first].map((s) => ({ ...s, id: clusterId }))
}

function databaseWords(
  kind: DatabaseAlert,
  d: DatabaseFacts,
  since: string,
): Pick<WatchCondition, 'severity' | 'title' | 'cause' | 'consequence' | 'nextStep'> {
  const { path, clusterName } = d
  switch (kind) {
    case 'away':
      return {
        severity: 'critical',
        title: `The database ${path} cannot be reached.`,
        cause: `Every attempt since ${since} failed: no connection comes about, or no usable answer.`,
        consequence:
          'Applications that use it most likely fail too. ExponetDB can neither watch nor change it.',
        nextStep:
          'Check that the server and PostgreSQL on it run and accept connections, that the network to them works and that the database still exists under its name. The log of PostgreSQL tells more.',
      }
    case 'login':
      return {
        severity: 'critical',
        title: `ExponetDB cannot log in to the database ${path}.`,
        cause: `Every attempt since ${since} ended at the login. Mostly the password of a role of ExponetDB was changed, the role is gone or has become a superuser, or pg_hba.conf does not let it in.`,
        consequence: 'ExponetDB can neither watch nor change it. Applications may still reach it.',
        nextStep:
          'Look at the roles of ExponetDB in PostgreSQL and into its log for the reason. If it is the password, open Infrastructure, Clusters, choose the cluster and set the passwords of the roles of ExponetDB again.',
      }
    case 'certificate':
      return {
        severity: 'critical',
        title: `There is no trusted encrypted connection to the database ${path}.`,
        cause: `Every attempt since ${since} ended at the encryption (TLS): PostgreSQL has it turned off, or its certificate has expired, is for another address or comes from an unknown issuer.`,
        consequence:
          'ExponetDB can neither watch nor change it. Applications that check the certificate most likely fail too.',
        nextStep:
          'Check on the server that ssl is on in PostgreSQL, and whether its certificate is still valid and is for the registered address.',
      }
    case 'path':
      return {
        severity: 'critical',
        title: `One of the ways to the database ${path} does not work.`,
        cause: `Since ${since} at least one of the registered addresses cannot be reached, while another one can.`,
        consequence: 'Applications that use this address fail, although PostgreSQL itself runs.',
        nextStep:
          'Open the database in the Web App: Health names the address. Then look at what stands behind it, mostly a connection pooler.',
      }
    case 'partial':
      return {
        severity: 'critical',
        title: `The database ${path} answers only in part.`,
        cause: `Since ${since} simple queries work and queries with parameters (the extended protocol) fail, through at least one address.`,
        consequence: 'Most applications use queries with parameters and fail there.',
        nextStep:
          'Open the database in the Web App: Health names the address. If a connection pooler stands behind it, restart the pooler.',
      }
    case 'replaced':
      return {
        severity: 'critical',
        title: `Behind the address of ${path} is not the registered database.`,
        cause: `Since ${since} what answers there does not have the identity of the registered database.`,
        consequence:
          'ExponetDB changes nothing there any more. Applications may be writing to the wrong database.',
        nextStep:
          'Find out whether the database was restored, moved or created anew, before anybody changes it. Health in the Web App says what differs. Writes stay stopped until somebody resumes them under Configuration.',
      }
    case 'unverified':
      return {
        severity: 'warning',
        title: `ExponetDB cannot tell whether the database ${path} is still the registered one.`,
        cause: `Since ${since} the mark that ExponetDB left there cannot be read. Mostly a permission of its observer role is missing.`,
        consequence: 'ExponetDB stops its changes there, because it could be another database.',
        nextStep:
          'Check that the observer role may use the schema exponetdb in the database and read its tables. If writes are stopped then, resume them under Configuration.',
      }
    case 'connections':
      return {
        severity: 'critical',
        title: `PostgreSQL on ${clusterName} has almost no free connections left.`,
        cause: `Since ${since} at least 90 % of the connections it allows are taken.`,
        consequence:
          'When none is left, applications are turned away with an error, for every database there.',
        nextStep:
          'Open a database of this cluster in the Web App and look at its sessions: which application holds the most, and which of them do nothing.',
      }
    case 'transactions':
      return {
        severity: 'critical',
        title: `The database ${path} is running out of transaction numbers.`,
        cause: 'Old rows have not been cleaned up (frozen) for more than 1.2 billion transactions.',
        consequence: 'At about 2 billion PostgreSQL accepts no more changes, to protect the data.',
        nextStep:
          'End transactions that have been open for days and unused replication slots, then run VACUUM (FREEZE) on the oldest tables.',
      }
    case 'unwatched':
      return {
        severity: 'warning',
        title: `ExponetDB cannot watch the database ${path}.`,
        cause: `Since ${since} it has no usable address or no login for it.`,
        consequence: 'If this database fails, nobody is told.',
        nextStep:
          'Open Infrastructure, Clusters and choose the cluster: it needs an address and the password of the observer role.',
      }
    case 'unread':
      return {
        severity: 'warning',
        title: `ExponetDB sees the database ${path} only in part.`,
        cause: `Since ${since} it answers, but the connections in use, the limits or the identity cannot be read.`,
        consequence:
          'Nobody is told when the connections or the transaction numbers run out there.',
        nextStep:
          'Open the database in the Web App: Health names what fails. Mostly the observer role lacks a permission, or only the address of a pooler is registered.',
      }
    case 'unsampled':
      return {
        severity: 'warning',
        title: `ExponetDB fails to look at the database ${path}.`,
        cause: `There has been no result since ${since}, although it looks at other databases.`,
        consequence: 'If this database fails, nobody is told.',
        nextStep:
          'Read the log of the role "worker" where ExponetDB is deployed: health.sample_failed names the database and the reason.',
      }
  }
}

function nodeRefusal(node: NodeFacts, now: number): WatchCondition | 'undecided' | undefined {
  const s = node.newestStatement
  if (s?.outcome !== 'rejected' || s.rejectionReason === null) return undefined
  if (!NODE_REFUSALS.has(s.rejectionReason)) return undefined
  if (node.lastHelloMs !== null && node.lastHelloMs > s.completedMs) {
    // The agent opened a new session after the refusal, perhaps repaired: the next job tells.
    return now - s.completedMs > WATCH_LIMITS.refusalForgottenMs ? undefined : 'undecided'
  }
  const at = utcTime(s.completedMs)
  const journal = s.rejectionReason === 'journal_corrupt'
  const clock = s.rejectionReason === 'clock_untrusted'
  return {
    code: 'node_refuses_jobs',
    key: `node_refuses_jobs:${node.nodeId}`,
    severity: 'critical',
    subject: { kind: 'node', id: node.nodeId },
    title: `The server ${node.name} is connected but refuses every job.`,
    cause: journal
      ? node.journalReportedFull
        ? `Its agent refused the last job at ${at} because its job journal is full.`
        : `Its agent refused the last job at ${at} because its job journal is full or damaged.`
      : clock
        ? `Its agent refused the last job at ${at} because the clock of the server cannot be trusted.`
        : `Its agent refused the last job at ${at} because it does not trust the signature of ExponetDB.`,
    consequence:
      'Nothing ExponetDB starts on this server runs: no backup check, no restore and no change.',
    nextStep: journal
      ? 'Update the agent on the server to the newest release and restart its services exponetdb-node-helper and exponetdb-node. Never delete the journal. The node runbook, section 8, has every step.'
      : clock
        ? 'Turn on time synchronization on the server (timedatectl shows its state), then restart the service exponetdb-node.'
        : 'Compare the job keys the server trusts with the active one: the node runbook, section 5, has every step.',
  }
}

function jobsUnanswered(node: NodeFacts, now: number): WatchCondition | undefined {
  const waiting =
    node.waitingJobSinceMs !== null &&
    !node.jobRunning &&
    // An agent that just came back gets the time to fetch what waited for it.
    now - Math.max(node.waitingJobSinceMs, node.lastHelloMs ?? 0) > WATCH_LIMITS.jobUnansweredMs
  const expired =
    node.expiredUnfetchedMs !== null &&
    !node.jobRunning &&
    now - node.expiredUnfetchedMs < WATCH_LIMITS.expiredJobMs
  if (!waiting && !expired) return undefined
  return {
    code: 'node_jobs_unanswered',
    key: `node_jobs_unanswered:${node.nodeId}`,
    severity: 'critical',
    subject: { kind: 'node', id: node.nodeId },
    title: `The server ${node.name} is connected but does not fetch its jobs.`,
    cause: waiting
      ? `A job has been waiting for its agent since ${utcTime(node.waitingJobSinceMs ?? now)}.`
      : `A job ran out at ${utcTime(node.expiredUnfetchedMs ?? now)} without its agent fetching it.`,
    consequence:
      'Nothing ExponetDB starts on this server runs: no backup check, no restore and no change.',
    nextStep: 'Restart the service exponetdb-node on the server and read its last log lines.',
  }
}

function clockSkewed(
  subject: WatchCondition['subject'],
  name: string,
  skewMs: number,
  key: string,
): WatchCondition {
  const seconds = Math.round(Math.abs(skewMs) / SECOND)
  return {
    code: 'clock_skewed',
    key,
    severity: 'warning',
    subject,
    title: `The clock of ${name} is wrong.`,
    cause: `It is ${seconds} seconds ${skewMs > 0 ? 'ahead of' : 'behind'} the clock of the Control Store.`,
    consequence:
      'Jobs, certificates and approvals depend on the time and may be refused when the difference grows.',
    nextStep:
      'Turn on time synchronization on that machine (timedatectl shows its state) and on the machine of the Control Store.',
  }
}

/** The same file system seen under several paths: equal size, and use equal within one percent. */
function sameFileSystem(a: MountFacts, b: MountFacts): boolean {
  return a.totalBytes === b.totalBytes && Math.abs(a.usedBytes - b.usedBytes) <= a.totalBytes / 100
}

function disksFilling(node: NodeFacts, openKeys: ReadonlySet<string>): WatchCondition[] {
  const disks: MountFacts[] = []
  // The shortest path names a file system, so its key does not depend on the order reported.
  for (const m of [...node.mounts].sort(
    (a, b) => a.path.length - b.path.length || (a.path < b.path ? -1 : 1),
  )) {
    if (m.totalBytes > 0 && !disks.some((d) => sameFileSystem(d, m))) disks.push(m)
  }
  return disks.flatMap((m) => {
    const key = `disk_filling:${node.nodeId}:${m.path}`.slice(0, 256)
    const space = (m.usedBytes * 100) / m.totalBytes
    const files = m.inodesUsedPercent
    const used = Math.max(space, files)
    const limit = openKeys.has(key) ? WATCH_LIMITS.diskClearPercent : WATCH_LIMITS.diskWarnPercent
    if (used < limit) return []
    const critical = used >= WATCH_LIMITS.diskCriticalPercent
    const path = m.path.length > 80 ? `${m.path.slice(0, 77)}...` : m.path
    return [
      {
        code: 'disk_filling' as const,
        key,
        severity: critical ? ('critical' as const) : ('warning' as const),
        subject: { kind: 'node' as const, id: node.nodeId },
        title: `A disk of the server ${node.name} is ${critical ? 'almost full' : 'filling up'}.`,
        cause:
          space >= files
            ? `${Math.floor(space)} % of the space under ${path} is used.`
            : `${Math.floor(files)} % of the files that fit under ${path} exist already.`,
        consequence:
          'When it is full, the database on this server stops accepting changes and backups fail.',
        nextStep:
          'Free space or enlarge the disk. Backup runbook RB-07 says what may be deleted; never delete files of the database by hand.',
      },
    ]
  })
}
