/** What is known of one timeline of an archive id (a coverage record). */
interface ListedTimeline {
  readonly repositoryId: string
  readonly archiveId: string
  readonly maxSegment: string | null
  readonly archiverWal?: string | null
}

/** The timeline in the name of a WAL, `.history` or `.backup` file; 0 when there is none. */
export const timelineOf = (name: string | null | undefined) =>
  name != null && /^[0-9A-F]{8}/.test(name) ? Number.parseInt(name.slice(0, 8), 16) : 0

/** The database id of a pgBackRest archive id (`<major>-<db id>`), raised by a stanza-upgrade. */
export const databaseIdOf = (archiveId: string) =>
  Number(archiveId.slice(archiveId.indexOf('-') + 1))

/**
 * The highest timeline known of the repository's current archive id (the highest database id; an
 * older major's timelines say nothing about today's): listed, or reported by the server's archiver.
 * A lower report proves nothing: a former primary keeps reporting its last segment for good. So a
 * stray timeline, of a copy somebody opened with archiving on, is not told from a change, and the
 * caller refuses. A timeline whose WAL the archive no longer holds has no newest segment and does
 * not count. Null when nothing is listed.
 */
export function highestTimeline(
  repositoryId: string,
  coverage: readonly ListedTimeline[],
): number | null {
  const own = coverage.filter((c) => c.repositoryId === repositoryId)
  const current = Math.max(...own.map((c) => databaseIdOf(c.archiveId)))
  const rows = own.filter((c) => databaseIdOf(c.archiveId) === current && c.maxSegment !== null)
  return rows.length === 0
    ? null
    : Math.max(...rows.flatMap((c) => [timelineOf(c.maxSegment), timelineOf(c.archiverWal)]))
}

/**
 * The backup is older than a change of timeline (a promotion, a switch to a restored copy). To the
 * end of the archive it gives the end of its own timeline or, following the newest one, a mixture
 * when the archive lacks WAL of the change: in both cases without an error (ADR-0047 §6, rule 4).
 */
export function beforeTimelineChange(
  backup: { readonly repositoryId: string; readonly timeline: number | null },
  coverage: readonly ListedTimeline[],
): boolean {
  const highest = highestTimeline(backup.repositoryId, coverage)
  return highest !== null && highest > 1 && (backup.timeline ?? 0) < highest
}
