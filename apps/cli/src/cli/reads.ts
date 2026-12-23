import type { OperationId, Operations } from '@exponetdb/sdk'
import { countLine, header, plural } from '../output/format.ts'
import { type Block, type Column, type CommandResult, result } from '../output/model.ts'
import {
  type ArrayField,
  collect,
  collectField,
  type ElementOf,
  LIST_FLAGS,
  type ListId,
  listingFailure,
} from './lists.ts'
import { must } from './remote.ts'
import type { CommandInput, CommandSpec, FlagSpec, Remote } from './types.ts'

/**
 * Read commands over one REST route: a list (paged, every item, partial
 * listings reported) or one resource (a detail view). The view never
 * invents a value: an absent field reads as `unknown` or `-`, and the JSON
 * output carries the server's answer as it was validated.
 */
interface ReadBase extends Omit<CommandSpec, 'run' | 'locality' | 'effect'> {
  readonly title: string
}

export interface ListSpec<Id extends ListId> extends ReadBase {
  readonly operation: Id
  readonly noun: string
  /** Path parameters; may resolve a reference (a slug) through the server. */
  readonly params?: (
    input: CommandInput,
    remote: Remote,
  ) => Operations[Id]['params'] | Promise<Operations[Id]['params']>
  readonly query?: (input: CommandInput) => Record<string, unknown>
  /** A filter the route does not have: applied to every page before the limit counts. */
  readonly keep?: (
    item: Operations[Id]['response']['items'][number],
    input: CommandInput,
  ) => boolean
  readonly columns: readonly Column[]
  readonly row: (
    item: Operations[Id]['response']['items'][number],
    now: number,
  ) => readonly string[]
  readonly empty?: string
}

