import * as z from 'zod'
import { JobIdSchema, Sha256DigestSchema, TimestampSchema, untrustedText } from '../common.ts'
import {
  Base64UrlSchema,
  HostPathSchema,
  KeyIdSchema,
  LocalClusterNameSchema,
  PublicKeySchema,
  SemverSchema,
  SystemIdentifierSchema,
} from './primitives.ts'

/**
 * The capability catalog of Wave 5 ([capabilities.md](../../../../exponetdb-docs/07-node-agent/capabilities.md),
 * scope in the G5 record §2). Every capability has closed argument and result
 * schemas: the agent refuses a job whose `args` do not match exactly
 * (`args_invalid`, protocol.md §4.2 step 6), and the worker refuses a result
 * that does not match. No argument is a command, a script, SQL text or a path
 * chosen by the Control Plane; every value is typed. Names and values that
 * come from PostgreSQL or the host are untrusted text (C-26).
 *
 * Wave 9 Part B adds the backup and restore capabilities (ADR-0037): short
 * jobs that read the engine catalog and start, observe and stop supervised
 * engine runs, never a command, path or option from the Control Plane.
 * `packages.apply_update` and `postgres.databases.apply` are not in this
 * catalog; the agent answers `capability_unsupported` for them.
 */

// ----- shared parts -----

/**
 * The local PostgreSQL instance a job acts on. The agent maps `localName` to
 * its instance and refuses the job unless the instance's system identifier
 * equals `systemIdentifier` (`precondition_failed`, protocol.md §4.2 step 7).
 */
export const ClusterRefSchema = z
  .strictObject({ localName: LocalClusterNameSchema, systemIdentifier: SystemIdentifierSchema })
  .meta({ id: 'NodeClusterRef' })

/** A value sealed to the node (`ns1`, protocol.md §7.6); never plaintext. */
export const SealedValueSchema = z
  .strictObject({
    ns1: z.strictObject({
      enc: Base64UrlSchema(32),
      ct: z
        .string()
        .min(22)
        .max(4096)
        .regex(/^[A-Za-z0-9_-]+$/)
        .meta({ description: 'Ciphertext and 16-byte tag, base64url.' }),
    }),
  })
  .meta({ id: 'NodeSealedValue', description: 'HPKE ns1 to the node encryption key.' })

/** A PostgreSQL identifier ExponetDB manages: lowercase ASCII, at most 63 bytes. */
const ManagedNameSchema = z.string().regex(/^[a-z_][a-z0-9_$-]{0,62}$/)
/** A configuration parameter name (`name` or `extension.name`). */
const ParameterNameSchema = z.string().regex(/^[a-z_][a-z0-9_]{0,62}(\.[a-z_][a-z0-9_]{0,62})?$/)

/**
 * Parameters ExponetDB never writes, in a fragment or as a role setting
 * (Phase 4 review): file directives, parameters that run programs, load code
 * or name paths, connection strings, and the socket and port the operator's
 * instance mapping depends on. Writing them would let a signed job run
 * commands or move files on the node. The transaction-state parameters
 * (`transaction_isolation`, `transaction_read_only`,
 * `transaction_deferrable`) are no defaults: a line of one never runs, so
 * desired state uses the `default_transaction_*` parameters (G6 finding A3). The Go agent applies the same rule;
 * both are checked against `tooling/fixtures/node-parameters/denied.json`.
 */
export const DENIED_PARAMETERS = {
  names: [
    'include',
    'include_dir',
    'include_if_exists',
    'data_directory',
    'config_file',
    'hba_file',
    'ident_file',
    'external_pid_file',
    'event_source',
    'log_filename',
    'port',
    'allow_system_table_mods',
    'session_replication_role',
    // The state of the current transaction, not a default: a file or role
    // line of one never runs (G6 finding A3). Desired state names
    // default_transaction_isolation, _read_only or _deferrable instead.
    'transaction_isolation',
    'transaction_read_only',
    'transaction_deferrable',
  ],
  prefixes: ['unix_socket_', 'plperl.', 'pltcl.', 'pltclu.', 'plpython'],
  suffixes: [
    '_command',
    '_file',
    '_files',
    '_directory',
    '_directories',
    '_dir',
    '_library',
    '_libraries',
    '_path',
    '_conninfo',
    '_keyfile',
    '_provider',
  ],
  except: ['search_path'],
} as const

/** Whether ExponetDB may write the parameter (see {@link DENIED_PARAMETERS}). */
export function isManagedParameterName(name: string): boolean {
  const d = DENIED_PARAMETERS
  if ((d.except as readonly string[]).includes(name)) {
    return true
  }
  return !(
    (d.names as readonly string[]).includes(name) ||
    d.prefixes.some((p) => name.startsWith(p)) ||
    d.suffixes.some((x) => name.endsWith(x))
  )
}

/** A parameter name ExponetDB writes: the pattern and {@link isManagedParameterName}. */
const ManagedParameterNameSchema = ParameterNameSchema.refine(isManagedParameterName, {
  message:
    'a parameter ExponetDB never writes (a directive, command, library, path or socket, or the state of the current transaction: use default_transaction_isolation, default_transaction_read_only or default_transaction_deferrable)',
})
/** A configuration value: one line, no control characters (it is written into a file). */
const ParameterValueSchema = z
  .string()
  .max(1024)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused on purpose
  .regex(/^[^\x00-\x1f\x7f]*$/)
const ExtensionNameSchema = z.string().regex(/^[a-z_][a-z0-9_-]{0,62}$/)
const ExtensionVersionSchema = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/)
const LsnSchema = z.string().regex(/^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/)
/** A lowercase DNS name; patterns here stay within RE2, which the Go agent uses. */
export const DnsNameSchema = z
  .string()
  .max(253)
  .regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/)
const NameText = untrustedText(256, 'A name read from PostgreSQL or the host.')
const CountSchema = z.int().min(0)
const BytesSchema = z.int().min(0)
const PercentSchema = z.number().min(0).max(100)

// ----- confidentiality (Wave 5 correction F1, capabilities.md §6) -----

/**
 * A digest keyed by a secret that never leaves the node (`kd1`: HMAC-SHA-256
 * over a purpose label and the canonical content; capabilities.md §6). Two
 * values of the same field from the same node are equal exactly when the
 * content is; nobody off the node can test a guessed content against one. A
 * digest over state that may hold a value the node withholds is always keyed:
 * a plain sha256 there would confirm a guessed secret.
 */
export const KeyedDigestSchema = z
  .string()
  .regex(/^kd1:[0-9a-f]{64}$/)
  .meta({ description: 'kd1:<hex>, HMAC-SHA-256 under a key that never leaves the node.' })

/** Why a node did not export a value (capabilities.md §6). */
export const WITHHELD_REASONS = ['secret', 'unclassified'] as const

/**
 * A value the node read but does not export: `secret` for a value whose kind
 * holds credentials (a connection string, a command, a password option),
 * `unclassified` for one whose safety the node cannot establish (an unknown
 * or extension parameter of free text, a value that does not parse as its
 * type, an error message that may quote a file). Never the same as null
 * (no value) or as a value that was read and shown.
 */
export const WithheldValueSchema = z
  .strictObject({ withheld: z.enum(WITHHELD_REASONS) })
  .meta({ id: 'NodeWithheldValue', description: 'A value the node read and did not export.' })

/** Host text the node shows only when its export class establishes that it is safe. */
function shownOrWithheld(maxLength: number, description: string) {
  return z.union([untrustedText(maxLength, description), WithheldValueSchema])
}

/**
 * A configuration or pg_hba line PostgreSQL refused. The message is shown only
 * when it is one of PostgreSQL's fixed messages; a message that can quote the
 * file (an included file name, a token of the line) is withheld.
 */
const ShownFileErrorSchema = z
  .strictObject({
    sourcefile: untrustedText(4096, 'Configuration file.').nullable(),
    sourceline: z.int().min(0).nullable(),
    error: shownOrWithheld(
      1024,
      'The error PostgreSQL reports for the line, when it is fixed text.',
    ),
  })
  .meta({ id: 'NodeShownFileError' })

const MountSchema = z
  .strictObject({
    path: HostPathSchema,
    usedBytes: BytesSchema,
    totalBytes: BytesSchema,
    inodesUsedPercent: PercentSchema,
  })
  .meta({ id: 'NodeMount' })

const NoArgsSchema = (id: string) => z.strictObject({}).meta({ id })

// ----- PostgreSQL service -----

const PostgresStatusArgs = z.strictObject({ cluster: ClusterRefSchema }).meta({
  id: 'NodeCapPostgresStatusArgs',
})
const PostgresStatusResult = z
  .strictObject({
    running: z.boolean(),
    acceptingConnections: z.boolean(),
    version: untrustedText(64, 'server_version').nullable(),
    postmasterStartTime: TimestampSchema.nullable(),
    inRecovery: z.boolean().nullable(),
    dataDirectory: HostPathSchema,
  })
  .meta({ id: 'NodeCapPostgresStatusResult' })

const PostgresReloadArgs = z.strictObject({ cluster: ClusterRefSchema }).meta({
  id: 'NodeCapPostgresReloadArgs',
})
const PostgresReloadResult2 = z
  .strictObject({
    reloadedAt: TimestampSchema,
    pendingRestart: z.array(ParameterNameSchema).max(512),
    fileErrors: z.array(ShownFileErrorSchema).max(64),
  })
  .meta({ id: 'NodeCapPostgresReloadResult2' })

const PostgresRestartPlanArgs = z.strictObject({ cluster: ClusterRefSchema }).meta({
  id: 'NodeCapPostgresRestartPlanArgs',
})
/**
 * `postgres.restart.plan@2` (Wave 5 correction review of F1): connections
 * are counted per role only; `@1` also exported each client's
 * `application_name`, a text the client chooses.
 */
const PostgresRestartPlanResult2 = z
  .strictObject({
    shutdownMode: z.literal('fast'),
    pendingRestart: z.array(ParameterNameSchema).max(512),
    connections: z
      .array(
        z.strictObject({
          role: NameText.nullable(),
          count: CountSchema,
        }),
      )
      .max(256),
    activeBackups: CountSchema,
    activeMaintenance: CountSchema,
    replicationSlots: z.array(z.strictObject({ name: NameText, active: z.boolean() })).max(64),
  })
  .meta({ id: 'NodeCapPostgresRestartPlanResult2' })

const PostgresRestartArgs = z
  .strictObject({ cluster: ClusterRefSchema, shutdownMode: z.literal('fast') })
  .meta({ id: 'NodeCapPostgresRestartArgs' })
const PostgresRestartResult = z
  .strictObject({
    postmasterStartTimeBefore: TimestampSchema,
    postmasterStartTimeAfter: TimestampSchema,
    acceptingConnections: z.boolean(),
    version: untrustedText(64, 'server_version'),
    pendingRestart: z.array(ParameterNameSchema).max(512),
  })
  .meta({ id: 'NodeCapPostgresRestartResult' })

// ----- configuration (OD-20: an ExponetDB-managed include fragment) -----

const ConfigInspectArgs = z.strictObject({ cluster: ClusterRefSchema }).meta({
  id: 'NodeCapConfigInspectArgs',
})

/** One planned parameter change of the managed fragment. */
export const ConfigChangeSchema = z.strictObject({
  name: ManagedParameterNameSchema,
  value: ParameterValueSchema.nullable().meta({
    description: 'null removes the parameter from the managed fragment.',
  }),
})

/** Each parameter is named once (Wave 5 correction review): the fragment keeps one value. */
function namedOnce(changes: readonly { readonly name: string }[]): boolean {
  return new Set(changes.map((c) => c.name)).size === changes.length
}

const ConfigPlanArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    changes: z
      .array(ConfigChangeSchema)
      .min(1)
      .max(128)
      .refine(namedOnce, { message: 'each parameter is named once' }),
  })
  .meta({ id: 'NodeCapConfigPlanArgs' })

// The @2 configuration capabilities (Wave 5 correction F1): values by export
// class, keyed digests, and an apply that changes only the named parameters
// of the managed fragment on the host, so an unchanged value never travels.

const ManagedInclude2Schema = z
  .strictObject({
    path: HostPathSchema,
    present: z.boolean().meta({ description: 'The fragment file exists.' }),
    included: z
      .boolean()
      .meta({ description: 'postgresql.conf includes the fragment (OD-20 bootstrap need).' }),
    digest: KeyedDigestSchema.nullable().meta({
      description: "The fragment file's digest, keyed by the root helper; apply binds it.",
    }),
  })
  .meta({ id: 'NodeManagedInclude2' })

const ConfigInspectResult2 = z
  .strictObject({
    configVersion: KeyedDigestSchema.meta({
      description:
        'Keyed digest over every inspected pg_settings and pg_file_settings row, withheld values included (a change of a withheld value changes it); plans bind it.',
    }),
    settings: z
      .array(
        z.strictObject({
          name: NameText,
          setting: shownOrWithheld(4096, 'pg_settings.setting by export class.').nullable(),
          unit: untrustedText(16, 'pg_settings.unit').nullable(),
          source: untrustedText(64, 'pg_settings.source'),
          sourcefile: untrustedText(4096, 'pg_settings.sourcefile').nullable(),
          sourceline: z.int().min(0).nullable(),
          context: untrustedText(32, 'pg_settings.context'),
          vartype: untrustedText(16, 'pg_settings.vartype'),
          pendingRestart: z.boolean(),
        }),
      )
      .max(2048),
    fileSettings: z
      .array(
        z.strictObject({
          sourcefile: untrustedText(4096, 'pg_file_settings.sourcefile').nullable(),
          sourceline: z.int().min(0).nullable(),
          seqno: z.int().min(0).nullable(),
          name: NameText.nullable(),
          setting: shownOrWithheld(4096, 'The value as written, by export class.').nullable(),
          applied: z.boolean(),
          error: shownOrWithheld(1024, 'pg_file_settings.error when it is fixed text.').nullable(),
        }),
      )
      .max(4096),
    managedInclude: ManagedInclude2Schema,
  })
  .meta({ id: 'NodeCapConfigInspectResult2' })

