import type { ApiError } from '@exponetdb/sdk'
import { CliError } from '../errors.ts'
import type { CommandResult, OutputContext, SafeError } from '../output/model.ts'
import { renderHuman, renderJson, renderNdjson, type Terminal } from '../output/render.ts'
import { cleanLine } from '../output/text.ts'
import { isCliScope, scopeHint, scopeList } from '../presets.ts'
import { prop, TokenStore } from '../store.ts'
import { BUILD, CLI_VERSION, FOUR_PART, olderThan } from '../version.ts'
import { type GlobalOptions, type Parsed, parse, UsageError } from './args.ts'
import { EXIT, exitFor } from './exit.ts'
import { commandHelp, groupHelp, rootHelp } from './help.ts'
import { ProfileStore } from './profiles.ts'
import { connect, type Remote, RemoteFailure, resolveServer } from './remote.ts'
import { contextFor, type Io, type RunContext } from './run.ts'
import { type CommandSpec, commandName } from './spec.ts'

/** Whether the terminal takes UTF-8 box and ellipsis characters. */
function utf8(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return true
  const locale = env['LC_ALL'] || env['LC_CTYPE'] || env['LANG'] || ''
  return locale === '' || /utf-?8/i.test(locale)
}

export function terminalFor(io: Io, global: GlobalOptions): Terminal {
  const dumb = io.env['TERM'] === 'dumb'
  const mode = global.color ?? 'auto'
  const color =
    mode === 'always' ||
    (mode === 'auto' &&
      io.tty.stdout &&
      !dumb &&
      (io.env['NO_COLOR'] ?? '') === '' &&
      io.env['CI'] === undefined)
  return {
    columns: io.tty.stdout ? Math.max(20, io.columns ?? 80) : 120,
    color,
    ascii: dumb || !utf8(io.env, io.platform),
    quiet: global.quiet,
  }
}

/** Next steps a person can copy for well-known refusals. */
function nextFor(code: string, server?: string): string[] {
  const on = server === undefined ? '' : ` --server ${server}`
  switch (code) {
    case 'UNAUTHENTICATED':
    case 'TOKEN_EXPIRED':
    case 'GRANT_REVOKED':
    case 'signed_out':
    case 'expired':
      return [`exponetdb login${on}`]
    case 'installation_changed':
      return ['exponetdb profile show', 'exponetdb doctor']
    case 'TRANSPORT_FAILED':
    case 'CONTROL_PLANE_DEGRADED':
      return [`exponetdb doctor${on}`]
    default:
      return []
  }
}

export function apiFailure(command: string, e: ApiError, server?: string): CommandResult {
  const error: SafeError = {
    code: e.code,
    message:
      e.message ??
      (e.code === 'TRANSPORT_FAILED'
        ? 'The server could not be reached.'
        : e.code === 'RESPONSE_INVALID'
          ? 'The server answered something this CLI cannot read as the contract.'
          : 'The server refused the request.'),
    ...(e.remediation === undefined ? {} : { remediation: e.remediation }),
    ...(e.details === undefined ? {} : { details: e.details }),
  }
  return {
    command,
    status: 'error',
    exitCode: exitFor(e.code),
    error,
    ...(e.requestId === null ? {} : { requestId: e.requestId }),
    ...(e.planId === undefined ? {} : { planId: e.planId }),
    ...(e.operationId === undefined ? {} : { operationId: e.operationId }),
    next: nextFor(e.code, server),
    blocks: [],
  }
}

/**
 * The next steps of an `INSUFFICIENT_SCOPE` refusal (15-cli §3): the sign-in
 * that keeps the scopes granted now and adds the one the server named. A
 * key's scopes change on the server, so a key profile is not told to sign in.
 */
async function scopeNext(
  ctx: RunContext,
  spec: CommandSpec,
  details: unknown,
  remote: Remote | undefined,
): Promise<string[]> {
  // A refusal while connecting comes before `remote`: resolve it as the command did.
  const resolved = remote ?? (await resolveServer(ctx).catch(() => undefined))
  if ((resolved?.profile?.auth.method ?? 'oauth') !== 'oauth') {
    return ['exponetdb profile show', 'exponetdb auth scopes']
  }
  const server = resolved?.server
  const stored =
    server === undefined ? undefined : await ctx.tokens.read(server).catch(() => undefined)
  const named = prop(details, 'requiredScope')
  // A named scope the CLI can never hold (a Web App scope) gives no sign-in hint.
  const required =
    typeof named === 'string' ? (isCliScope(named) ? [named] : []) : (spec.scopes ?? [])
  const hint = scopeHint(
    stored === undefined ? [] : scopeList(stored.scope),
    required,
    server === undefined ? '' : ` --server ${server}`,
  )
  return hint.length === 0 ? ['exponetdb auth scopes', 'exponetdb auth presets'] : hint
}

