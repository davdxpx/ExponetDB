import { MIGRATION_AUTHORING_GUIDE } from '@exponetdb/contracts'
import { beforeAll, describe, expect, it } from 'vitest'
import { validateBundle } from '../src/format/index.ts'
import { lintBundles, prepareLint } from '../src/lint/index.ts'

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

/** The steps the guide tells an agent to take must pass the linter as they are written there. */
describe('the recipes of the authoring guide', () => {
  beforeAll(async () => {
    await prepareLint(17)
  })

  const ID = '01JB2Z6G8M4Q7R9T1V3W5X7Y'
  const utf8 = (text: string) => new TextEncoder().encode(text)
  const blocking = (
    bundles: { up: string; covers?: string; transactional?: boolean; declared?: string }[],
  ) => {
    const inputs = bundles.map((b, i) => {
      const id = `${ID}${i}A`
      const yaml = [
        'schema: exponetdb.migration/v1',
        `id: ${id}`,
        `name: step-${i}`,
        'description: One step of a recipe of the guide, for its test.',
        `dependsOn: [${i === 0 ? '' : `"${ID}${i - 1}A"`}]`,
        'execution:',
        `  transactional: ${b.transactional ?? true}`,
        'compatibility:',
        `  declared: ${b.declared ?? 'additive'}`,
        '  notes: What it means for the application.',
        'verification:',
        '  expectations: auto',
        '  runtimeChecks: verify.sql',
        '',
      ].join('\n')
      const covers = b.covers === undefined ? '' : `-- covers: ${b.covers}\n`
      return {
        directory: `${id}_step-${i}`,
        files: new Map([
          ['migration.yaml', utf8(yaml)],
          ['up.sql', utf8(b.up)],
          [
            'verify.sql',
            utf8(
              `-- check: it holds\n${covers}SELECT count(*) = 0 AS ok FROM public.t WHERE c IS NULL;\n`,
            ),
          ],
        ]),
        projectDefaults: { role: 'owner', lockTimeout: '5s', searchPath: ['public'] },
      }
    })
    const report = lintBundles(inputs, { major: 17, project: null, tier: 'prod' })
    return report.bundles.flatMap((r) => r.findings.filter((f) => f.blocking).map((f) => f.rule))
  }
  const steps = [
    'ALTER TABLE public.t ADD CONSTRAINT t_c_not_null CHECK (c IS NOT NULL) NOT VALID;\n',
    'ALTER TABLE public.t VALIDATE CONSTRAINT t_c_not_null;\n',
    'ALTER TABLE public.t ALTER COLUMN c SET NOT NULL;\nALTER TABLE public.t DROP CONSTRAINT t_c_not_null;\n',
  ]
  const breaking = 'potentially_breaking'

  it('NOT NULL: three bundles pass, one bundle does not', () => {
    expect(blocking(steps.map((up) => ({ up, declared: breaking })))).toEqual([])
    expect(blocking([{ up: steps.join(''), declared: breaking }])).not.toEqual([])
  })

  it('a new column with a constant default is one statement', () => {
    expect(
      blocking([{ up: "ALTER TABLE public.t ADD COLUMN c text NOT NULL DEFAULT 'x';\n" }]),
    ).toEqual([])
  })

  it('a change of rows needs covers, counted from 0', () => {
    const up = "UPDATE public.t SET c = 'x' WHERE c IS NULL;\n"
    expect(blocking([{ up, declared: 'data_rewrite', covers: '0' }])).toEqual([])
    expect(blocking([{ up, declared: 'data_rewrite' }])).toContain('uncovered_statement')
  })

  it('a concurrent index is a bundle of its own outside a transaction', () => {
    const up = 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS t_c_key ON public.t (c);\n'
    expect(blocking([{ up, transactional: false, declared: breaking }])).toEqual([])
  })
})
