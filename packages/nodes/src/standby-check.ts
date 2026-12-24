import { isIP } from 'node:net'
import {
  type NodeCapabilityKey,
  type StandbyCheckResult,
  StandbyCheckResultSchema,
  type StandbySourceCheckResult,
  StandbySourceCheckResultSchema,
  type StandbyUpstream,
} from '@exponetdb/contracts'
import type { Queryable } from '@exponetdb/control-store'
import type { JsonObject } from '@exponetdb/kernel'
import { listClusterMembers } from '@exponetdb/registry'
import { NodeError } from './errors.ts'
import { argsHashOf } from './jobs.ts'
import {
  type ClusterMapping,
  clusterArg,
  mapCluster,
  requireCapabilities,
  type ServedNode,
  servedNode,
} from './mapping.ts'
import { latestObservation, OBSERVATION_MAX_AGE_MS } from './observations.ts'

/**
 * The pre-check of building a standby (ADR-0043 §7): what both servers said of
 * themselves, judged before anything is copied. It asks nobody and changes nothing.
 */

/** What building a standby runs on each of the two servers. */
export const STANDBY_BUILD_RUNS = {
  primary: [
    'standby.source.check@1',
    'standby.source.open@1',
    'standby.source.close@1',
    // The slot is read with every status of the copy.
    'replication.inspect@1',
  ],
  standby: [
    'standby.check@1',
    'standby.copy.start@1',
    'standby.copy.status@1',
    'standby.copy.discard@1',
    'standby.place@1',
    'run.cancel@1',
  ],
} as const satisfies Record<string, readonly NodeCapabilityKey[]>

export type StandbyBuild = 'create' | 'rebuild'

/** One reason why the standby is not built, as the plan says it. */
export interface StandbyRefusal {
  readonly code: string
  /** The server to change something on. */
  readonly server: 'primary' | 'standby'
  /** The host's own names in it are untrusted text (C-26). */
  readonly message: string
}

export interface StandbyPreCheck {
  readonly refusals: readonly StandbyRefusal[]
  /** Worth knowing before a person approves; none of them stops the plan. */
  readonly notes: readonly { readonly code: string; readonly message: string }[]
  readonly copyBytes: number
  /** At the allowed rate; the first checkpoint and the start of the standby come on top. */
  readonly copySecondsAtLeast: number
  /** Beside the data directory of the standby; an estimate from what the primary writes on average. */
  readonly neededBytes: number
  /** The highest epoch a host acted on: the operation takes one above it. */
  readonly epochAbove: number
}

// Proposals until piece 4b-10 measures them.
/** Free space on top of what is needed. */
const SPARE = 1.1
/** The average hides the busy hours. */
const WAL_PEAK = 2
/** With less, a slot can lose its WAL while the copy only waits for the disk. */
const SLOT_LIMIT_MIN = 2 ** 30
/** The Control Store takes no larger jump (registry.md §4.7). */
export const EPOCH_JUMP_MAX = 1_000_000

const SETTINGS = {
  max_connections: 'maxConnections',
  max_worker_processes: 'maxWorkerProcesses',
  max_wal_senders: 'maxWalSenders',
  max_prepared_transactions: 'maxPreparedTransactions',
  max_locks_per_transaction: 'maxLocksPerTransaction',
} as const