/**
 * The next step of a `TIER_NOT_PERMITTED` refusal: the scopes are there, the tier is not. A tier
 * is a choice on the consent page, never a flag, so the sign-in is the same and the login's own
 * hint says what to tick there. A key's tiers change on the server.
 */
async function tierNext(ctx: RunContext, remote: Remote | undefined): Promise<string[]> {
  const resolved = remote ?? (await resolveServer(ctx).catch(() => undefined))
  if ((resolved?.profile?.auth.method ?? 'oauth') !== 'oauth') return ['exponetdb profile show']
  const server = resolved?.server
  const stored =
    server === undefined ? undefined : await ctx.tokens.read(server).catch(() => undefined)
  const scopes = stored === undefined ? [] : scopeList(stored.scope)
  return scopeHint([], scopes, server === undefined ? '' : ` --server ${server}`)
}

function cliFailure(command: string, e: CliError): CommandResult {
  return {
    command,
    status: 'error',
    exitCode: exitFor(e.code),
    error: { code: e.code, message: e.message },
    next: nextFor(e.code),
    blocks: [],
  }
}

function emit(
  io: Io,
  r: CommandResult,
  format: RunContext['format'],
  terminal: Terminal,
  context: OutputContext,
): void {
  if (format === 'json') {
    io.stdout(`${renderJson(r, context)}\n`)
    if (r.error !== undefined && terminal.columns > 0) {
      // A person reading a terminal still sees the error on stderr.
      if (io.tty.stderr) io.stderr(`${cleanLine(r.error.code)}: ${cleanLine(r.error.message)}\n`)
    }
    return
  }
  if (format === 'ndjson') {
    for (const line of renderNdjson(r, context)) io.stdout(`${line}\n`)
    return
  }
  const { out, err } = renderHuman(r, terminal)
  if (out.length > 0) io.stdout(`${out.join('\n')}\n`)
  if (err.length > 0) io.stderr(`${err.join('\n')}\n`)
}

/**
 * The machine format an invocation asked for, read from the raw arguments
 * (before `--`) and `EXPONETDB_OUTPUT`: a usage error is reported in it even
 * when the arguments did not parse, so an automated caller always gets one
 * document.
 */
export function requestedMachineFormat(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): 'json' | 'ndjson' | undefined {
  let found: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') break
    if (a === '--json') found = 'json'
    else if (a === '--output' || a === '-o') found = argv[i + 1]
    else if (a?.startsWith('--output=') === true) found = a.slice('--output='.length)
  }
  found ??= env['EXPONETDB_OUTPUT']
  return found === 'json' || found === 'ndjson' ? found : undefined
}

/** A usage error: the human text on stderr, and the error document in a machine format. */
function usageFailure(
  io: Io,
  error: UsageError,
  command: string,
  format: 'json' | 'ndjson' | undefined,
  extra: string | undefined,
): number {
  io.stderr(`Error: ${error.message}\n`)
  if (error.suggestion !== undefined) io.stderr(`Did you mean: ${error.suggestion}\n`)
  if (extra !== undefined) io.stderr(extra)
  if (format !== undefined) {
    const r: CommandResult = {
      command,
      status: 'error',
      exitCode: EXIT.usage,
      error: {
        code: 'usage',
        message: error.message,
        ...(error.suggestion === undefined
          ? {}
          : { remediation: `Did you mean: ${error.suggestion}` }),
      },
      next: [
        error.command === undefined
          ? 'exponetdb --help'
          : `exponetdb ${commandName(error.command)} --help`,
      ],
      blocks: [],
    }
    if (format === 'json') io.stdout(`${renderJson(r, {})}\n`)
    else for (const line of renderNdjson(r, {})) io.stdout(`${line}\n`)
  }
  return EXIT.usage
}

