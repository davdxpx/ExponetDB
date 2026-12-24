import { isIP } from 'node:net'
import { type InstallationId, isId } from '@exponetdb/kernel'
import { isLogLevel, type LogLevel } from '@exponetdb/observability'
import { classifyStoreTransport, isLoopbackHost } from './store-transport.ts'

/**
 * Configuration from the environment ([deployment.md §2](../../../../exponetdb-docs/12-operations/deployment.md#2-configuration)).
 *
 * Strict: every `EXPONETDB_*` variable must be known **and** used by the
 * program being started; anything else fails startup (a typo must never
 * silently disable a feature). Each process role and each one-shot command
 * has its own set. Problems name the variable and a reason code, never a
 * value: connection strings, keyrings and object storage secrets come in
 * through these variables.
 */
export type RoleName = 'serve' | 'worker' | 'gateway'
export type Program =
  | RoleName
  | 'migrate'
  | 'audit_maint'
  | 'keyring'
  | 'readonly_store'
  | 'auth_operator'
  | 'node_pki'
  | 'restore_check'

type Spec = { readonly programs: readonly Program[] }
const ROLES: readonly Program[] = ['serve', 'worker', 'gateway']
const ALL: readonly Program[] = [
  ...ROLES,
  'migrate',
  'audit_maint',
  'keyring',
  'readonly_store',
  'auth_operator',
  'node_pki',
]

const VARIABLES: Readonly<Record<string, Spec>> = {
  EXPONETDB_ROLE: { programs: ROLES },
  EXPONETDB_CONTROL_STORE_URL: {
    programs: [
      ...ROLES,
      'migrate',
      'audit_maint',
      'keyring',
      'readonly_store',
      'auth_operator',
      'node_pki',
    ],
  },
  // SEC-07: `disable` acknowledges a plaintext Control Store connection to a non-loopback host
  // (a private container network); `require` refuses one; unset, it starts with a warning.
  EXPONETDB_CONTROL_STORE_TLS: {
    programs: [
      ...ROLES,
      'migrate',
      'audit_maint',
      'keyring',
      'readonly_store',
      'auth_operator',
      'node_pki',
    ],
  },
  EXPONETDB_INSTALLATION_ID: { programs: ROLES },
  EXPONETDB_KEYRING: { programs: [...ROLES, 'keyring', 'node_pki', 'restore_check'] },
  EXPONETDB_KEYRING_FILE: { programs: [...ROLES, 'keyring', 'node_pki', 'restore_check'] },
  // Two throwaway servers of `control-store check-restore`; never a running Control Store.
  EXPONETDB_RESTORED_STORE_URL: { programs: ['restore_check'] },
  EXPONETDB_REFERENCE_STORE_URL: { programs: ['restore_check'] },
  EXPONETDB_LISTEN: { programs: ['serve'] },
  EXPONETDB_PUBLIC_URL: { programs: ['serve', 'auth_operator'] },
  EXPONETDB_WEBAUTHN_RP_ID: { programs: ['serve', 'auth_operator'] },
  EXPONETDB_TRUSTED_PROXIES: { programs: ['serve'] },
  EXPONETDB_EGRESS_ADDRESSES: { programs: ['serve'] },
  // Wave 7: further browser origins allowed to call /mcp (the public origin always is).
  EXPONETDB_MCP_ALLOWED_ORIGINS: { programs: ['serve'] },
  // How new MCP clients are admitted: `open` (default) or `review` (oauth.md §3).
  EXPONETDB_OAUTH_CLIENT_REGISTRATION: { programs: ['serve'] },
  EXPONETDB_INTERNAL_LISTEN: { programs: ROLES },
  EXPONETDB_SHUTDOWN_TIMEOUT_MS: { programs: ROLES },
  EXPONETDB_LOG_LEVEL: { programs: ALL },
  EXPONETDB_OTLP_ENDPOINT: { programs: [...ROLES, 'migrate', 'audit_maint'] },
  EXPONETDB_AUDIT_EXPORT_DIR: { programs: ['worker'] },
  EXPONETDB_AUDIT_S3_ENDPOINT: { programs: ['worker'] },
  EXPONETDB_AUDIT_S3_REGION: { programs: ['worker'] },
  EXPONETDB_AUDIT_S3_BUCKET: { programs: ['worker'] },
  EXPONETDB_AUDIT_S3_PREFIX: { programs: ['worker'] },
  EXPONETDB_AUDIT_S3_ACCESS_KEY_ID: { programs: ['worker'] },
  EXPONETDB_AUDIT_S3_SECRET_ACCESS_KEY: { programs: ['worker'] },
  EXPONETDB_AUDIT_S3_OBJECT_LOCK_MODE: { programs: ['worker'] },
  EXPONETDB_AUDIT_S3_OBJECT_LOCK_DAYS: { programs: ['worker'] },
  // Sequences lost by a restore of the Control Store, accepted by the operator (audit.md §4.5).
  EXPONETDB_AUDIT_ACCEPTED_GAPS: { programs: ['worker'] },
  // The gateway's agent listener (Wave 5): HTTP/2 mTLS, private network.
  EXPONETDB_GATEWAY_LISTEN: { programs: ['gateway'] },
  // Wave 9 Part B (adoption.md §5): engine runs are off until an operator turns them on.
  EXPONETDB_BACKUP_EXECUTION: { programs: ['serve', 'worker'] },
  EXPONETDB_CONTROL_STORE_VOLUME_BYTES: { programs: ['serve'] },
  EXPONETDB_RESTORE_EXECUTION: { programs: ['serve', 'worker'] },
  // The weekly drill by itself (restore.md §6); a person's drill does not need it.
  EXPONETDB_RESTORE_DRILLS: { programs: ['worker'] },
}