const ConfigPlanResult2 = z
  .strictObject({
    configVersion: KeyedDigestSchema,
    managedInclude: ManagedInclude2Schema,
    parameters: z
      .array(
        z.strictObject({
          name: ParameterNameSchema,
          valid: z.boolean(),
          invalidReason: z
            .enum(['unknown_parameter', 'invalid_value', 'out_of_range', 'not_settable_in_file'])
            .nullable(),
          current: shownOrWithheld(4096, 'The current value by export class.').nullable(),
          currentSource: untrustedText(64, 'pg_settings.source').nullable(),
          currentSourcefile: untrustedText(4096, 'pg_settings.sourcefile').nullable(),
          context: untrustedText(32, 'pg_settings.context').nullable(),
          effect: z.enum(['none', 'reload', 'restart']).meta({
            description:
              'none only when the current value is shown and equals the request; a withheld value is never compared.',
          }),
          conflict: z
            .enum(['auto_conf_overrides', 'later_file_overrides', 'source_overrides'])
            .nullable()
            .meta({
              description:
                'A value that wins over the managed fragment: postgresql.auto.conf, a later file, or a source that outranks every file for the whole server (the command line, ALTER ROLE ALL; Wave 5 correction review).',
            }),
          managed: z
            .strictObject({
              state: z.enum(['absent', 'requested', 'other', 'held']).meta({
                description:
                  "The managed fragment's last line for the parameter: none, exactly the requested value, or another value (compared on the host; the value is not exported); held: a value its export class withholds, never compared, so a guess is never confirmed (Wave 5 correction review).",
              }),
              applied: z.boolean().nullable().meta({
                description:
                  'pg_file_settings.applied of that line (the files as they are now; proves no reload); null when absent.',
              }),
              error: z.boolean().meta({
                description:
                  'PostgreSQL reports an error for that line, other than waiting for a restart.',
              }),
              loaded: z.boolean().nullable().meta({
                description:
                  "pg_settings names exactly this line as the source of the running value; for a restart-only parameter: the server runs this line's value. False when another line or a source that outranks every file for the whole server (the command line, ALTER ROLE ALL) sets it; null when absent, when pg_settings does not show the parameter (a custom placeholder) or when a role, database, client or session value of the agent's session hides the server's source. Proves no reload: a rewrite in place keeps the line (Wave 5 correction review).",
              }),
              pendingRestart: z.boolean().meta({
                description:
                  'The line waits for a restart (PostgreSQL: setting could not be applied, pending_restart), also before a reload; never when a source that outranks every file sets the parameter.',
              }),
            })
            .meta({ description: 'What the managed fragment holds for the requested value.' }),
        }),
      )
      .max(128),
  })
  .meta({ id: 'NodeCapConfigPlanResult2' })

const ConfigApplyArgs2 = z
  .strictObject({
    cluster: ClusterRefSchema,
    changes: z
      .array(ConfigChangeSchema)
      .min(1)
      .max(128)
      .refine(namedOnce, { message: 'each parameter is named once' })
      .meta({
        description:
          'The parameters the plan changes, in order; every other line of the managed fragment stays as it is on the host.',
      }),
    expectedFragmentDigest: KeyedDigestSchema.nullable().meta({
      description:
        'The fragment the plan saw (keyed by the root helper); null when there was none. Otherwise precondition_failed.',
    }),
    configVersion: KeyedDigestSchema,
    reload: z.boolean(),
  })
  .meta({ id: 'NodeCapConfigApplyArgs2' })
const ConfigApplyResult2 = z
  .strictObject({
    fragmentDigest: KeyedDigestSchema,
    previousFragmentDigest: KeyedDigestSchema.nullable(),
    reloaded: z.boolean(),
    pendingRestart: z.array(ParameterNameSchema).max(512),
    fileErrors: z.array(ShownFileErrorSchema).max(64),
  })
  .meta({ id: 'NodeCapConfigApplyResult2' })

// ----- pg_hba -----

const HbaInspectArgs = z.strictObject({ cluster: ClusterRefSchema }).meta({
  id: 'NodeCapHbaInspectArgs',
})

const AddressSchema = z
  .string()
  .regex(
    /^(all|samehost|samenet|([0-9]{1,3}\.){3}[0-9]{1,3}\/[0-9]{1,2}|[0-9a-f:]{2,39}\/[0-9]{1,3})$/,
  )
  .meta({ description: 'A CIDR address, all, samehost or samenet.' })

export const ProtectedAccessSchema = z
  .strictObject({
    role: ManagedNameSchema,
    database: ManagedNameSchema,
    address: z
      .string()
      .regex(/^(local|([0-9]{1,3}\.){3}[0-9]{1,3}|[0-9a-f:]{2,39})$/)
      .meta({ description: 'A single client address, or local for the Unix socket.' }),
    method: z.enum(['scram-sha-256', 'peer']),
  })
  .meta({ id: 'NodeHbaProtectedAccess' })

/** One rule of the ExponetDB-managed pg_hba block. */
export const HbaRuleSchema = z
  .strictObject({
    type: z.enum(['local', 'hostssl']),
    database: z
      .array(ManagedNameSchema)
      .min(1)
      .max(16)
      .meta({ description: 'Names; all is the pg_hba keyword.' }),
    user: z
      .array(ManagedNameSchema)
      .min(1)
      .max(16)
      .meta({ description: 'Names; all is the pg_hba keyword.' }),
    address: AddressSchema.nullable().meta({ description: 'null for local rules.' }),
    method: z.enum(['scram-sha-256', 'peer', 'reject']),
    map: ManagedNameSchema.nullable().meta({ description: 'peer only: the ident map.' }),
  })
  .superRefine((rule, ctx) => {
    if ((rule.type === 'local') !== (rule.address === null)) {
      ctx.addIssue({
        code: 'custom',
        message: 'local rules have no address; hostssl rules need one',
      })
    }
    if (rule.map !== null && rule.method !== 'peer') {
      ctx.addIssue({ code: 'custom', message: 'only peer rules take a map' })
    }
    if (rule.method === 'peer' && rule.type !== 'local') {
      ctx.addIssue({ code: 'custom', message: 'peer is for local rules only' })
    }
  })

// The @2 pg_hba capabilities (Wave 5 correction F1): a foreign rule's options
// can hold ldapbindpasswd or radiussecrets (pg_hba_file_rules shows them), and
// an error can quote a token of the line.

const HbaInspectResult2 = z
  .strictObject({
    hbaFile: HostPathSchema,
    fileDigest: KeyedDigestSchema.meta({
      description: "pg_hba.conf's digest, keyed by the root helper; apply binds it.",
    }),
    managedBlock: z.strictObject({
      present: z.boolean(),
      digest: KeyedDigestSchema.nullable(),
      lineCount: CountSchema,
    }),
    rules: z
      .array(
        z.strictObject({
          lineNumber: z.int().min(1).nullable(),
          type: untrustedText(16, 'pg_hba_file_rules.type').nullable(),
          database: z.array(NameText).max(64),
          userName: z.array(NameText).max(64),
          address: untrustedText(256, 'pg_hba_file_rules.address').nullable(),
          netmask: untrustedText(64, 'pg_hba_file_rules.netmask').nullable(),
          authMethod: untrustedText(32, 'pg_hba_file_rules.auth_method').nullable(),
          options: z
            .array(
              z.strictObject({
                name: untrustedText(64, 'The option name.'),
                value: shownOrWithheld(512, 'The option value by export class.'),
              }),
            )
            .max(32),
          managed: z.boolean().meta({ description: 'Inside the ExponetDB-managed block.' }),
          error: shownOrWithheld(1024, 'pg_hba_file_rules.error when it is fixed text.').nullable(),
        }),
      )
      .max(1024),
  })
  .meta({ id: 'NodeCapHbaInspectResult2' })

const HbaApplyArgs2 = z
  .strictObject({
    cluster: ClusterRefSchema,
    managedRules: z
      .array(HbaRuleSchema)
      .max(64)
      .meta({ description: 'The complete content of the managed block, in order.' }),
    expectedFileDigest: KeyedDigestSchema.meta({
      description: 'The pg_hba.conf the plan saw (keyed by the root helper).',
    }),
    protectedAccess: z.array(ProtectedAccessSchema).min(1).max(64),
  })
  .meta({ id: 'NodeCapHbaApplyArgs2' })
const HbaApplyResult2 = z
  .strictObject({
    fileDigest: KeyedDigestSchema,
    previousFileDigest: KeyedDigestSchema,
    reloaded: z.boolean(),
    ruleErrors: z.array(ShownFileErrorSchema).max(64),
    protectedAccess: z
      .array(z.strictObject({ access: ProtectedAccessSchema, matchedLine: z.int().min(1) }))
      .max(65),
  })
  .meta({ id: 'NodeCapHbaApplyResult2' })

// ----- TLS (OD-17: the key is generated on the host; the worker holds the CA) -----

const CertificateSummarySchema = z
  .strictObject({
    fingerprint: Sha256DigestSchema.meta({ description: 'sha256 of the DER certificate.' }),
    subject: untrustedText(1024, 'Subject distinguished name.'),
    issuer: untrustedText(1024, 'Issuer distinguished name.'),
    dnsNames: z.array(untrustedText(253, 'A DNS name SAN.')).max(32),
    ipAddresses: z.array(untrustedText(45, 'An IP address SAN.')).max(32),
    notBefore: TimestampSchema,
    notAfter: TimestampSchema,
    keyType: untrustedText(32, 'Key algorithm and size.'),
  })
  .meta({ id: 'NodeCertificateSummary' })

const TlsInspectArgs = z.strictObject({ cluster: ClusterRefSchema }).meta({
  id: 'NodeCapTlsInspectArgs',
})
const TlsInspectResult = z
  .strictObject({
    ssl: z.boolean(),
    minProtocolVersion: untrustedText(16, 'ssl_min_protocol_version').nullable(),
    certificate: CertificateSummarySchema.nullable(),
  })
  .meta({ id: 'NodeCapTlsInspectResult' })

const StagingIdSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/)

const TlsPlanArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    dnsNames: z.array(DnsNameSchema).max(8),
    ipAddresses: z
      .array(z.string().regex(/^(([0-9]{1,3}\.){3}[0-9]{1,3}|[0-9a-f:]{2,39})$/))
      .max(8),
  })
  .meta({ id: 'NodeCapTlsPlanArgs' })
const TlsPlanResult = z
  .strictObject({
    stagingId: StagingIdSchema.meta({ description: 'Names the staged key on the host.' }),
    publicKey: Base64UrlSchema(65).meta({
      description: 'P-256 public key, uncompressed point (65 bytes), base64url.',
    }),
    proof: Base64UrlSchema(64).meta({
      description:
        'ECDSA P-256 SHA-256 (r || s) over JCS({purpose: "exponetdb/pgtls-pop/v1", jobId, publicKey}).',
    }),
  })
  .meta({ id: 'NodeCapTlsPlanResult' })

const TlsRotateArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    stagingId: StagingIdSchema,
    publicKey: Base64UrlSchema(65),
    certificateChain: z
      .array(
        z
          .string()
          .min(1)
          .max(8192)
          .regex(/^[A-Za-z0-9_-]+$/),
      )
      .min(1)
      .max(3)
      .meta({ description: 'DER certificates, base64url: the server certificate first.' }),
    expectedCurrentFingerprint: Sha256DigestSchema.nullable(),
  })
  .meta({ id: 'NodeCapTlsRotateArgs' })
const TlsRotateResult = z
  .strictObject({
    fingerprint: Sha256DigestSchema,
    previousFingerprint: Sha256DigestSchema.nullable(),
    notAfter: TimestampSchema,
    reloaded: z.boolean(),
    presentedFingerprint: Sha256DigestSchema.meta({
      description: 'What a fresh TLS connection to the instance presented after the reload.',
    }),
  })
  .meta({ id: 'NodeCapTlsRotateResult' })

// ----- roles (credentials-and-roles.md §4, §5) -----

const RoleAttributesSchema = z
  .strictObject({
    login: z.boolean().nullable(),
    inherit: z.boolean().nullable(),
    createdb: z.boolean().nullable(),
    createrole: z.boolean().nullable(),
    replication: z.boolean().nullable(),
    bypassrls: z.boolean().nullable(),
    connectionLimit: z.int().min(-1).max(100000).nullable(),
  })
  .meta({
    id: 'NodeRoleAttributes',
    description: 'null leaves an attribute as it is. SUPERUSER is never set by a capability.',
  })

const RolesPlanArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    roles: z
      .array(
        z.strictObject({
          name: ManagedNameSchema,
          attributes: RoleAttributesSchema,
          memberOf: z
            .array(
              z.strictObject({
                role: ManagedNameSchema,
                admin: z.boolean(),
                inherit: z.boolean(),
                set: z.boolean(),
              }),
            )
            .max(64),
          settings: z
            .array(
              z.strictObject({
                name: ManagedParameterNameSchema,
                value: ParameterValueSchema,
                database: ManagedNameSchema.nullable(),
              }),
            )
            .max(64),
          passwordChange: z.boolean().meta({
            description: 'A new verifier will be installed; the verifier is never in a plan.',
          }),
        }),
      )
      .max(512)
      .meta({
        description: 'The desired roles of an exponetdb.roles/v1 manifest, without verifiers.',
      }),
  })
  .meta({ id: 'NodeCapRolesPlanArgs' })
