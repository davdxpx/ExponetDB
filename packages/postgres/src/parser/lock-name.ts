/** A name as part of {@link lockName}. */
export const quotedForLock = (name: string): string =>
  /[."\s]/.test(name) ? `"${name.replaceAll('"', '""')}"` : name

/** A lock's relation for a field of `max` characters, never cut inside one. */
export const cutLockName = (on: string, max: number): string =>
  on.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')

/** A relation as `LockFact.on` names it: quoted where a dot, a quote or a space would mislead. */
export function lockName(ref: { readonly schema: string | null; readonly name: string }): string {
  const name = quotedForLock(ref.name)
  return ref.schema === null ? name : `${quotedForLock(ref.schema)}.${name}`
}

/** The relation behind `LockFact.on`; null for tables the statement does not name. */
export function lockedRelation(on: string): { schema: string | null; name: string } | null {
  const m = /^(?:("(?:[^"]|"")+"|[^."\s]+)\.)?("(?:[^"]|"")+"|[^."\s]+)$/.exec(on)
  if (m === null) return null
  const raw = (v: string) => (v.startsWith('"') ? v.slice(1, -1).replaceAll('""', '"') : v)
  return { schema: m[1] === undefined ? null : raw(m[1]), name: raw(m[2] as string) }
}
