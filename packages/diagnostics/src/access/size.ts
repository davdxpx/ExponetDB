import { DiagnosticsError } from '../errors.ts'
import type { Work } from './work.ts'

/**
 * The server checks and writes an answer in one go, and nothing else runs
 * meanwhile. Whoever may create roles in a target decides how many names an
 * answer has and what they are made of (a control character takes six in JSON),
 * so what is bounded is the length of the answer as JSON, whatever fills it.
 */
export const ANSWER_CHARACTERS = 30_000_000
/** What the main list of an answer may take of it; past that the list ends early and says so. */
export const LIST_CHARACTERS = 15_000_000

const NODES_BETWEEN_LOOKS = 500

/** The length of `value` as JSON, however often a part of it is shared; stops counting past `most`. */
export async function jsonLength(value: unknown, work: Work, most: number): Promise<number> {
  const open: unknown[] = [value]
  let length = 0
  let nodes = 0
  while (open.length > 0 && length <= most) {
    if (++nodes % NODES_BETWEEN_LOOKS === 0 && work.due()) await work.pause()
    const next = open.pop()
    if (typeof next !== 'object' || next === null) {
      length += JSON.stringify(next)?.length ?? 0
      continue
    }
    length += 2
    if (Array.isArray(next)) {
      length += next.length
      for (const item of next) open.push(item)
    } else {
      for (const [key, item] of Object.entries(next)) {
        length += key.length + 4
        open.push(item)
      }
    }
  }
  return length
}

/** `answer`, unless it is longer than one may be: then it is refused, never cut. */
export async function sized<T>(answer: T, work: Work): Promise<T> {
  if ((await jsonLength(answer, work, ANSWER_CHARACTERS)) > ANSWER_CHARACTERS) {
    throw new DiagnosticsError('CATALOG_TOO_LARGE')
  }
  return answer
}

/** A list that ends after `most` items or before the one that no longer fits; the first is always in it. */
export class Bounded<T> {
  readonly #items: T[] = []
  readonly #most: number
  #total = 0
  #room: number
  #open = true

  constructor(most: number, room = LIST_CHARACTERS) {
    this.#most = most
    this.#room = room
  }

  /** Counts one more; whether it is still worth working out. */
  next(): boolean {
    this.#total++
    this.#open &&= this.#items.length < this.#most
    return this.#open
  }

  /** Adds the one counted last, which takes `length` characters. */
  add(item: T, length: number): void {
    this.#room -= length
    if (this.#room < 0 && this.#items.length > 0) this.#open = false
    else this.#items.push(item)
  }

  list(): { total: number; items: T[] } {
    return { total: this.#total, items: this.#items }
  }
}