/** Reserved variables, refused until the wave that implements them (none at present). */
const NOT_YET: Readonly<Record<string, string>> = {}

export interface ConfigProblem {
  readonly variable: string
  readonly reason: string
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError'
  readonly problems: readonly ConfigProblem[]
  constructor(problems: readonly ConfigProblem[]) {
    super(
      `Configuration refused: ${problems.map((p) => `${p.variable} (${p.reason})`).join(', ')}.`,
    )
    this.problems = problems
  }
}

export interface Endpoint {
  readonly host: string
  readonly port: number
}

export interface CommonConfig {
  readonly logLevel: LogLevel
  readonly otlpEndpoint: string | undefined
}

/**
 * How a program reaches the Control Store (SEC-07): on this machine (`local`), with the
 * server's certificate and name verified (`verified`), in plaintext acknowledged with
 * `EXPONETDB_CONTROL_STORE_TLS=disable` (`acknowledged`), or, without acknowledgement, in
 * plaintext (`plaintext`) or encrypted without verifying the server (`unverified`). The last two
 * start with a warning and a readiness finding.
 */
export type ControlStoreTransport =
  | 'local'
  | 'verified'
  | 'acknowledged'
  | 'plaintext'
  | 'unverified'

export interface StoreConfig extends CommonConfig {
  /** Secret: never logged, never part of an error. */
  readonly controlStoreUrl: string
  /** Absent in configurations built by hand (tests): judged as `local`. */
  readonly controlStoreTransport?: ControlStoreTransport
}

export interface RoleConfig extends StoreConfig {
  readonly role: RoleName
  readonly installationId: InstallationId
  readonly keyringEnv: Readonly<Record<string, string | undefined>>
  readonly internalListen: Endpoint
  readonly shutdownTimeoutMs: number
}

export interface ServeConfig extends RoleConfig {
  readonly role: 'serve'
  readonly listen: Endpoint
  /** Origin of the Web App and the WebAuthn relying party (identity.md §8): trusted configuration only. */
  readonly publicUrl: string
  readonly webauthnRpId: string | undefined
  /** Peers whose `X-Forwarded-For` is believed (exact addresses or CIDR ranges). */
  readonly trustedProxies: readonly string[]
  /**
   * The addresses serve and the worker connect to managed clusters from; a
   * pg_hba plan protects ExponetDB's own access from them (control-plane.md §9.6).
   */
  readonly egressAddresses: readonly string[]
  /**
   * Browser origins besides the public origin that may call `/mcp`
   * (protocol-baseline.md M-15): exact origins, never `null` or a pattern.
   */
  readonly mcpAllowedOrigins: readonly string[]
  /**
   * `open`: CIMD and DCR clients are approved automatically and a person
   * only consents; `review`: an administrator approves every new client
   * (oauth.md §3, owner decision 2026-10-13).
   */
  readonly clientRegistration: 'open' | 'review'
  /** Absent: both disabled. */
  readonly backupExecution?: BackupExecutionConfig
  /** OD-70 (b): the Control Store's volume size in bytes; absent: not checked, health says so. */
  readonly controlStoreVolumeBytes?: number
}

