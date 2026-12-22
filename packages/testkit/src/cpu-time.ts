/**
 * The CPU time `fn` used on this thread, in milliseconds, with what it returned: for a test that
 * bounds or compares computing work. The clock also counts the time the thread waits for a core,
 * which on a runner that runs several packages at once is as long as the work itself: a bound of
 * 200 ms read 219 and 223 for work of about 10 (VC-015, CI 2026-12-18 and 2026-12-22).
 * Synchronous work only; a wait uses no CPU time. The kernel accounts in steps of up to about
 * 4 ms, so a run of a few milliseconds may read 0: a ratio needs a floor or an absolute bound.
 */
export function cpuTime<T>(fn: () => T): { readonly ms: number; readonly value: T } {
  const started = process.threadCpuUsage()
  const value = fn()
  const used = process.threadCpuUsage(started)
  return { ms: (used.user + used.system) / 1000, value }
}
