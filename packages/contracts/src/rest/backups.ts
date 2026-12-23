import * as z from 'zod'
import {
  BackupIdSchema,
  BackupPolicyIdSchema,
  BackupRepositoryIdSchema,
  ClusterIdSchema,
  DrillIdSchema,
  EngineRunIdSchema,
  IdentityIdSchema,
  MigrationIdSchema,
  NodeIdSchema,
  OperationIdSchema,
  PlanIdSchema,
  RestoreIdSchema,
  ServerIdSchema,
  TargetIdSchema,
  TimestampSchema,
  untrustedText,
} from '../common.ts'
import { CATALOG_READ_REASONS } from '../node-failures.ts'

/*
 * Wave 9 Part B: backup repositories, policies, the catalog mirror, engine
 * runs, restores and drills (ADR-0036, ADR-0037, ADR-0038;
 * 09-backups-and-restore/). Requests are closed. No response carries a key,
 * a passphrase, a storage credential, a connection string or a full host
 * path: repositories name a secrets reference only as "present" and the
 * scratch directory of a restore only by its run id (C-20, C-21). Values
 * the engine or the host reports are untrusted text (C-26). Every observed
 * state carries its source and time (C-28); a value that cannot be
 * computed is null with a reason, never a guess (C-30).
 */

// ----- repositories -----

export const BACKUP_LAYERS = ['l1_physical', 'l2_logical', 'l3_offprovider'] as const
export const BackupLayerSchema = z.enum(BACKUP_LAYERS).meta({
  id: 'BackupLayer',
  description:
    'l1_physical: base backups and continuous WAL (pgBackRest); l2_logical: pg_dump and the globals; l3_offprovider: an encrypted copy at another provider (restic).',
})

export const BACKUP_ENGINES = ['pgbackrest', 'pg_dump', 'restic'] as const
export const BackupEngineSchema = z.enum(BACKUP_ENGINES).meta({ id: 'BackupEngine' })

/** Storage providers grow additively; a value never changes its meaning. */
export const STORAGE_PROVIDERS = [
  'hetzner_object_storage',
  'cloudflare_r2',
  's3_compatible',
  'posix',
] as const
export const StorageProviderSchema = z.enum(STORAGE_PROVIDERS).meta({
  id: 'StorageProvider',
  'x-extensible-enum': STORAGE_PROVIDERS,
  description:
    'A label only: it proves no lock or durability. posix: a directory on a host, never off-host.',
})

export const REPOSITORY_OWNERSHIP = [
  'external',
  'adopted_observed',
  'adopted_runs',
  'owned',
] as const
export const RepositoryOwnershipSchema = z.enum(REPOSITORY_OWNERSHIP).meta({
  id: 'RepositoryOwnership',
  description:
    'external: known, not read; adopted_observed: read, and restored into scratch, never written; adopted_runs: also starts incremental backups and verifies, never changing configuration, schedules, keys or retention; owned: also writes configuration and schedules (not built).',
})

export const LockModeSchema = z
  .enum(['none', 's3_object_lock', 'r2_bucket_lock', 'unknown'])
  .meta({ id: 'BackupLockMode', description: 'The lock a person declared; not a proof.' })
export const LockCapabilitySchema = z.enum(['unknown', 'unsupported', 'unproven', 'proven']).meta({
  id: 'BackupLockCapability',
  description:
    'proven only after a recorded delete and overwrite attempt with the writer credential failed.',
})

export const RepositoryStateSchema = z
  .enum(['registered', 'observing', 'active', 'degraded', 'retired'])
  .meta({ id: 'BackupRepositoryState' })

export const SecretSourceSchema = z.enum(['host_config', 'sealed']).meta({
  id: 'BackupSecretSource',
  description:
    'host_config: the engine reads the keys and credentials the operator provisioned on the host (pgBackRest configuration, or files under /etc/exponetdb-node/repositories/<id>/); ExponetDB never sees them. sealed: delivered by the Control Plane sealed to the node (ns1); not available in this wave and refused.',
})

/**
 * Reserved and special-use name suffixes a storage endpoint never has (RFC 2606, RFC 6761,
 * RFC 6762): such a name never reaches a real object store, so a repository there is refused.
 * Maturation DBX (UXT-2 round 2 F-N3): the contract and the planner refuse them alike.
 */
export const STORAGE_RESERVED_HOST_SUFFIXES = [
  '.local',
  '.localhost',
  '.internal',
  '.invalid',
  '.test',
  '.example',
] as const

/** Why a storage host is refused: the reserved suffix it ends in, shown by every interface. */
export function reservedStorageHostMessage(suffix: string): string {
  return `The endpoint host ends in the reserved name ${suffix}, which never reaches a real object store (RFC 2606/6761). Use the host name of the store itself, for example s3.eu-central-1.amazonaws.com; a lab using ${suffix} names adopts a posix repository instead.`
}

/** The reserved suffix a host ends in, or `undefined`. */
export function reservedStorageHostSuffix(host: string): string | undefined {
  return STORAGE_RESERVED_HOST_SUFFIXES.find((s) => host.endsWith(s))
}

/** A storage endpoint host: a lowercase DNS name; never an address with a path or credentials. */
export const StorageHostSchema = z
  .string()
  .max(253)
  .regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/)
  .superRefine((host, ctx) => {
    const suffix = reservedStorageHostSuffix(host)
    if (suffix !== undefined) {
      ctx.addIssue({ code: 'custom', message: reservedStorageHostMessage(suffix) })
    }
  })
  .meta({
    description:
      'Endpoint host name (no scheme, port, path or user info). Reserved suffixes (.local, .localhost, .internal, .invalid, .test, .example) are refused.',
  })
const BucketSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
  .meta({ description: 'Bucket name (S3 naming rules).' })
/** A key prefix inside a bucket: path segments without `..`, no leading slash. */
const PrefixSchema = z
  .string()
  .max(256)
  .regex(/^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]*$/)
  .refine((v) => !v.split('/').some((s) => s === '..' || s === '.'), 'no . or .. segments')
  .meta({ description: 'Key prefix (no leading slash, no . or .. segments).' })
