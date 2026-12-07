import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { validateBundle } from '../../packages/migrations/src/format/index.ts'

/**
 * REV-WEB1 R3-1, UXT-1 round 2 N-04: the bundles the Web App's SQL draft and Revise write (their
 * `migration.yaml` with or without a rollback block, `down.sql` beside it) pass the server's own
 * bundle validation. The Web may not import the migrations package, so it keeps the bundles it
 * writes in a fixture (`apps/web/test/sql/sql-model.test.ts` holds the fixture equal to them) and
 * this test, which may import `migrations/format`, validates that fixture.
 */
const FIXTURE = fileURLToPath(
  new URL('../../apps/web/test/sql/fixtures/draft-bundles.json', import.meta.url),
)

interface FixtureBundle {
  readonly name: string
  readonly directory: string
  readonly projectDefaults: unknown
  readonly files: Readonly<Record<string, string>>
}

const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { bundles: FixtureBundle[] }
const encode = (text: string) => new TextEncoder().encode(text)

describe('the bundles the Web App drafts', () => {
  it('cover a draft with and without a rollback and both kinds of revision', () => {
    expect(fixture.bundles.map((b) => b.name)).toEqual([
      'without a rollback',
      'with a lossy rollback and notes',
      'a revision that changes the rollback',
      'a revision that removes the rollback',
    ])
  })

  for (const bundle of fixture.bundles) {
    it(`pass the server validation: ${bundle.name}`, () => {
      const result = validateBundle({
        directory: bundle.directory,
        projectDefaults: bundle.projectDefaults,
        files: new Map(Object.entries(bundle.files).map(([name, text]) => [name, encode(text)])),
      })
      expect(result.ok ? 'ok' : JSON.stringify(result.error)).toBe('ok')
    })
  }

  it('refuses a rollback block without its down.sql, so the check has teeth', () => {
    const lossy = fixture.bundles[1] as FixtureBundle
    const { 'down.sql': _down, ...rest } = lossy.files
    const result = validateBundle({
      directory: lossy.directory,
      projectDefaults: lossy.projectDefaults,
      files: new Map(Object.entries(rest).map(([name, text]) => [name, encode(text)])),
    })
    expect(result.ok).toBe(false)
  })
})
