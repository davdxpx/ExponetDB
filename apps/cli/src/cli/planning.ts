import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ROUTE_LIST } from '@exponetdb/contracts'
import { parseStrictYaml } from '@exponetdb/migrations/format'
import type { OperationId, Operations, PlanView } from '@exponetdb/sdk'
import type { CommandResult } from '../output/model.ts'
import { applyPlan, planResult } from './apply.ts'
import { must } from './remote.ts'
import type { ArgSpec, CommandInput, CommandSpec, FlagSpec, Remote, RunContext } from './types.ts'
import { UsageError } from './usage.ts'
import { PLAN_WAIT_FLAGS } from './watch.ts'

/**
 * Commands that make a plan through the REST API
 * ([`15-cli/README.md` §6](../../../../exponetdb-docs/15-cli/README.md#6-watching-operations)):
 * the request body comes from typed flags or from `--file` (JSON or YAML),
 * and is checked against the route's request schema before anything is
 * sent. The server plans; `--apply` applies the stored plan and watches it
 * like `plan apply`. A file is data only: it can never name a path, a
 * command or SQL the contract does not have.
 */
type PlanOperation = {
  [K in OperationId]: Operations[K]['response'] extends PlanView ? K : never
}[OperationId]

const ROUTES = new Map(ROUTE_LIST.map((r) => [r.operationId, r]))
const MAX_FILE_BYTES = 256 * 1024

export const FILE_FLAG: FlagSpec = {
  name: 'file',
  type: 'string',
  placeholder: 'path',
  description: 'The request as a JSON or YAML file (checked against the contract).',
}

export const APPLY_FLAG: FlagSpec = {
  name: 'apply',
  type: 'boolean',
  description: 'Apply the plan at once and wait until applied and verified.',
}

/** A request body from a JSON or YAML file the person names (bounded, data only). */
export async function bodyFromFile(ctx: RunContext, path: string): Promise<unknown> {
  const full = resolve(ctx.io.cwd, path)
  const text = await readFile(full, 'utf8').catch(() => {
    throw new UsageError(`The file ${full} cannot be read.`)
  })
  if (Buffer.byteLength(text) > MAX_FILE_BYTES)
    throw new UsageError(`The file ${full} is larger than 256 KiB.`)
  if (/\.ya?ml$/i.test(full)) {
    // The strict reader of the migration format: one document, no anchors,
    // aliases, tags, merge keys or duplicate keys.
    const parsed = parseStrictYaml(text)
    if (!parsed.ok)
      throw new UsageError(`The file ${full} is not valid YAML: ${parsed.error.message}`)
    return parsed.value
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new UsageError(`The file ${full} is not valid JSON.`)
  }
}