export const StanzaSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/)
  .meta({ description: 'pgBackRest stanza name.' })
const RegionSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/)

export const RepositoryLocationSchema = z
  .strictObject({
    endpointHost: StorageHostSchema.nullable().meta({ description: 'null for posix.' }),
    region: RegionSchema.nullable(),
    bucket: BucketSchema.nullable().meta({ description: 'null for posix.' }),
    prefix: PrefixSchema,
    stanza: StanzaSchema.nullable().meta({ description: 'pgBackRest only.' }),
    repoIndex: z.int().min(1).max(4).nullable().meta({ description: 'pgBackRest repoN.' }),
  })
  .meta({ id: 'BackupRepositoryLocation' })

export const EngineAdvisorySchema = z
  .enum(['none', 'below_floor', 'subkey_check_missing', 'unknown'])
  .meta({
    id: 'BackupEngineAdvisory',
    description:
      'below_floor: the observed engine is older than the pinned floor (pgBackRest 2.59.3, ADR-0036 §5); subkey_check_missing: an encrypted stanza that may predate 2.59.3 has no recorded subkey check; unknown: the engine version was not observed.',
  })

/** Why the last catalog read was not complete (`partial`) or not mirrored (`failed`); additive. */
export const CatalogReadReasonSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/)
  .meta({
    'x-extensible-enum': [...CATALOG_READ_REASONS],
    description:
      'Why the last catalog read is not complete; backups_over_limit and wal_gaps_over_limit: the node agent is older and answers with a capped list (update it).',
  })

/** What a person checks by hand, because ExponetDB reads no key and deletes nothing to try it. */
export const RepositoryCheckSubjectSchema = z.enum(['deletion_lock', 'encryption_subkeys'])

export const RepositoryCheckSchema = z
  .object({
    subject: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,63}$/)
      .meta({ 'x-extensible-enum': RepositoryCheckSubjectSchema.options }),
    outcome: z.enum(['passed', 'failed']),
    observed: untrustedText(500, 'What the person saw, in their words.'),
    checkedAt: TimestampSchema,
    recordedAt: TimestampSchema,
    recordedBy: z.object({
      identityId: IdentityIdSchema,
      name: untrustedText(200, 'The name of the person who recorded it.').nullable(),
    }),
    operationId: OperationIdSchema,
  })
  .meta({
    id: 'BackupRepositoryCheck',
    description: "A person's record of a check made by hand (an attestation with its evidence).",
  })

export const BackupRepositorySchema = z
  .object({
    id: BackupRepositoryIdSchema,
    clusterId: ClusterIdSchema,
    layer: BackupLayerSchema,
    engine: BackupEngineSchema,
    provider: StorageProviderSchema,
    location: RepositoryLocationSchema.nullable().meta({
      description:
        'Withheld (null) from callers without registry.manage, and never in MCP output; never a credential.',
    }),
    priority: z.int().min(1).max(9),
    purpose: z.enum(['primary', 'secondary', 'offsite']),
    ownership: RepositoryOwnershipSchema,
    secretSource: SecretSourceSchema,
    lock: z.object({
      mode: LockModeSchema,
      capability: LockCapabilitySchema,
      retentionDays: z.int().min(0).max(36500).nullable(),
      provenAt: TimestampSchema.nullable(),
    }),
    encryption: z.object({
      cipher: z.enum(['aes-256-cbc', 'restic', 'none', 'unknown']),
      offlineCopyConfirmedAt: TimestampSchema.nullable().meta({
        description:
          "A person's statement that an offline copy of the key exists (an attestation).",
      }),
    }),
    engineVersion: z.object({
      pinned: untrustedText(32, 'Pinned engine version.').nullable(),
      observed: untrustedText(32, 'Engine version the node reported.').nullable(),
      advisory: EngineAdvisorySchema,
    }),
    state: RepositoryStateSchema,
    revision: z.int().min(1),
    reconciliation: z
      .object({
        outcome: z.enum(['ok', 'partial', 'failed']),
        at: TimestampSchema,
        errorCode: z
          .string()
          .regex(/^[A-Z][A-Z0-9_]{1,63}$/)
          .nullable(),
        reason: CatalogReadReasonSchema.nullable().optional(),
      })
      .nullable()
      .meta({ description: 'The last catalog reconciliation; null before the first.' }),
    /** Additive: the newest record of each check made by hand. */
    checks: z.array(RepositoryCheckSchema).max(8).optional(),
    createdAt: TimestampSchema,
    retiredAt: TimestampSchema.nullable(),
  })
  .meta({ id: 'BackupRepository' })

export const BackupRepositoryListSchema = z
  .object({
    clusterId: ClusterIdSchema,
    repositories: z.array(BackupRepositorySchema).max(64),
    source: z.literal('control_store'),
    observedAt: TimestampSchema,
  })
  .meta({ id: 'BackupRepositoryList' })

export const BackupRepositoryAdoptRequestSchema = z
  .strictObject({
    layer: BackupLayerSchema,
    engine: BackupEngineSchema,
    provider: StorageProviderSchema,
    location: RepositoryLocationSchema,
    priority: z.int().min(1).max(9).default(1),
    purpose: z.enum(['primary', 'secondary', 'offsite']).default('primary'),
    declaredLockMode: LockModeSchema.default('unknown'),
    cipher: z.enum(['aes-256-cbc', 'restic', 'none', 'unknown']).default('unknown'),
    pinnedEngineVersion: z
      .string()
      .regex(/^[0-9]{1,3}\.[0-9]{1,3}(\.[0-9]{1,3})?$/)
      .nullable()
      .default(null),
  })
  .superRefine((v, ctx) => {
    const posix = v.provider === 'posix'
    if (posix !== (v.location.endpointHost === null) || posix !== (v.location.bucket === null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['location'],
        message: 'posix has no endpoint host and no bucket; every other provider has both',
      })
    }
    const pgbr = v.engine === 'pgbackrest'
    if (pgbr !== (v.location.stanza !== null) || pgbr !== (v.location.repoIndex !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['location'],
        message: 'stanza and repoIndex are set exactly for pgbackrest',
      })
    }
    const layerEngine: Record<string, readonly string[]> = {
      l1_physical: ['pgbackrest'],
      l2_logical: ['pg_dump', 'restic'],
      l3_offprovider: ['restic', 'pgbackrest'],
    }
    if (!(layerEngine[v.layer] ?? []).includes(v.engine)) {
      ctx.addIssue({
        code: 'custom',
        path: ['engine'],
        message: 'engine does not serve this layer',
      })
    }
  })
  .meta({
    id: 'BackupRepositoryAdoptRequest',
    description:
      'Adopt an existing repository: ExponetDB starts read-only observation (adopted_observed) and changes nothing on the host or in the bucket (ADR-0036 §3).',
  })

