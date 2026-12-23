import type { Readable } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ResponseOf } from '../../lib/api/client.ts'
import { useApi } from '../../lib/api/context.tsx'
import { type QueryLike, toReadable } from '../../lib/query/readable.ts'
import { useSettled } from '../fleet/settled.ts'
import type { HistorySelection } from './history-range.ts'
import {
  findingsQuery,
  HISTORY_POLL_MS,
  historyQuery,
  migrationStreamQuery,
  operationsQuery,
  targetMigrationsQuery,
} from './keys.ts'

/** One block's read: the truthful state, a way to read again and whether a read is running. */
export interface BlockRead<T> {
  readonly readable: Readable<T>
  readonly refetch: () => void
  readonly fetching: boolean
}

function block<T>(
  query: QueryLike<T> & { readonly isFetching: boolean; readonly refetch: () => unknown },
  missing?: (value: T) => readonly string[] | undefined,
  staleAfterMs?: number,
): BlockRead<T> {
  return {
    readable: toReadable(query, {
      ...(missing === undefined ? {} : { missing }),
      ...(staleAfterMs === undefined ? {} : { staleAfterMs }),
    }),
    refetch: () => void query.refetch(),
    fetching: query.isFetching,
  }
}

export type HealthHistory = ResponseOf<'getTargetHealthHistory'>
export type Findings = ResponseOf<'listTargetFindings'>
export type TargetMigrations = ResponseOf<'getTargetMigrations'>
export type MigrationStream = ResponseOf<'getMigrationStream'>
export type Operations = ResponseOf<'listOperations'>

export function useHealthHistory(
  path: string,
  selection: HistorySelection,
  missing: (value: HealthHistory) => readonly string[] | undefined,
): BlockRead<HealthHistory> {
  const { client } = useApi()
  return block(
    useQuery(historyQuery(client, path, selection)),
    missing,
    // It is asked for once a minute: old is what missed an answer, not what waits for the next.
    2 * HISTORY_POLL_MS,
  )
}

export function useTargetFindings(
  path: string,
  missing: (value: Findings) => readonly string[] | undefined,
): BlockRead<Findings> {
  const { client } = useApi()
  const query = useQuery(findingsQuery(client, path))
  // The answer at the top reads it too: a failed read must not go back and forth at every poll.
  return block(
    { ...useSettled(query), isFetching: query.isFetching, refetch: query.refetch },
    missing,
  )
}

export function useTargetMigrations(path: string): BlockRead<TargetMigrations> {
  const { client } = useApi()
  return block(useQuery(targetMigrationsQuery(client, path)))
}

export function useMigrationStream(
  projectId: string,
  missing: (value: MigrationStream) => readonly string[] | undefined,
): BlockRead<MigrationStream> {
  const { client } = useApi()
  return block(useQuery(migrationStreamQuery(client, projectId)), missing)
}

export function useTargetOperations(
  path: string,
  missing: (value: Operations) => readonly string[] | undefined,
): BlockRead<Operations> {
  const { client } = useApi()
  return block(useQuery(operationsQuery(client, path)), missing)
}
