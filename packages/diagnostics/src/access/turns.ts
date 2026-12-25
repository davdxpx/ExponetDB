import { DiagnosticsError } from '../errors.ts'

interface Waiting {
  readonly key: string
  readonly go: () => void
}

export interface TurnLimits {
  readonly atOnce: number
  /** How many may wait, all keys together, and how many of them for one key. */
  readonly waiting: number
  readonly waitingPerKey: number
  readonly waitMs: number
}

/**
 * Lets a few heavy answers run at once, one for each key, and the next ones wait
 * their turn. Each holds a whole catalog in memory, and all share the one thread
 * of the server: more at the same time would finish no sooner. The key is the
 * target, so one that answers slowly holds a single place. Past the waiting line,
 * or after waiting too long, a request is refused with `RATE_LIMITED`.
 */
export class Turns {
  readonly #limits: TurnLimits
  readonly #running = new Set<string>()
  readonly #waiting: Waiting[] = []

  constructor(limits: TurnLimits) {
    this.#limits = limits
  }

  async take<T>(key: string, run: () => Promise<T>): Promise<T> {
    if (this.#free(key)) this.#running.add(key)
    else await this.#wait(key)
    try {
      return await run()
    } finally {
      this.#running.delete(key)
      this.#next()
    }
  }

  #free(key: string): boolean {
    return this.#running.size < this.#limits.atOnce && !this.#running.has(key)
  }

  #wait(key: string): Promise<void> {
    const { waiting, waitingPerKey, waitMs } = this.#limits
    const same = this.#waiting.filter((w) => w.key === key).length
    if (this.#waiting.length >= waiting || same >= waitingPerKey) return Promise.reject(refused())
    return new Promise((go, refuse) => {
      const entry: Waiting = {
        key,
        go: () => {
          clearTimeout(timer)
          go()
        },
      }
      const timer = setTimeout(() => {
        this.#waiting.splice(this.#waiting.indexOf(entry), 1)
        refuse(refused())
      }, waitMs)
      this.#waiting.push(entry)
    })
  }

  /** Hands the free place to the first in line whose key is not running. */
  #next(): void {
    const at = this.#waiting.findIndex((w) => this.#free(w.key))
    const [next] = at === -1 ? [] : this.#waiting.splice(at, 1)
    if (next === undefined) return
    this.#running.add(next.key)
    next.go()
  }
}

const refused = () => new DiagnosticsError('RATE_LIMITED', undefined, { retryAfterSeconds: 10 })

/** Answers about access of one server process, by target. */
export const accessTurns = new Turns({
  atOnce: 3,
  waiting: 8,
  waitingPerKey: 4,
  waitMs: 20_000,
})