export const BackupRepositoryOwnershipRequestSchema = z
  .strictObject({
    to: z.enum(['adopted_runs', 'owned']),
    acknowledge: z.strictObject({
      hostConfigurationUnchanged: z.literal(true).meta({
        description:
          'adopted_runs: the host configuration, schedules, keys and retention stay as they are.',
      }),
    }),
  })
  .meta({ id: 'BackupRepositoryOwnershipRequest' })

export const BackupRepositoryRetireRequestSchema = z
  .strictObject({
    acknowledge: z.strictObject({
      storageKept: z.literal(true).meta({
        description:
          'Nothing in the bucket or on the host is deleted; the record leaves ExponetDB.',
      }),
      noLongerProtectedByExponetdb: z.literal(true),
    }),
    reason: untrustedText(500, 'Why the repository leaves ExponetDB.').optional(),
  })
  .meta({ id: 'BackupRepositoryRetireRequest' })

/** A run of 32 or more key characters holding letters and digits: what a pasted passphrase or key looks like. */
const KEY_LIKE_RUN = /[A-Za-z0-9+/=_-]{32,}/g
const looksLikeKey = (s: string): boolean =>
  (s.match(KEY_LIKE_RUN) ?? []).some((run) => /[A-Za-z]/.test(run) && /[0-9]/.test(run))

export const BackupRepositoryOfflineKeyAttestRequestSchema = z
  .strictObject({
    // The statement is kept for good in the plan and the append-only audit: a pasted key is refused.
    statement: z
      .string()
      .min(1)
      .max(500)
      .regex(/\S/)
      .refine((s) => !looksLikeKey(s), {
        message: 'looks like a key or passphrase: state where the copy is kept, never the key',
      })
      .meta({
        untrusted: true,
        description:
          'What the person states: where the offline copy of the repository key is kept and when they last checked it. Never the key itself: a run of 32 or more letters, digits and +/=_- with both letters and digits is refused as key-like.',
      }),
  })
  .meta({
    id: 'BackupRepositoryOfflineKeyAttestRequest',
    description:
      "A person's statement that an offline copy of the repository's key exists (an attestation, not a proof; ADR-0036 §4). ExponetDB reads no key and nothing in the bucket or on the host.",
  })

export const BackupRepositoryCheckRequestSchema = z
  .strictObject({
    subject: RepositoryCheckSubjectSchema.meta({
      description:
        "deletion_lock: with the host's own storage credential, deleting and overwriting a protected object were both refused, rewriting backup.info was accepted, and the credential cannot change the lock or bypass it. encryption_subkeys: the check pgBackRest publishes with release 2.59.3 found no weak sub-key.",
    }),
    outcome: z.enum(['passed', 'failed']).meta({
      description:
        'failed: an object could be deleted or overwritten, or a sub-key is weak or could not be checked.',
    }),
    checkedAt: TimestampSchema.meta({ description: 'When the check was made; not in the future.' }),
    // Kept for good in the record, the plan and the append-only audit: a pasted key is refused.
    observed: z
      .string()
      .min(1)
      .max(500)
      .regex(/\S/)
      .refine((s) => !looksLikeKey(s), {
        message: 'looks like a key or passphrase: say what was seen, never the key',
      })
      .meta({
        untrusted: true,
        description:
          'What was done and seen, for example that the provider refused to delete a WAL file. Everybody who may read the backups or the plan sees it: name no bucket or address. Never a key: a run of 32 or more letters, digits and +/=_- with both letters and digits is refused as key-like.',
      }),
  })
  .meta({
    id: 'BackupRepositoryCheckRequest',
    description:
      'Record a check of a backup repository a person made by hand (ADR-0036 §2 and §5). ExponetDB reads no key and touches nothing in the bucket or on the host.',
  })

// ----- policies -----

/** A five-field cron expression of digits, `*`, `,`, `-` and `/` only (UTC). */
export const CronSchema = z
  .string()
  .max(64)
  .regex(/^[0-9*,/-]+( [0-9*,/-]+){4}$/)
  .meta({ description: 'Five-field cron expression in UTC (digits, *, comma, - and / only).' })

export const BackupScheduleSchema = z
  .strictObject({
    kind: z.enum(['full', 'differential', 'incremental', 'logical']),
    repositoryId: BackupRepositoryIdSchema,
    cron: CronSchema,
    enabled: z.boolean(),
  })
  .meta({ id: 'BackupSchedule' })

export const BackupPolicyBodySchema = z
  .strictObject({
    schedules: z.array(BackupScheduleSchema).max(16),
    retention: z.strictObject({
      fullCount: z.int().min(1).max(100).nullable(),
      differentialCount: z.int().min(1).max(100).nullable(),
      logicalDays: z.int().min(1).max(3650).nullable(),
    }),
    archiveTimeoutSeconds: z.int().min(30).max(3600).nullable(),
    objectives: z.strictObject({
      rpoSeconds: z
        .int()
        .min(60)
        .max(7 * 86400)
        .nullable(),
      rtoSeconds: z
        .int()
        .min(300)
        .max(30 * 86400)
        .nullable(),
    }),
    drillCadenceDays: z.int().min(1).max(366),
    sizeFloorPercent: z.int().min(1).max(100).default(50),
    drillNodeId: NodeIdSchema.nullable().optional().meta({
      description:
        "The node on another server that runs this cluster's restore drills; its host allows it in foreign-clusters.json. null, or left out while none is set: the node of the cluster's own server.",
    }),
  })
  .meta({ id: 'BackupPolicyBody' })

