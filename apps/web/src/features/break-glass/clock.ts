import { useEffect, useState } from 'react'

/**
 * Re-renders at the earliest of the given instants, so a strip leaves at its grant's end
 * instead of up to one refresh period later; the server decides the state on every read.
 */
export function useRenderAt(instants: readonly string[]): number {
  const [now, setNow] = useState(() => Date.now())
  const next = instants
    .map((instant) => Date.parse(instant))
    .filter((at) => Number.isFinite(at) && at > now)
    .sort((a, b) => a - b)[0]
  useEffect(() => {
    if (next === undefined) return
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(next - Date.now() + 50, 2 ** 31 - 1),
    )
    return () => clearTimeout(timer)
  }, [next])
  return now
}
