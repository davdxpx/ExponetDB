import { AuthError } from './errors.ts'

/**
 * Pages of the access lists (identities, grants, OAuth clients, service accounts, API keys): one
 * row more than asked for is read, and `nextCursor` is set exactly when that row exists. A cut list
 * never reads as the whole one (C-9). A cursor holds the position of the last item shown, so it
 * still continues at the same place when that row has been pruned meanwhile. It names its list, and
 * another list refuses it. An OAuth client whose review state changes between two pages changes its
 * place: it can then come twice or not at all, until the list is read again from the start.
 */
export interface Position {
  /** What a list sorts by before the date: the number of a label, or 1 for a client in review. */
  readonly rank: number
  /** As the views carry it: UTC with microseconds. */
  readonly createdAt: string
  readonly id: string
}

export interface PageRequest {
  readonly limit: number
  readonly cursor?: string | undefined
}

export interface Page<T> {
  readonly items: T[]
  readonly nextCursor: string | null
}

const PREFIX = 'ac1p_'
const POSITION =
  /^([a-z_]+)\|(\d{1,15})\|((?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([a-z]{3}_[0-7][0-9A-HJKMNP-TV-Z]{25})$/

function decode(list: string, cursor: string | undefined): Position | undefined {
  if (cursor === undefined) return undefined
  const text = cursor.startsWith(PREFIX)
    ? Buffer.from(cursor.slice(PREFIX.length), 'base64url').toString('utf8')
    : ''
  const [, of, rank, createdAt, id] = POSITION.exec(text) ?? []
  if (
    createdAt === undefined ||
    id === undefined ||
    of !== list ||
    // The pattern lets a 31 February through, which PostgreSQL would refuse as an error of its own.
    Number.isNaN(Date.parse(createdAt)) ||
    new Date(createdAt).toISOString().slice(0, 19) !== createdAt.slice(0, 19)
  ) {
    throw new AuthError('VALIDATION_FAILED', {
      details: { errors: [{ path: '/cursor', code: 'invalid', message: 'Unknown cursor.' }] },
    })
  }
  return { rank: Number(rank), createdAt, id }
}

/** One page of `read`, which returns at most `limit` items behind `after` in its own order. */
export async function readPage<T extends { readonly id: string; readonly createdAt: string }>(
  list: string,
  request: PageRequest,
  read: (limit: number, after: Position | undefined) => Promise<readonly T[]>,
  rankOf: (item: T) => number = () => 0,
): Promise<Page<T>> {
  const rows = await read(request.limit + 1, decode(list, request.cursor))
  const items = rows.slice(0, request.limit)
  const last = items.at(-1)
  const nextCursor =
    rows.length > request.limit && last !== undefined
      ? PREFIX +
        Buffer.from(`${list}|${rankOf(last)}|${last.createdAt}|${last.id}`, 'utf8').toString(
          'base64url',
        )
      : null
  return { items, nextCursor }
}