/** `exponetdb bootstrap owner` and `exponetdb auth recover-owner`: the serve login and the public URL. */
export interface AuthOperatorConfig extends StoreConfig {
  readonly publicUrl: string
  readonly webauthnRpId: string | undefined
}

export type AuditExportConfig =
  | { readonly kind: 'none' }
  | { readonly kind: 'file'; readonly directory: string }
  | {
      readonly kind: 's3'
      readonly endpoint: string
      readonly region: string
      readonly bucket: string
      readonly prefix: string | undefined
      readonly accessKeyId: string
      readonly secretAccessKey: string
      readonly objectLock:
        | { readonly mode: 'COMPLIANCE' | 'GOVERNANCE'; readonly days: number }
        | undefined
    }

/**
 * Whether backup and restore runs may execute (Wave 9 Part B, ADR-0037):
 * `disabled` by default; backups `nonprod` or `all`, restores `scratch`
 * (drills only) or `all` (also recovery into a new cluster).
 */
export interface BackupExecutionConfig {
  readonly backups: 'disabled' | 'nonprod' | 'all'
  readonly restores: 'disabled' | 'scratch' | 'all'
  /** Worker only: whether it runs a drill every week by itself; absent: it does not. */
  readonly drills?: 'disabled' | 'weekly'
}

export interface WorkerConfig extends RoleConfig {
  readonly role: 'worker'
  readonly auditExport: AuditExportConfig
  /** Absent: none. Kept outside the database, which must not excuse its own gaps. */
  readonly auditAcceptedGaps?: readonly { readonly first: number; readonly last: number }[]
  /** Absent: both disabled. */
  readonly backupExecution?: BackupExecutionConfig
}

export interface GatewayConfig extends RoleConfig {
  readonly role: 'gateway'
  /** The agent listener; `undefined` opens none (control-plane.md §5). */
  readonly agentListen: Endpoint | undefined
}

export type Env = Readonly<Record<string, string | undefined>>

class Reader {
  readonly problems: ConfigProblem[] = []
  readonly #env: Env

  constructor(env: Env, program: Program) {
    this.#env = env
    for (const name of Object.keys(env).sort()) {
      if (!name.startsWith('EXPONETDB_') || env[name] === undefined) {
        continue
      }
      const spec = VARIABLES[name]
      if (spec === undefined) {
        this.problems.push({ variable: name, reason: 'unknown_variable' })
      } else if (NOT_YET[name] !== undefined) {
        this.problems.push({ variable: name, reason: NOT_YET[name] ?? 'not_available' })
      } else if (!spec.programs.includes(program)) {
        this.problems.push({ variable: name, reason: `not_used_by_${program}` })
      }
    }
  }

  raw(name: string): string | undefined {
    const value = this.#env[name]
    return value === undefined || value.length === 0 ? undefined : value
  }

  required(name: string): string | undefined {
    const value = this.raw(name)
    if (value === undefined) {
      this.problems.push({ variable: name, reason: 'missing' })
    }
    return value
  }

  invalid(name: string, reason = 'invalid'): undefined {
    this.problems.push({ variable: name, reason })
    return undefined
  }

  done<T>(value: T): T {
    if (this.problems.length > 0) {
      throw new ConfigError(this.problems)
    }
    return value
  }
}

function endpoint(r: Reader, name: string, fallback: string): Endpoint {
  const text = r.raw(name) ?? fallback
  const m = /^(?<host>(?:\d{1,3}\.){3}\d{1,3}|localhost|\[[0-9a-fA-F:]+\]):(?<port>\d{1,5})$/.exec(
    text,
  )
  const port = Number(m?.groups?.['port'])
  const host = m?.groups?.['host']
  if (host === undefined || !Number.isInteger(port) || port < 1 || port > 65_535) {
    r.invalid(name)
    return { host: '127.0.0.1', port: 1 }
  }
  return { host: host.startsWith('[') ? host.slice(1, -1) : host, port }
}

