import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from '../src/cli/args.ts'
import { commandName } from '../src/cli/spec.ts'
import { COMMANDS } from '../src/commands/index.ts'

/**
 * The getting-started guide is followed by people who cannot tell a renamed flag from their own
 * mistake: every `exponetdb` command it shows has to parse against the real command registry.
 * This proves the spelling only; that the steps work together is checked by following the guide.
 */
const guide = readFileSync(
  new URL('../../../exponetdb-docs/getting-started.md', import.meta.url),
  'utf8',
)

/** The `exponetdb …` commands of a shell block, also inside `$(…)`, without redirections and pipes. */
function commandsIn(markdown: string): string[] {
  const blocks = [...markdown.matchAll(/^```sh\n(.*?)^```/gms)].map((m) => m[1] ?? '')
  const inline = [...markdown.matchAll(/`(exponetdb [^`\n]+)`/g)].map((m) => m[1] ?? '')
  return [...blocks, ...inline].flatMap((text) =>
    [...text.matchAll(/(?:^|\$\(|; )\s*exponetdb ([^|<>;)\n]+)/gm)].map((m) => (m[1] ?? '').trim()),
  )
}

const words = (line: string): string[] =>
  [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? '')

describe('the getting-started guide', () => {
  const lines = commandsIn(guide)

  it('shows the whole way', () => {
    const names = lines.flatMap((line) => {
      const { command } = parse(COMMANDS, words(line))
      return command === undefined ? [] : [commandName(command)]
    })
    for (const step of [
      'dev up',
      'dev owner',
      'login',
      'cluster register',
      'secrets scram-verifier',
      'cluster credential submit',
      'cluster confirm',
      'cluster database register',
      'target register',
      'target show',
      'dev destroy',
    ]) {
      expect(names).toContain(step)
    }
  })

  it.each(lines)('exponetdb %s', (line) => {
    const parsed = parse(COMMANDS, words(line))
    expect(parsed.command !== undefined || parsed.global.version).toBe(true)
  })
})