/** Runs one invocation: parse, help, the command, the output; returns the exit code. */
export async function dispatch(
  argv: readonly string[],
  io: Io,
  commands: readonly CommandSpec[],
): Promise<number> {
  let parsed: Parsed
  try {
    parsed = parse(commands, argv)
  } catch (error) {
    if (error instanceof UsageError) {
      return usageFailure(
        io,
        error,
        error.command === undefined ? '' : commandName(error.command),
        requestedMachineFormat(argv, io.env),
        error.command === undefined
          ? 'Run `exponetdb --help` for the commands.\n'
          : `Run \`exponetdb ${commandName(error.command)} --help\` for its usage.\n`,
      )
    }
    throw error
  }
  const { global, command } = parsed
  if (global.version && command === undefined) {
    io.stdout(
      `exponetdb ${BUILD.version} (${BUILD.commit}${BUILD.builtAt === null ? '' : `, built ${BUILD.builtAt}`})\n`,
    )
    return EXIT.ok
  }
  if (command === undefined || global.help) {
    const text =
      command !== undefined
        ? commandHelp(command)
        : parsed.words.length > 0
          ? (groupHelp(commands, parsed.words) ?? rootHelp(commands))
          : rootHelp(commands)
    io.stdout(`${text}\n`)
    return EXIT.ok
  }
  const profiles = new ProfileStore(io.configDir)
  const envOutput = io.env['EXPONETDB_OUTPUT']
  let format: RunContext['format'] =
    global.output ??
    (envOutput === 'json' || envOutput === 'ndjson' || envOutput === 'table' ? envOutput : 'table')
  if (global.output === undefined && envOutput === undefined) {
    // A profile's default output (when a profile is in use).
    try {
      const file = await profiles.load()
      const name = global.profile ?? io.env['EXPONETDB_PROFILE'] ?? file.current ?? undefined
      const p = name === undefined ? undefined : file.profiles[name]
      if (p?.defaults.output !== undefined) format = p.defaults.output
    } catch {
      // An unreadable profiles file is reported by the command that needs it.
    }
  }
  const terminal = terminalFor(io, global)
  let remote: Remote | undefined
  let remotePromise: Promise<Remote> | undefined
  const name = commandName(command)
  const ctx: RunContext = contextFor({
    io,
    global,
    terminal,
    format,
    tokens: new TokenStore(io.configDir),
    profiles,
    commands,
    command: name,
    remote() {
      remotePromise ??= connect(ctx).then((r) => {
        remote = r
        return r
      })
      return remotePromise
    },
    outputContext: () => remote?.context ?? {},
  })
  let r: CommandResult
  try {
    r = await command.run(ctx, parsed.input)
  } catch (error) {
    if (io.signal.aborted) {
      r = {
        command: name,
        status: 'error',
        exitCode: EXIT.interrupted,
        error: {
          code: 'interrupted',
          message: 'Interrupted. Anything the server already accepted continues there.',
        },
        blocks: [],
      }
    } else if (error instanceof UsageError) {
      return usageFailure(io, error, name, format === 'table' ? undefined : format, undefined)
    } else if (error instanceof RemoteFailure) {
      r = apiFailure(name, error.error, remote?.server)
    } else if (error instanceof CliError) {
      r = cliFailure(name, error)
    } else {
      r = {
        command: name,
        status: 'error',
        exitCode: EXIT.failure,
        error: {
          code: 'unexpected',
          message: 'The CLI failed unexpectedly; nothing more is known. Run again with --verbose.',
        },
        blocks: [],
      }
      if (global.verbose && error instanceof Error) io.stderr(`(${error.name})\n`)
    }
  }
  // A contract mismatch against a server newer than this CLI is the CLI being behind (TC-040).
  // A four-part server version (MAJOR.MAJORFEATURE.FEATURE.PATCH, versioning.md §3a) counts on
  // another scale than the CLI's SemVer: the two cannot be compared, so the hint names both.
  const newer = remote?.installation.releaseVersion ?? remote?.installation.version
  if (
    r.error?.code === 'RESPONSE_INVALID' &&
    newer !== undefined &&
    r.error.remediation === undefined
  ) {
    const remediation = FOUR_PART.test(newer)
      ? `The server (ExponetDB ${newer}) answered in a shape this CLI ${CLI_VERSION} does not know: update the CLI to the release published with that server.`
      : olderThan(CLI_VERSION, newer)
        ? `The server ${newer} is newer than this CLI ${CLI_VERSION} and answered in a shape it does not know: update the CLI.`
        : undefined
    if (remediation !== undefined) r = { ...r, error: { ...r.error, remediation } }
  }
  if (r.error?.code === 'INSUFFICIENT_SCOPE') {
    const hint = await scopeNext(ctx, command, r.error.details, remote)
    r = { ...r, next: [...new Set([...hint, ...(r.next ?? [])])] }
  }
  if (r.error?.code === 'TIER_NOT_PERMITTED') {
    const hint = await tierNext(ctx, remote)
    r = { ...r, next: [...new Set([...hint, ...(r.next ?? [])])] }
  }
  emit(io, r, format, terminal, ctx.outputContext())
  return r.exitCode
}