/** A literal loopback host only: `127.evil.example` is a name, not 127.0.0.0/8 (REV-SEC R-03). */
function isLoopback(host: string): boolean {
  return isLoopbackHost(host)
}

function httpsUrl(r: Reader, name: string, value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined
  }
  try {
    const url = new URL(value)
    if (url.username !== '' || url.password !== '') {
      return r.invalid(name, 'credentials_in_url')
    }
    if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname))) {
      return url.toString()
    }
    return r.invalid(name, 'https_required')
  } catch {
    return r.invalid(name)
  }
}

function common(r: Reader): CommonConfig {
  const level = r.raw('EXPONETDB_LOG_LEVEL') ?? 'info'
  const otlp = r.raw('EXPONETDB_OTLP_ENDPOINT')
  let otlpEndpoint: string | undefined
  if (otlp !== undefined) {
    try {
      const url = new URL(otlp)
      otlpEndpoint =
        url.protocol === 'https:' || url.protocol === 'http:'
          ? url.toString()
          : r.invalid('EXPONETDB_OTLP_ENDPOINT')
    } catch {
      r.invalid('EXPONETDB_OTLP_ENDPOINT')
    }
  }
  return {
    logLevel: isLogLevel(level) ? level : (r.invalid('EXPONETDB_LOG_LEVEL') ?? 'info'),
    otlpEndpoint,
  }
}

function storeConnection(r: Reader): {
  readonly controlStoreUrl: string
  readonly controlStoreTransport: ControlStoreTransport
} {
  const value = r.required('EXPONETDB_CONTROL_STORE_URL')
  if (value === undefined) {
    return { controlStoreUrl: '', controlStoreTransport: 'local' }
  }
  let transport: ControlStoreTransport = 'local'
  try {
    const url = new URL(value)
    if (
      (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') ||
      url.username === '' ||
      url.password === '' ||
      url.hostname === '' ||
      url.pathname.length < 2
    ) {
      r.invalid('EXPONETDB_CONTROL_STORE_URL')
    } else {
      transport = storeTransport(r, url)
    }
  } catch {
    r.invalid('EXPONETDB_CONTROL_STORE_URL')
  }
  return { controlStoreUrl: value, controlStoreTransport: transport }
}

/**
 * SEC-07 ([deployment.md §2](../../../../exponetdb-docs/12-operations/deployment.md#2-configuration)):
 * the Control Store carries the SCRAM exchange, every grant, plan and audit
 * event. A connection to anything but this machine (a loopback host or a
 * Unix socket) should verify the server's certificate and name
 * (`sslmode=verify-full`). Staged rollout (orchestrator review of SEC-07):
 *
 * - unset: plaintext or an unverified TLS mode still starts, with a startup
 *   warning and the readiness finding `control_store_plaintext` or
 *   `control_store_unverified` (refusal is a planned default, OD-82);
 * - `require`: such a URL is refused at startup;
 * - `disable`: plaintext on a private network is acknowledged; no warning.
 */
function storeTransport(r: Reader, url: URL): ControlStoreTransport {
  const mode = r.raw('EXPONETDB_CONTROL_STORE_TLS')
  if (mode !== undefined && mode !== 'disable' && mode !== 'require') {
    r.invalid('EXPONETDB_CONTROL_STORE_TLS')
    return 'local'
  }
  // Read as the `pg` driver reads it (REV-SEC R-03): the last repeated parameter, a `host`
  // query parameter over the authority, and this driver's meaning of each `sslmode`.
  let transport: ReturnType<typeof classifyStoreTransport>
  try {
    transport = classifyStoreTransport(url.toString())
  } catch {
    r.invalid('EXPONETDB_CONTROL_STORE_URL')
    return 'local'
  }
  if (transport === 'local' || transport === 'verified') {
    return transport
  }
  if (mode === 'disable') {
    return 'acknowledged'
  }
  if (mode === 'require') {
    r.invalid(
      'EXPONETDB_CONTROL_STORE_URL',
      transport === 'plaintext' ? 'tls_required' : 'tls_verify_full_required',
    )
  }
  return transport
}

/** The readiness finding of a Control Store transport, or undefined when there is none (SEC-07). */
export function controlStoreTransportFinding(
  transport: ControlStoreTransport | undefined,
): 'control_store_plaintext' | 'control_store_unverified' | undefined {
  return transport === 'plaintext'
    ? 'control_store_plaintext'
    : transport === 'unverified'
      ? 'control_store_unverified'
      : undefined
}

type RoleBase = Omit<RoleConfig, 'installationId'> & {
  readonly installationId: InstallationId | undefined
}

/** After `done`, a required value is present; this only satisfies the type system. */
function present(base: RoleBase): RoleConfig {
  const { installationId } = base
  if (installationId === undefined) {
    throw new ConfigError([{ variable: 'EXPONETDB_INSTALLATION_ID', reason: 'missing' }])
  }
  return { ...base, installationId }
}

function roleBase(r: Reader, role: RoleName): RoleBase {
  const declared = r.raw('EXPONETDB_ROLE')
  if (declared !== undefined && declared !== role) {
    r.invalid('EXPONETDB_ROLE', 'role_mismatch')
  }
  const installation = r.required('EXPONETDB_INSTALLATION_ID')
  if (installation !== undefined && !isId('ins', installation)) {
    r.invalid('EXPONETDB_INSTALLATION_ID')
  }
  const inline = r.raw('EXPONETDB_KEYRING')
  const file = r.raw('EXPONETDB_KEYRING_FILE')
  if (inline === undefined && file === undefined) {
    r.invalid('EXPONETDB_KEYRING', 'missing')
  }
  if (inline !== undefined && file !== undefined) {
    r.invalid('EXPONETDB_KEYRING_FILE', 'keyring_ambiguous')
  }
  const timeout = Number(r.raw('EXPONETDB_SHUTDOWN_TIMEOUT_MS') ?? '25000')
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 300_000) {
    r.invalid('EXPONETDB_SHUTDOWN_TIMEOUT_MS')
  }
  return {
    ...common(r),
    role,
    ...storeConnection(r),
    installationId: isId('ins', installation) ? installation : undefined,
    keyringEnv: { EXPONETDB_KEYRING: inline, EXPONETDB_KEYRING_FILE: file },
    internalListen: endpoint(r, 'EXPONETDB_INTERNAL_LISTEN', '127.0.0.1:9464'),
    shutdownTimeoutMs: timeout,
  }
}