/** The command that reads the next page of the same list: its arguments and flags as given. */
function nextPage(
  spec: Pick<ReadBase, 'path' | 'args' | 'flags'>,
  input: CommandInput,
  cursor: string,
): string {
  const quote = (text: string) =>
    /^[\w./:@,+-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`
  const args = (spec.args ?? []).flatMap((a) => {
    const value = input.args[a.name]
    return value === undefined ? [] : [value].flat().map((v) => quote(String(v)))
  })
  const flags = (spec.flags ?? []).flatMap((f) => {
    const value = input.flags[f.name]
    if (value === undefined || value === false || value === f.default) return []
    if (value === true) return [`--${f.name}`]
    return [`--${f.name}`, quote([value].flat().join(','))]
  })
  return ['exponetdb', ...spec.path, ...args, ...flags, '--cursor', cursor].join(' ')
}

export function listCommand<Id extends ListId>(spec: ListSpec<Id>): CommandSpec {
  const { operation, noun, params, query, keep, columns, row, empty, title, ...rest } = spec
  return {
    ...rest,
    flags: [...(rest.flags ?? []), ...LIST_FLAGS],
    locality: 'remote',
    effect: 'read',
    async run(ctx, input): Promise<CommandResult> {
      const remote = await ctx.remote()
      const listing = await collect(
        remote,
        operation,
        await params?.(input, remote),
        (query?.(input) ?? {}) as never,
        input.flags,
        undefined,
        keep === undefined ? undefined : (item) => keep(item, input),
      )
      const now = ctx.io.now()
      const name = rest.path.join(' ')
      const blocks: Block[] = [
        header(title, remote.context),
        {
          kind: 'table',
          columns,
          rows: listing.items.map((i) => row(i, now)),
          empty: empty ?? `No ${plural(noun)} you may read.`,
        },
        countLine(listing.items.length, noun, listing.partial),
      ]
      return (
        listingFailure(name, listing, { blocks }) ??
        result({
          command: name,
          items: listing.items,
          blocks,
          next: listing.nextCursor === null ? [] : [nextPage(rest, input, listing.nextCursor)],
        })
      )
    },
  }
}

/**
 * A paged read whose items are in a named field next to facts of the whole
 * answer (`clusters` of the backup overview, `backups` of a cluster's
 * catalog, `runs`, `drills`, `restores`): the facts of the first page come
 * before the table, the JSON output carries them with every item asked for.
 */
export interface FieldListSpec<
  Id extends keyof Operations,
  K extends ArrayField<Operations[Id]['response']>,
> extends ReadBase {
  readonly operation: Id
  readonly field: K
  readonly noun: string
  readonly params?: (input: CommandInput) => Operations[Id]['params']
  readonly query?: (input: CommandInput) => Record<string, unknown>
  readonly columns: readonly Column[]
  readonly row: (item: ElementOf<Operations[Id]['response'], K>, now: number) => readonly string[]
  readonly empty?: string
  /** The largest page the route serves (default 200). */
  readonly pageMax?: number
  /** Blocks from the first page's facts, shown before the table. */
  readonly facts?: (first: Operations[Id]['response'], now: number) => readonly Block[]
}

export function fieldListCommand<
  Id extends keyof Operations,
  K extends ArrayField<Operations[Id]['response']>,
>(spec: FieldListSpec<Id, K>): CommandSpec {
  const {
    operation,
    field,
    noun,
    params,
    query,
    columns,
    row,
    empty,
    pageMax,
    facts,
    title,
    ...rest
  } = spec
  return {
    ...rest,
    flags: [...(rest.flags ?? []), ...LIST_FLAGS],
    locality: 'remote',
    effect: 'read',
    async run(ctx, input): Promise<CommandResult> {
      const remote = await ctx.remote()
      const listing = await collectField(
        remote,
        operation,
        params?.(input),
        query?.(input) ?? {},
        input.flags,
        field,
        pageMax,
      )
      const now = ctx.io.now()
      const name = rest.path.join(' ')
      const blocks: Block[] = [
        header(title, remote.context),
        ...(listing.first === undefined || facts === undefined ? [] : facts(listing.first, now)),
        {
          kind: 'table',
          columns,
          rows: listing.items.map((i) => row(i, now)),
          empty: empty ?? `No ${plural(noun)} you may read.`,
        },
        countLine(listing.items.length, noun, listing.partial),
      ]
      const data =
        listing.first === undefined
          ? undefined
          : {
              ...(listing.first as object),
              [field]: listing.items,
              nextCursor: listing.nextCursor,
              ...(listing.partial ? { partial: true } : {}),
            }
      return (
        listingFailure(name, listing, { blocks, ...(data === undefined ? {} : { data }) }) ??
        result({
          command: name,
          items: listing.items,
          ...(data === undefined ? {} : { data }),
          blocks,
          next: listing.nextCursor === null ? [] : [nextPage(rest, input, listing.nextCursor)],
        })
      )
    },
  }
}

type ShowId = {
  [K in OperationId]: Operations[K]['body'] extends Record<string, never> ? K : never
}[OperationId]

export interface ShowSpec<Id extends ShowId> extends ReadBase {
  readonly operation: Id
  readonly params: (
    input: CommandInput,
    remote: Remote,
  ) => Operations[Id]['params'] | Promise<Operations[Id]['params']>
  readonly query?: (input: CommandInput) => Record<string, unknown>
  readonly view: (value: Operations[Id]['response'], now: number) => readonly Block[]
  readonly next?: (value: Operations[Id]['response']) => readonly string[]
}

export function showCommand<Id extends ShowId>(spec: ShowSpec<Id>): CommandSpec {
  const { operation, params, query, view, next, title, ...rest } = spec
  return {
    ...rest,
    locality: 'remote',
    effect: 'read',
    async run(ctx, input): Promise<CommandResult> {
      const remote = await ctx.remote()
      const value = must(
        await remote.sdk.call(operation, {
          params: await params(input, remote),
          ...(query === undefined ? {} : { query: query(input) }),
        } as never),
      ) as Operations[Id]['response']
      return result({
        command: rest.path.join(' '),
        data: value,
        blocks: [header(title, remote.context), ...view(value, ctx.io.now())],
        next: next?.(value) ?? [],
      })
    },
  }
}

/** A required positional argument as a string. */
export const arg = (input: CommandInput, name: string): string => String(input.args[name] ?? '')

/** An optional string flag. */
export const flag = (input: CommandInput, name: string): string | undefined =>
  typeof input.flags[name] === 'string' ? (input.flags[name] as string) : undefined

export const TARGET_FLAG: FlagSpec = {
  name: 'target',
  type: 'string',
  placeholder: 'target',
  description: 'A target id (tgt_…) or path (product/project/environment).',
}