export const BackupPolicySchema = BackupPolicyBodySchema.extend({
  id: BackupPolicyIdSchema,
  clusterId: ClusterIdSchema,
  revision: z.int().min(1),
  state: z.enum(['active', 'superseded']),
  operationId: OperationIdSchema,
  createdAt: TimestampSchema,
}).meta({ id: 'BackupPolicy' })

export const BackupPolicyViewSchema = z
  .object({
    clusterId: ClusterIdSchema,
    policy: BackupPolicySchema.nullable().meta({ description: 'null: no policy was set.' }),
    source: z.literal('control_store'),
    observedAt: TimestampSchema,
  })
  .meta({ id: 'BackupPolicyView' })

// ----- the catalog mirror -----

export const BackupKindSchema = z.enum(['full', 'differential', 'incremental', 'logical'])

/** The newest check of a backup's files, also one that still waits or runs. */
export const BackupCheckSchema = z.object({
  operationId: OperationIdSchema,
  state: z.string().meta({
    'x-extensible-enum': [
      'waiting',
      'running',
      'needs_attention',
      'passed',
      'failed',
      'not_finished',
    ],
    description:
      'failed: the backup was read and a problem was found. not_finished: the check ended without an answer and says nothing about the backup. needs_attention: whether it still runs is not known; a person decides.',
  }),
  reason: z.string().max(64).nullable().meta({ description: 'Code, for failed and not_finished.' }),
  requestedAt: TimestampSchema,
  startedAt: TimestampSchema.nullable(),
  finishedAt: TimestampSchema.nullable(),
})

/** A backup as the engine's catalog lists it, mirrored with ExponetDB facts (C-32). */
export const BackupEntrySchema = z
  .object({
    id: BackupIdSchema,
    repositoryId: BackupRepositoryIdSchema,
    engineLabel: untrustedText(128, 'pgBackRest backup label, restic snapshot id.'),
    kind: BackupKindSchema,
    state: z.enum(['running', 'succeeded', 'failed']),
    startedAt: TimestampSchema,
    finishedAt: TimestampSchema.nullable(),
    sizeBytes: z.int().min(0).nullable(),
    repositorySizeBytes: z.int().min(0).nullable(),
    lsnStart: z
      .string()
      .regex(/^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/)
      .nullable(),
    lsnStop: z
      .string()
      .regex(/^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/)
      .nullable(),
    timeline: z.int().min(1).nullable(),
    postgresMajor: z.int().min(9).max(99).nullable(),
    engineVersion: untrustedText(32, 'Engine version that wrote it.').nullable(),
    verification: z.object({
      state: z.enum(['pending', 'passed', 'failed']),
      verifiedAt: TimestampSchema.nullable(),
    }),
    /** Additive: the newest finished drill of this backup, unlike `verification` (its files). */
    restoreTest: z
      .object({
        state: z.enum(['passed', 'failed', 'never']),
        at: TimestampSchema.nullable(),
      })
      .meta({ description: 'passed: a drill restored it and counted its rows.' })
      .optional(),
    /** Additive: absent when no check was asked for in the last 30 days. `verification` keeps the last run that ended by itself: `failed` also when it could not read the backup; a lost or canceled run changes nothing there. */
    latestCheck: BackupCheckSchema.optional(),
    divergence: z.enum(['none', 'missing_in_engine']).meta({
      description: 'missing_in_engine: the engine no longer lists it; never counts as protection.',
    }),
    firstSeenAt: TimestampSchema,
    lastSeenAt: TimestampSchema,
  })
  .meta({ id: 'BackupEntry' })

export const WalCoverageSchema = z
  .object({
    repositoryId: BackupRepositoryIdSchema,
    timeline: z.int().min(1),
    from: z.object({ lsn: z.string().max(17), at: TimestampSchema.nullable() }),
    to: z.object({ lsn: z.string().max(17), at: TimestampSchema.nullable() }),
    // The newest 64, oldest first: nothing is archived from fromLsn to toLsn. fromLsn is the earliest
    // possible start where the node named only the end. No description here: the MCP list repeats it.
    gaps: z.array(z.object({ fromLsn: z.string().max(17), toLsn: z.string().max(17) })).max(64),
    /** Additive: how many gaps are known, also those not in `gaps`. */
    gapCount: z.int().min(0).max(10_000_000).optional(),
    observedAt: TimestampSchema,
  })
  .meta({ id: 'WalCoverage' })

export const ProtectionReasonSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,63}$/)
  .meta({
    'x-extensible-enum': [
      'no_repository',
      'repository_unreadable',
      'catalog_stale',
      'no_verified_backup',
      // Beside no_verified_backup: the newest backup that passed its check, and why it does not count.
      'checked_not_off_host',
      'checked_logical_only',
      'checked_not_listed',
      'checked_catalog_stale',
      'checked_before_timeline_change',
      'wal_archive_failing',
      'wal_gap',
      'rpo_above_objective',
      'rpo_unknown',
      'drill_never',
      'drill_overdue',
      // A counted drill passed, and no backup policy says when the next one is due.
      'drill_cadence_missing',
      // The last counted drill restored a backup older than a promotion or a switch of the server.
      'drill_before_timeline_change',
      'drill_failed',
      // Drills passed, but none counted what it restored.
      'drill_not_counted',
      'lock_not_proven',
      'offline_key_unconfirmed',
      'engine_advisory',
      // The sub-keys of an encrypted stanza were not checked, or a person found a weak one or could not check them.
      'subkey_check_missing',
      'subkeys_weak',
      // The provider has no lock, or a recorded check could delete or overwrite an object.
      'lock_ineffective',
      'not_off_host',
      // The archive is listed without a gap, but nothing read all of it (review A-4).
      'wal_continuity_unproven',
    ],
  })