const RP_ID =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/
/** An IPv4 or IPv6 address, or a CIDR range of either family (prefix within the family's width). */
function validProxy(entry: string): boolean {
  const [base = '', bits, extra] = entry.split('/')
  const version = isIP(base)
  if (extra !== undefined || version === 0) {
    return false
  }
  return (
    bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (version === 4 ? 32 : 128))
  )
}

function publicOrigin(r: Reader): string {
  const url = httpsUrl(r, 'EXPONETDB_PUBLIC_URL', r.required('EXPONETDB_PUBLIC_URL'))
  if (url === undefined) {
    return ''
  }
  const parsed = new URL(url)
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    r.invalid('EXPONETDB_PUBLIC_URL', 'origin_only')
  }
  return parsed.origin
}

function rpId(r: Reader, origin: string): string | undefined {
  const value = r.raw('EXPONETDB_WEBAUTHN_RP_ID')
  if (value === undefined || origin === '') {
    return value
  }
  const host = new URL(origin).hostname
  if (!RP_ID.test(value) || !(host === value || host.endsWith(`.${value}`))) {
    return r.invalid('EXPONETDB_WEBAUTHN_RP_ID', 'not_the_host_or_a_parent')
  }
  return value
}

/** An unknown value is refused, never read as `disabled` or as `all`. */
function backupExecution(r: Reader): BackupExecutionConfig {
  const backups = r.raw('EXPONETDB_BACKUP_EXECUTION') ?? 'disabled'
  const restores = r.raw('EXPONETDB_RESTORE_EXECUTION') ?? 'disabled'
  if (backups !== 'disabled' && backups !== 'nonprod' && backups !== 'all') {
    r.invalid('EXPONETDB_BACKUP_EXECUTION')
  }
  if (restores !== 'disabled' && restores !== 'scratch' && restores !== 'all') {
    r.invalid('EXPONETDB_RESTORE_EXECUTION')
  }
  return {
    backups: backups === 'nonprod' || backups === 'all' ? backups : 'disabled',
    restores: restores === 'scratch' || restores === 'all' ? restores : 'disabled',
  }
}

