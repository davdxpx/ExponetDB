import { createContext } from 'react'

/** Moves the selection of the open list; the list calls it when nothing is selected. */
export const SelectionContext = createContext<((value: string) => void) | undefined>(undefined)

/**
 * How well a command fits what was typed: every word must occur in its name or its keywords (the
 * name comes first in `keywords`), and a name with a word that begins so comes first. Letters
 * scattered over a name are no match: beside real results they read as noise.
 */
export function matchWords(_value: string, search: string, keywords?: string[]): number {
  const words = search.toLowerCase().split(/\s+/u).filter(Boolean)
  const [name = '', ...others] = (keywords ?? []).map((keyword) => keyword.toLowerCase())
  const text = [name, ...others].join('\n')
  if (!words.every((word) => text.includes(word))) return 0
  const starts = name.split(/[^\p{L}\p{N}]+/u)
  if (words.every((word) => starts.some((start) => start.startsWith(word)))) return 1
  return words.every((word) => name.includes(word)) ? 0.6 : 0.3
}