/** Checks a body against the route's request schema; a mismatch is a usage error naming the fields. */
export function checkedBody(operationId: OperationId, body: unknown): unknown {
  const route = ROUTES.get(operationId)
  if (route?.body === undefined) return body
  const parsed = route.body.safeParse(body)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.length === 0 ? '(body)' : i.path.join('.')}: ${i.message}`)
    throw new UsageError(`The request does not match the contract: ${issues.join('; ')}`)
  }
  return parsed.data
}

export interface PlanCommandSpec<Id extends PlanOperation>
  extends Omit<CommandSpec, 'run' | 'locality' | 'effect' | 'output'> {
  readonly operation: Id
  /** Path parameters from the input. */
  readonly params: (
    input: CommandInput,
    remote: Remote,
  ) => Operations[Id]['params'] | Promise<Operations[Id]['params']>
  /** The body from typed flags (ignored when `--file` is given), or `{}`. */
  readonly body?: (input: CommandInput) => Record<string, unknown>
  /**
   * Like `body`, for flags that take a path or a name where the contract takes an id: the ids
   * come from reads, so the request is checked after them and before the plan is sent. The
   * context is for what must not stand on the command line (a secret typed or piped).
   */
  readonly lookupBody?: (
    input: CommandInput,
    remote: Remote,
    ctx: RunContext,
  ) => Promise<Record<string, unknown>>
  /**
   * After the plan is made and before it is shown: names whom it touches, or reads it again where
   * only the full read says what it changes.
   */
  readonly afterPlan?: (ctx: RunContext, remote: Remote, plan: PlanView) => Promise<PlanView>
  /** Whether `--file` is offered (default when the route has a body with fields). */
  readonly file?: boolean
  /**
   * Whether `--apply` (and the wait flags) are offered (default true). A plan
   * a person must review before it runs (a recovery) leaves them out: it is
   * applied with `plan apply`, the same path with its step-up.
   */
  readonly apply?: boolean
}

/** A command that plans one change and, with `--apply`, applies and watches it. */
export function planCommand<Id extends PlanOperation>(spec: PlanCommandSpec<Id>): CommandSpec {
  const { operation, params, body, lookupBody, afterPlan, file, apply, ...rest } = spec
  const offersFile = file !== false
  const offersApply = apply !== false
  // With `--file` the file is the whole body: the typed flags and body
  // arguments are then optional at parse time, required without a file and
  // refused next to one (nothing is silently ignored).
  const bodyFlags = (rest.flags ?? []).filter((f) => f.default === undefined)
  const bodyArgs = (rest.args ?? []).filter((a) => a.body === true)
  const command: CommandSpec = {
    ...rest,
    args: (rest.args ?? []).map((a) =>
      offersFile && a.body === true && a.required === true
        ? {
            ...a,
            required: false,
            description: `${a.description} Required unless --file is given.`,
          }
        : a,
    ),
    flags: [
      ...(rest.flags ?? []).map((f) =>
        offersFile && f.required === true
          ? {
              ...f,
              required: false,
              description: `${f.description} Required unless --file is given.`,
            }
          : f,
      ),
      ...(offersFile ? [FILE_FLAG] : []),
      ...(offersApply ? [APPLY_FLAG, ...PLAN_WAIT_FLAGS] : []),
    ],
    locality: 'remote',
    effect: 'plan',
    output: 'PlanView',
    async run(ctx, input): Promise<CommandResult> {
      const path = typeof input.flags['file'] === 'string' ? input.flags['file'] : undefined
      if (offersFile) checkBodyInputs(command, input, path !== undefined, bodyFlags, bodyArgs)
      const lookup = path === undefined ? lookupBody : undefined
      const raw = path !== undefined ? await bodyFromFile(ctx, path) : (body?.(input) ?? {})
      const early = lookup === undefined ? checkedBody(operation, raw) : undefined
      const remote = await ctx.remote()
      const checked =
        lookup === undefined ? early : checkedBody(operation, await lookup(input, remote, ctx))
      const made = must(
        await remote.sdk.call(operation, {
          params: await params(input, remote),
          body: checked as Operations[Id]['body'],
        } as never),
      ) as PlanView
      // The plan exists: whatever fails from here on, its id and state are still shown.
      const plan =
        afterPlan === undefined
          ? made
          : await afterPlan(ctx, remote, made).catch(() => {
              ctx.hint(`Plan ${made.id} was made, but not everything about it could be read.`)
              return made
            })
      const name = rest.path.join(' ')
      if (!offersApply || input.flags['apply'] !== true || plan.decision === 'deny')
        return planResult(name, remote, plan)
      return applyPlan(ctx, remote, name, plan, input.flags)
    },
  }
  return command
}

function checkBodyInputs(
  command: CommandSpec,
  input: CommandInput,
  withFile: boolean,
  bodyFlags: readonly FlagSpec[],
  bodyArgs: readonly ArgSpec[],
): void {
  if (withFile) {
    const given = [
      ...bodyArgs.filter((a) => input.args[a.name] !== undefined).map((a) => `<${a.name}>`),
      ...bodyFlags.filter((f) => input.flags[f.name] !== undefined).map((f) => `--${f.name}`),
    ]
    if (given.length > 0) {
      throw new UsageError(
        `--file gives the whole request; leave out ${given.join(', ')}.`,
        undefined,
        command,
      )
    }
    return
  }
  for (const a of bodyArgs) {
    if (a.required === true && input.args[a.name] === undefined) {
      throw new UsageError(
        `Missing argument <${a.name}> (or give the request with --file).`,
        undefined,
        command,
      )
    }
  }
  for (const f of bodyFlags) {
    if (f.required === true && input.flags[f.name] === undefined) {
      throw new UsageError(
        `Missing flag --${f.name} (or give the request with --file).`,
        undefined,
        command,
      )
    }
  }
}

/** Splits `name=value` pairs of a list flag. */
export function pairs(values: readonly string[] | undefined, flag: string): [string, string][] {
  return (values ?? []).map((v) => {
    const at = v.indexOf('=')
    if (at <= 0) throw new UsageError(`--${flag} takes name=value.`)
    return [v.slice(0, at), v.slice(at + 1)]
  })
}
