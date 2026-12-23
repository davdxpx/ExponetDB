import { readFile } from 'node:fs/promises'
import { bootstrapOwnerCommand, recoverOwnerCommand } from '../composition/access.ts'
import {
  auditPrune,
  auditVerify,
  auditVerifyCopies,
  bootstrapSql,
  CommandRefused,
  keyringGenerate,
  keyringReport,
  keyringStep,
  migrate,
  nodePkiInit,
  nodePkiJobKey,
  nodePkiPostgresCa,
  rotateMcpKeyCommand,
  schemaStatus,
  writeSecretFile,
} from '../composition/commands.ts'
import {
  checkRestore,
  DEFAULT_MAX_AGE_HOURS,
  describeDumpProblem,
  inspectDumpFile,
  parseDumpReport,
} from '../composition/restore-check.ts'
import { createRuntime } from '../composition/runtime.ts'
import { BUILD } from '../config/build-info.ts'
import {
  authOperatorConfig,
  ConfigError,
  controlStoreTransportFinding,
  type Env,
  gatewayConfig,
  keyringCommandConfig,
  nodePkiCommandConfig,
  plainCommandConfig,
  restoreCheckConfig,
  type StoreConfig,
  serveConfig,
  storeCommandConfig,
  workerConfig,
} from '../config/env.ts'
import { runGateway, runServe, runWorker } from '../roles/roles.ts'

/**
 * The `exponetdb` command line. One image, three long-running roles and the
 * operator's one-shot commands. Machine-readable results go to standard
 * output as JSON; logs of one-shot commands go to standard error. Exit codes:
 * 0 success, 1 the command ran and its result is negative (verification
 * failed, schema not current), 2 usage or configuration error, 3 refused to
 * start.
 */
export interface Io {
  readonly env: Env
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
}

export const USAGE = `exponetdb <command>

Process roles (one image, three resources):
  serve                           the Web App, /auth and /api/v1 on EXPONETDB_LISTEN (EXPONETDB_PUBLIC_URL)
  worker                          maintenance tasks and the operations loop
  gateway                         heartbeat, readiness and the agent listener on EXPONETDB_GATEWAY_LISTEN (HTTP/2, mutual TLS)

Control Store:
  control-store migrate           apply and verify the Control Store bundles (login exdb_migrate)
  control-store status            schema state, read-only (a process login)
  control-store inspect-dump --input <file> --output <new file> [--database <name>]
                                  is a complete export (pg_dumpall, plain or gzip) whole; its row counts
  control-store check-restore --dump-report <file> [--max-age-hours <n>]
                                  proves a restored export on a throwaway server; use it through
                                  deploy/check-control-store-dump.sh
  control-store bootstrap-sql --credentials-file <new file> [--database <name>] [--output <new file>]

Keyring:
  keyring generate --key-id <id> [--output <new file>]
  keyring add-key --input <file> --key-id <id> --output <new file>
                                  step 1 of a rotation: a new key that only decrypts; give this keyring to
                                  every role first
  keyring activate-key --input <file> --key-id <id> --output <new file>
                                  step 2: new data keys use it, the worker moves the others to it
  keyring remove-key --input <file> --key-id <id> --output <new file>
                                  step 3: without an old key, once keyring status calls it removable
                                  (secrets.md §3.1 has the whole procedure)
  keyring status                  key ids and references (never key material)
  keyring rotate-mcp-key --purpose <mcp.request_state_key|mcp.cursor_key>
                                  a new version of an MCP installation key (login exdb_serve); serve seals
                                  with it within 5 minutes, the version before it still opens

Identity (inside the serve container, login exdb_serve):
  bootstrap owner --email <address> [--display-name <name>] [--reissue]
                                  first-owner setup link (30 minutes), printed once
  auth recover-owner --email <address> --reason-file <file>
                                  out-of-band recovery of the last owner (30-minute link)

Node agent PKI (login exdb_worker, once per installation):
  node-pki init --gateway-url <https://host:port> --server-name <dns name> --root-key-out <new file>
                                  root, CAs and the first job key; the root key goes to the file only
  node-pki postgres-ca            the PostgreSQL CA (OD-17), created once; prints its certificate
                                  for the CA bundle of clusters whose server certificates ExponetDB issues
  node-pki job-key list|stage|activate|retire <key id>
                                  job-signing key rotation: stage the next key, add it to every node
                                  (node.config.update), activate it, remove the old key, retire it

Audit:
  audit verify [--from-checkpoint <seq>]   read-only recomputation of the chain
  audit verify-copies                      the chain against every exported checkpoint copy
                                           (in the worker container, with its configuration)
  audit prune [--max-partitions <n>]       retention (login exdb_audit_maint)

Other:
  healthcheck                     exit 0 when the internal readiness probe answers 200
  version
`