const RolesPlanResult = z
  .strictObject({
    rolesDigest: Sha256DigestSchema,
    changes: z
      .array(
        z.strictObject({
          change: z.enum([
            'create_role',
            'alter_role',
            'set_password',
            'grant_membership',
            'revoke_membership',
            'set_role_setting',
            'reset_role_setting',
          ]),
          role: ManagedNameSchema,
          detail: untrustedText(1024, 'What changes, for the plan view.'),
          classification: z.enum(['standard', 'high', 'critical']),
        }),
      )
      .max(4096),
    unmanaged: z.array(NameText).max(4096).meta({
      description: 'Roles in the cluster that the manifest does not name; never changed.',
    }),
  })
  .meta({ id: 'NodeCapRolesPlanResult' })

/**
 * The members each role step takes besides `op` and `role` (required ones
 * must be non-null; every other member must be null). Both implementations
 * enforce this table.
 */
export const ROLE_STEP_MEMBERS = {
  create_role: { required: ['attributes'], optional: [] },
  alter_role: { required: ['attributes'], optional: [] },
  set_password: { required: ['verifier'], optional: [] },
  clear_password: { required: [], optional: [] },
  grant_membership: { required: ['member', 'admin', 'inherit', 'set'], optional: [] },
  revoke_membership: { required: ['member'], optional: [] },
  set_role_setting: { required: ['setting', 'value'], optional: ['database'] },
  reset_role_setting: { required: ['setting'], optional: ['database'] },
} as const satisfies Record<
  string,
  { readonly required: readonly string[]; readonly optional: readonly string[] }
>

const ROLE_STEP_OPTIONAL_MEMBERS = [
  'attributes',
  'verifier',
  'member',
  'admin',
  'inherit',
  'set',
  'database',
  'setting',
  'value',
] as const

export const RoleStepSchema = z
  .strictObject({
    op: z.enum([
      'create_role',
      'alter_role',
      'set_password',
      'clear_password',
      'grant_membership',
      'revoke_membership',
      'set_role_setting',
      'reset_role_setting',
    ]),
    role: ManagedNameSchema,
    attributes: RoleAttributesSchema.nullable().meta({
      description: 'create_role, alter_role only.',
    }),
    verifier: SealedValueSchema.nullable().meta({
      description: 'set_password only: a SCRAM-SHA-256 verifier sealed with field "verifier".',
    }),
    member: ManagedNameSchema.nullable().meta({
      description: 'grant_membership, revoke_membership only: the role that becomes a member.',
    }),
    admin: z.boolean().nullable(),
    inherit: z.boolean().nullable(),
    set: z.boolean().nullable(),
    database: ManagedNameSchema.nullable().meta({
      description: 'set_role_setting, reset_role_setting: null for all databases.',
    }),
    setting: ManagedParameterNameSchema.nullable(),
    value: ParameterValueSchema.nullable(),
  })
  .superRefine((step, ctx) => {
    const rule: { readonly required: readonly string[]; readonly optional: readonly string[] } =
      ROLE_STEP_MEMBERS[step.op]
    for (const member of ROLE_STEP_OPTIONAL_MEMBERS) {
      const present = step[member] !== null
      if (rule.required.includes(member) && !present) {
        ctx.addIssue({ code: 'custom', path: [member], message: `${step.op} needs ${member}` })
      }
      if (!rule.required.includes(member) && !rule.optional.includes(member) && present) {
        ctx.addIssue({ code: 'custom', path: [member], message: `${step.op} takes no ${member}` })
      }
    }
  })
  .meta({
    id: 'NodeRoleStep',
    description:
      'One typed step; the capability compiles it to SQL with escaped identifiers and literals. Members that do not belong to the op must be null.',
  })

// The @2 role capabilities (Wave 5 correction F1): a role or database setting
// is a configuration value (a custom parameter can hold a token), so it is
// shown by export class, and every digest over it is keyed.

/** A role setting a verification expects (null value: expected absent), compared on the host. */
const RoleSettingExpectationSchema = z.strictObject({
  role: ManagedNameSchema,
  database: ManagedNameSchema.nullable(),
  name: ManagedParameterNameSchema,
  value: ParameterValueSchema.nullable(),
})

const RolesInspectArgs2 = z
  .strictObject({
    cluster: ClusterRefSchema,
    expectSettings: z.array(RoleSettingExpectationSchema).max(512).meta({
      description:
        'Settings a verification expects: the host compares each with the catalog and answers whether it holds; the value itself is never exported. Empty for a plain inspection.',
    }),
  })
  .meta({ id: 'NodeCapRolesInspectArgs2' })
const RolesInspectResult2 = z
  .strictObject({
    rolesDigest: KeyedDigestSchema.meta({
      description:
        'Keyed digest over the inspected roles, memberships and settings, withheld values included; apply binds it.',
    }),
    roles: z
      .array(
        z.strictObject({
          name: NameText,
          login: z.boolean(),
          superuser: z.boolean(),
          inherit: z.boolean(),
          createdb: z.boolean(),
          createrole: z.boolean(),
          replication: z.boolean(),
          bypassrls: z.boolean(),
          connectionLimit: z.int(),
          validUntil: TimestampSchema.nullable(),
          password: z.enum(['none', 'scram-sha-256', 'md5', 'other']),
        }),
      )
      .max(4096),
    memberships: z
      .array(
        z.strictObject({
          role: NameText,
          member: NameText,
          grantor: NameText.nullable(),
          admin: z.boolean(),
          inherit: z.boolean(),
          set: z.boolean(),
        }),
      )
      .max(16384),
    settings: z
      .array(
        z.strictObject({
          role: NameText.nullable(),
          database: NameText.nullable(),
          name: NameText,
          value: shownOrWithheld(4096, 'The setting value by export class.'),
        }),
      )
      .max(4096),
    expectations: z
      .array(z.strictObject({ holds: z.boolean() }))
      .max(512)
      .meta({ description: 'One per expected setting, in the order of the arguments.' }),
  })
  .meta({ id: 'NodeCapRolesInspectResult2' })

const RolesPlanResult2 = z
  .strictObject({
    rolesDigest: KeyedDigestSchema,
    changes: RolesPlanResult.shape.changes,
    unmanaged: RolesPlanResult.shape.unmanaged,
  })
  .meta({ id: 'NodeCapRolesPlanResult2' })

const RolesApplyArgs2 = z
  .strictObject({
    cluster: ClusterRefSchema,
    expectedRolesDigest: KeyedDigestSchema,
    steps: z.array(RoleStepSchema).min(1).max(1024),
  })
  .meta({ id: 'NodeCapRolesApplyArgs2' })
const RolesApplyResult2 = z
  .strictObject({
    rolesDigest: KeyedDigestSchema,
    appliedSteps: CountSchema,
  })
  .meta({ id: 'NodeCapRolesApplyResult2' })

// ----- extensions -----

const ExtensionsInspectArgs = z
  .strictObject({ cluster: ClusterRefSchema, database: ManagedNameSchema })
  .meta({ id: 'NodeCapExtensionsInspectArgs' })
const InstalledExtensionSchema = z
  .strictObject({ name: NameText, version: NameText, schema: NameText })
  .meta({ id: 'NodeInstalledExtension' })
const ExtensionsInspectResult = z
  .strictObject({
    extensionsDigest: Sha256DigestSchema,
    installed: z.array(InstalledExtensionSchema).max(1024),
    available: z
      .array(
        z.strictObject({
          name: NameText,
          defaultVersion: NameText.nullable(),
          versions: z.array(NameText).max(256),
        }),
      )
      .max(2048),
  })
  .meta({ id: 'NodeCapExtensionsInspectResult' })

// ----- census -----

/** How many databases one census lists. */
export const RESTORE_CENSUS_DATABASES = 256

const PostgresCensusArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    beforeTransactionId: CountSchema.meta({
      description:
        "The end of a restored state (`nextTransactionId` of its count). What the cluster last changed before it is counted apart ('before'): the restored state must hold it.",
    }),
  })
  .meta({ id: 'NodeCapPostgresCensusArgs' })
const PostgresCensusResult = z
  .strictObject({
    nextTransactionId: CountSchema,
    roles: CountSchema,
    rolesBefore: CountSchema,
    databases: z
      .array(
        z.strictObject({
          name: untrustedText(63, 'Database name.'),
          before: z.boolean(),
          tables: CountSchema,
          tablesBefore: CountSchema,
          estimatedRows: CountSchema.meta({ description: "PostgreSQL's own estimate." }),
          estimatedRowsBefore: CountSchema,
          grants: CountSchema,
          grantsBefore: CountSchema,
          policies: CountSchema,
          policiesBefore: CountSchema,
        }),
      )
      .max(RESTORE_CENSUS_DATABASES),
  })
  .meta({
    id: 'NodeCapPostgresCensusResult',
    description:
      'What the running cluster holds, from its catalogs alone: no table is read. Counts the same tables, databases and roles as the count of a restore, for the comparison of a drill with its source.',
  })

/** One extension step: create (with its schema) or update, never CASCADE. */
export const ExtensionStepSchema = z
  .strictObject({
    op: z.enum(['create', 'update']),
    name: ExtensionNameSchema,
    schema: ManagedNameSchema.nullable().meta({ description: 'create only.' }),
    version: ExtensionVersionSchema,
  })
  .refine((step) => (step.op === 'create') === (step.schema !== null), {
    message: 'create needs a schema; update takes none',
  })

const ExtensionsApplyArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    database: ManagedNameSchema,
    expectedExtensionsDigest: Sha256DigestSchema,
    steps: z
      .array(ExtensionStepSchema)
      .min(1)
      .max(64)
      .meta({ description: 'In order; never CASCADE: every dependency is its own step.' }),
  })
  .meta({ id: 'NodeCapExtensionsApplyArgs' })
const ExtensionsApplyResult = z
  .strictObject({
    extensionsDigest: Sha256DigestSchema,
    installed: z.array(InstalledExtensionSchema).max(1024),
  })
  .meta({ id: 'NodeCapExtensionsApplyResult' })

const EventTriggerNamesSchema = z.array(NameText).max(64)
/** @2: what the agent knows of the database's event triggers (they never run in its sessions). */
const ExtensionsInspectResult2 = ExtensionsInspectResult.extend({
  eventTriggersHeld: z.boolean().meta({
    description:
      'Whether the server keeps event triggers from running in the session of the agent (PostgreSQL 17 and later).',
  }),
  enabledEventTriggers: EventTriggerNamesSchema.meta({
    description: 'The enabled event triggers of the database by name, the first 64.',
  }),
}).meta({ id: 'NodeCapExtensionsInspectResult2' })
const ExtensionsApplyResult2 = ExtensionsApplyResult.extend({
  eventTriggersNotRun: EventTriggerNamesSchema.meta({
    description: 'The enabled event triggers that did not run for this change, the first 64.',
  }),
}).meta({ id: 'NodeCapExtensionsApplyResult2' })

// ----- system -----

const SystemHealthResult = z
  .strictObject({
    load1: z.number().min(0),
    load5: z.number().min(0),
    load15: z.number().min(0),
    memoryTotalBytes: BytesSchema,
    memoryAvailableBytes: BytesSchema,
    swapTotalBytes: BytesSchema,
    swapUsedBytes: BytesSchema,
    mounts: z.array(MountSchema).max(64),
    ntpSynchronized: z.boolean(),
    failedUnits: z.array(NameText).max(64),
  })
  .meta({ id: 'NodeCapSystemHealthResult' })

const RebootRequiredResult = z
  .strictObject({ required: z.boolean(), packages: z.array(NameText).max(256) })
  .meta({ id: 'NodeCapRebootRequiredResult' })

const DiskStatsArgs = z
  .strictObject({ cluster: ClusterRefSchema.nullable() })
  .meta({ id: 'NodeCapDiskStatsArgs' })
const DiskStatsResult = z
  .strictObject({
    mounts: z.array(MountSchema).max(64),
    breakdown: z
      .array(
        z.strictObject({
          category: z.enum(['data', 'wal', 'logs', 'temp', 'other']),
          bytes: BytesSchema,
        }),
      )
      .max(8)
      .meta({ description: 'For the cluster in the arguments; empty without one.' }),
  })
  .meta({ id: 'NodeCapDiskStatsResult' })

const MemoryStatsResult = z
  .strictObject({
    totalBytes: BytesSchema,
    availableBytes: BytesSchema,
    usedBytes: BytesSchema,
    cachedBytes: BytesSchema,
    swapTotalBytes: BytesSchema,
    swapUsedBytes: BytesSchema,
  })
  .meta({ id: 'NodeCapMemoryStatsResult' })

const CpuStatsResult = z
  .strictObject({
    cpus: z.int().min(1),
    load1: z.number().min(0),
    load5: z.number().min(0),
    load15: z.number().min(0),
    userPercent: PercentSchema,
    systemPercent: PercentSchema,
    iowaitPercent: PercentSchema,
    idlePercent: PercentSchema,
  })
  .meta({ id: 'NodeCapCpuStatsResult' })

const ServiceStatusResult = z
  .strictObject({
    units: z
      .array(
        z.strictObject({
          unit: NameText,
          kind: z.enum(['postgresql', 'agent', 'helper']),
          activeState: untrustedText(32, 'systemd ActiveState'),
          subState: untrustedText(32, 'systemd SubState'),
          since: TimestampSchema.nullable(),
        }),
      )
      .max(64)
      .meta({ description: 'The allowlisted units only.' }),
  })
  .meta({ id: 'NodeCapServiceStatusResult' })