export const BackupProtectionSchema = z
  .object({
    state: z.enum(['protected', 'at_risk', 'unprotected', 'unproven', 'unknown']),
    reasons: z.array(ProtectionReasonSchema).max(32).meta({
      description: 'Empty only when protected.',
    }),
    rpo: z.object({
      achievableSeconds: z.int().min(0).nullable().meta({
        description:
          'Measured: now minus the latest archived WAL time of a healthy repository, else the newest verified off-host backup; null when unknown.',
      }),
      uncertaintySeconds: z.int().min(0).nullable(),
      basis: z.enum(['wal_archive', 'verified_backup', 'none']),
      objectiveSeconds: z.int().min(0).nullable(),
    }),
    rto: z.object({
      measuredSeconds: z.int().min(0).nullable().meta({
        description: 'From the last passed, counted drill only.',
      }),
      drillId: DrillIdSchema.nullable(),
      drillAt: TimestampSchema.nullable(),
      objectiveSeconds: z.int().min(0).nullable(),
    }),
    pitrWindow: z.object({ from: TimestampSchema, to: TimestampSchema }).nullable(),
    lastVerifiedBackupAt: TimestampSchema.nullable(),
    drill: z.object({
      state: z.enum(['passed_in_cadence', 'overdue', 'failed', 'never']).meta({
        description: 'overdue with a null cadenceDays: a drill passed, but no cadence is set.',
      }),
      lastPassedAt: TimestampSchema.nullable(),
      cadenceDays: z.int().min(1).nullable(),
    }),
  })
  .meta({ id: 'BackupProtection' })

// ----- engine runs -----

export const EngineRunStateSchema = z
  .enum(['starting', 'running', 'succeeded', 'failed', 'canceled', 'lost', 'unknown'])
  .meta({
    id: 'EngineRunState',
    description:
      'lost: the run disappeared without a result (a host reboot); unknown: the node could not be asked. Neither is ever retried automatically for restores, expiry or verification (ADR-0037 §4).',
  })

export const EngineRunSchema = z
  .object({
    id: EngineRunIdSchema,
    clusterId: ClusterIdSchema,
    repositoryId: BackupRepositoryIdSchema.nullable(),
    nodeId: NodeIdSchema,
    purpose: z.enum(['backup', 'verify', 'expire', 'restore', 'discard']),
    state: EngineRunStateSchema,
    operationId: OperationIdSchema,
    startedAt: TimestampSchema.nullable(),
    finishedAt: TimestampSchema.nullable(),
    lastStatusAt: TimestampSchema.nullable(),
    progress: z
      .object({ percent: z.number().min(0).max(100).nullable(), bytes: z.int().min(0).nullable() })
      .nullable(),
    exitCode: z.int().min(-1).max(255).nullable(),
    errorCode: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{1,63}$/)
      .nullable(),
  })
  .meta({ id: 'EngineRun' })

// ----- the catalog read (GET /clusters/{id}/backups) -----

export const BackupRepositorySummarySchema = z
  .object({
    id: BackupRepositoryIdSchema,
    layer: BackupLayerSchema,
    engine: BackupEngineSchema,
    provider: StorageProviderSchema,
    ownership: RepositoryOwnershipSchema,
    state: RepositoryStateSchema,
    lockCapability: LockCapabilitySchema,
    reconciledAt: TimestampSchema.nullable(),
    // The values are those of BackupRepository.reconciliation.reason; not repeated in the MCP list.
    incompleteReason: z.string().max(64).optional(),
    recoverable: z
      .object({ from: TimestampSchema, to: TimestampSchema })
      .nullable()
      .optional()
      .meta({
        description: 'Times a recovery can reach, also where nothing counts as protection.',
      }),
  })
  // No location, credential or key (backups_list says so in its description).
  .meta({ id: 'BackupRepositorySummary' })

// ----- restores and drills -----

export const RestorePurposeSchema = z.enum(['drill', 'recovery', 'clone']).meta({
  id: 'RestorePurpose',
  description: 'clone is out of scope in V1 and refused (restore.clone-masking is not built).',
})

export const RestoreStateSchema = z
  .enum([
    'planned',
    'preparing',
    'restoring',
    'recovering',
    'verifying',
    'ready',
    'failed',
    'discarded',
    'promoted',
    'needs_attention',
  ])
  .meta({ id: 'RestoreState' })

export const RestoreSourceRequestSchema = z
  .union([
    z.strictObject({ backupId: BackupIdSchema }),
    z.strictObject({ pointInTime: TimestampSchema }),
    z.strictObject({ latest: z.literal(true) }),
  ])
  .meta({ id: 'RestoreSourceRequest' })

export const RestorePlanRequestSchema = z
  .strictObject({
    purpose: z.literal('recovery'),
    repositoryId: BackupRepositoryIdSchema,
    source: RestoreSourceRequestSchema,
    destination: z.strictObject({
      kind: z.literal('new_cluster'),
      nodeId: NodeIdSchema,
    }),
    reason: untrustedText(1000, 'Why the recovery is needed (incident reference).'),
  })
  .meta({
    id: 'RestorePlanRequest',
    description:
      'Plan a recovery of a target into a new cluster directory on a node (never in place, ADR-0038 §3). The target keeps its running cluster: the plan leaves a checked, stopped copy on the node, and switching to it is not built. Agents may plan; the plan is denied for them (restore.human-only) and keeps the analysis.',
  })

/** At most one of `backup` and `at`; neither: the latest recoverable point. */
export const RestorePreviewQuerySchema = z.strictObject({
  repository: BackupRepositoryIdSchema,
  backup: BackupIdSchema.optional().meta({ description: 'Restore this backup.' }),
  at: TimestampSchema.optional().meta({
    description: 'Restore to this point in time. Neither backup nor at: the latest point.',
  }),
})

