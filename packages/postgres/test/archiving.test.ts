import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * The node agent asks the same question as the health sample (health.md §3.1), in its own language.
 * Two rules that drift apart would call one server stalled and fine at the same time.
 */
const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8')
const flat = (text: string | undefined) => text?.replace(/\s+/g, ' ')

describe('the rule for archiving that stands still', () => {
  const engine = read('packages/postgres/src/archiving.ts')
  const agent = read('agent/node/internal/capabilities/extensions.go')

  it.each([
    ['the server that archives and its waiting files', /WITH server AS \([\s\S]*?'%\.ready'\n\)/],
    ['since when nothing left', /CASE WHEN w\.files > 0[\s\S]*?AS stalled/],
    ['a read still under way', /SELECT EXISTS \(\n {2}SELECT 1 FROM [\s\S]*?AS busy/],
  ])('is one: %s', (_, part) => {
    const mine = flat(engine.match(part)?.[0])
    expect(mine).toBeDefined()
    expect(flat(agent.match(part)?.[0])).toBe(mine)
  })
})