/**
 * a < b for two contract timestamps at nanosecond precision, digits beyond
 * the ninth ignored: the same order the Go agent's time.Parse gives.
 */
export function timestampBefore(a: string, b: string): boolean {
  const split = (t: string): readonly [number, string] => {
    const dot = t.indexOf('.')
    const whole = dot === -1 ? t.slice(0, -1) : t.slice(0, dot)
    const fraction = dot === -1 ? '' : t.slice(dot + 1, -1)
    return [Date.parse(`${whole}Z`), fraction.slice(0, 9).padEnd(9, '0')]
  }
  const [secondsA, fractionA] = split(a)
  const [secondsB, fractionB] = split(b)
  return secondsA !== secondsB ? secondsA < secondsB : fractionA < fractionB
}

const LogInspectArgs = z
  .strictObject({
    source: z.enum(['postgresql', 'agent', 'helper']),
    cluster: ClusterRefSchema.nullable().meta({ description: 'Required for postgresql.' }),
    since: TimestampSchema,
    until: TimestampSchema,
    minSeverity: z.enum(['debug', 'info', 'notice', 'warning', 'error', 'fatal', 'panic']),
    maxLines: z.int().min(1).max(500),
  })
  .refine((a) => (a.source === 'postgresql') === (a.cluster !== null), {
    message: 'postgresql logs need a cluster; agent and helper logs take none',
  })
  .refine((a) => timestampBefore(a.since, a.until), {
    message: 'since must be before until',
  })
  .meta({ id: 'NodeCapLogInspectArgs' })
const LogInspectResult = z
  .strictObject({
    lines: z
      .array(
        z.strictObject({
          at: TimestampSchema.nullable(),
          severity: untrustedText(16, 'Severity as logged.').nullable(),
          text: untrustedText(2048, 'The line, redacted on the host.'),
        }),
      )
      .max(500),
    truncated: z.boolean(),
  })
  .meta({ id: 'NodeCapLogInspectResult' })

// ----- WAL (observation only in Wave 5) -----

const WalStatusArgs = z.strictObject({ cluster: ClusterRefSchema }).meta({
  id: 'NodeCapWalStatusArgs',
})
const WalStatusResult = z
  .strictObject({
    currentLsn: LsnSchema.nullable().meta({ description: 'null on a standby.' }),
    walDirectoryBytes: BytesSchema,
    maxWalSize: untrustedText(32, 'max_wal_size with unit'),
    slots: z
      .array(
        z.strictObject({
          name: NameText,
          active: z.boolean(),
          walStatus: untrustedText(16, 'pg_replication_slots.wal_status').nullable(),
          retainedBytes: BytesSchema.nullable(),
        }),
      )
      .max(64),
    walRecords: CountSchema.nullable(),
    walBytes: BytesSchema.nullable(),
  })
  .meta({ id: 'NodeCapWalStatusResult' })

const WalArchiveStatusArgs = z.strictObject({ cluster: ClusterRefSchema }).meta({
  id: 'NodeCapWalArchiveStatusArgs',
})
const WalArchiveStatusResult = z
  .strictObject({
    archiveMode: untrustedText(16, 'archive_mode'),
    archivedCount: CountSchema,
    failedCount: CountSchema,
    lastArchivedWal: NameText.nullable(),
    lastArchivedAt: TimestampSchema.nullable(),
    lastFailedWal: NameText.nullable(),
    lastFailedAt: TimestampSchema.nullable(),
  })
  .meta({ id: 'NodeCapWalArchiveStatusResult' })

const TimelineSchema = z.int().min(1).max(4_294_967_295)
const ReplicationInspectArgs = z.strictObject({ cluster: ClusterRefSchema }).meta({
  id: 'NodeCapReplicationInspectArgs',
})
/**
 * `replication.inspect@1` (ADR-0043 §7): what one server is and how far a
 * standby is behind. A lag that is not known is null, never 0. Nothing here
 * names a host, a connection string or a name a client chose for itself.
 */
const ReplicationInspectResult = z
  .strictObject({
    readAt: TimestampSchema.meta({ description: "The PostgreSQL server's own clock." }),
    role: z.enum(['primary', 'standby']),
    timeline: TimelineSchema,
    positionLsn: LsnSchema.nullable().meta({
      description: 'What a primary has written, or a standby has replayed.',
    }),
    standby: z
      .strictObject({
        upstreamConfigured: z.boolean(),
        receiver: z
          .strictObject({
            status: untrustedText(16, 'pg_stat_wal_receiver.status'),
            timeline: TimelineSchema.nullable(),
            slot: NameText.nullable(),
            lastMessageAt: TimestampSchema.nullable().meta({
              description: 'null until the first message of this connection.',
            }),
            reportedLsn: LsnSchema.nullable().meta({
              description: "The upstream server's position as its last message told it.",
            }),
          })
          .nullable()
          .meta({ description: 'null: no connection to an upstream server.' }),
        receivedLsn: LsnSchema.nullable(),
        replayPaused: z.boolean().meta({ description: 'A pause was asked for.' }),
        lastReplayedCommitAt: TimestampSchema.nullable(),
        lagBytes: BytesSchema.nullable().meta({
          description:
            'Up to reportedLsn; null unless a streaming upstream server has sent a message.',
        }),
        lagMilliseconds: CountSchema.nullable().meta({
          description:
            "An estimate against the upstream server, which can itself be behind: the time since its last message once everything reported is replayed, otherwise the age of the last replayed commit by the primary's clock. null when unknown.",
        }),
      })
      .nullable()
      .meta({ description: 'null on a primary.' }),
    followers: z
      .array(
        z.strictObject({
          slot: NameText.nullable(),
          role: NameText.nullable(),
          state: untrustedText(16, 'pg_stat_replication.state').nullable(),
          syncState: untrustedText(16, 'pg_stat_replication.sync_state').nullable(),
          replayedLsn: LsnSchema.nullable(),
          lastReplyAt: TimestampSchema.nullable().meta({
            description: "The follower's clock. The lag is from then: judge this first.",
          }),
          lagBytes: BytesSchema.nullable(),
          lagMilliseconds: CountSchema.nullable().meta({
            description: "PostgreSQL's replay_lag; null when nothing was measured of late.",
          }),
        }),
      )
      .max(64),
    followersTotal: CountSchema,
    slots: z
      .array(
        z.strictObject({
          name: NameText,
          physical: z.boolean(),
          active: z.boolean(),
          walStatus: untrustedText(16, 'pg_replication_slots.wal_status').nullable(),
          retainedBytes: BytesSchema.nullable(),
        }),
      )
      .max(64),
    slotsTotal: CountSchema,
    settings: z.strictObject({
      walLevel: untrustedText(16, 'wal_level'),
      hotStandby: z.boolean(),
      maxConnections: CountSchema,
      maxWorkerProcesses: CountSchema,
      maxWalSenders: CountSchema,
      maxPreparedTransactions: CountSchema,
      maxLocksPerTransaction: CountSchema,
      maxSlotWalKeepBytes: BytesSchema.nullable().meta({ description: 'null: no limit.' }),
    }),
  })
  .meta({ id: 'NodeCapReplicationInspectResult' })

// ----- packages (audit and planning only in Wave 5) -----

const PackageNameSchema = z.string().regex(/^[a-z0-9][a-z0-9+.-]{1,63}$/)
const PackageVersionSchema = z.string().regex(/^[0-9A-Za-z.+~:-]{1,64}$/)

const PackagesAuditResult = z
  .strictObject({
    packages: z
      .array(
        z.strictObject({
          name: PackageNameSchema,
          installed: PackageVersionSchema.nullable(),
          candidate: PackageVersionSchema.nullable(),
          security: z.boolean(),
        }),
      )
      .max(64)
      .meta({ description: 'The allowlisted packages only.' }),
  })
  .meta({ id: 'NodeCapPackagesAuditResult' })

const PackagesPlanArgs = z
  .strictObject({
    packages: z
      .array(z.strictObject({ name: PackageNameSchema, version: PackageVersionSchema }))
      .min(1)
      .max(16),
  })
  .meta({ id: 'NodeCapPackagesPlanArgs' })
const PackagesPlanResult = z
  .strictObject({
    changes: z
      .array(
        z.strictObject({
          name: PackageNameSchema,
          action: z.enum(['upgrade', 'install', 'remove']),
          from: PackageVersionSchema.nullable(),
          to: PackageVersionSchema.nullable(),
          allowlisted: z.boolean(),
        }),
      )
      .max(256),
    restartsPostgresql: z.boolean(),
    postgresqlMajorChange: z
      .boolean()
      .meta({ description: 'Always refused as a plan: a major change is never a package update.' }),
  })
  .meta({ id: 'NodeCapPackagesPlanResult' })

// ----- agent self-management -----

const ConfigUpdateArgs = z
  .strictObject({
    gateway: z
      .strictObject({
        url: z
          .string()
          .max(270)
          .regex(
            /^https:\/\/[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:[1-9][0-9]{0,4})?$/,
          )
          .meta({
            description:
              'As the token gateway (protocol.md §7.3): port 1 to 65535, never written as 443.',
          }),
        serverName: DnsNameSchema,
      })
      .nullable(),
    addJobKeys: z.array(z.strictObject({ keyId: KeyIdSchema, publicKey: PublicKeySchema })).max(2),
    retireJobKeys: z.array(KeyIdSchema).max(2),
  })
  .meta({
    id: 'NodeCapConfigUpdateArgs',
    description:
      'Agent-owned state only (job keys, gateway address); never the root-owned operator configuration (G5 record C8). The agent keeps at least one and at most three job keys.',
  })
const ConfigUpdateResult = z
  .strictObject({
    gatewayUrl: z.string().max(270),
    jobKeys: z.array(KeyIdSchema).min(1).max(3),
  })
  .meta({ id: 'NodeCapConfigUpdateResult' })

const AgentDiagnosticsResult = z
  .strictObject({
    agentVersion: SemverSchema,
    journal: z.strictObject({
      entries: CountSchema,
      bytes: BytesSchema,
      oldestAt: TimestampSchema.nullable(),
    }),
    nonceCache: z.strictObject({ entries: CountSchema, bytes: BytesSchema }),
    bufferedResults: CountSchema,
    lastErrors: z.array(untrustedText(512, 'Redacted on the host.')).max(16),
    jobKeys: z.array(KeyIdSchema).min(1).max(3).meta({
      description:
        'The job-signing keys the agent trusts now (control-plane.md §9.8): the node-signed evidence of a job-key rotation.',
    }),
    helperJobKeys: z.array(KeyIdSchema).min(1).max(3).nullable().meta({
      description:
        "The root helper's own job keys, read with this job (which the helper verified against them); null when the helper could not be asked or refused.",
    }),
    gatewayUrl: z.string().max(270),
  })
  .meta({ id: 'NodeCapAgentDiagnosticsResult' })

// ----- backups and restores (Wave 9 Part B, ADR-0036, ADR-0037, ADR-0038) -----

/**
 * The repository a job acts on. The node never takes a location from the
 * Control Plane: a pgBackRest repository is the stanza and `repoN` of the
 * host's own configuration, a restic repository is the directory the
 * operator provisioned under `/etc/exponetdb-node/repositories/<id>/`
 * (repository URL, password file, environment). The node refuses a
 * repository it has no host configuration for (`precondition_failed`).
 */
const BackupRepositoryRefSchema = z
  .strictObject({
    repositoryId: z.string().regex(/^bkr_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
    engine: z.enum(['pgbackrest', 'pg_dump', 'restic']),
    stanza: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/)
      .nullable(),
    repoIndex: z.int().min(1).max(4).nullable(),
  })
  .meta({ id: 'NodeBackupRepositoryRef' })

/** An engine run id, chosen by the worker and bound in the start job (ADR-0037 §1). */
const RunIdSchema = z.string().regex(/^run_[0-7][0-9A-HJKMNP-TV-Z]{25}$/)
/** A pgBackRest backup label (`20261026-120000F`, `…F_20261027-010000D`, `…I`). */
const BackupLabelSchema = z.string().regex(/^[0-9]{8}-[0-9]{6}F(_[0-9]{8}-[0-9]{6}[DI])?$/)
/** A restic snapshot id (hex). */
const SnapshotIdSchema = z.string().regex(/^[0-9a-f]{8,64}$/)
/** A database name the node may name in an engine argument (refused otherwise). */
const SafeDatabaseNameSchema = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_$-]{0,62}$/)
const StartedRunResult = z
  .strictObject({
    runId: RunIdSchema,
    unit: z.string().regex(/^exponetdb-run-run_[0-7][0-9A-HJKMNP-TV-Z]{25}\.service$/),
    startedAt: TimestampSchema,
  })
  .meta({ id: 'NodeCapRunStartedResult' })

const BackupListArgs = z
  .strictObject({ cluster: ClusterRefSchema, repository: BackupRepositoryRefSchema })
  .meta({ id: 'NodeCapBackupListArgs' })
/** The stanza as `backup.list` states it (both majors). */
const BackupListStanza = z
  .strictObject({
    status: z.enum(['ok', 'missing', 'error']),
    message: untrustedText(256, 'The engine status text (redacted on the host).'),
    systemIdentifier: SystemIdentifierSchema.nullable(),
    cipher: z.enum(['aes-256-cbc', 'none', 'unknown']),
  })
  .nullable()
  .meta({ description: 'pgBackRest only.' })
