/**
 * Confirms what a repeated query reports only when a later look, at least `gapMs` after the first
 * and with no look in between that missed it, reports it again. Each id is confirmed once.
 */
export function secondLook(gapMs: number): (ids: readonly string[], nowMs: number) => string[] {
  let firstSeen = new Map<string, number>()
  const confirmed = new Set<string>()
  return (ids, nowMs) => {
    firstSeen = new Map(ids.map((id) => [id, firstSeen.get(id) ?? nowMs]))
    const now = ids.filter(
      (id) => !confirmed.has(id) && nowMs - (firstSeen.get(id) ?? nowMs) >= gapMs,
    )
    for (const id of now) confirmed.add(id)
    return now
  }
}