class UsageError extends Error {}

function flags(args: readonly string[], allowed: readonly string[]): Map<string, string> {
  const out = new Map<string, string>()
  for (let i = 0; i < args.length; i++) {
    const name = args[i] ?? ''
    const value = args[i + 1]
    if (!allowed.includes(name) || value === undefined || value.startsWith('--') || out.has(name)) {
      throw new UsageError(name)
    }
    out.set(name, value)
    i++
  }
  return out
}

function json(io: Io, value: unknown): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`)
}

function commandRuntime(
  io: Io,
  config: StoreConfig,
  level: 'debug' | 'info' | 'warn' | 'error',
  otlp?: string,
) {
  const runtime = createRuntime({
    role: 'cli',
    logLevel: level,
    otlpEndpoint: otlp,
    write: (line) => io.stderr(`${line}\n`),
  })
  // SEC-07, REV-SEC R-04: a one-shot program (migrate as exdb_migrate above all) warns like the
  // roles when it reaches a Control Store on another host without verified TLS.
  const finding = controlStoreTransportFinding(config.controlStoreTransport)
  if (finding !== undefined) {
    runtime.logger.warn('startup.control_store_transport', {
      component: 'control_store',
      reason: finding,
    })
  }
  return runtime
}

export async function runCommand(argv: readonly string[], io: Io): Promise<number> {
  const [command, sub, ...rest] = argv
  try {
    switch (command) {
      case 'serve':
        expectNone(sub, rest)
        return await runServe(serveConfig(io.env))
      case 'worker':
        expectNone(sub, rest)
        return await runWorker(workerConfig(io.env))
      case 'gateway':
        expectNone(sub, rest)
        return await runGateway(gatewayConfig(io.env))
      case 'version':
        expectNone(sub, rest)
        json(io, { version: BUILD.version, commit: BUILD.commit })
        return 0
      case 'healthcheck':
        expectNone(sub, rest)
        return await healthcheck(io.env)
      case 'control-store':
        return await controlStore(sub, rest, io)
      case 'keyring':
        return await keyring(sub, rest, io)
      case 'audit':
        return await audit(sub, rest, io)
      case 'bootstrap':
        return await bootstrap(sub, rest, io)
      case 'auth':
        return await authCommand(sub, rest, io)
      case 'node-pki':
        return await nodePki(sub, rest, io)
      case undefined:
      case 'help':
      case '--help':
        io.stdout(USAGE)
        return command === undefined ? 2 : 0
      default:
        throw new UsageError(command)
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`exponetdb: invalid arguments\n\n${USAGE}`)
      return 2
    }
    if (error instanceof ConfigError) {
      io.stderr(`exponetdb: ${error.message}\n`)
      return 2
    }
    if (error instanceof CommandRefused) {
      io.stderr(`exponetdb: refused (${error.code})\n`)
      return 2
    }
    const code =
      error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'command_failed'
    if (error instanceof Error && error.name === 'AuthError' && /^[a-z][a-z_]{1,63}$/.test(code)) {
      // Operator refusals of the auth commands carry a fixed, secret-free explanation.
      io.stderr(`exponetdb: refused (${code}): ${error.message}\n`)
      return 2
    }
    io.stderr(
      `exponetdb: failed (${/^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'command_failed'})\n`,
    )
    return 1
  }
}

async function nodePki(sub: string | undefined, rest: readonly string[], io: Io): Promise<number> {
  if (sub === 'job-key') {
    const [step, ...args] = rest
    const config = nodePkiCommandConfig(io.env)
    const runtime = commandRuntime(io, config, config.logLevel)
    if (step === 'retire') {
      const [keyId, ...extra] = args
      if (keyId === undefined || extra.length > 0 || !/^[a-z][a-z0-9_]{0,63}$/.test(keyId)) {
        throw new UsageError('node-pki job-key retire')
      }
      json(io, await nodePkiJobKey(config, runtime, { step, keyId }))
      return 0
    }
    if ((step === 'list' || step === 'stage' || step === 'activate') && args.length === 0) {
      json(io, await nodePkiJobKey(config, runtime, { step }))
      return 0
    }
    throw new UsageError('node-pki job-key')
  }
  if (sub === 'postgres-ca') {
    expectNone(undefined, rest)
    const config = nodePkiCommandConfig(io.env)
    json(io, await nodePkiPostgresCa(config, commandRuntime(io, config, config.logLevel)))
    return 0
  }
  if (sub !== 'init') {
    throw new UsageError(sub ?? 'node-pki')
  }
  const f = flags(rest, ['--gateway-url', '--server-name', '--root-key-out'])
  const gatewayUrl = f.get('--gateway-url')
  const serverName = f.get('--server-name')
  const rootKeyOut = f.get('--root-key-out')
  if (gatewayUrl === undefined || serverName === undefined || rootKeyOut === undefined) {
    throw new UsageError('node-pki init')
  }
  const config = nodePkiCommandConfig(io.env)
  json(
    io,
    await nodePkiInit(config, commandRuntime(io, config, config.logLevel), {
      gatewayUrl,
      serverName,
      rootKeyOut,
    }),
  )
  return 0
}

function expectNone(sub: string | undefined, rest: readonly string[]): void {
  if (sub !== undefined || rest.length > 0) {
    throw new UsageError('unexpected arguments')
  }
}

async function controlStore(
  sub: string | undefined,
  rest: readonly string[],
  io: Io,
): Promise<number> {
  switch (sub) {
    case 'migrate': {
      flags(rest, [])
      const config = storeCommandConfig(io.env, 'migrate')
      const runtime = commandRuntime(io, config, config.logLevel, config.otlpEndpoint)
      const report = await migrate(config, runtime)
      json(io, report)
      return report.state.status === 'current' ? 0 : 1
    }
    case 'status': {
      flags(rest, [])
      const config = storeCommandConfig(io.env, 'readonly_store')
      const status = await schemaStatus(config, commandRuntime(io, config, config.logLevel))
      json(io, status)
      return status.status === 'current' ? 0 : 1
    }
    case 'inspect-dump': {
      const f = flags(rest, ['--input', '--output', '--database'])
      plainCommandConfig(io.env)
      const input = f.get('--input')
      const output = f.get('--output')
      if (input === undefined || output === undefined) {
        throw new UsageError('inspect-dump')
      }
      const report = await inspectDumpFile(input, f.get('--database'))
      await writeSecretFile(output, `${JSON.stringify(report)}\n`)
      for (const problem of report.problems) {
        io.stderr(`exponetdb: ${problem}: ${describeDumpProblem(problem)}\n`)
      }
      return report.problems.length === 0 ? 0 : 1
    }
    case 'check-restore': {
      const f = flags(rest, ['--dump-report', '--max-age-hours'])
      const config = restoreCheckConfig(io.env)
      const file = f.get('--dump-report')
      const maxAge = f.get('--max-age-hours') ?? String(DEFAULT_MAX_AGE_HOURS)
      if (file === undefined || !/^[1-9]\d{0,5}$/.test(maxAge)) {
        throw new UsageError('check-restore')
      }
      const dump = parseDumpReport(await readFile(file, 'utf8'))
      if (dump === undefined) {
        throw new UsageError('--dump-report')
      }
      const report = await checkRestore(config, dump, {
        maxAgeHours: Number(maxAge),
        nowMs: Date.now(),
      })
      json(io, report)
      for (const finding of report.findings) {
        io.stderr(`exponetdb: ${finding.code}: ${finding.message}\n`)
      }
      return report.result === 'passed' ? 0 : 1
    }
    case 'bootstrap-sql': {
      const f = flags(rest, ['--credentials-file', '--database', '--output'])
      plainCommandConfig(io.env)
      const credentialsFile = f.get('--credentials-file')
      if (credentialsFile === undefined) {
        throw new UsageError('--credentials-file')
      }
      const out = bootstrapSql(f.get('--database'))
      await writeSecretFile(credentialsFile, out.credentials)
      const output = f.get('--output')
      if (output === undefined) {
        io.stdout(out.script)
      } else {
        await writeSecretFile(output, out.script)
      }
      return 0
    }
    default:
      throw new UsageError(sub ?? 'control-store')
  }
}

async function keyring(sub: string | undefined, rest: readonly string[], io: Io): Promise<number> {
  switch (sub) {
    case 'generate': {
      const f = flags(rest, ['--key-id', '--output'])
      plainCommandConfig(io.env)
      const keyId = f.get('--key-id')
      if (keyId === undefined) {
        throw new UsageError('--key-id')
      }
      const text = keyringGenerate(keyId)
      const output = f.get('--output')
      if (output === undefined) {
        io.stderr('exponetdb: writing key material to standard output; prefer --output <file>\n')
        io.stdout(text)
      } else {
        await writeSecretFile(output, text)
      }
      return 0
    }
    case 'add-key':
    case 'activate-key':
    case 'remove-key': {
      const f = flags(rest, ['--input', '--key-id', '--output'])
      plainCommandConfig(io.env)
      const input = f.get('--input')
      const keyId = f.get('--key-id')
      const output = f.get('--output')
      if (input === undefined || keyId === undefined || output === undefined) {
        throw new UsageError(sub)
      }
      await writeSecretFile(output, keyringStep(sub, await readFile(input, 'utf8'), keyId))
      return 0
    }
    case 'status': {
      flags(rest, [])
      const config = keyringCommandConfig(io.env)
      const report = await keyringReport(config, commandRuntime(io, config, config.logLevel))
      json(io, report)
      return report.missing.length === 0 && report.mismatched.length === 0 ? 0 : 1
    }
    case 'rotate-mcp-key': {
      const f = flags(rest, ['--purpose'])
      const purpose = f.get('--purpose')
      if (purpose !== 'mcp.request_state_key' && purpose !== 'mcp.cursor_key') {
        throw new UsageError('--purpose')
      }
      const config = keyringCommandConfig(io.env)
      json(
        io,
        await rotateMcpKeyCommand(config, commandRuntime(io, config, config.logLevel), purpose),
      )
      return 0
    }
    default:
      throw new UsageError(sub ?? 'keyring')
  }
}

async function bootstrap(
  sub: string | undefined,
  rest: readonly string[],
  io: Io,
): Promise<number> {
  if (sub !== 'owner') {
    throw new UsageError(sub ?? 'bootstrap')
  }
  const reissue = rest.includes('--reissue')
  const f = flags(
    rest.filter((a) => a !== '--reissue'),
    ['--email', '--display-name'],
  )
  const email = f.get('--email')
  if (email === undefined) {
    throw new UsageError('--email')
  }
  const config = authOperatorConfig(io.env)
  const displayName = f.get('--display-name')
  const result = await bootstrapOwnerCommand(config, commandRuntime(io, config, config.logLevel), {
    email,
    ...(displayName === undefined ? {} : { displayName }),
    reissue,
  })
  // The link carries the one-time secret: standard output only, never a log line.
  json(io, {
    identityId: result.identityId,
    setupLink: result.link,
    expiresAt: result.expiresAt,
    reissued: result.reissued,
  })
  return 0
}

async function authCommand(
  sub: string | undefined,
  rest: readonly string[],
  io: Io,
): Promise<number> {
  if (sub !== 'recover-owner') {
    throw new UsageError(sub ?? 'auth')
  }
  const f = flags(rest, ['--email', '--reason-file'])
  const email = f.get('--email')
  const reasonFile = f.get('--reason-file')
  if (email === undefined || reasonFile === undefined) {
    throw new UsageError('recover-owner')
  }
  const config = authOperatorConfig(io.env)
  const result = await recoverOwnerCommand(config, commandRuntime(io, config, config.logLevel), {
    email,
    reasonFile,
  })
  json(io, {
    identityId: result.identityId,
    recoveryLink: result.link,
    expiresAt: result.expiresAt,
    sessionsEnded: result.sessionsEnded,
    ownersNotified: result.ownersNotified,
    notificationsDelivered: result.deliveries,
  })
  return 0
}

function positiveInt(value: string | undefined, fallback: number | undefined): number | undefined {
  if (value === undefined) {
    return fallback
  }
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new UsageError(value)
  }
  return n
}

async function audit(sub: string | undefined, rest: readonly string[], io: Io): Promise<number> {
  switch (sub) {
    case 'verify': {
      const f = flags(rest, ['--from-checkpoint'])
      const config = storeCommandConfig(io.env, 'readonly_store')
      const result = await auditVerify(
        config,
        commandRuntime(io, config, config.logLevel),
        positiveInt(f.get('--from-checkpoint'), undefined),
      )
      json(io, result)
      return result.ok ? 0 : 1
    }
    case 'verify-copies': {
      flags(rest, [])
      const config = workerConfig(io.env)
      const result = await auditVerifyCopies(config, commandRuntime(io, config, config.logLevel))
      json(io, result)
      return result.ok ? 0 : 1
    }
    case 'prune': {
      const f = flags(rest, ['--max-partitions'])
      const config = storeCommandConfig(io.env, 'audit_maint')
      const report = await auditPrune(
        config,
        commandRuntime(io, config, config.logLevel, config.otlpEndpoint),
        positiveInt(f.get('--max-partitions'), 1) ?? 1,
      )
      json(io, report)
      return 0
    }
    default:
      throw new UsageError(sub ?? 'audit')
  }
}

/**
 * The container health probe. It reads only `EXPONETDB_INTERNAL_LISTEN` (the
 * other variables of the role's environment are the role's, not its own) and
 * asks the role's internal listener.
 */
async function healthcheck(env: Env): Promise<number> {
  const listen = env['EXPONETDB_INTERNAL_LISTEN'] ?? '127.0.0.1:9464'
  const m = /^(?<host>(?:\d{1,3}\.){3}\d{1,3}|localhost|\[[0-9a-fA-F:]+\]):(?<port>\d{1,5})$/.exec(
    listen,
  )
  if (m === null) {
    return 2
  }
  const host = m.groups?.['host'] === '0.0.0.0' ? '127.0.0.1' : (m.groups?.['host'] ?? '127.0.0.1')
  try {
    const response = await fetch(`http://${host}:${m.groups?.['port'] ?? '9464'}/healthz/ready`, {
      signal: AbortSignal.timeout(3000),
    })
    await response.arrayBuffer()
    return response.status === 200 ? 0 : 1
  } catch {
    return 1
  }
}
