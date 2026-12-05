import { MIGRATION_AUTHORING_GUIDE } from '@exponetdb/contracts'
import { describe, expect, it } from 'vitest'
import { validateBundle } from '../src/format/index.ts'

/**
 * The minimal bundle of the authoring guide an agent reads over MCP
 * (maturation AGT, UXT-5 F1) must be a valid bundle: the example is the
 * only place an agent without the repository learns the format.
 */
describe('the authoring guide example', () => {
  it('is a bundle the shared validator accepts, with a role alias filled in', () => {
    const block = /```json\n([\s\S]*?)```/.exec(MIGRATION_AUTHORING_GUIDE)?.[1]
    expect(block).toBeDefined()
    const call = JSON.parse(block ?? '{}') as {
      defaults: Record<string, unknown>
      bundles: { directory: string; files: Record<string, string> }[]
    }
    const [bundle] = call.bundles
    expect(bundle).toBeDefined()
    if (bundle === undefined) return
    const files = new Map(
      Object.entries(bundle.files).map(([name, text]) => [name, new TextEncoder().encode(text)]),
    )
    const result = validateBundle({
      directory: bundle.directory,
      files,
      projectDefaults: { ...call.defaults, role: 'owner' },
    })
    expect(result.ok, JSON.stringify(result.ok ? null : result.error)).toBe(true)
  })
})
