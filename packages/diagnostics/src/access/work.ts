import { setImmediate } from 'node:timers/promises'
import { DiagnosticsError } from '../errors.ts'

/** One answer never holds the process longer than this at a stretch. */
const STRETCH_MS = 15
/** The whole calculation of one answer; a catalog that needs more is refused, not half answered. */
export const ACCESS_BUDGET_MS = 10_000

/**
 * The calculation runs in the server's process, and whoever may create roles
 * and tables in a target decides how large its catalog is. Loops ask `due()`
 * and then await `pause()`, so other requests go on, and a catalog beyond the
 * budget ends in `CATALOG_TOO_LARGE`.
 */
export class Work {
  #since = performance.now()
  #spent = 0
  readonly #budgetMs: number

  constructor(budgetMs = ACCESS_BUDGET_MS) {
    this.#budgetMs = budgetMs
  }

  /** Holds what one answer may build up at once: `count` of something against its limit. */
  static within(count: number, limit: number): void {
    if (count > limit) throw new DiagnosticsError('CATALOG_TOO_LARGE')
  }

  due(): boolean {
    return performance.now() - this.#since > STRETCH_MS
  }

  async pause(): Promise<void> {
    this.#spent += performance.now() - this.#since
    if (this.#spent > this.#budgetMs) throw new DiagnosticsError('CATALOG_TOO_LARGE')
    await setImmediate()
    this.#since = performance.now()
  }
}