/** One backup of the engine's catalog (both majors of `backup.list`). */
const BackupListEntry = z.strictObject({
  label: untrustedText(128, 'pgBackRest label or restic snapshot id.'),
  kind: z.enum(['full', 'differential', 'incremental', 'logical']),
  startedAt: TimestampSchema,
  finishedAt: TimestampSchema.nullable(),
  lsnStart: LsnSchema.nullable(),
  lsnStop: LsnSchema.nullable(),
  walStart: untrustedText(24, 'First WAL segment.').nullable(),
  sizeBytes: BytesSchema.nullable(),
  repositorySizeBytes: BytesSchema.nullable(),
  postgresMajor: z.int().min(9).max(99).nullable(),
  error: z.boolean(),
})
const BackupListResult = z
  .strictObject({
    engineVersion: untrustedText(32, 'Engine version of the node.').nullable(),
    stanza: BackupListStanza,
    backups: z.array(BackupListEntry).max(1000),
    archive: z
      .array(
        z.strictObject({
          id: untrustedText(32, 'Archive id (major-version and history id).'),
          min: untrustedText(24, 'Oldest WAL segment.').nullable(),
          max: untrustedText(24, 'Newest WAL segment.').nullable(),
          gapEnds: z
            .array(untrustedText(24, 'The first segment present after missing ones.'))
            .max(64)
            .optional()
            .meta({
              description:
                'VC-005: where the archive resumes after missing segments, from the node listing the segment names; absent when the archive could not be listed.',
            }),
        }),
      )
      .max(16),
    truncated: z.boolean(),
  })
  .meta({ id: 'NodeCapBackupListResult' })

/** How much of a list one `backup.list@2` result holds; the Control Plane asks for the rest. */
export const BACKUP_LIST_PAGE = { backups: 500, gaps: 2000 } as const
/**
 * `backup.list@2`: the same catalog in pages, so a list is complete however many backups and WAL
 * gaps there are. `@1` stays for a node that does not offer `@2` yet: it holds at most 1000
 * backups and 64 gaps per archive and says only `truncated`, never of what.
 */
const BackupListArgs2 = z
  .strictObject({
    cluster: ClusterRefSchema,
    repository: BackupRepositoryRefSchema,
    backupOffset: z.int().min(0).max(1_000_000),
    gapOffset: z.int().min(0).max(10_000_000),
  })
  .meta({ id: 'NodeCapBackupListArgs2' })
const BackupListResult2 = z
  .strictObject({
    engineVersion: untrustedText(32, 'Engine version of the node.').nullable(),
    stanza: BackupListStanza,
    catalogDigest: Sha256DigestSchema.meta({
      description:
        'Over the whole list (backups, archive ids, gaps), not the page: pages with another digest belong to another state of the repository. The newest segment is left out, because it moves with every archived segment.',
    }),
    backupsTotal: CountSchema,
    gapsTotal: CountSchema,
    unreadBackups: CountSchema.meta({
      description:
        'Entries the engine lists that the agent could not read (an unknown kind, label or time); they are in no page.',
    }),
    unreadArchives: CountSchema.meta({ description: 'Archive ids beyond the ones in `archive`.' }),
    backups: z.array(BackupListEntry).max(BACKUP_LIST_PAGE.backups),
    archive: z
      .array(
        z.strictObject({
          id: untrustedText(32, 'Archive id (major-version and history id).'),
          min: untrustedText(24, 'Oldest WAL segment.').nullable(),
          max: untrustedText(24, 'Newest WAL segment.').nullable(),
          listed: z.boolean().meta({
            description:
              'Whether the node could list the segments; without it the archive is not proven continuous.',
          }),
        }),
      )
      .max(64),
    gaps: z
      .array(
        z.strictObject({
          archiveId: untrustedText(32, 'The archive id with the gap.'),
          before: untrustedText(24, 'The last segment present before the missing ones.'),
          after: untrustedText(24, 'The first segment present after the missing ones.'),
        }),
      )
      .max(BACKUP_LIST_PAGE.gaps),
  })
  .meta({ id: 'NodeCapBackupListResult2' })

const BackupTimersArgs = z.strictObject({}).meta({ id: 'NodeCapBackupTimersArgs' })
const BackupTimersResult = z
  .strictObject({
    timers: z
      .array(
        z.strictObject({
          unit: untrustedText(256, 'Timer unit name (host text).'),
          activates: untrustedText(256, 'The unit it starts (host text).'),
          nextAt: TimestampSchema.nullable(),
          lastAt: TimestampSchema.nullable(),
          lastResult: untrustedText(64, 'Result of the last run of the activated unit.').nullable(),
        }),
      )
      .max(64),
  })
  .meta({
    id: 'NodeCapBackupTimersResult',
    description:
      'Timers whose unit or activated unit names pgbackrest, restic or backup: discovered, never changed (ADR-0036 §3).',
  })

const BackupRunArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    repository: BackupRepositoryRefSchema,
    runId: RunIdSchema,
    kind: z.enum(['full', 'differential', 'incremental', 'logical']),
    databases: z.array(SafeDatabaseNameSchema).max(64).meta({
      description: 'logical only: the databases to dump; empty for physical kinds.',
    }),
  })
  .meta({
    id: 'NodeCapBackupRunArgs',
    description:
      'Starts an engine run. pgBackRest runs with --no-expire-auto (expiry is its own run); the node refuses any run on a repository whose host directory does not allow runs (mode adopted_runs or owned), and a full or differential backup on adopted_runs.',
  })
const BackupVerifyArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    repository: BackupRepositoryRefSchema,
    runId: RunIdSchema,
    label: BackupLabelSchema.nullable().meta({ description: 'null: the whole repository.' }),
    snapshot: SnapshotIdSchema.nullable(),
  })
  .meta({ id: 'NodeCapBackupVerifyArgs' })
/**
 * `backup.verify@2`: one restic snapshot, whole. The node reads every file of it and every
 * database dump to its last row; `@1` reads a tenth of the repository, whatever its snapshot.
 */
const BackupVerifyArgs2 = z
  .strictObject({
    cluster: ClusterRefSchema,
    repository: BackupRepositoryRefSchema,
    runId: RunIdSchema,
    snapshot: SnapshotIdSchema,
  })
  .meta({ id: 'NodeCapBackupVerifyArgs2' })
const BackupExpireArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    repository: BackupRepositoryRefSchema,
    runId: RunIdSchema,
    retention: z.strictObject({
      fullCount: z.int().min(1).max(100).nullable(),
      differentialCount: z.int().min(1).max(100).nullable(),
      logicalDays: z.int().min(1).max(3650).nullable(),
    }),
    keepLabels: z.array(BackupLabelSchema).max(16).meta({
      description:
        'Backups the Control Plane proved restorable last and that must survive (the node refuses a retention that would remove one).',
    }),
  })
  .meta({
    id: 'NodeCapBackupExpireArgs',
    description: 'Only on repositories whose host mode is owned.',
  })

const RunStatusArgs = z
  .strictObject({
    runId: RunIdSchema,
    startJobId: z.string().regex(/^job_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
    startArgsHash: Sha256DigestSchema,
  })
  .meta({ id: 'NodeCapRunStatusArgs' })
/** The checks a restore run reports; `census` came with the second major. */
const RESTORE_RUN_CHECKS = [
  'recovery_target_reached',
  'probe_simple',
  'probe_extended',
  'amcheck',
  'row_counts',
  'fingerprint_inputs',
] as const

const runOutcomeShape = <const C extends readonly [string, ...string[]]>(checks: C) => ({
  label: untrustedText(128, 'The backup label or snapshot the run produced.').nullable(),
  verifyErrors: CountSchema.nullable(),
  recoveryReachedLsn: LsnSchema.nullable(),
  recoveryReachedAt: TimestampSchema.nullable(),
  timeline: z.int().min(1).nullable(),
  port: z.int().min(55400).max(55499).nullable(),
  checks: z
    .array(
      z.strictObject({
        check: z.enum(checks),
        outcome: z.enum(['passed', 'failed', 'not_run', 'error']),
        detail: untrustedText(512, 'Redacted detail.').nullable(),
      }),
    )
    .max(16),
  phases: z
    .array(
      z.strictObject({
        name: z.enum(['restore', 'recover', 'verify', 'stop']),
        startedAt: TimestampSchema,
        finishedAt: TimestampSchema.nullable(),
        outcome: z.enum(['running', 'passed', 'failed']),
      }),
    )
    .max(8),
})

const runStatusShape = {
  runId: RunIdSchema,
  found: z.boolean(),
  startJobId: z
    .string()
    .regex(/^job_[0-7][0-9A-HJKMNP-TV-Z]{25}$/)
    .nullable(),
  startArgsHash: Sha256DigestSchema.nullable(),
  purpose: z.enum(['backup', 'verify', 'expire', 'restore', 'reverify']).nullable(),
  state: z.enum(['starting', 'running', 'succeeded', 'failed', 'canceled', 'lost', 'not_found']),
  startedAt: TimestampSchema.nullable(),
  finishedAt: TimestampSchema.nullable(),
  exitCode: z.int().min(-1).max(255).nullable(),
  progress: z
    .strictObject({
      percent: z.number().min(0).max(100).nullable(),
      bytes: BytesSchema.nullable(),
    })
    .nullable(),
  excerpt: untrustedText(2048, 'The engine output, redacted on the host, last lines only.'),
}
const RunStatusResult = z
  .strictObject({
    ...runStatusShape,
    outcome: z.strictObject(runOutcomeShape(RESTORE_RUN_CHECKS)).nullable(),
  })
  .meta({
    id: 'NodeCapRunStatusResult',
    description:
      'The run as the node knows it, bound to the job that started it (ADR-0037 §1); the terminal outcome is node-signed in this statement.',
  })

const RestoreCensusSchema = z
  .strictObject({
    nextTransactionId: CountSchema.meta({
      description:
        'The next transaction id (with its epoch) of the restored cluster: what the source cluster wrote with an earlier one belongs to the restored state.',
    }),
    roles: CountSchema.meta({ description: 'Roles of the cluster, without the built-in ones.' }),
    databases: z
      .array(
        z.strictObject({
          name: untrustedText(63, 'Database name.'),
          tables: CountSchema,
          emptyTables: CountSchema,
          rows: CountSchema.meta({ description: 'Counted, not estimated: every row was read.' }),
          grants: CountSchema.meta({
            description: 'Privileges granted on the counted tables, one per grantee and privilege.',
          }),
          policies: CountSchema,
        }),
      )
      .max(RESTORE_CENSUS_DATABASES),
  })
  .meta({
    id: 'NodeRestoreCensus',
    description:
      'What the restored cluster holds, counted by the node before the scratch cluster is stopped. Tables are ordinary and partitioned tables outside the system schemas, the schema of ExponetDB and the members of extensions. Numbers and database names only, never a value of a row.',
  })

const RunStatusResult2 = z
  .strictObject({
    ...runStatusShape,
    outcome: z
      .strictObject({
        ...runOutcomeShape([...RESTORE_RUN_CHECKS, 'census'] as const),
        census: RestoreCensusSchema.nullable().meta({
          description: 'null when the run took none or could not finish it.',
        }),
      })
      .nullable(),
  })
  .meta({
    id: 'NodeCapRunStatusResult2',
    description: 'run.status@1 with the census of a restore (restore.execute@2).',
  })

const RunCancelArgs = z.strictObject({ runId: RunIdSchema }).meta({ id: 'NodeCapRunCancelArgs' })
const RunCancelResult = z
  .strictObject({
    runId: RunIdSchema,
    state: z.enum(['stopping', 'already_finished', 'not_found']),
  })
  .meta({ id: 'NodeCapRunCancelResult' })

const RestoreTargetSchema = z
  .strictObject({
    label: BackupLabelSchema.nullable(),
    time: TimestampSchema.nullable(),
    lsn: LsnSchema.nullable(),
    timeline: z.int().min(1).max(1000000).nullable(),
  })
  .refine(
    (t) => [t.time, t.lsn].filter((v) => v !== null).length <= 1,
    'at most one of time and lsn',
  )
  .meta({ id: 'NodeRestoreTarget' })

const RestorePrepareArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    repository: BackupRepositoryRefSchema,
    runId: RunIdSchema,
    purpose: z.enum(['drill', 'recovery']),
    target: RestoreTargetSchema,
  })
  .meta({ id: 'NodeCapRestorePrepareArgs' })
const RestorePrepareResult = z
  .strictObject({
    runId: RunIdSchema,
    scratchFree: z.boolean().meta({
      description:
        'The node-chosen scratch directory for this run does not exist yet and lies outside every data, WAL and tablespace directory of the host.',
    }),
    port: z.int().min(55400).max(55499).nullable(),
    spaceAvailableBytes: BytesSchema,
    spaceRequiredBytes: BytesSchema.nullable(),
    engineCanRead: z.boolean(),
    walContinuous: z
      .boolean()
      .nullable()
      .meta({ description: 'null when the engine cannot tell.' }),
    refusals: z
      .array(
        z.enum([
          'scratch_exists',
          'space_insufficient',
          'engine_cannot_read',
          'label_not_found',
          'target_outside_window',
          'system_identifier_mismatch',
          'no_free_port',
          'repository_not_configured',
          // VC-061: the repository has no stanza (deleted or never created).
          'repository_missing',
        ]),
      )
      .max(8),
  })
  .meta({ id: 'NodeCapRestorePrepareResult' })

const RESTORE_CHECKS = [
  'recovery_target_reached',
  'probe_simple',
  'probe_extended',
  'amcheck',
  'row_counts',
] as const

