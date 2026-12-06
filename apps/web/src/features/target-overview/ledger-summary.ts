import type { MigrationStatus, Target } from '@exponetdb/sdk/operations'
import { useQuery } from '@tanstack/react-query'
import { useApi } from '../../lib/api/context.tsx'
import { ledgerQuery } from '../target-ops/keys.ts'

/**
 * The ledger facts of the overview (UXT-1 F-14): the target read's own `ledger` summary when the
 * server fills it, else the same ledger read the Migrations tab makes (one cache entry), so the
 * overview never says "no ledger state" for a target whose history lists applied migrations.
 * A failed read is said as failed, never as "none".
 */
export type LedgerSummary =
  | { readonly state: 'loading' }
  | { readonly state: 'failed' }
  | {
      readonly state: 'value'
      readonly appliedCount: number
      readonly lastAppliedAt: string | null
      readonly source: string
      readonly observedAt: string
    }

/** The summary of a migration status: applied rows that are not reverted, and the newest time. */
export function summaryOf(status: MigrationStatus): LedgerSummary {
  const applied = status.applied.filter((entry) => !entry.reverted)
  const last = applied.reduce<string | null>(
    (newest, entry) => (newest === null || entry.appliedAt > newest ? entry.appliedAt : newest),
    null,
  )
  return {
    state: 'value',
    appliedCount: applied.length,
    lastAppliedAt: last,
    source: status.source,
    observedAt: status.observedAt,
  }
}

export function useLedgerSummary(target: Target, path: string): LedgerSummary {
  const { client } = useApi()
  const own = target.ledger
  const read = useQuery({ ...ledgerQuery(client, path), enabled: own === null })
  if (own !== null) return { state: 'value', ...own }
  if (read.data !== undefined) return summaryOf(read.data)
  return read.isError ? { state: 'failed' } : { state: 'loading' }
}
