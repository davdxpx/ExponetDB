import { DiagnosticsError } from '../errors.ts'

interface Waiting {
  readonly keys: readonly string[]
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
 * target, so an answer about one that is slow holds a single place. Past the waiting line,
 * or after waiting too long, a request is refused with `RATE_LIMITED`. An answer
 * about two targets takes a place for each, both at the same moment, so that two
 * such answers never wait for each other. It is passed by while one of them is
 * busy, and holds both until both are read.
 */
export class Turns {
  readonly #limits: TurnLimits
  readonly #running = new Set<string>()
  readonly #waiting: Waiting[] = []

  constructor(limits: TurnLimits) {
    this.#limits = limits
  }

  async take<T>(key: string | readonly string[], run: () => Promise<T>): Promise<T> {
    const keys = [...new Set(typeof key === 'string' ? [key] : key)]
    if (this.#free(keys)) this.#start(keys)
    else await this.#wait(keys)
    try {
      return await run()
    } finally {
      for (const k of keys) this.#running.delete(k)
      this.#next()
    }
  }

  #free(keys: readonly string[]): boolean {
    return (
      this.#running.size + keys.length <= this.#limits.atOnce &&
      !keys.some((k) => this.#running.has(k))
    )
  }

  #start(keys: readonly string[]): void {
    for (const k of keys) this.#running.add(k)
  }

  #wait(keys: readonly string[]): Promise<void> {
    const { waiting, waitingPerKey, waitMs } = this.#limits
    const crowded = keys.some(
      (k) => this.#waiting.filter((w) => w.keys.includes(k)).length >= waitingPerKey,
    )
    if (this.#waiting.length >= waiting || crowded) return Promise.reject(refused())
    return new Promise((go, refuse) => {
      const entry: Waiting = {
        keys,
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

  /** Hands the free places to the first in line that can start with them, then to the next. */
  #next(): void {
    for (;;) {
      const at = this.#waiting.findIndex((w) => this.#free(w.keys))
      const [next] = at === -1 ? [] : this.#waiting.splice(at, 1)
      if (next === undefined) return
      this.#start(next.keys)
      next.go()
    }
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