const restoreExecuteShape = <const C extends readonly [string, ...string[]]>(checks: C) => ({
  cluster: ClusterRefSchema.meta({
    description: "The source cluster: its system identifier must equal the stanza's.",
  }),
  repository: BackupRepositoryRefSchema,
  runId: RunIdSchema,
  purpose: z.enum(['drill', 'recovery']),
  target: RestoreTargetSchema,
  port: z.int().min(55400).max(55499),
  checks: z.array(z.enum(checks)).max(8),
  rowCounts: z
    .array(
      z.strictObject({
        database: SafeDatabaseNameSchema,
        schema: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
        table: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
        min: CountSchema,
        max: CountSchema,
      }),
    )
    .max(32),
})
const RestoreExecuteArgs = z.strictObject(restoreExecuteShape(RESTORE_CHECKS)).meta({
  id: 'NodeCapRestoreExecuteArgs',
  description:
    'Restores into the node-chosen scratch directory of the run and starts a temporary cluster on the given localhost port; never over the data directory of any instance (ADR-0038 §3).',
})
const RestoreExecuteArgs2 = z
  .strictObject(restoreExecuteShape([...RESTORE_CHECKS, 'census'] as const))
  .meta({
    id: 'NodeCapRestoreExecuteArgs2',
    description:
      'restore.execute@1 with the check `census`: the node reads every table of the restored cluster and counts it (run.status@2 reports the numbers).',
  })
const RestoreReverifyArgs = z
  .strictObject({
    runId: RunIdSchema.meta({
      description: 'The restore run whose scratch cluster is verified again.',
    }),
    verifyRunId: RunIdSchema,
    port: z.int().min(55400).max(55499),
    checks: z
      .array(z.enum(['probe_simple', 'probe_extended', 'amcheck', 'row_counts']))
      .min(1)
      .max(8),
  })
  .meta({ id: 'NodeCapRestoreVerifyArgs' })
const RestoreDiscardArgs = z
  .strictObject({ runId: RunIdSchema })
  .meta({ id: 'NodeCapRestoreDiscardArgs' })
const RestoreDiscardResult = z
  .strictObject({
    runId: RunIdSchema,
    removed: z.boolean(),
    wasRunning: z.boolean(),
  })
  .meta({ id: 'NodeCapRestoreDiscardResult' })

// ----- the update of the agent itself (ADR-0042) -----

const ManifestDigestSchema = Sha256DigestSchema.meta({
  description: "The digest of the release's signed manifest.",
})
/** An update is named by the job that started it. */
const AgentUpdateIdSchema = JobIdSchema.meta({
  description: 'The update: the id of the agent.update.start@1 job that ordered it.',
})
const AgentUpdateStartArgs = z
  .strictObject({ version: SemverSchema, manifestDigest: ManifestDigestSchema })
  .meta({
    id: 'NodeCapAgentUpdateStartArgs',
    description:
      'The release to switch to. The node fetches it through its own session and the root helper checks its signature; nothing else can be asked for (ADR-0042 §3).',
  })
const AgentUpdateStartResult = z
  .strictObject({
    updateId: AgentUpdateIdSchema,
    fromVersion: SemverSchema,
    toVersion: SemverSchema,
  })
  .meta({
    id: 'NodeCapAgentUpdateStartResult',
    description:
      'The release is checked and lies on the host, and the guard was started. It does not say that the new version runs.',
  })
export const AGENT_UPDATE_STATES = [
  'prepared',
  'switching',
  'watching',
  'returning',
  'confirmed',
  'abandoned',
  'returned',
  'return_failed',
] as const
const AgentUpdateStatusResult = z
  .strictObject({
    agentVersion: SemverSchema,
    helperVersion: SemverSchema,
    update: z
      .strictObject({
        updateId: AgentUpdateIdSchema,
        state: z.enum(AGENT_UPDATE_STATES),
        fromVersion: SemverSchema,
        toVersion: SemverSchema,
        manifestDigest: ManifestDigestSchema,
        reason: z
          .string()
          .regex(/^[a-z_]{1,64}$/)
          .nullable()
          .meta({ description: 'Why the new version did not stay; null otherwise.' }),
        closed: z.boolean().meta({ description: 'Nothing is left to do for this update.' }),
      })
      .nullable()
      .meta({ description: 'The last update on this host; null when there never was one.' }),
  })
  .meta({ id: 'NodeCapAgentUpdateStatusResult' })
const AgentUpdateConfirmArgs = z
  .strictObject({ updateId: AgentUpdateIdSchema, manifestDigest: ManifestDigestSchema })
  .meta({ id: 'NodeCapAgentUpdateConfirmArgs' })
const AgentUpdateConfirmResult = z
  .strictObject({ updateId: AgentUpdateIdSchema, version: SemverSchema })
  .meta({
    id: 'NodeCapAgentUpdateConfirmResult',
    description: 'The version that stays: the one of the helper that recorded the confirmation.',
  })

// ----- a standby (ADR-0043 §7) -----
//
// Contracts of piece 4b. No node agent offers these capabilities yet: the Control Plane answers
// CAPABILITY_UNAVAILABLE to whatever needs one until the node's agent says that it can.
// "Primary" and "standby" name the server a job is for. A standby's host allows the cluster in its
// own /etc/exponetdb-node/foreign-clusters.json; no job can add that entry.

const EpochSchema = z.int().min(1).max(Number.MAX_SAFE_INTEGER).meta({
  description: 'The epoch of the operation; a host refuses a step of an earlier one.',
})
const RecordedEpochSchema = z.int().min(1).max(Number.MAX_SAFE_INTEGER).nullable().meta({
  description:
    "The highest epoch of a step this host took for the cluster; null: none. On the standby's host, starting or discarding a copy does not count.",
})
const StandbySlotSchema = z
  .string()
  .regex(/^exponetdb_[a-z0-9_]{1,53}$/)
  .meta({ description: 'Names the epoch and is never used again.' })

/** Where a standby reads from. The role, `verify-full` and every file are the host's, never an argument. */
const StandbyUpstreamSchema = z
  .strictObject({
    host: z
      .string()
      .regex(/^[A-Za-z0-9]([A-Za-z0-9.:-]{0,251}[A-Za-z0-9])?$/)
      .meta({ description: 'A name or address in the server certificate of the primary.' }),
    port: z.int().min(1).max(65535),
    certificateAuthorities: z
      .array(
        z
          .string()
          .min(1)
          .max(8192)
          .regex(/^[A-Za-z0-9_-]+$/),
      )
      .min(1)
      .max(8)
      .meta({
        description: 'DER certificates, base64url, that sign the certificate of the primary.',
      }),
  })
  .meta({ id: 'NodeStandbyUpstream' })
export type StandbyUpstream = z.infer<typeof StandbyUpstreamSchema>

/** What a standby copied from the primary has to follow. */
const StandbySourceSchema = z
  .strictObject({
    timeline: TimelineSchema,
    ancestors: z
      .array(z.strictObject({ timeline: TimelineSchema, lsn: LsnSchema }))
      .max(1024)
      .meta({ description: 'The timelines before it and where each ended, oldest first.' }),
    lsn: LsnSchema.meta({ description: 'A position the primary had already written.' }),
  })
  .meta({ id: 'NodeStandbySource' })

/** A standby stops replaying, or does not start, when one of these is lower than on its primary. */
const standbySettingsShape = {
  maxConnections: CountSchema,
  maxWorkerProcesses: CountSchema,
  maxWalSenders: CountSchema,
  maxPreparedTransactions: CountSchema,
  maxLocksPerTransaction: CountSchema,
}
/** An address of a host as pg_hba.conf writes one: no zone, and IPv4 never in IPv6 form. */
const HostAddressSchema = z.string().regex(/^(([0-9]{1,3}\.){3}[0-9]{1,3}|[0-9a-f:]{2,39})$/)
const VersionNumSchema = z.int().min(160000).max(999999)
const SettingNamesSchema = z.array(ParameterNameSchema).max(32)
const LibraryNameSchema = z.string().regex(/^[A-Za-z0-9_$.+-]{1,128}$/)
const PreloadLibrariesSchema = z
  .array(LibraryNameSchema)
  .max(64)
  .meta({ description: 'shared_preload_libraries, each without its directory and suffix.' })
const LibraryVersionSchema = z.string().regex(/^[0-9A-Za-z.+~-]{1,32}$/)
const ArchitectureSchema = z
  .string()
  .regex(/^[a-z0-9_]{1,16}$/)
  .meta({ description: 'Of the PostgreSQL server, for example amd64.' })
/** Sort orders come from these; an index built under another version can miss rows. */
const SortLibrariesSchema = z
  .strictObject({
    libc: LibraryVersionSchema.meta({
      description: 'The version of the C library, without the package revision.',
    }),
    icu: LibraryVersionSchema.nullable().meta({
      description: 'The version of the ICU library PostgreSQL uses; null: built without it.',
    }),
  })
  .meta({ id: 'NodeSortLibraries' })

const StandbySourceCheckArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    standbyAddress: HostAddressSchema.nullable().meta({
      description:
        'The address the standby connects from, as standby.check reported it; null: it reported none.',
    }),
  })
  .meta({ id: 'NodeCapStandbySourceCheckArgs' })
export const StandbySourceCheckResultSchema = z
  .strictObject({
    readAt: TimestampSchema,
    epoch: RecordedEpochSchema,
    versionNum: VersionNumSchema,
    architecture: ArchitectureSchema,
    role: z.enum(['primary', 'standby']),
    timeline: TimelineSchema,
    timelineSettled: z
      .boolean()
      .meta({ description: 'false: the last promotion of the server is not finished.' }),
    walLsn: LsnSchema.nullable().meta({
      description: 'What the primary has written to its disk (flushed); null on a standby.',
    }),
    tablespaces: CountSchema.meta({ description: 'Without the two built-in ones.' }),
    // What ALTER SYSTEM set comes along with the copy and beats the files of the standby.
    refusedAutomaticSettings: SettingNamesSchema.meta({
      description: 'In postgresql.auto.conf, and a standby must not have them.',
    }),
    automaticSettings: z
      .array(ParameterNameSchema)
      .max(512)
      .meta({ description: 'Every other name in postgresql.auto.conf.' }),
    automaticValues: z
      .strictObject({
        maxConnections: CountSchema.nullable(),
        maxWorkerProcesses: CountSchema.nullable(),
        maxWalSenders: CountSchema.nullable(),
        maxPreparedTransactions: CountSchema.nullable(),
        maxLocksPerTransaction: CountSchema.nullable(),
      })
      .meta({ description: 'The settings a standby needs, where postgresql.auto.conf has them.' }),
    settings: z.strictObject({
      ...standbySettingsShape,
      walLevel: untrustedText(16, 'wal_level'),
      maxReplicationSlots: CountSchema,
      maxSlotWalKeepBytes: BytesSchema.nullable().meta({ description: 'null: no limit.' }),
      maxWalSizeBytes: BytesSchema,
    }),
    walSendersInUse: CountSchema,
    replicationSlotsInUse: CountSchema,
    baseBackupsRunning: CountSchema,
    clusterBytes: BytesSchema.meta({ description: 'All databases together, without WAL.' }),
    walBytes: BytesSchema.meta({ description: 'The size of pg_wal now.' }),
    walAvailableBytes: BytesSchema.meta({ description: 'Free where the WAL lies.' }),
    walBytesPerSecond: BytesSchema.nullable().meta({
      description:
        'What the primary wrote on average since its WAL statistics were reset, at least an hour ago; null: not known.',
    }),
    access: z.enum(['allowed', 'refused', 'uncertain']).nullable().meta({
      description:
        'What pg_hba.conf answers to a replication connection of exponetdb_replica from standbyAddress over TLS. allowed: with scram-sha-256. null: without an address.',
    }),
    replicaRole: z.enum(['absent', 'fits', 'has_other_rights']).meta({
      description: 'The role exponetdb_replica: it may log in and replicate, and nothing else.',
    }),
    extensions: z
      .array(z.strictObject({ name: ExtensionNameSchema, version: ExtensionVersionSchema }))
      .max(1024)
      .meta({
        description:
          'Installed in any database, with the version the host offers. Read from the system catalogs only.',
      }),
    preloadLibraries: PreloadLibrariesSchema.meta({
      description:
        'shared_preload_libraries as the server runs with it, each without its directory and suffix.',
    }),
    automaticPreloadLibraries: PreloadLibrariesSchema.nullable().meta({
      description:
        'The same setting in postgresql.auto.conf, which the copy brings along; null: not set there.',
    }),
    sortLibraries: SortLibrariesSchema,
  })
  .meta({ id: 'NodeCapStandbySourceCheckResult' })
export type StandbySourceCheckResult = z.infer<typeof StandbySourceCheckResultSchema>

const StandbyCheckArgs = z
  .strictObject({ cluster: ClusterRefSchema, upstream: StandbyUpstreamSchema })
  .meta({ id: 'NodeCapStandbyCheckArgs' })