/** Codes of what ExponetDB cannot say about a recovery (C-30). */
export const RESTORE_NOT_KNOWN = [
  // Which rows were added, changed or deleted: ExponetDB reads no data.
  'changed_rows',
  // Anything done to the database without ExponetDB: tables, extensions, roles, databases.
  'changes_outside_exponetdb',
  // Known is when the last WAL file the node reported was copied; after a backlog its data is older.
  'archive_backlog',
  // No copy the node reported could be matched to the listing of this repository.
  'archive_end_time',
  // WAL is missing after the backup began: how far the replay gets is open.
  'replay_past_gap',
  // The node could not list whether WAL is missing.
  'archive_gaps',
  // The ledgers of some other databases of the cluster were never read.
  'other_ledgers',
] as const

export const RestorePreviewSchema = z
  .object({
    targetId: TargetIdSchema,
    clusterId: ClusterIdSchema,
    repositoryId: BackupRepositoryIdSchema,
    backup: z.object({
      id: BackupIdSchema,
      finishedAt: TimestampSchema,
      sizeBytes: z.int().min(0).nullable(),
      verification: z.enum(['pending', 'passed', 'failed']),
    }),
    reaches: z
      .object({
        at: TimestampSchema,
        basis: z.string().meta({
          'x-extensible-enum': ['requested_time', 'last_known_copy', 'backup_end'],
        }),
        bound: z.string().meta({ 'x-extensible-enum': ['exact', 'last_known', 'at_least'] }),
      })
      .meta({
        description:
          'The point the copy reaches. exact: the requested time (a recovery that cannot reach it fails and leaves no usable copy). last_known: the archive to its end, given as the time of the last WAL copy the node reported; its data can be older and the repository can hold later WAL, so it bounds nothing. at_least: the end of the backup, when nothing measured says how far the archive leads beyond it.',
      }),
    missing: z.object({
      seconds: z.int().min(0).meta({
        description:
          'From reaches.at to calculatedAt: with last_known the time since that copy and no bound, with at_least the most. It grows for as long as the running database is written to.',
      }),
      uncertaintySeconds: z.int().min(0).nullable().meta({
        description:
          'The clock difference the node last reported; null when it was never measured.',
      }),
    }),
    archive: z.object({
      lastCopyAt: TimestampSchema.nullable().meta({
        description:
          'When the last WAL copy the node reported was made; the repository can hold later WAL. Null when no reported copy matches the listing of this repository.',
      }),
      listedAt: TimestampSchema.nullable(),
      continuous: z.boolean().nullable().meta({
        description:
          'Whether no WAL is missing since the backup began, by the last listing; null when that could not be listed.',
      }),
      failing: z.boolean().nullable().meta({
        description: 'Whether archiving was failing when the node last looked; null when unknown.',
      }),
      checkedAt: TimestampSchema.nullable(),
    }),
    window: z.object({ from: TimestampSchema, to: TimestampSchema }).nullable().meta({
      description:
        'The points in time a plan accepts, going by the last reading. The end is a copy time: a recovery to a point near it can still fail.',
    }),
    recorded: z
      .object({
        since: TimestampSchema.meta({
          description:
            'The requested time; otherwise the end of the backup, the last point surely in the copy.',
        }),
        migrations: z.object({
          items: z
            .array(
              z.object({
                migrationId: MigrationIdSchema,
                name: untrustedText(200, 'Migration name.'),
                change: z.enum(['applied', 'reverted']),
                at: TimestampSchema,
              }),
            )
            .max(50),
          total: z.int().min(0),
          observedAt: TimestampSchema.nullable().meta({
            description: "When the target's ledger was last read; null when never.",
          }),
        }),
        otherMigrations: z
          .object({
            total: z.int().min(0),
            unread: z.int().min(0).meta({
              description: 'Other registered databases whose ledger was never read.',
            }),
          })
          .meta({
            description: 'Migrations applied or reverted in the other databases of the cluster.',
          }),
        changes: z.object({
          items: z
            .array(
              z.object({
                kind: z.string().max(64),
                operationId: OperationIdSchema,
                outcome: z.string().meta({
                  'x-extensible-enum': ['applied', 'partially_applied', 'unknown', 'running'],
                }),
                at: TimestampSchema.meta({
                  description:
                    "When its run ended, or, while it runs, its last sign (ExponetDB's clock).",
                }),
              }),
            )
            .max(50),
          total: z.int().min(0),
        }),
      })
      .meta({
        description:
          'What ExponetDB itself changed after `since` (newest first): migrations, roles and passwords, extensions. Unless reaches.bound is exact, the copy may hold some of it.',
      }),
    otherDatabases: z.int().min(0).meta({
      description:
        'Other registered databases of the same cluster: a physical backup restores all of them to the same point.',
    }),
    duration: z
      .object({ seconds: z.int().min(0), drillAt: TimestampSchema.nullable() })
      .nullable()
      .meta({
        description: 'Measured by the last passed, counted drill; null when there is none.',
      }),
    notKnown: z.array(z.string().meta({ 'x-extensible-enum': RESTORE_NOT_KNOWN })).max(16),
    calculatedAt: TimestampSchema,
  })
  .meta({
    id: 'RestorePreview',
    description:
      'What a recovery would leave out, from measured and recorded facts only (C-30). Reading it changes nothing and plans nothing.',
  })

export const DrillSelectionSchema = z
  .union([
    z.strictObject({ kind: z.literal('latest') }),
    z.strictObject({ kind: z.literal('older') }),
    z.strictObject({ kind: z.literal('pitr_random') }),
    z.strictObject({ kind: z.literal('backup'), backupId: BackupIdSchema }),
    z.strictObject({ kind: z.literal('pitr'), at: TimestampSchema }),
  ])
  .meta({ id: 'DrillSelection' })

export const DrillPlanRequestSchema = z
  .strictObject({
    repositoryId: BackupRepositoryIdSchema,
    selection: DrillSelectionSchema,
    nodeId: NodeIdSchema.optional().meta({
      description: "Default: the cluster's own node; a drill always restores into scratch.",
    }),
    rowCounts: z
      .array(
        // The node's own rules (NodeCapRestoreExecuteArgs), so a bound it would refuse is refused
        // at planning, not after the run row exists (VC-004 review).
        z
          .strictObject({
            database: z.string().regex(/^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/),
            schema: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
            table: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
            min: z.int().min(0),
            max: z.int().min(0),
          })
          .refine((b) => b.min <= b.max, { message: 'min must not exceed max' }),
      )
      .max(32)
      .optional()
      .meta({
        description:
          'VC-004: the data check of the drill: each table of the restored cluster must hold between min and max rows (check row_counts). A drill without it passes on replay, probes and amcheck only, and says so.',
      }),
  })
  .meta({ id: 'DrillPlanRequest' })

