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
 * Whether an archive id holds the WAL of a backup's major. After a stanza-upgrade the WAL names of
 * an older major's backup look like today's. A backup whose major is not known is not refused here.
 */
export const archiveOfMajor = (archiveId: string, major: number | null) =>
  major === null || Number.parseInt(archiveId, 10) === major

/**
 * Without the archives of an older major: a stanza-upgrade raises the database id, and timelines
 * and WAL names restart, so the old rows look like today's.
 */
export function currentArchives<T extends ListedTimeline>(coverage: readonly T[]): T[] {
  const current = new Map<string, number>()
  for (const c of coverage) {
    const id = databaseIdOf(c.archiveId)
    current.set(c.repositoryId, Math.max(id, current.get(c.repositoryId) ?? id))
  }
  return coverage.filter((c) => databaseIdOf(c.archiveId) === current.get(c.repositoryId))
}

/**
 * The highest timeline known of a cluster, from the coverage of all its repositories: listed in a
 * repository's current archive, or reported by the server's archiver. A lower one proves nothing: a former primary
 * keeps reporting its last segment for good, and a repository that receives only its WAL lists no
 * other. So a stray timeline, of a copy somebody opened with archiving on, is not told from a
 * change, and the caller refuses. A timeline without a newest segment is no longer the archive's
 * newest and does not count. Null when nothing is listed.
 */
export function highestTimeline(coverage: readonly ListedTimeline[]): number | null {
  const rows = currentArchives(coverage).filter((c) => c.maxSegment !== null)
  return rows.length === 0
    ? null
    : Math.max(...rows.flatMap((c) => [timelineOf(c.maxSegment), timelineOf(c.archiverWal)]))
}

/**
 * What was made on this timeline (null: not known, so not proven to be today's) is older than a change of timeline (a promotion, a switch to a
 * restored copy), or comes from a former primary. To the end of the archive such a backup gives the
 * end of its own timeline or, following the newest one, a mixture when the archive lacks WAL of the
 * change: in both cases without an error (ADR-0047 §6, rule 4).
 */
export function beforeTimelineChange(
  timeline: number | null,
  coverage: readonly ListedTimeline[],
): boolean {
  const highest = highestTimeline(coverage)
  return highest !== null && highest > 1 && (timeline ?? 0) < highest
}