export const StandbyCheckResultSchema = z
  .strictObject({
    readAt: TimestampSchema,
    epoch: RecordedEpochSchema,
    versionNum: VersionNumSchema,
    architecture: ArchitectureSchema,
    lastStep: z.enum(['none', 'standby', 'fenced', 'promoted']).meta({
      description:
        'The part the server had in the last epoch this host recorded. standby: also one that a version upgrade is building, because it takes no write before its promotion. promoted: also when nobody knows how a promotion ended.',
    }),
    recordedTimeline: TimelineSchema.nullable().meta({
      description: 'The timeline the server belonged to in that epoch.',
    }),
    place: z
      .enum(['empty', 'standby', 'may_be_primary', 'other_cluster', 'other_files'])
      .meta({ description: 'What the data directory of the instance holds.' }),
    running: z.boolean(),
    data: z.strictObject({ timeline: TimelineSchema, walLsn: LsnSchema }).nullable().meta({
      description:
        'Read from the data directory itself, not from what the host recorded: the end of the last complete WAL record that lies in it, and the timeline of that record. null: no server of this cluster lies there, it runs, or its WAL ends before the checkpoint or the minimum recovery end that its control file names.',
    }),
    exchange: z.enum(['possible', 'mount_point', 'not_supported']).meta({
      description: 'Whether the data directory can be exchanged for another in one step.',
    }),
    connectionFileRead: z.boolean().meta({
      description: "The server's configuration includes ExponetDB's connection file.",
    }),
    refusedSettings: SettingNamesSchema.meta({
      description:
        "In the server's own files, without its postgresql.auto.conf, and a standby must not have them.",
    }),
    settings: z.strictObject(standbySettingsShape).meta({
      description:
        "As the server's own files set them, without its postgresql.auto.conf: a copy replaces that.",
    }),
    availableBytes: BytesSchema.meta({ description: 'Free beside the data directory.' }),
    unfinishedCopies: z.strictObject({ count: CountSchema, bytes: BytesSchema }).meta({
      description:
        'What the next standby.copy.start removes before it copies: copies that never took their place.',
    }),
    replacedEpochs: z
      .array(z.int().min(1).max(Number.MAX_SAFE_INTEGER))
      .max(64)
      .meta({ description: 'Replaced data directories that are still there, by epoch.' }),
    extensions: z
      .array(z.strictObject({ name: ExtensionNameSchema, version: ExtensionVersionSchema }))
      .max(1024)
      .meta({ description: 'What the host offers.' }),
    preloadLibraries: PreloadLibrariesSchema,
    installedLibraries: z.array(LibraryNameSchema).max(2048).meta({
      description: 'What the server could load, each without its directory and suffix.',
    }),
    sortLibraries: SortLibrariesSchema,
    upstream: z.strictObject({
      reached: z.enum(['yes', 'no_answer', 'no_tls', 'certificate_refused']).meta({
        description: 'A TLS connection to the primary without a login.',
      }),
      fromAddress: HostAddressSchema.nullable().meta({
        description:
          'The address of this host on that connection; null when pg_hba.conf cannot name it.',
      }),
    }),
  })
  .meta({ id: 'NodeCapStandbyCheckResult' })
export type StandbyCheckResult = z.infer<typeof StandbyCheckResultSchema>

const StandbySourceOpenArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    epoch: EpochSchema,
    slot: StandbySlotSchema,
    verifier: SealedValueSchema.meta({
      description: 'The SCRAM verifier of exponetdb_replica, never its password.',
    }),
  })
  .meta({ id: 'NodeCapStandbySourceOpenArgs' })
const StandbySourceOpenResult = z
  .strictObject({ slot: StandbySlotSchema, source: StandbySourceSchema })
  .meta({ id: 'NodeCapStandbySourceOpenResult' })

const StandbySourceCloseArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    epoch: EpochSchema,
    slot: StandbySlotSchema,
    lockRole: z.boolean().meta({ description: 'No standby is left: the role may not log in.' }),
  })
  .meta({ id: 'NodeCapStandbySourceCloseArgs' })
const StandbySourceCloseResult = z
  .strictObject({
    slotDropped: z.boolean().meta({ description: 'false: it was not there.' }),
    roleLocked: z.boolean(),
  })
  .meta({ id: 'NodeCapStandbySourceCloseResult' })

const StandbyCopyStartArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    epoch: EpochSchema,
    runId: RunIdSchema,
    slot: StandbySlotSchema,
    upstream: StandbyUpstreamSchema,
    password: SealedValueSchema.meta({ description: 'Of exponetdb_replica.' }),
    maxBytesPerSecond: z.int().min(10_000_000).max(200_000_000),
    reserveBytes: BytesSchema.meta({
      description: 'The run ends before less than this is free beside the data directory.',
    }),
  })
  .meta({ id: 'NodeCapStandbyCopyStartArgs' })

const StandbyCopyStatusResult = z
  .strictObject({
    runId: RunIdSchema,
    startJobId: runStatusShape.startJobId,
    startArgsHash: runStatusShape.startArgsHash,
    state: runStatusShape.state,
    startedAt: runStatusShape.startedAt,
    finishedAt: runStatusShape.finishedAt,
    exitCode: runStatusShape.exitCode,
    writtenBytes: BytesSchema.nullable(),
    availableBytes: BytesSchema.nullable(),
    endedBy: z.enum(['engine', 'reserve', 'time_limit', 'canceled']).nullable().meta({
      description: 'Why a run did not succeed. null: it did, it still runs, or nobody can tell.',
    }),
    excerpt: runStatusShape.excerpt,
  })
  .meta({ id: 'NodeCapStandbyCopyStatusResult' })

const StandbyStepArgs = (id: string) =>
  z.strictObject({ cluster: ClusterRefSchema, epoch: EpochSchema }).meta({ id })

const StandbyCopyDiscardResult = z
  .strictObject({
    removed: z.boolean().meta({ description: 'false: there was no copy.' }),
    wasRunning: z.boolean(),
  })
  .meta({ id: 'NodeCapStandbyCopyDiscardResult' })

const StandbyPlaceArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    epoch: EpochSchema,
    slot: StandbySlotSchema,
    upstream: StandbyUpstreamSchema,
    source: StandbySourceSchema,
    password: SealedValueSchema.nullable().meta({
      description:
        'Replaces the one the copy brought, when the primary got a new verifier since; null: keep it.',
    }),
  })
  .meta({ id: 'NodeCapStandbyPlaceArgs' })
const StandbyPlaceResult = z
  .strictObject({
    timeline: TimelineSchema,
    replayedLsn: LsnSchema,
    replacedKept: z.boolean().meta({
      description: 'The data directory that was there lies beside it (standby.discard removes it).',
    }),
  })
  .meta({ id: 'NodeCapStandbyPlaceResult' })

const StandbyStopResult = z
  .strictObject({ wasRunning: z.boolean() })
  .meta({ id: 'NodeCapStandbyStopResult' })

const StandbyDiscardArgs = z
  .strictObject({
    cluster: ClusterRefSchema,
    epoch: EpochSchema,
    replacedEpoch: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
    primary: z
      .strictObject({ timeline: TimelineSchema, lsn: LsnSchema })
      .meta({ description: 'Read from the primary after the standby took its place.' }),
  })
  .meta({ id: 'NodeCapStandbyDiscardArgs' })
const StandbyDiscardResult = z
  .strictObject({ removed: z.boolean().meta({ description: 'false: it was not there.' }) })
  .meta({ id: 'NodeCapStandbyDiscardResult' })
const StandbyEraseResult = z
  .strictObject({
    removed: z.boolean().meta({ description: 'false: nothing was there.' }),
    remaining: CountSchema.meta({
      description:
        'Directories with data of the cluster that are still there. The data directory is first renamed to a replaced one, so a half erased one never looks like a standby. The server stays a holder of the data until this is 0.',
    }),
  })
  .meta({ id: 'NodeCapStandbyEraseResult' })

// ----- the catalog -----

export const CAPABILITY_KINDS = ['read', 'plan', 'apply'] as const
export type CapabilityKind = (typeof CAPABILITY_KINDS)[number]

/** Reconciliation after an unknown outcome (protocol.md §4.4). */
export const CAPABILITY_RECONCILE = ['none', 'idempotent', 'observable', 'manual'] as const
export type CapabilityReconcile = (typeof CAPABILITY_RECONCILE)[number]

export interface NodeCapabilityDefinition {
  readonly name: string
  readonly major: number
  readonly kind: CapabilityKind
  /** Who executes it: the unprivileged agent, the root helper, or both. */
  readonly path: 'agent' | 'helper' | 'agent_and_helper'
  readonly reconcile: CapabilityReconcile
  /**
   * The step at which the capability first changes the host. A cancel seen
   * before it completes the job `canceled`; after it the job finishes and
   * reports its effect (ADR-0024 §5). null: no effect (read and plan).
   */
  readonly effectStep: string | null
  /**
   * The step the agent journals only after PostgreSQL loaded its
   * configuration files again following the effect (`pg_conf_load_time`
   * advanced on the agent's own session after `pg_reload_conf()`, which it
   * issued after the effect step succeeded). A node-signed statement of the
   * job, whatever its outcome, that lists the effect step and then this step
   * as `succeeded` proves that reload for exactly this job (ADR-0025).
   * null: the capability never reloads after its effect.
   */
  readonly reloadStep: string | null
  /** Argument paths whose values must be sealed (`ns1`) with the given field name. */
  readonly sealedFields: readonly { readonly path: string; readonly field: string }[]
  /**
   * How long the agent runs the job after its start: at this deadline it
   * stops the capability (a statement in flight is canceled, a helper call
   * abandoned) and states the job; the Control Plane counts on it
   * ([control-plane.md §9.4](../../../../exponetdb-docs/07-node-agent/control-plane.md#94-execution-and-outcomes)).
   */
  readonly runSeconds: number
  /**
   * How long an effect the job began can still land after the job ended:
   * the root helper's queue wait (30 s), its command limit and the kill
   * delay (5 s); for the agent's own SQL, the statement timeout (60 s).
   * Reconciliation never judges the host by its basis state before then.
   */
  readonly settleSeconds: number
  readonly args: z.ZodType
  readonly result: z.ZodType
}

function capability(
  name: string,
  kind: CapabilityKind,
  path: NodeCapabilityDefinition['path'],
  args: z.ZodType,
  result: z.ZodType,
  extra: Partial<
    Pick<
      NodeCapabilityDefinition,
      | 'major'
      | 'reconcile'
      | 'effectStep'
      | 'reloadStep'
      | 'sealedFields'
      | 'runSeconds'
      | 'settleSeconds'
    >
  > = {},
): NodeCapabilityDefinition {
  return {
    name,
    major: extra.major ?? 1,
    kind,
    path,
    reconcile: extra.reconcile ?? 'none',
    effectStep: extra.effectStep ?? null,
    reloadStep: extra.reloadStep ?? null,
    sealedFields: extra.sealedFields ?? [],
    // The helper's commands are limited to 60 s (a restart to 10 minutes).
    runSeconds: extra.runSeconds ?? 300,
    settleSeconds: extra.settleSeconds ?? 95,
    args,
    result,
  }
}