export const RestoreCheckSchema = z
  .object({
    check: z.enum([
      'recovery_target_reached',
      'probe_simple',
      'probe_extended',
      'amcheck',
      'fingerprint',
      'ledger_head',
      'row_counts',
      'census',
      'databases_present',
      'source_comparison',
    ]),
    outcome: z.enum(['passed', 'failed', 'not_run', 'error']),
    detail: untrustedText(512, 'Redacted detail.').nullable(),
  })
  .meta({ id: 'RestoreCheck' })

/** What a restored cluster held, counted by the node: every table was read. */
export const RestoreCountsSchema = z
  .object({
    tables: z.int().min(0),
    rows: z.int().min(0),
    roles: z.int().min(0),
    databases: z
      .array(
        z.object({
          name: untrustedText(63, 'Database name.'),
          tables: z.int().min(0),
          emptyTables: z.int().min(0),
          rows: z.int().min(0),
          grants: z.int().min(0),
          policies: z.int().min(0),
        }),
      )
      .max(256),
  })
  .meta({ id: 'RestoreCounts' })

/** What a drill restored, held against the running source cluster (restore.md §4). */
export const DrillComparisonSchema = z
  .object({
    outcome: z.enum(['passed', 'failed', 'not_run', 'error']),
    detail: untrustedText(512, 'Redacted detail.').nullable(),
    host: z.enum(['source', 'other']).meta({
      description:
        "Where the drill ran. source: on the cluster's own server, so it does not prove that the loss of that server can be survived.",
    }),
    provesServerLoss: z.boolean().optional().meta({
      description:
        "Whether a passed drill proves that the backup survives the loss of the cluster's server: it ran on another one, from a repository registered at a storage provider. false also where the repository may be on the cluster's server (posix, s3_compatible). Left out by drills from before it was recorded.",
    }),
    source: z
      .object({
        observedAt: TimestampSchema,
        tables: z.int().min(0),
        estimatedRows: z.int().min(0),
        roles: z.int().min(0),
        databases: z
          .array(
            z.object({
              name: untrustedText(63, 'Database name.'),
              tables: z.int().min(0),
              estimatedRows: z.int().min(0),
              grants: z.int().min(0),
              policies: z.int().min(0),
            }),
          )
          .max(256),
      })
      .nullable()
      .meta({
        description:
          "What the source cluster held then; its rows are PostgreSQL's own estimate. null: it could not be read.",
      }),
  })
  .meta({ id: 'DrillComparison' })

export const RestoreSchema = z
  .object({
    id: RestoreIdSchema,
    clusterId: ClusterIdSchema,
    targetId: TargetIdSchema.nullable(),
    purpose: RestorePurposeSchema,
    state: RestoreStateSchema,
    source: z.object({
      repositoryId: BackupRepositoryIdSchema,
      backupId: BackupIdSchema.nullable(),
      pointInTime: TimestampSchema.nullable(),
      timeline: z.int().min(1).nullable(),
      walFrom: z.string().max(17).nullable(),
      walTo: z.string().max(17).nullable(),
    }),
    destination: z.object({
      kind: z.enum(['scratch', 'new_cluster']),
      nodeId: NodeIdSchema,
      runId: EngineRunIdSchema.nullable().meta({
        description:
          'The scratch directory is named by the run, chosen by the node; its path is never shown.',
      }),
      port: z.int().min(1024).max(65535).nullable(),
    }),
    phases: z
      .array(
        z.object({
          name: z.enum(['prepare', 'restore', 'recover', 'verify', 'discard']),
          startedAt: TimestampSchema.nullable(),
          finishedAt: TimestampSchema.nullable(),
          outcome: z.enum(['pending', 'running', 'passed', 'failed', 'skipped']),
        }),
      )
      .max(8),
    checks: z.array(RestoreCheckSchema).max(16),
    /** Additive; null: nothing was counted. */
    counts: RestoreCountsSchema.nullable().optional(),
    planId: PlanIdSchema,
    operationId: OperationIdSchema.nullable(),
    createdAt: TimestampSchema,
    finishedAt: TimestampSchema.nullable(),
  })
  .meta({ id: 'Restore' })

export const DrillSchema = z
  .object({
    id: DrillIdSchema,
    clusterId: ClusterIdSchema,
    restoreId: RestoreIdSchema.nullable(),
    repositoryId: BackupRepositoryIdSchema,
    selection: z.enum(['latest', 'older', 'pitr_random', 'backup', 'pitr']),
    mode: z.enum(['control_plane', 'offline_runbook']).meta({
      description:
        'offline_runbook: a person ran the generated runbook with the Control Plane stopped (C-35) and recorded the result afterwards: an attestation, labeled as such.',
    }),
    outcome: z.enum(['pending', 'passed', 'failed', 'aborted', 'attested']),
    measuredRtoSeconds: z.int().min(0).nullable(),
    /** Additive; null: nothing was counted, so the drill proves no data. */
    counts: RestoreCountsSchema.nullable().optional(),
    /** Additive; null: the drill was not compared with its source cluster. */
    comparison: DrillComparisonSchema.nullable().optional(),
    startedAt: TimestampSchema.nullable(),
    finishedAt: TimestampSchema.nullable(),
  })
  .meta({ id: 'Drill' })

export const OfflineDrillRecordRequestSchema = z
  .strictObject({
    repositoryId: BackupRepositoryIdSchema,
    runbookDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    restoredAt: TimestampSchema,
    durationSeconds: z
      .int()
      .min(1)
      .max(30 * 86400),
    outcome: z.enum(['passed', 'failed']),
    notes: untrustedText(4000, 'What was run, where, and what was checked (no secrets).'),
  })
  .meta({ id: 'OfflineDrillRecordRequest' })

