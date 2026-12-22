import type { CatalogReadReason, NodeCapabilityKey } from '@exponetdb/contracts'
import type { JsonObject } from '@exponetdb/kernel'
import type { JobEnd } from '@exponetdb/nodes'
import type { ListedBackup, ListResult } from './reconcile.ts'

/**
 * Reads a repository's whole list through its node (architecture.md §3). `backup.list@2` answers
 * in pages under one digest of the whole list; the pages are read until every announced entry is
 * there, and read again from the start when the repository changed in between. A node that offers
 * only `backup.list@1` answers once, with capped lists; what it cut stays named as cut.
 */

/** Pages of one attempt: 100,000 backups or 400,000 gaps, far above what an engine keeps. */
export const LIST_PAGES = 200
/** Attempts before a repository that keeps changing is reported as read incompletely. */
export const LIST_ATTEMPTS = 3

/** The caps of `backup.list@1` (`NodeCapBackupListResult`). */
const V1_BACKUPS = 1000
const V1_GAPS = 64
const V1_ARCHIVES = 16

interface ListPage {
  readonly engineVersion: string | null
  readonly stanza: ListResult['stanza']
  readonly catalogDigest: string
  readonly backupsTotal: number
  readonly gapsTotal: number
  readonly unreadBackups: number
  readonly unreadArchives: number
  readonly backups: readonly ListedBackup[]
  readonly archive: readonly {
    readonly id: string
    readonly min: string | null
    readonly max: string | null
    readonly listed: boolean
  }[]
  readonly gaps: readonly {
    readonly archiveId: string
    readonly before: string
    readonly after: string
  }[]
}

/** One succeeded job of the reading: the node's word, recorded as an observation. */
export interface ListJob {
  readonly jobId: string
  readonly capability: NodeCapabilityKey
  readonly args: JsonObject
  readonly result: JsonObject
}

export type Listing =
  | { readonly ok: true; readonly result: ListResult; readonly jobs: readonly ListJob[] }
  | {
      readonly ok: false
      readonly end: Exclude<JobEnd, { end: 'succeeded' }>
      readonly capability: NodeCapabilityKey
    }

type RunJob = (capability: NodeCapabilityKey, args: JsonObject) => Promise<JobEnd>

/** What `backup.list@1` cut, as far as its one flag tells. */
export function cappedListReason(result: ListResult): CatalogReadReason | undefined {
  if (!result.truncated) return undefined
  if (result.backups.length >= V1_BACKUPS) return 'backups_over_limit'
  if (result.archive.some((a) => (a.gapEnds?.length ?? 0) >= V1_GAPS)) return 'wal_gaps_over_limit'
  if (result.archive.length >= V1_ARCHIVES) return 'archives_over_limit'
  return 'entries_not_understood'
}

export async function readListing(job: RunJob, args: JsonObject, paged: boolean): Promise<Listing> {
  if (!paged) {
    const end = await job('backup.list@1', args)
    if (end.end !== 'succeeded') return { ok: false, end, capability: 'backup.list@1' }
    const result = end.result as unknown as ListResult
    const incomplete = cappedListReason(result)
    return {
      ok: true,
      result: incomplete === undefined ? result : { ...result, incomplete },
      jobs: [{ jobId: end.jobId, capability: 'backup.list@1', args, result: end.result }],
    }
  }
  const jobs: ListJob[] = []
  for (let attempt = 1; ; attempt++) {
    const pages: ListPage[] = []
    let backups = 0
    let gaps = 0
    let state: 'reading' | 'complete' | 'changed' | 'too_long' = 'reading'
    while (state === 'reading') {
      const pageArgs = { ...args, backupOffset: backups, gapOffset: gaps }
      const end = await job('backup.list@2', pageArgs)
      if (end.end !== 'succeeded') return { ok: false, end, capability: 'backup.list@2' }
      jobs.push({
        jobId: end.jobId,
        capability: 'backup.list@2',
        args: pageArgs,
        result: end.result,
      })
      const page = end.result as unknown as ListPage
      const first = pages[0]
      if (first !== undefined && first.catalogDigest !== page.catalogDigest) {
        state = 'changed'
        break
      }
      pages.push(page)
      backups += page.backups.length
      gaps += page.gaps.length
      if (backups === page.backupsTotal && gaps === page.gapsTotal) state = 'complete'
      // A page that brings nothing, or more than announced, never ends the list: not one state.
      else if (
        page.backups.length + page.gaps.length === 0 ||
        backups > page.backupsTotal ||
        gaps > page.gapsTotal
      )
        state = 'changed'
      else if (pages.length === LIST_PAGES) state = 'too_long'
    }
    if (state === 'changed' && attempt < LIST_ATTEMPTS) continue
    return { ok: true, result: joined(pages, state), jobs }
  }
}

function joined(pages: readonly ListPage[], state: string): ListResult {
  const last = pages[pages.length - 1] as ListPage
  const complete = state === 'complete'
  const incomplete: CatalogReadReason | undefined =
    state === 'too_long'
      ? 'list_too_long'
      : !complete
        ? 'list_changed_while_read'
        : last.unreadBackups > 0
          ? 'entries_not_understood'
          : last.unreadArchives > 0
            ? 'archives_over_limit'
            : undefined
  const gaps = new Map<string, { from: string; to: string }[]>()
  for (const g of pages.flatMap((p) => p.gaps)) {
    const known = gaps.get(g.archiveId) ?? []
    known.push({ from: g.before, to: g.after })
    gaps.set(g.archiveId, known)
  }
  return {
    engineVersion: last.engineVersion,
    stanza: last.stanza,
    backups: pages.flatMap((p) => p.backups),
    // Without every gap the archive counts as not listed: never continuous on half a reading.
    archive: last.archive.map((a) => ({
      id: a.id,
      min: a.min,
      max: a.max,
      ...(a.listed && complete ? { gaps: gaps.get(a.id) ?? [] } : {}),
    })),
    truncated: incomplete !== undefined,
    ...(incomplete === undefined ? {} : { incomplete }),
  }
}