export function serveConfig(env: Env): ServeConfig {
  const r = new Reader(env, 'serve')
  const base = present(r.done(roleBase(r, 'serve')))
  const origin = publicOrigin(r)
  const proxies = (r.raw('EXPONETDB_TRUSTED_PROXIES') ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
  if (proxies.length > 16 || proxies.some((p) => !validProxy(p))) {
    r.invalid('EXPONETDB_TRUSTED_PROXIES')
  }
  const egress = (r.raw('EXPONETDB_EGRESS_ADDRESSES') ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter((a) => a.length > 0)
  if (egress.length > 8 || egress.some((a) => isIP(a) === 0 || a !== a.toLowerCase())) {
    r.invalid('EXPONETDB_EGRESS_ADDRESSES')
  }
  const mcpOrigins = (r.raw('EXPONETDB_MCP_ALLOWED_ORIGINS') ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0)
  const allowed: string[] = []
  for (const value of mcpOrigins) {
    const url = httpsUrl(r, 'EXPONETDB_MCP_ALLOWED_ORIGINS', value)
    if (url === undefined) {
      break
    }
    const parsed = new URL(url)
    if (!/^(?:[a-z0-9-]+\.)*[a-z0-9-]+$|^\[[0-9a-f:.]+\]$/.test(parsed.hostname)) {
      r.invalid('EXPONETDB_MCP_ALLOWED_ORIGINS')
      break
    }
    if (parsed.origin !== value) {
      r.invalid('EXPONETDB_MCP_ALLOWED_ORIGINS', 'origin_only')
      break
    }
    allowed.push(value)
  }
  if (mcpOrigins.length > 8) {
    r.invalid('EXPONETDB_MCP_ALLOWED_ORIGINS')
  }
  const registration = r.raw('EXPONETDB_OAUTH_CLIENT_REGISTRATION') ?? 'open'
  if (registration !== 'open' && registration !== 'review') {
    r.invalid('EXPONETDB_OAUTH_CLIENT_REGISTRATION')
  }
  return r.done({
    ...base,
    role: 'serve',
    listen: endpoint(r, 'EXPONETDB_LISTEN', '0.0.0.0:8080'),
    publicUrl: origin,
    webauthnRpId: rpId(r, origin),
    trustedProxies: proxies,
    egressAddresses: [...new Set(egress)],
    mcpAllowedOrigins: [...new Set(allowed)],
    clientRegistration: registration === 'review' ? 'review' : 'open',
    backupExecution: backupExecution(r),
    ...volumeBytes(r),
  })
}

/** A positive whole number of bytes, at least 1 GiB; anything else is refused, never ignored. */
function volumeBytes(r: Reader): { controlStoreVolumeBytes?: number } {
  const raw = r.raw('EXPONETDB_CONTROL_STORE_VOLUME_BYTES')
  if (raw === undefined) return {}
  const n = Number(raw)
  if (!/^[0-9]{1,16}$/.test(raw) || !Number.isSafeInteger(n) || n < 1024 ** 3) {
    r.invalid('EXPONETDB_CONTROL_STORE_VOLUME_BYTES')
  }
  return { controlStoreVolumeBytes: n }
}

export function authOperatorConfig(env: Env): AuthOperatorConfig {
  const r = new Reader(env, 'auth_operator')
  const base = common(r)
  const store = storeConnection(r)
  const origin = publicOrigin(r)
  return r.done({ ...base, ...store, publicUrl: origin, webauthnRpId: rpId(r, origin) })
}

function auditExport(r: Reader): AuditExportConfig {
  const dir = r.raw('EXPONETDB_AUDIT_EXPORT_DIR')
  const s3 = r.raw('EXPONETDB_AUDIT_S3_ENDPOINT')
  if (dir !== undefined && s3 !== undefined) {
    r.invalid('EXPONETDB_AUDIT_EXPORT_DIR', 'one_export_sink_only')
  }
  if (dir !== undefined) {
    return dir.startsWith('/')
      ? { kind: 'file', directory: dir }
      : (r.invalid('EXPONETDB_AUDIT_EXPORT_DIR') ?? { kind: 'none' })
  }
  if (s3 === undefined) {
    for (const name of Object.keys(VARIABLES).filter((n) => n.startsWith('EXPONETDB_AUDIT_S3_'))) {
      if (r.raw(name) !== undefined) {
        r.invalid(name, 'requires_EXPONETDB_AUDIT_S3_ENDPOINT')
      }
    }
    return { kind: 'none' }
  }
  const endpointUrl = httpsUrl(r, 'EXPONETDB_AUDIT_S3_ENDPOINT', s3) ?? ''
  const region = r.required('EXPONETDB_AUDIT_S3_REGION') ?? ''
  if (region !== '' && !/^[a-z0-9-]{1,32}$/.test(region)) {
    r.invalid('EXPONETDB_AUDIT_S3_REGION')
  }
  const bucket = r.required('EXPONETDB_AUDIT_S3_BUCKET') ?? ''
  if (bucket !== '' && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    r.invalid('EXPONETDB_AUDIT_S3_BUCKET')
  }
  const prefix = r.raw('EXPONETDB_AUDIT_S3_PREFIX')
  if (prefix !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(prefix)) {
    r.invalid('EXPONETDB_AUDIT_S3_PREFIX')
  }
  const mode = r.raw('EXPONETDB_AUDIT_S3_OBJECT_LOCK_MODE')
  const daysText = r.raw('EXPONETDB_AUDIT_S3_OBJECT_LOCK_DAYS')
  let objectLock: { mode: 'COMPLIANCE' | 'GOVERNANCE'; days: number } | undefined
  if (mode !== undefined || daysText !== undefined) {
    const days = Number(daysText)
    if (mode !== 'COMPLIANCE' && mode !== 'GOVERNANCE') {
      r.invalid('EXPONETDB_AUDIT_S3_OBJECT_LOCK_MODE')
    } else if (!Number.isInteger(days) || days < 1 || days > 36_500) {
      r.invalid('EXPONETDB_AUDIT_S3_OBJECT_LOCK_DAYS')
    } else {
      objectLock = { mode, days }
    }
  }
  return {
    kind: 's3',
    endpoint: endpointUrl,
    region,
    bucket,
    prefix,
    accessKeyId: r.required('EXPONETDB_AUDIT_S3_ACCESS_KEY_ID') ?? '',
    secretAccessKey: r.required('EXPONETDB_AUDIT_S3_SECRET_ACCESS_KEY') ?? '',
    objectLock,
  }
}

/** `<first>-<last>`, comma separated: ascending, not overlapping, at most 16. */
function acceptedGaps(r: Reader): NonNullable<WorkerConfig['auditAcceptedGaps']> {
  const text = r.raw('EXPONETDB_AUDIT_ACCEPTED_GAPS')
  if (text === undefined) return []
  const gaps = text.split(',').map((part) => {
    const m = /^([1-9][0-9]{0,14})-([1-9][0-9]{0,14})$/.exec(part.trim())
    return { first: Number(m?.[1] ?? 0), last: Number(m?.[2] ?? 0) }
  })
  const ordered = gaps.every(
    (g, i) => g.first >= 1 && g.first <= g.last && g.first > (gaps[i - 1]?.last ?? 0),
  )
  if (gaps.length > 16 || !ordered) {
    r.invalid('EXPONETDB_AUDIT_ACCEPTED_GAPS')
    return []
  }
  return gaps
}

export function workerConfig(env: Env): WorkerConfig {
  const r = new Reader(env, 'worker')
  const base = roleBase(r, 'worker')
  const exportConfig = auditExport(r)
  const gaps = acceptedGaps(r)
  const execution = backupExecution(r)
  const drills = r.raw('EXPONETDB_RESTORE_DRILLS') ?? 'disabled'
  if (drills !== 'disabled' && drills !== 'weekly') r.invalid('EXPONETDB_RESTORE_DRILLS')
  return {
    ...present(r.done(base)),
    role: 'worker',
    auditExport: exportConfig,
    auditAcceptedGaps: gaps,
    backupExecution: { ...execution, drills: drills === 'weekly' ? 'weekly' : 'disabled' },
  }
}

export function gatewayConfig(env: Env): GatewayConfig {
  const r = new Reader(env, 'gateway')
  const base = roleBase(r, 'gateway')
  const agentListen =
    r.raw('EXPONETDB_GATEWAY_LISTEN') === undefined
      ? undefined
      : endpoint(r, 'EXPONETDB_GATEWAY_LISTEN', '')
  return { ...present(r.done(base)), role: 'gateway', agentListen }
}

/** `exponetdb node-pki init`: the worker login and the keyring. */
export function nodePkiCommandConfig(env: Env): StoreConfig & { keyringEnv: Env } {
  const r = new Reader(env, 'node_pki')
  const base = common(r)
  return r.done({
    ...base,
    ...storeConnection(r),
    keyringEnv: {
      EXPONETDB_KEYRING: r.raw('EXPONETDB_KEYRING'),
      EXPONETDB_KEYRING_FILE: r.raw('EXPONETDB_KEYRING_FILE'),
    },
  })
}

/** One-shot commands that use one Control Store login (migrate, audit maintenance, read-only checks). */
export function storeCommandConfig(
  env: Env,
  program: 'migrate' | 'audit_maint' | 'readonly_store',
): StoreConfig {
  const r = new Reader(env, program)
  const base = common(r)
  return r.done({ ...base, ...storeConnection(r) })
}

/** `exponetdb keyring status`: the keyring and a Control Store login to compare it with. */
export function keyringCommandConfig(env: Env): StoreConfig & { keyringEnv: Env } {
  const r = new Reader(env, 'keyring')
  const base = common(r)
  return r.done({
    ...base,
    ...storeConnection(r),
    keyringEnv: {
      EXPONETDB_KEYRING: r.raw('EXPONETDB_KEYRING'),
      EXPONETDB_KEYRING_FILE: r.raw('EXPONETDB_KEYRING_FILE'),
    },
  })
}

export interface RestoreCheckConfig {
  readonly restoredUrl: string
  readonly referenceUrl: string
  readonly keyringEnv: Env
}

/**
 * `exponetdb control-store check-restore`: two throwaway servers and the keyring. It has its own
 * variables and no other command's `EXPONETDB_CONTROL_STORE_URL`, so the environment of a running role can
 * never point it at the live store.
 */
export function restoreCheckConfig(env: Env): RestoreCheckConfig {
  const r = new Reader(env, 'restore_check')
  const url = (name: string): string => {
    const value = r.required(name) ?? ''
    if (value !== '' && !/^postgres(?:ql)?:\/\/[^/@]+@[^/@]+\//.test(value)) {
      r.invalid(name)
    }
    return value
  }
  return r.done({
    restoredUrl: url('EXPONETDB_RESTORED_STORE_URL'),
    referenceUrl: url('EXPONETDB_REFERENCE_STORE_URL'),
    keyringEnv: {
      EXPONETDB_KEYRING: r.raw('EXPONETDB_KEYRING'),
      EXPONETDB_KEYRING_FILE: r.raw('EXPONETDB_KEYRING_FILE'),
    },
  })
}

/** Commands without a Control Store (`version`, `keyring generate`, `bootstrap-sql`): only the log level. */
export function plainCommandConfig(env: Env): Pick<CommonConfig, 'logLevel'> {
  const r = new Reader(env, 'keyring')
  for (const name of [
    'EXPONETDB_CONTROL_STORE_URL',
    'EXPONETDB_KEYRING',
    'EXPONETDB_KEYRING_FILE',
  ]) {
    if (r.raw(name) !== undefined) {
      r.invalid(name, 'not_used_by_this_command')
    }
  }
  const level = r.raw('EXPONETDB_LOG_LEVEL') ?? 'info'
  return r.done({
    logLevel: isLogLevel(level) ? level : (r.invalid('EXPONETDB_LOG_LEVEL') ?? 'info'),
  })
}
