import type { OperationId, Operations } from '@exponetdb/sdk'
import { countLine, header, plural } from '../output/format.ts'
import { type Block, type Column, type CommandResult, result } from '../output/model.ts'
import { EXIT } from './exit.ts'
import {
  type ArrayField,
  collect,
  collectField,
  type ElementOf,
  LIST_FLAGS,
  type ListId,
  listingFailure,
  nextPage,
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

/**
 * How each item is shown: as a table row, or as blocks of its own where a row would cut facts a
 * person must read whole.
 */
type Shown<T> =
  | {
      readonly columns: readonly Column[]
      readonly row: (item: T, now: number) => readonly string[]
    }
  | { readonly detail: (item: T, now: number) => readonly Block[] }

function itemBlocks<T>(
  items: readonly T[],
  now: number,
  shown: Shown<T>,
  empty: string,
): readonly Block[] {
  if (!('detail' in shown)) {
    return [
      {
        kind: 'table',
        columns: shown.columns,
        rows: items.map((i) => shown.row(i, now)),
        empty,
      },
    ]
  }
  return items.length === 0
    ? [{ kind: 'table', columns: [], rows: [], empty }]
    : items.flatMap((i) => shown.detail(i, now))
}

type ItemOf<Id extends ListId> = Operations[Id]['response']['items'][number]

export type ListSpec<Id extends ListId> = ListBase<Id> & Shown<ItemOf<Id>>

interface ListBase<Id extends ListId> extends ReadBase {
  readonly operation: Id
  readonly noun: string
  /** Path parameters; may resolve a reference (a slug) through the server. */
  readonly params?: (
    input: CommandInput,
    remote: Remote,
  ) => Operations[Id]['params'] | Promise<Operations[Id]['params']>
  readonly query?: (input: CommandInput) => Record<string, unknown>
  /** A filter the route does not have: applied to every page before the limit counts. */
  readonly keep?: (item: ItemOf<Id>, input: CommandInput) => boolean
  readonly empty?: string
}

export function listCommand<Id extends ListId>(spec: ListSpec<Id>): CommandSpec {
  const { operation, noun, params, query, keep, empty, title, ...rest } = spec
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
        ...itemBlocks(listing.items, now, spec, empty ?? `No ${plural(noun)} you may read.`),
        countLine(listing.items.length, noun, listing.partial),
      ]
      return (
        listingFailure(name, listing, { blocks }) ??
        result({
          command: name,
          items: listing.items,
          blocks,
          next:
            listing.nextCursor === null
              ? []
              : [nextPage(rest.path, rest.args ?? [], input, listing.nextCursor)],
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
export type FieldListSpec<
  Id extends keyof Operations,
  K extends ArrayField<Operations[Id]['response']>,
> = FieldListBase<Id, K> & Shown<ElementOf<Operations[Id]['response'], K>>

interface FieldListBase<
  Id extends keyof Operations,
  K extends ArrayField<Operations[Id]['response']>,
> extends ReadBase {
  readonly operation: Id
  readonly field: K
  readonly noun: string
  readonly params?: (input: CommandInput) => Operations[Id]['params']
  readonly query?: (input: CommandInput) => Record<string, unknown>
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
  const { operation, field, noun, params, query, empty, pageMax, facts, title, ...rest } = spec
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
        ...itemBlocks(listing.items, now, spec, empty ?? `No ${plural(noun)} you may read.`),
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
          next:
            listing.nextCursor === null
              ? []
              : [nextPage(rest.path, rest.args ?? [], input, listing.nextCursor)],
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
  /** Whether what was read is itself a failure (exit code 1): a broken audit chain, say. */
  readonly failed?: (value: Operations[Id]['response']) => boolean
}

export function showCommand<Id extends ShowId>(spec: ShowSpec<Id>): CommandSpec {
  const { operation, params, query, view, next, failed, title, ...rest } = spec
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
        ...(failed?.(value) === true ? { status: 'failed', exitCode: EXIT.failure } : {}),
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
