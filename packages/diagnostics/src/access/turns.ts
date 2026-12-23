import { DiagnosticsError } from '../errors.ts'

/**
 * Lets a few heavy answers run at once and the next ones wait their turn. Each
 * holds a whole catalog in memory, and all share the one thread of the server:
 * more at the same time would finish no sooner. Past the waiting line a request
 * is refused with `RATE_LIMITED` before it opens a session on the target.
 */
export class Turns {
  readonly #atOnce: number
  readonly #waitingLine: number
  readonly #waiting: (() => void)[] = []
  #running = 0

  constructor(atOnce: number, waitingLine: number) {
    this.#atOnce = atOnce
    this.#waitingLine = waitingLine
  }

  async take<T>(run: () => Promise<T>): Promise<T> {
    if (this.#running < this.#atOnce) this.#running++
    else {
      if (this.#waiting.length >= this.#waitingLine) {
        throw new DiagnosticsError('RATE_LIMITED', undefined, { retryAfterSeconds: 10 })
      }
      // Whoever ends hands its place over, so `#running` stays as it is.
      await new Promise<void>((go) => this.#waiting.push(go))
    }
    try {
      return await run()
    } finally {
      const next = this.#waiting.shift()
      if (next === undefined) this.#running--
      else next()
    }
  }
}

/** Answers about access of one server process. */
export const accessTurns = new Turns(2, 8)