/** The Wave 5 capabilities, keyed `name@major`. */
export const NODE_CAPABILITIES = {
  'postgres.status@1': capability(
    'postgres.status',
    'read',
    'agent',
    PostgresStatusArgs,
    PostgresStatusResult,
  ),
  'postgres.reload@2': capability(
    'postgres.reload',
    'apply',
    'agent',
    PostgresReloadArgs,
    PostgresReloadResult2,
    { reconcile: 'idempotent', effectStep: 'reload', major: 2 },
  ),
  'postgres.restart.plan@2': capability(
    'postgres.restart.plan',
    'plan',
    'agent',
    PostgresRestartPlanArgs,
    PostgresRestartPlanResult2,
    { major: 2 },
  ),
  'postgres.restart@1': capability(
    'postgres.restart',
    'apply',
    'helper',
    PostgresRestartArgs,
    PostgresRestartResult,
    { reconcile: 'observable', effectStep: 'restart', runSeconds: 720, settleSeconds: 635 },
  ),
  'postgres.config.inspect@2': capability(
    'postgres.config.inspect',
    'read',
    'agent_and_helper',
    ConfigInspectArgs,
    ConfigInspectResult2,
    { major: 2 },
  ),
  'postgres.config.plan@2': capability(
    'postgres.config.plan',
    'plan',
    'agent_and_helper',
    ConfigPlanArgs,
    ConfigPlanResult2,
    { major: 2 },
  ),
  'postgres.config.apply@2': capability(
    'postgres.config.apply',
    'apply',
    'agent_and_helper',
    ConfigApplyArgs2,
    ConfigApplyResult2,
    { reconcile: 'idempotent', effectStep: 'write_fragment', reloadStep: 'reload', major: 2 },
  ),
  'postgres.hba.inspect@2': capability(
    'postgres.hba.inspect',
    'read',
    'agent_and_helper',
    HbaInspectArgs,
    HbaInspectResult2,
    { major: 2 },
  ),
  'postgres.hba.apply@2': capability(
    'postgres.hba.apply',
    'apply',
    'agent_and_helper',
    HbaApplyArgs2,
    HbaApplyResult2,
    { reconcile: 'idempotent', effectStep: 'write_file', major: 2 },
  ),
  'postgres.tls.inspect@1': capability(
    'postgres.tls.inspect',
    'read',
    'agent',
    TlsInspectArgs,
    TlsInspectResult,
  ),
  'postgres.tls.plan@1': capability(
    'postgres.tls.plan',
    'plan',
    'agent_and_helper',
    TlsPlanArgs,
    TlsPlanResult,
  ),
  'postgres.tls.rotate@1': capability(
    'postgres.tls.rotate',
    'apply',
    'agent_and_helper',
    TlsRotateArgs,
    TlsRotateResult,
    { reconcile: 'idempotent', effectStep: 'install' },
  ),
  'postgres.roles.inspect@2': capability(
    'postgres.roles.inspect',
    'read',
    'agent',
    RolesInspectArgs2,
    RolesInspectResult2,
    { major: 2 },
  ),
  'postgres.roles.plan@2': capability(
    'postgres.roles.plan',
    'plan',
    'agent',
    RolesPlanArgs,
    RolesPlanResult2,
    { major: 2 },
  ),
  'postgres.roles.apply@2': capability(
    'postgres.roles.apply',
    'apply',
    'agent',
    RolesApplyArgs2,
    RolesApplyResult2,
    {
      reconcile: 'idempotent',
      effectStep: 'execute',
      sealedFields: [{ path: 'steps[].verifier', field: 'verifier' }],
      major: 2,
    },
  ),
  'postgres.extensions.inspect@1': capability(
    'postgres.extensions.inspect',
    'read',
    'agent',
    ExtensionsInspectArgs,
    ExtensionsInspectResult,
  ),
  'postgres.extensions.apply@1': capability(
    'postgres.extensions.apply',
    'apply',
    'agent',
    ExtensionsApplyArgs,
    ExtensionsApplyResult,
    { reconcile: 'idempotent', effectStep: 'execute' },
  ),
  'postgres.extensions.inspect@2': capability(
    'postgres.extensions.inspect',
    'read',
    'agent',
    ExtensionsInspectArgs,
    ExtensionsInspectResult2,
    { major: 2 },
  ),
  'postgres.extensions.apply@2': capability(
    'postgres.extensions.apply',
    'apply',
    'agent',
    ExtensionsApplyArgs,
    ExtensionsApplyResult2,
    { major: 2, reconcile: 'idempotent', effectStep: 'execute' },
  ),
  'postgres.census@1': capability(
    'postgres.census',
    'read',
    'agent',
    PostgresCensusArgs,
    PostgresCensusResult,
    { runSeconds: 300 },
  ),
  'system.health@1': capability(
    'system.health',
    'read',
    'agent',
    NoArgsSchema('NodeCapSystemHealthArgs'),
    SystemHealthResult,
  ),
  'system.reboot_required@1': capability(
    'system.reboot_required',
    'read',
    'agent',
    NoArgsSchema('NodeCapRebootRequiredArgs'),
    RebootRequiredResult,
  ),
  'disk.stats@1': capability('disk.stats', 'read', 'agent', DiskStatsArgs, DiskStatsResult),
  'memory.stats@1': capability(
    'memory.stats',
    'read',
    'agent',
    NoArgsSchema('NodeCapMemoryStatsArgs'),
    MemoryStatsResult,
  ),
  'cpu.stats@1': capability(
    'cpu.stats',
    'read',
    'agent',
    NoArgsSchema('NodeCapCpuStatsArgs'),
    CpuStatsResult,
  ),
  'service.status@1': capability(
    'service.status',
    'read',
    'helper',
    NoArgsSchema('NodeCapServiceStatusArgs'),
    ServiceStatusResult,
  ),
  'log.inspect@2': capability('log.inspect', 'read', 'agent', LogInspectArgs, LogInspectResult, {
    major: 2,
  }),
  'wal.status@1': capability('wal.status', 'read', 'agent', WalStatusArgs, WalStatusResult),
  'wal.archive_status@1': capability(
    'wal.archive_status',
    'read',
    'agent',
    WalArchiveStatusArgs,
    WalArchiveStatusResult,
  ),
  'replication.inspect@1': capability(
    'replication.inspect',
    'read',
    'agent',
    ReplicationInspectArgs,
    ReplicationInspectResult,
  ),
  'packages.audit@1': capability(
    'packages.audit',
    'read',
    'helper',
    NoArgsSchema('NodeCapPackagesAuditArgs'),
    PackagesAuditResult,
  ),
  'packages.plan_update@1': capability(
    'packages.plan_update',
    'plan',
    'helper',
    PackagesPlanArgs,
    PackagesPlanResult,
  ),
  'config.update@1': capability(
    'config.update',
    'apply',
    'agent',
    ConfigUpdateArgs,
    ConfigUpdateResult,
    // Toward the target set: a key already trusted is not added again, a key
    // no longer trusted is not retired again, so a new job converges after a
    // partial update. Observable: agent.diagnostics@1 reports the agent's and
    // the helper's keys, read with a job the new key signed.
    { reconcile: 'observable', effectStep: 'write_state' },
  ),
  'agent.diagnostics@2': capability(
    'agent.diagnostics',
    'read',
    'agent',
    NoArgsSchema('NodeCapAgentDiagnosticsArgs'),
    AgentDiagnosticsResult,
    { major: 2 },
  ),
  // Wave 9 Part B (ADR-0037): short jobs that read the engine catalog, start,
  // observe and stop supervised engine runs. A start finishes in seconds; the
  // run's outcome is stated by the run.status@1 job that observes it.
  'backup.list@1': capability('backup.list', 'read', 'helper', BackupListArgs, BackupListResult, {
    runSeconds: 300,
  }),
  'backup.list@2': capability('backup.list', 'read', 'helper', BackupListArgs2, BackupListResult2, {
    runSeconds: 300,
    major: 2,
  }),
  'backup.timers@1': capability(
    'backup.timers',
    'read',
    'helper',
    BackupTimersArgs,
    BackupTimersResult,
  ),
  'backup.run@1': capability('backup.run', 'apply', 'helper', BackupRunArgs, StartedRunResult, {
    reconcile: 'observable',
    effectStep: 'start_run',
    runSeconds: 120,
  }),
  'backup.verify@1': capability(
    'backup.verify',
    'apply',
    'helper',
    BackupVerifyArgs,
    StartedRunResult,
    { reconcile: 'idempotent', effectStep: 'start_run', runSeconds: 120 },
  ),
  'backup.verify@2': capability(
    'backup.verify',
    'apply',
    'helper',
    BackupVerifyArgs2,
    StartedRunResult,
    { major: 2, reconcile: 'idempotent', effectStep: 'start_run', runSeconds: 120 },
  ),
  'backup.expire@1': capability(
    'backup.expire',
    'apply',
    'helper',
    BackupExpireArgs,
    StartedRunResult,
    { reconcile: 'idempotent', effectStep: 'start_run', runSeconds: 120 },
  ),
  'run.status@1': capability('run.status', 'read', 'helper', RunStatusArgs, RunStatusResult),
  'run.status@2': capability('run.status', 'read', 'helper', RunStatusArgs, RunStatusResult2, {
    major: 2,
  }),
  'run.cancel@1': capability('run.cancel', 'apply', 'helper', RunCancelArgs, RunCancelResult, {
    reconcile: 'observable',
    effectStep: 'stop_run',
    runSeconds: 120,
  }),
  'restore.prepare@1': capability(
    'restore.prepare',
    'plan',
    'helper',
    RestorePrepareArgs,
    RestorePrepareResult,
  ),
  'restore.execute@1': capability(
    'restore.execute',
    'apply',
    'helper',
    RestoreExecuteArgs,
    StartedRunResult,
    { reconcile: 'observable', effectStep: 'start_run', runSeconds: 120 },
  ),
  'restore.execute@2': capability(
    'restore.execute',
    'apply',
    'helper',
    RestoreExecuteArgs2,
    StartedRunResult,
    { reconcile: 'observable', effectStep: 'start_run', runSeconds: 120, major: 2 },
  ),
  'restore.verify@1': capability(
    'restore.verify',
    'apply',
    'helper',
    RestoreReverifyArgs,
    StartedRunResult,
    { reconcile: 'idempotent', effectStep: 'start_run', runSeconds: 120 },
  ),
  'restore.discard@1': capability(
    'restore.discard',
    'apply',
    'helper',
    RestoreDiscardArgs,
    RestoreDiscardResult,
    { reconcile: 'idempotent', effectStep: 'remove_scratch', runSeconds: 720, settleSeconds: 635 },
  ),
  // The update of the agent itself (ADR-0042). A start fetches the package
  // through the job's own session; the switch happens after the job ended.
  'agent.update.start@1': capability(
    'agent.update.start',
    'apply',
    'agent_and_helper',
    AgentUpdateStartArgs,
    AgentUpdateStartResult,
    // The helper may wait two minutes for the update's lock.
    { reconcile: 'observable', effectStep: 'prepare', runSeconds: 900, settleSeconds: 240 },
  ),
  'agent.update.status@1': capability(
    'agent.update.status',
    'read',
    'agent_and_helper',
    NoArgsSchema('NodeCapAgentUpdateStatusArgs'),
    AgentUpdateStatusResult,
  ),
  'agent.update.confirm@1': capability(
    'agent.update.confirm',
    'apply',
    'helper',
    AgentUpdateConfirmArgs,
    AgentUpdateConfirmResult,
    { reconcile: 'idempotent', effectStep: 'confirm', settleSeconds: 240 },
  ),
  // Building, stopping and erasing a standby (ADR-0043 §7): on the primary `standby.source.*`,
  // the others on the host of the standby. A copy is ended with run.cancel@1.
  'standby.source.check@1': capability(
    'standby.source.check',
    'read',
    'agent_and_helper',
    StandbySourceCheckArgs,
    StandbySourceCheckResultSchema,
  ),
  'standby.source.open@1': capability(
    'standby.source.open',
    'apply',
    'agent_and_helper',
    StandbySourceOpenArgs,
    StandbySourceOpenResult,
    {
      reconcile: 'idempotent',
      effectStep: 'open',
      sealedFields: [{ path: 'verifier', field: 'verifier' }],
    },
  ),
  'standby.source.close@1': capability(
    'standby.source.close',
    'apply',
    'agent_and_helper',
    StandbySourceCloseArgs,
    StandbySourceCloseResult,
    { reconcile: 'idempotent', effectStep: 'close' },
  ),
  'standby.check@1': capability(
    'standby.check',
    'read',
    'helper',
    StandbyCheckArgs,
    StandbyCheckResultSchema,
  ),
  'standby.copy.start@1': capability(
    'standby.copy.start',
    'apply',
    'helper',
    StandbyCopyStartArgs,
    StartedRunResult,
    {
      reconcile: 'observable',
      effectStep: 'start_run',
      sealedFields: [{ path: 'password', field: 'password' }],
      runSeconds: 120,
    },
  ),
  'standby.copy.status@1': capability(
    'standby.copy.status',
    'read',
    'helper',
    z
      .strictObject({ cluster: ClusterRefSchema, epoch: EpochSchema, runId: RunIdSchema })
      .meta({ id: 'NodeCapStandbyCopyStatusArgs' }),
    StandbyCopyStatusResult,
  ),
  'standby.copy.discard@1': capability(
    'standby.copy.discard',
    'apply',
    'helper',
    StandbyStepArgs('NodeCapStandbyCopyDiscardArgs'),
    StandbyCopyDiscardResult,
    { reconcile: 'idempotent', effectStep: 'discard', runSeconds: 720, settleSeconds: 635 },
  ),
  'standby.place@1': capability(
    'standby.place',
    'apply',
    'helper',
    StandbyPlaceArgs,
    StandbyPlaceResult,
    {
      reconcile: 'idempotent',
      effectStep: 'place',
      sealedFields: [{ path: 'password', field: 'password' }],
      runSeconds: 720,
      settleSeconds: 635,
    },
  ),
  'standby.discard@1': capability(
    'standby.discard',
    'apply',
    'helper',
    StandbyDiscardArgs,
    StandbyDiscardResult,
    { reconcile: 'idempotent', effectStep: 'discard', runSeconds: 720, settleSeconds: 635 },
  ),
  'standby.stop@1': capability(
    'standby.stop',
    'apply',
    'helper',
    StandbyStepArgs('NodeCapStandbyStopArgs'),
    StandbyStopResult,
    { reconcile: 'idempotent', effectStep: 'stop', runSeconds: 720, settleSeconds: 635 },
  ),
  'standby.erase@1': capability(
    'standby.erase',
    'apply',
    'helper',
    StandbyStepArgs('NodeCapStandbyEraseArgs'),
    StandbyEraseResult,
    { reconcile: 'idempotent', effectStep: 'erase', runSeconds: 720, settleSeconds: 635 },
  ),
} as const satisfies Record<string, NodeCapabilityDefinition>

/**
 * Capability majors that Wave 5 shipped and its correction retired (F1,
 * capabilities.md §6): their results, error excerpts or signed arguments can
 * carry host values the node did not classify (configuration and role
 * settings, pg_hba options, PostgreSQL error text, log lines, plain digests
 * over withheld values). The Control Plane never creates a job for one and
 * never serves a stored result, observation or statement of one (quarantine,
 * fail closed); the agent answers `capability_unsupported`. What stays stored
 * is remediated only by the owner's procedure (OD-28). Each is replaced by the
 * key it maps to.
 */
export const RETIRED_NODE_CAPABILITIES = {
  'postgres.reload@1': 'postgres.reload@2',
  'postgres.restart.plan@1': 'postgres.restart.plan@2',
  'postgres.config.inspect@1': 'postgres.config.inspect@2',
  'postgres.config.plan@1': 'postgres.config.plan@2',
  'postgres.config.apply@1': 'postgres.config.apply@2',
  'postgres.hba.inspect@1': 'postgres.hba.inspect@2',
  'postgres.hba.apply@1': 'postgres.hba.apply@2',
  'postgres.roles.inspect@1': 'postgres.roles.inspect@2',
  'postgres.roles.plan@1': 'postgres.roles.plan@2',
  'postgres.roles.apply@1': 'postgres.roles.apply@2',
  'log.inspect@1': 'log.inspect@2',
  'agent.diagnostics@1': 'agent.diagnostics@2',
} as const satisfies Record<string, NodeCapabilityKey>

export type RetiredNodeCapabilityKey = keyof typeof RETIRED_NODE_CAPABILITIES

export function isRetiredNodeCapabilityKey(value: string): value is RetiredNodeCapabilityKey {
  return Object.hasOwn(RETIRED_NODE_CAPABILITIES, value)
}

export type NodeCapabilityKey = keyof typeof NODE_CAPABILITIES
export const NODE_CAPABILITY_KEYS = Object.keys(NODE_CAPABILITIES) as NodeCapabilityKey[]

export function isNodeCapabilityKey(value: string): value is NodeCapabilityKey {
  return Object.hasOwn(NODE_CAPABILITIES, value)
}