const gib = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GiB`
const version = (num: number) => `${Math.floor(num / 10_000)}.${num % 10_000}`

/** Set by ALTER SYSTEM on the primary they would come along, and they name something of its host. */
const HOST_SETTINGS =
  /^(port|listen_addresses|unix_socket_directories|data_directory|config_file|hba_file|ident_file|external_pid_file|log_directory|dynamic_library_path|krb_server_keyfile|ssl_.*_(file|dir))$/

const PLACES: Readonly<
  Record<
    Exclude<StandbyCheckResult['place'], 'empty'>,
    { readonly code: string; readonly message: string }
  >
> = {
  standby: {
    code: 'place_has_standby',
    message:
      'The data directory holds a standby of this cluster already. Record the server as a member of the cluster; then the standby can be built again if it needs that.',
  },
  may_be_primary: {
    code: 'place_may_be_primary',
    message:
      'The data directory holds a server that is or was a primary. It can have the only copy of a row, so it is not replaced.',
  },
  other_cluster: {
    code: 'place_other_cluster',
    message: 'The data directory belongs to another cluster.',
  },
  other_files: {
    code: 'place_other_files',
    message: 'The data directory holds files that are no standby.',
  },
}

export function checkStandby(input: {
  readonly how: StandbyBuild
  readonly primary: StandbySourceCheckResult
  readonly standby: StandbyCheckResult
  readonly maxBytesPerSecond: number
  /** The last epoch of the cluster in the Control Store; 0: none. */
  readonly lastEpoch: number
}): StandbyPreCheck {
  const { how, primary, standby } = input
  const refusals: StandbyRefusal[] = []
  const notes: { code: string; message: string }[] = []
  const refuse = (server: StandbyRefusal['server'], code: string, message: string) =>
    refusals.push({ server, code, message })

  if (primary.role !== 'primary') {
    refuse('primary', 'not_primary', 'The server that is registered as the primary is a standby.')
  }
  if (!primary.timelineSettled) {
    refuse(
      'primary',
      'promotion_unfinished',
      'A promotion of the primary was cut short: the history of a later timeline lies beside it. That has to be settled on its host first.',
    )
  }
  if (primary.tablespaces > 0) {
    refuse(
      'primary',
      'tablespaces',
      'The primary has tablespaces of its own. Their directories lie at paths of its host, so a copy cannot take them along.',
    )
  }
  const hostSettings = primary.automaticSettings.filter((name) => HOST_SETTINGS.test(name))
  const automatic = [...primary.refusedAutomaticSettings, ...hostSettings]
  if (automatic.length > 0) {
    refuse(
      'primary',
      'automatic_settings',
      `ALTER SYSTEM set ${automatic.join(', ')} on the primary, and the copy would bring it along. Set what is needed in a configuration file there, then reset it (ALTER SYSTEM RESET).`,
    )
  }
  if (primary.settings.walLevel !== 'replica' && primary.settings.walLevel !== 'logical') {
    refuse('primary', 'wal_level', 'wal_level of the primary has to be replica or logical.')
  }
  const keep = primary.settings.maxSlotWalKeepBytes
  const maxWal = primary.settings.maxWalSizeBytes
  if (keep === null) {
    refuse(
      'primary',
      'slot_limit_missing',
      'max_slot_wal_keep_size is not set on the primary: a standby that is gone would fill its disk.',
    )
  } else if (keep < SLOT_LIMIT_MIN) {
    refuse(
      'primary',
      'slot_limit_small',
      `max_slot_wal_keep_size of the primary is ${gib(keep)}: the standby could lose its place at the first delay. Set at least ${gib(SLOT_LIMIT_MIN)}.`,
    )
  } else {
    // PostgreSQL enforces the limit at a checkpoint only, so up to max_wal_size comes on top. What
    // is there counts: the slot of a standby that is replaced can hold the same WAL already.
    const more = Math.ceil((keep + maxWal) * SPARE) - primary.walBytes
    if (primary.walAvailableBytes < more) {
      refuse(
        'primary',
        'slot_space',
        `If the standby is gone, WAL on the primary can grow by ${gib(more)} (max_slot_wal_keep_size and max_wal_size), and only ${gib(primary.walAvailableBytes)} are free there.`,
      )
    }
  }
  // The copy and its WAL stream take one each; the running standby of a rebuild has a third already.
  if (primary.settings.maxWalSenders - primary.walSendersInUse < 3) {
    refuse(
      'primary',
      'wal_senders',
      `The copy needs two free places and one has to stay free: max_wal_senders is ${primary.settings.maxWalSenders}, and ${primary.walSendersInUse} are in use.`,
    )
  }
  if (primary.settings.maxReplicationSlots <= primary.replicationSlotsInUse) {
    refuse(
      'primary',
      'replication_slots',
      `No replication slot is free: max_replication_slots is ${primary.settings.maxReplicationSlots}.`,
    )
  }
  if (standby.upstream.fromAddress !== null && primary.access !== 'allowed') {
    // Not through the managed rules: they quote every name, and a quoted "replication" is a database.
    const from = standby.upstream.fromAddress
    const line =
      isIP(from) === 0
        ? ''
        : ` Put this line before every other rule that fits and reload PostgreSQL: hostssl replication exponetdb_replica ${from}/${isIP(from) === 6 ? 128 : 32} scram-sha-256`
    refuse(
      'primary',
      primary.access === 'refused' ? 'access_refused' : 'access_uncertain',
      primary.access === 'refused'
        ? `pg_hba.conf of the primary does not let the standby in over TLS with a password.${line}`
        : `Nobody can tell whether pg_hba.conf of the primary lets the standby in, because an earlier rule names a host or a group.${line}`,
    )
  }
  if (primary.replicaRole === 'has_other_rights') {
    refuse(
      'primary',
      'replica_role',
      'The role exponetdb_replica on the primary can do more than log in and replicate. Take the other rights away first.',
    )
  }

  if (standby.upstream.reached !== 'yes') {
    refuse(
      'standby',
      `upstream_${standby.upstream.reached}`,
      {
        no_answer: 'The host of the standby does not reach the primary.',
        no_tls: 'The primary offers no TLS to the host of the standby.',
        certificate_refused:
          'The certificate of the primary does not fit its name or its certificate authority.',
      }[standby.upstream.reached],
    )
  }
  if (standby.upstream.reached === 'yes' && standby.upstream.fromAddress === null) {
    refuse(
      'standby',
      'address_unknown',
      'The host of the standby reaches the primary from an address that pg_hba.conf cannot name, for example a link-local one.',
    )
  }
  if (
    standby.lastStep === 'promoted' ||
    (standby.lastStep === 'fenced' && standby.recordedTimeline === primary.timeline)
  ) {
    refuse(
      'standby',
      'last_step_open',
      standby.lastStep === 'promoted'
        ? 'The server took over as the primary in the last step its host recorded, or nobody knows how that ended. It can have the only copy of a row, so its host has to settle that first.'
        : 'The server was fenced as the primary, and no other server has taken over since: it is the one to release.',
    )
  }
  if ((standby.recordedTimeline ?? 0) > primary.timeline) {
    refuse(
      'standby',
      'other_history',
      `The server was on timeline ${standby.recordedTimeline}, and the primary is on ${primary.timeline}: the primary misses a promotion this server knows.`,
    )
  }
  // An empty place is built again too: the disk was replaced, or a first attempt failed.
  if (standby.place !== 'empty' && !(how === 'rebuild' && standby.place === 'standby')) {
    const { code, message } = PLACES[standby.place]
    refuse('standby', code, message)
  }
  if (standby.place === 'empty' && standby.running) {
    refuse(
      'standby',
      'server_running',
      'A server runs on the instance although its place is empty.',
    )
  }
  if (standby.exchange !== 'possible') {
    refuse(
      'standby',
      `exchange_${standby.exchange}`,
      standby.exchange === 'mount_point'
        ? 'The data directory is a mount point or has one below it, so it cannot be exchanged. Put it into a directory of that file system.'
        : 'The file system of the data directory cannot exchange two directories in one step.',
    )
  }
  if (!standby.connectionFileRead) {
    refuse(
      'standby',
      'connection_file',
      "The configuration of the standby does not include ExponetDB's connection file.",
    )
  }
  if (standby.refusedSettings.length > 0) {
    refuse(
      'standby',
      'refused_settings',
      `The configuration of the standby sets ${standby.refusedSettings.join(', ')}. Remove it there.`,
    )
  }
  if (standby.architecture !== primary.architecture) {
    refuse(
      'standby',
      'architecture',
      `The standby runs on ${standby.architecture} and the primary on ${primary.architecture}. A copy works on the same architecture only.`,
    )
  }
  const major = (num: number) => Math.floor(num / 10_000)
  if (
    major(standby.versionNum) !== major(primary.versionNum) ||
    standby.versionNum < primary.versionNum
  ) {
    refuse(
      'standby',
      'version',
      `The standby has PostgreSQL ${version(standby.versionNum)} and the primary ${version(primary.versionNum)}. It needs the same major version and no older minor version.`,
    )
  }
  // What ALTER SYSTEM set comes along and beats the standby's files, so only the primary can change it.
  for (const [server, values, text] of [
    [
      'primary',
      primary.automaticValues,
      'ALTER SYSTEM set less on the primary than it runs with, and the copy would bring that along, so the standby would not start or stop replaying. Set the value it runs with',
    ],
    [
      'standby',
      standby.settings,
      'Lower on the standby than on the primary, so it would not start or stop replaying',
    ],
  ] as const) {
    const lower = Object.entries(SETTINGS).flatMap(([name, key]) => {
      if (server === 'standby' && primary.automaticValues[key] !== null) return []
      const value = values[key]
      const needs = primary.settings[key]
      return value !== null && value < needs ? [`${name} (${value}, needs ${needs})`] : []
    })
    if (lower.length > 0) refuse(server, 'settings_lower', `${text}: ${lower.join(', ')}.`)
  }
  const { sortLibraries: ours } = standby
  const { sortLibraries: theirs } = primary
  if (ours.libc !== theirs.libc || ours.icu !== theirs.icu) {
    refuse(
      'standby',
      'sort_order',
      `The hosts sort text by different library versions (libc ${ours.libc} and ${theirs.libc}, ICU ${ours.icu ?? 'none'} and ${theirs.icu ?? 'none'}): indexes on text could miss rows on the standby.`,
    )
  }
  const offered = new Map(standby.extensions.map((e) => [e.name, e.version]))
  const missing = primary.extensions.filter((e) => !offered.has(e.name)).map((e) => e.name)
  if (missing.length > 0) {
    refuse(
      'standby',
      'extensions_missing',
      `Not installed on the host of the standby, but used on the primary: ${missing.join(', ')}.`,
    )
  }
  // Set by ALTER SYSTEM the list comes along, also before the primary runs with it.
  const brought = primary.automaticPreloadLibraries
  const absent = [...new Set([...primary.preloadLibraries, ...(brought ?? [])])].filter(
    (name) => !standby.installedLibraries.includes(name),
  )
  if (absent.length > 0) {
    refuse(
      'standby',
      'libraries_missing',
      `Not installed on the host of the standby, but in shared_preload_libraries of the primary: ${absent.join(', ')}.`,
    )
  }
  const loads = brought ?? standby.preloadLibraries
  const libraries = primary.preloadLibraries.filter((name) => !loads.includes(name))
  if (libraries.length > 0) {
    refuse(
      brought === null ? 'standby' : 'primary',
      'preload_libraries',
      `shared_preload_libraries ${brought === null ? 'of the standby' : 'as ALTER SYSTEM set it on the primary, and as the copy would bring it along,'} lacks ${libraries.join(', ')}. A library can write WAL of its own, and that stops a standby which does not load it.`,
    )
  }
  const copySeconds = Math.ceil(primary.clusterBytes / input.maxBytesPerSecond)
  // The copy keeps all WAL that is written while it runs; the new standby needs its own on top. A
  // standby that is replaced stays beside it. The run watches the space as well (reserveBytes).
  const walMeanwhile = (primary.walBytesPerSecond ?? 0) * copySeconds * WAL_PEAK
  const needed = Math.ceil((primary.clusterBytes + walMeanwhile + 2 * maxWal) * SPARE)
  const available = standby.availableBytes + standby.unfinishedCopies.bytes
  if (available < needed) {
    refuse(
      'standby',
      'space',
      `The standby needs about ${gib(needed)} beside its data directory, and ${gib(available)} are free.`,
    )
  }
  const epochAbove = Math.max(primary.epoch ?? 0, standby.epoch ?? 0)
  // The operation takes the next one, and that has to be within the jump.
  if (epochAbove >= input.lastEpoch + EPOCH_JUMP_MAX) {
    refuse(
      primary.epoch === epochAbove ? 'primary' : 'standby',
      'epoch_unexpected',
      `The host recorded epoch ${epochAbove}, and the last one of this cluster is ${input.lastEpoch}. Its record is damaged or belongs to another installation.`,
    )
  }

  const differ = primary.extensions.filter(
    (e) => offered.has(e.name) && offered.get(e.name) !== e.version,
  )
  if (differ.length > 0) {
    notes.push({
      code: 'extension_versions',
      message: `The hosts offer different versions: ${differ
        .map((e) => `${e.name} (primary ${e.version}, standby ${offered.get(e.name)})`)
        .join(', ')}. Install the same before you ever switch to the standby.`,
    })
  }
  if (primary.baseBackupsRunning > 0) {
    notes.push({
      code: 'base_backup_running',
      message: 'A base backup runs on the primary. Together with the copy it reads the same disk.',
    })
  }
  if (primary.walBytesPerSecond === null) {
    notes.push({
      code: 'wal_rate_unknown',
      message:
        'Nobody knows yet how much WAL the primary writes: the space for what it writes while the copy runs comes on top.',
    })
  }
  const along = primary.automaticSettings.filter((name) => !hostSettings.includes(name))
  if (along.length > 0) {
    notes.push({
      code: 'settings_come_along',
      message: `Set by ALTER SYSTEM on the primary, so they come along and beat the files of the standby: ${along.join(', ')}.`,
    })
  }
  if (standby.unfinishedCopies.count > 0) {
    notes.push({
      code: 'unfinished_copies',
      message: `Unfinished copies of earlier attempts are removed first (${standby.unfinishedCopies.count}, ${gib(standby.unfinishedCopies.bytes)}).`,
    })
  }
  if (standby.replacedEpochs.length > 0) {
    notes.push({
      code: 'replaced_directories',
      message: `Data directories that were replaced earlier still take space on the standby (${standby.replacedEpochs.length}). They stay until a person orders their removal.`,
    })
  }
  if (standby.place === 'standby') {
    notes.push({
      code: 'old_directory_stays',
      message:
        'The old standby is left as it is until the copy is complete. Its data directory is kept beside the new one.',
    })
  }
  return {
    refusals,
    notes,
    copyBytes: primary.clusterBytes,
    copySecondsAtLeast: copySeconds,
    neededBytes: needed,
    epochAbove,
  }
}

/**
 * The two servers a standby is built on. The second one is no holder of the cluster yet, so its
 * job carries the name the primary's agent reports; whether the host allows it says a file there.
 */
export async function mapStandby(
  q: Queryable,
  how: StandbyBuild,
  clusterId: string,
  nodeId: string,
  nowMs: number,
): Promise<Record<'primary' | 'standby', { mapping: ClusterMapping; node: ServedNode }>> {
  const primary = await mapCluster(q, clusterId, nowMs)
  const node = await servedNode(q, { nodeId }, nowMs)
  const conflict = (reason: string) => new NodeError('REGISTRY_CONFLICT', { reason })
  if (node.serverId === primary.node.serverId) throw conflict('member_is_primary')
  const members = await listClusterMembers(q, clusterId)
  if (how === 'create' && members.length > 0) throw conflict('cluster_has_member')
  if (how === 'rebuild' && !members.some((m) => m.serverId === node.serverId)) {
    throw conflict('member_not_found')
  }
  requireCapabilities(primary.node, STANDBY_BUILD_RUNS.primary)
  requireCapabilities(node, STANDBY_BUILD_RUNS.standby)
  return {
    primary,
    standby: { node, mapping: { ...primary.mapping, nodeId, serverId: node.serverId } },
  }
}

/** {@link checkStandby} with the last answers of both servers, refused when one is missing or old. */
export async function standbyPreCheck(
  q: Queryable,
  request: {
    readonly how: StandbyBuild
    readonly clusterId: string
    /** The node on the server that is, or is to be, the standby. */
    readonly nodeId: string
    /** The primary as the standby is to reach it: the check has to be of exactly this one. */
    readonly upstream: StandbyUpstream
    readonly maxBytesPerSecond: number
  },
  nowMs: number,
): Promise<StandbyPreCheck> {
  const { primary, standby } = await mapStandby(
    q,
    request.how,
    request.clusterId,
    request.nodeId,
    nowMs,
  )
  const answer = async (
    nodeId: string,
    capability: 'standby.check@1' | 'standby.source.check@1',
    args: JsonObject,
  ) => {
    const observation = await latestObservation(q, {
      nodeId,
      clusterId: request.clusterId,
      capability,
      argsHash: argsHashOf(args),
      withinMs: OBSERVATION_MAX_AGE_MS,
    })
    if (observation === undefined) throw new NodeError('NODE_OBSERVATION_STALE', { capability })
    return observation.result
  }
  const second = StandbyCheckResultSchema.parse(
    await answer(standby.node.nodeId, 'standby.check@1', {
      cluster: clusterArg(standby.mapping),
      upstream: {
        ...request.upstream,
        certificateAuthorities: [...request.upstream.certificateAuthorities],
      },
    }),
  )
  // The primary judged its access rules for one address: it has to be the one the standby uses.
  // Without one it is asked for the rest, so that every reason is named at once.
  const first = StandbySourceCheckResultSchema.parse(
    await answer(primary.node.nodeId, 'standby.source.check@1', {
      cluster: clusterArg(primary.mapping),
      standbyAddress: second.upstream.fromAddress,
    }),
  )
  const epochs = await q.query(
    'nodes.standby.last_epoch',
    'SELECT COALESCE(max(epoch), 0) AS epoch FROM registry.cluster_epochs WHERE cluster_id = $1',
    [request.clusterId],
  )
  return checkStandby({
    how: request.how,
    lastEpoch: epochs.rows[0]?.int('epoch') ?? 0,
    primary: first,
    standby: second,
    maxBytesPerSecond: request.maxBytesPerSecond,
  })
}
