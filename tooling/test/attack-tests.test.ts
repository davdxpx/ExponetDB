import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The attack list names a test per attack (attack-tests.md). A renamed or removed test would leave
 * a row that nothing proves, so every named file must hold a test of exactly that name.
 */
const root = fileURLToPath(new URL('../..', import.meta.url))
const list = readFileSync(join(root, 'exponetdb-docs/08-auth-and-security/attack-tests.md'), 'utf8')

interface Row {
  readonly path: string
  readonly name: string
}
const rows: (Row | string)[] = list
  .split('\n')
  .filter((line) => line.startsWith('|') && !/^\|(?:---| Attack )/.test(line))
  .map((line) => {
    const m = /\| `([^`]+)` "([^"]+)" \|$/.exec(line)
    return m === null ? line : { path: m[1] ?? '', name: m[2] ?? '' }
  })

function holds({ path, name }: Row): boolean {
  if (!existsSync(join(root, path))) return false
  const text = readFileSync(join(root, path), 'utf8')
  return path.endsWith('_test.go')
    ? text.includes(`\nfunc ${name}(t *testing.T) {`)
    : text.split('\n').some((line) => line.trimStart().startsWith(`it('${name}', `))
}

describe('the attack list', () => {
  it('names a test in every row, for every kind of attack', () => {
    expect(rows.filter((r) => typeof r === 'string')).toEqual([])
    const sections = list.split(/^## /m).slice(1, 7)
    expect(sections).toHaveLength(6)
    for (const section of sections) {
      expect(
        section.match(/^\| .*"[^"]+" \|$/gm)?.length ?? 0,
        section.slice(0, 30),
      ).toBeGreaterThan(4)
    }
  })

  it('names only tests that exist', () => {
    expect(rows.filter((r) => typeof r !== 'string' && !holds(r))).toEqual([])
    expect(holds({ path: 'tooling/test/attack-tests.test.ts', name: 'no such test' })).toBe(false)
  })
})