// ----- lists -----

const listOf = <T extends z.ZodType>(id: string, item: T, key: string) =>
  z
    .object({
      clusterId: ClusterIdSchema,
      [key]: z.array(item).max(200),
      nextCursor: z.string().max(512).nullable(),
      source: z.literal('control_store'),
      observedAt: TimestampSchema,
    })
    .meta({ id })

export const RestoreListSchema = listOf('RestoreList', RestoreSchema, 'restores')
export const DrillListSchema = listOf('DrillList', DrillSchema, 'drills')
export const EngineRunListSchema = listOf('EngineRunList', EngineRunSchema, 'runs')

/** One cluster's protection, for the fleet's backups page and the overview slot. */
export const BackupOverviewItemSchema = z
  .object({
    clusterId: ClusterIdSchema,
    serverId: ServerIdSchema.nullable(),
    displayName: untrustedText(128, 'Cluster display name.'),
    managementMode: z.enum(['agent', 'external']),
    repositories: z.int().min(0),
    protection: BackupProtectionSchema,
  })
  .meta({ id: 'BackupOverviewItem' })

export const BackupOverviewSchema = z
  .object({
    clusters: z.array(BackupOverviewItemSchema).max(200),
    counts: z.object({
      protected: z.int().min(0),
      atRisk: z.int().min(0),
      unprotected: z.int().min(0),
      unproven: z.int().min(0),
      unknown: z.int().min(0),
    }),
    nextCursor: z.string().max(512).nullable(),
    source: z.literal('inferred'),
    observedAt: TimestampSchema,
  })
  .meta({
    id: 'BackupOverview',
    description:
      'Protection per cluster computed from the catalog mirror; counts cover every cluster the caller may read, the list is a page.',
  })

/**
 * The backup engine's dependencies of a server or a cluster, for retirement
 * (registry.md §4.4, the UI/UX session's port): what binds it and why. A
 * provider that cannot tell answers `unknown`, which blocks. Names are never
 * bucket names, prefixes or keys: only ExponetDB ids and states.
 */
export const BackupDependencySchema = z
  .object({
    kind: z.enum([
      'repository',
      'policy',
      'engine_run',
      'restore',
      'drill',
      'lock_retention',
      'wal_chain',
      'unreadable',
    ]),
    id: z.string().max(64).nullable(),
    state: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  })
  .meta({ id: 'BackupDependency' })

export type BackupRepositoryAdoptRequest = z.infer<typeof BackupRepositoryAdoptRequestSchema>
export type BackupPolicyBody = z.infer<typeof BackupPolicyBodySchema>
export type RestorePlanRequest = z.infer<typeof RestorePlanRequestSchema>
export type RestorePreview = z.infer<typeof RestorePreviewSchema>
export type DrillPlanRequest = z.infer<typeof DrillPlanRequestSchema>
export type BackupProtection = z.infer<typeof BackupProtectionSchema>
export type DrillComparison = z.infer<typeof DrillComparisonSchema>
export type RestoreCounts = z.infer<typeof RestoreCountsSchema>
export type BackupDependency = z.infer<typeof BackupDependencySchema>

/** The generated offline runbook (ADR-0038 §6): plain POSIX shell with placeholders, no secret. */
export const RestoreRunbookSchema = z
  .object({
    clusterId: ClusterIdSchema,
    repositoryId: BackupRepositoryIdSchema,
    repositoryRevision: z.int().min(1),
    filename: z.string().regex(/^exponetdb-restore-[a-z0-9_-]{1,80}\.sh$/),
    digest: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .meta({
        description:
          'sha256 of the script bytes; the same record revision always gives the same script.',
      }),
    script: z.string().max(65536).meta({
      description:
        'The runbook. It names engine, version, endpoint, bucket, prefix, stanza and repository index of the record, and reads every secret from files the operator supplies from the offline material.',
    }),
    placeholders: z
      .array(
        z.object({
          name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
          meaning: z.string().max(256),
        }),
      )
      .max(16),
    generatedAt: TimestampSchema,
  })
  .meta({ id: 'RestoreRunbook' })

export type BackupRepository = z.infer<typeof BackupRepositorySchema>
export type BackupEntry = z.infer<typeof BackupEntrySchema>
export type BackupCheck = z.infer<typeof BackupCheckSchema>
export type WalCoverage = z.infer<typeof WalCoverageSchema>
export type EngineRun = z.infer<typeof EngineRunSchema>
export type Restore = z.infer<typeof RestoreSchema>
export type Drill = z.infer<typeof DrillSchema>
export type BackupOverview = z.infer<typeof BackupOverviewSchema>
export type BackupRepositoryOwnershipRequest = z.infer<
  typeof BackupRepositoryOwnershipRequestSchema
>
export type BackupRepositoryRetireRequest = z.infer<typeof BackupRepositoryRetireRequestSchema>
export type BackupRepositoryCheckRequest = z.infer<typeof BackupRepositoryCheckRequestSchema>
export type BackupRepositoryOfflineKeyAttestRequest = z.infer<
  typeof BackupRepositoryOfflineKeyAttestRequestSchema
>
export type OfflineDrillRecordRequest = z.infer<typeof OfflineDrillRecordRequestSchema>
export type RestoreRunbook = z.infer<typeof RestoreRunbookSchema>
export type BackupRepositoryList = z.infer<typeof BackupRepositoryListSchema>
export type BackupPolicyView = z.infer<typeof BackupPolicyViewSchema>
export type EngineRunList = z.infer<typeof EngineRunListSchema>
export type RestoreList = z.infer<typeof RestoreListSchema>
export type DrillList = z.infer<typeof DrillListSchema>

/** The body of `POST /clusters/{clusterId}/backup-runs`. */
export const BackupRunRequestSchema = z.strictObject({
  repositoryId: BackupRepositoryIdSchema,
  kind: z.enum(['full', 'differential', 'incremental', 'logical']),
})
export type BackupRunRequest = z.infer<typeof BackupRunRequestSchema>
