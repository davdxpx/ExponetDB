/**
 * A PostgreSQL setting value with its unit, readable (maturation DBX, UXT-2 round 2 F-N9):
 * `shared_buffers` `16384` in units of `8kB` is "128 MB (16384 × 8kB)". Only whole, positive
 * values of a known memory or time unit are converted, and only to an exact larger unit; anything
 * else (`-1`, `0`, a fraction, an unknown unit) stays as PostgreSQL reports it. The raw value is
 * always shown beside the conversion. PostgreSQL's memory units are powers of 1024.
 */
const MEMORY: readonly (readonly [string, number])[] = [
  ['TB', 1024 ** 4],
  ['GB', 1024 ** 3],
  ['MB', 1024 ** 2],
  ['kB', 1024],
  ['B', 1],
]
const TIME: readonly (readonly [string, number])[] = [
  ['d', 86_400_000_000],
  ['h', 3_600_000_000],
  ['min', 60_000_000],
  ['s', 1_000_000],
  ['ms', 1000],
  ['us', 1],
]

function base(unit: string, table: readonly (readonly [string, number])[]): number | undefined {
  const m = /^(\d{1,6})?([a-zA-Z]+)$/.exec(unit)
  if (m === null) return undefined
  const size = table.find(([name]) => name === m[2])?.[1]
  if (size === undefined) return undefined
  return (m[1] === undefined ? 1 : Number(m[1])) * size
}

export function readableSetting(value: string, unit: string | null): string {
  if (unit === null) return value
  const raw = `${value} ${unit}`
  if (!/^[1-9]\d{0,15}$/.test(value)) return raw
  for (const table of [MEMORY, TIME]) {
    const size = base(unit, table)
    if (size === undefined) continue
    const total = Number(value) * size
    if (!Number.isSafeInteger(total)) return raw
    const [name, step] = table.find(([, s]) => total % s === 0 && total / s >= 1) ?? ['', 0]
    if (step === 0) return raw
    const readable = `${total / step} ${name}`
    const shownRaw = /^\d/.test(unit) ? `${value} × ${unit}` : raw
    return readable === raw ? raw : `${readable} (${shownRaw})`
  }
  return raw
}
