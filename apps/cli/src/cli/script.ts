import { hiddenWarning, reveal } from '../output/text.ts'
import type { RunContext } from './types.ts'

/**
 * Prints a SQL script that a person runs with psql. A pipe or a file redirect gets the exact text
 * and nothing else. On a terminal what cannot be seen is shown by its code point, with a warning,
 * so that nobody copies a name that reads differently from what it is.
 */
export function printScript(ctx: Pick<RunContext, 'io'>, script: string): void {
  if (!ctx.io.tty.stdout) {
    ctx.io.stdout(`${script}\n`)
    return
  }
  const { lines, hidden } = reveal(script)
  ctx.io.stdout(`${lines.join('\n')}\n`)
  const warning = hiddenWarning(hidden)
  if (warning.length > 0) {
    ctx.io.stderr(`${warning.join('\n')}\nDo not copy it from here: write it to a file.\n`)
  }
}
