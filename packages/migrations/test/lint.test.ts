import { readFileSync } from 'node:fs'
import type { ProjectConfig } from '@exponetdb/contracts'
import { beforeAll, describe, expect, it } from 'vitest'
import type { BundleInput } from '../src/format/index.ts'
import {
  type CatalogFacts,
  type LintContext,
  type LintReport,
  lintBundles,
  prepareLint,
} from '../src/lint/index.ts'

/**
 * The V1 lint catalog (analysis.md §6) on the shared implementation the
 * CLI and the server run: findings carry a stable rule, level, blocking
 * flag, file and position; facts the linter does not have are reported
 * as unavailable, never assumed (G6 order §16).
 */
beforeAll(async () => {
  for (const major of [16, 17, 18] as const) await prepareLint(major)
})

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)

const PROJECT: ProjectConfig = {
  schema: 'exponetdb.project/v1',
  project: 'shop/platform',
  layout: 'bundles',
  defaults: { lockTimeout: '5s', statementTimeout: '15m', role: 'owner', searchPath: ['public'] },
  executionRoles: { owner: 'shop_owner' },
  managedScope: { includeSchemas: ['public'], excludeSchemas: [] },
  lintProfile: 'strict',
}

let counter = 0
function ulid(): string {
  counter++
  return `01JB2Z6G8M4Q7R9T1V3W5X${String(counter).padStart(4, '0')}`
}

interface Spec {
  readonly id?: string
  readonly name?: string
  readonly up: string
  readonly verify?: string | null
  readonly down?: string
  readonly dependsOn?: readonly string[]
  readonly transactional?: boolean
  readonly declared?: string
  readonly description?: string
  readonly extensions?: readonly string[]
  readonly lockTimeout?: string
}

function bundle(spec: Spec): BundleInput {
  const id = spec.id ?? ulid()
  const name = spec.name ?? 'change'
  const verify = spec.verify === undefined ? 'SELECT true AS ok;\n' : spec.verify
  const yaml = [
    'schema: exponetdb.migration/v1',
    `id: ${id}`,
    `name: ${name}`,
    `description: ${JSON.stringify(spec.description ?? 'Adds what the lead inbox needs, tested on staging first.')}`,
    `dependsOn: ${JSON.stringify(spec.dependsOn ?? [])}`,
    'execution:',
    `  transactional: ${spec.transactional ?? true}`,
    ...(spec.lockTimeout === undefined ? [] : [`  lockTimeout: ${spec.lockTimeout}`]),
    ...(spec.extensions === undefined
      ? []
      : ['requires:', '  extensions:', ...spec.extensions.map((e) => `    - name: ${e}`)]),
    'compatibility:',
    `  declared: ${spec.declared ?? 'additive'}`,
    ...(spec.declared !== undefined && spec.declared !== 'additive' ? ['  notes: reviewed'] : []),
    'verification:',
    '  expectations: auto',
    `  runtimeChecks: ${verify === null ? 'none' : 'verify.sql'}`,
    ...(spec.down === undefined ? [] : ['rollback:', '  script: down.sql', '  safety: safe']),
    '',
  ].join('\n')
  const files = new Map<string, Uint8Array>([
    ['migration.yaml', utf8(yaml)],
    ['up.sql', utf8(spec.up)],
  ])
  if (verify !== null) files.set('verify.sql', utf8(verify))
  if (spec.down !== undefined) files.set('down.sql', utf8(spec.down))
  return { directory: `${id}_${name}`, files, projectDefaults: PROJECT.defaults }
}

function lint(bundles: BundleInput[], ctx: Partial<LintContext> = {}): LintReport {
  return lintBundles(bundles, { major: 17, project: PROJECT, tier: 'prod', ...ctx })
}

function rules(report: LintReport): string[] {
  return [...report.findings, ...report.bundles.flatMap((b) => b.findings)]
    .map((f) => f.rule)
    .sort()
}

function finding(report: LintReport, rule: string) {
  return [...report.findings, ...report.bundles.flatMap((b) => b.findings)].find(
    (f) => f.rule === rule,
  )
}

const TABLE =
  'CREATE TABLE public.lead (id bigint PRIMARY KEY, note text);\nGRANT SELECT ON public.lead TO app;\n'

describe('a clean additive bundle', () => {
  it('has digests, an analysis and no blocking finding', () => {
    const r = lint([bundle({ up: TABLE })])
    const b = r.bundles[0]
    expect(b?.valid).toBe(true)
    expect(b?.checksum).toMatch(/^sha256:c1:[0-9a-f]{64}$/)
    expect(b?.compatibility).toMatchObject({ declared: 'additive', observed: 'additive' })
    expect(b?.statements.map((s) => s.type)).toEqual(['CreateStmt', 'GrantStmt'])
    expect(r.blocking, JSON.stringify(rules(r))).toBe(false)
    expect(r.graph).toMatchObject({ valid: true, errors: [] })
  })
})

describe('content the engine refuses', () => {
  it('blocks a forbidden statement on every tier, with its position', () => {
    for (const tier of ['prod', 'nonprod'] as const) {
      const r = lint([bundle({ up: `${TABLE}SET ROLE postgres;\n` })], { tier })
      const f = finding(r, 'forbidden_statement')
      expect(f).toMatchObject({
        level: 'error',
        blocking: true,
        file: 'up.sql',
        statementIndex: 2,
        line: 3,
      })
    }
  })

  it('refuses CONCURRENTLY in a transactional bundle and a needless non-transactional one', () => {
    expect(
      finding(
        lint([bundle({ up: 'CREATE INDEX CONCURRENTLY i ON public.lead (note);' })]),
        'nontransactional_statement_in_transactional',
      )?.blocking,
    ).toBe(true)
    expect(
      finding(lint([bundle({ up: TABLE, transactional: false })]), 'needless_nontransactional')
        ?.blocking,
    ).toBe(true)
    const two = lint([
      bundle({
        up: 'CREATE INDEX CONCURRENTLY i ON public.lead (note);\nCREATE INDEX CONCURRENTLY j ON public.lead (id);',
        transactional: false,
      }),
    ])
    expect(finding(two, 'multiple_nontransactional_statements')?.level).toBe('warn')
  })

  it('refuses an enum value used in the transaction that adds it', () => {
    const r = lint([
      bundle({
        up: "ALTER TYPE public.mood ADD VALUE 'sad';\nUPDATE public.person SET mood = 'sad' WHERE id = 1;",
        declared: 'data_rewrite',
      }),
    ])
    expect(finding(r, 'enum_value_used_in_same_tx')).toMatchObject({
      blocking: true,
      statementIndex: 1,
    })
  })

  it('refuses SECURITY DEFINER without a pinned search_path', () => {
    const r = lint([
      bundle({
        up: 'CREATE FUNCTION public.f() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;',
      }),
    ])
    expect(finding(r, 'security_definer_without_search_path')?.blocking).toBe(true)
  })

  describe('server-file functions and untrusted languages (VC-146)', () => {
    const forbidden = (up: string) => finding(lint([bundle({ up })]), 'forbidden_statement')

    it.each([
      'pg_read_file',
      'pg_read_binary_file',
      'pg_ls_dir',
      'pg_stat_file',
      'lo_import',
      'lo_export',
    ])('refuses %s, qualified or not, in a statement and inside a body', (name) => {
      expect(forbidden(`SELECT ${name}('/etc/passwd');`), name).toMatchObject({ blocking: true })
      expect(
        forbidden(`SELECT pg_catalog.${name}('/etc/passwd');`),
        `pg_catalog.${name}`,
      ).toBeDefined()
      expect(forbidden(`SELECT "${name}"('/etc/passwd');`), `"${name}"`).toBeDefined()
      expect(
        forbidden(`DO $$ BEGIN PERFORM ${name.toUpperCase()}('/etc/passwd'); END $$;`),
        `DO ${name}`,
      ).toBeDefined()
      expect(
        forbidden(
          `CREATE FUNCTION public.f() RETURNS text LANGUAGE sql AS 'SELECT ${name}(''/x'')';`,
        ),
        `function ${name}`,
      ).toBeDefined()
    })

    it.each([
      'pg_ls_logdir',
      'pg_ls_waldir',
      'pg_ls_tmpdir',
      'pg_ls_archive_statusdir',
      'pg_file_write',
      'pg_file_rename',
      'pg_file_unlink',
    ])('refuses the server-file function %s too', (name) => {
      expect(forbidden(`SELECT ${name}('x');`), name).toMatchObject({ blocking: true })
    })

    it('decodes a Unicode-escaped function name before it compares', () => {
      expect(forbidden(`SELECT U&"pg_read_file"('/etc/passwd');`)).toBeDefined()
      expect(forbidden(`SELECT U&"pg\\005fread_file"('/etc/passwd');`)).toBeDefined()
      expect(forbidden(`SELECT U&"pg\\+00005fread_file"('/etc/passwd');`)).toBeDefined()
      expect(forbidden(`SELECT "pg_read_""file"('/etc/passwd');`)).toBeUndefined()
    })

    it.each([
      'plpython3u',
      'plpythonu',
      'plperlu',
      'pltclu',
      'c',
      'internal',
      'plr',
      'plsh',
      'plrust',
    ])('refuses the untrusted language %s in CREATE FUNCTION and DO', (language) => {
      expect(
        forbidden(`CREATE FUNCTION public.f() RETURNS int LANGUAGE ${language} AS 'x';`),
      ).toMatchObject({ blocking: true })
      if (!['c', 'internal'].includes(language)) {
        expect(forbidden(`DO LANGUAGE ${language} $$ x $$;`)).toMatchObject({ blocking: true })
      }
    })

    it('does not refuse the name in a comment, a string or an identifier that only contains it', () => {
      expect(forbidden(`-- pg_read_file('/x')\nSELECT 1;`)).toBeUndefined()
      expect(forbidden(`SELECT 'pg_read_file(' AS note;`)).toBeUndefined()
      expect(forbidden('SELECT my_pg_read_file_wrapper(1);')).toBeUndefined()
      expect(
        forbidden(
          'CREATE FUNCTION public.f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$;',
        ),
      ).toBeUndefined()
    })
  })

  it('shares one parse budget between the bundles of a request, named, and still lints the rest (VC-014)', () => {
    const small =
      'CREATE TABLE public.a (id bigint PRIMARY KEY);\nCREATE TABLE public.b (id bigint);\n'
    const r = lint(
      [
        bundle({ up: small }),
        bundle({ up: small.replace(/public\.a/, 'public.c').replace(/public\.b/, 'public.d') }),
      ],
      { parseTokenBudget: 30 },
    )
    const refused = r.bundles.flatMap((b) => b.findings).filter((f) => f.rule === 'parse_error')
    expect(refused).toHaveLength(1)
    expect(refused[0]?.message).toContain('request_tokens')
    expect(refused[0]?.blocking).toBe(true)
    // The bundle inside the budget was analysed.
    expect(r.bundles[0]?.statements.length).toBe(2)
    expect(r.bundles[1]?.statements.length).toBe(0)
  })

  it('counts a dense down.sql against the same request budget (the review of group E)', () => {
    const small = 'CREATE TABLE public.a (id bigint PRIMARY KEY);\n'
    const dense = 'SELECT 1;\n'.repeat(40)
    const r = lint([bundle({ up: small, down: dense })], { parseTokenBudget: 60 })
    const messages = r.bundles.flatMap((b) => b.findings).filter((f) => f.rule === 'parse_error')
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ file: 'down.sql', blocking: true })
    expect(messages[0]?.message).toContain('request_tokens')
    expect(r.bundles[0]?.rollbackStatements.length).toBe(0)
    // Inside the budget it is analysed as before.
    const fits = lint([bundle({ up: small, down: 'DROP TABLE public.a;\n' })], {
      parseTokenBudget: 60,
    })
    expect(fits.bundles[0]?.rollbackStatements.length).toBe(1)
  })

  it('names the limit when block comments nest too deep, without parsing the file (VC-013)', () => {
    const depth = 40_000
    const started = performance.now()
    const r = lint([bundle({ up: `${'/*'.repeat(depth)}${'*/'.repeat(depth)}\nSELECT 1;` })])
    expect(performance.now() - started).toBeLessThan(2000)
    expect(finding(r, 'parse_error')).toMatchObject({ file: 'up.sql', blocking: true })
    expect(finding(r, 'parse_error')?.message).toContain('comment_depth')
  })

  it('reports a parse error with the grammar and the position', () => {
    const r = lint([bundle({ up: 'CREATE TABLE public.ok (id int);\nCREATE TABEL x (id int);' })])
    expect(finding(r, 'parse_error')).toMatchObject({ file: 'up.sql', line: 2, blocking: true })
  })
})

describe('the manifest against the content', () => {
  it('blocks an understated compatibility class', () => {
    const r = lint([bundle({ up: 'DROP TABLE public.old;' })], { tier: 'nonprod' })
    expect(finding(r, 'compatibility_understated')).toMatchObject({
      blocking: true,
      file: 'migration.yaml',
    })
    expect(r.bundles[0]?.compatibility.observed).toBe('destructive')
  })

  it('compares what is known of a statement that also calls an unknown function', () => {
    const judged = (up: string) => {
      const r = lint([bundle({ up })])
      return [
        r.bundles[0]?.compatibility.observed,
        finding(r, 'compatibility_understated')?.message,
        finding(r, 'compatibility_unknown') !== undefined,
      ]
    }
    expect(judged('UPDATE public.t SET a = public.f(a);')).toEqual([
      'unknown',
      'Declared additive, observed data_rewrite.',
      true,
    ])
    expect(judged('DELETE FROM public.t WHERE public.f(a);')).toEqual([
      'destructive',
      'Declared additive, observed destructive.',
      false,
    ])
    expect(judged('EXPLAIN ANALYZE SELECT 1; DELETE FROM public.t WHERE a = 1;')).toEqual([
      'unknown',
      'Declared additive, observed destructive.',
      true,
    ])
    expect(judged('INSERT INTO public.t SELECT public.f();')).toEqual(['unknown', undefined, true])
  })

  it('treats a missing verify.sql as blocking on production only', () => {
    expect(
      finding(lint([bundle({ up: TABLE, verify: null })]), 'missing_verify_sql')?.blocking,
    ).toBe(true)
    expect(
      finding(
        lint([bundle({ up: TABLE, verify: null })], { tier: 'nonprod' }),
        'missing_verify_sql',
      )?.blocking,
    ).toBe(false)
  })

  it('reports an undeclared extension, by its objects', () => {
    const up =
      'CREATE TABLE public.doc (id int, embedding vector(3));\nGRANT SELECT ON public.doc TO app;'
    expect(finding(lint([bundle({ up })]), 'extension_not_declared')).toMatchObject({
      factsUnavailable: true,
    })
    expect(
      finding(lint([bundle({ up, extensions: ['vector'] })]), 'extension_not_declared'),
    ).toBeUndefined()
  })

  it('warns about a long lock timeout', () => {
    expect(
      finding(lint([bundle({ up: TABLE, lockTimeout: '2m' })]), 'long_lock_timeout')?.level,
    ).toBe('warn')
  })
})

describe('the NOT NULL recipe and stable defaults on a large table (VC-030, VC-028)', () => {
  const large: CatalogFacts = {
    source: 'live',
    observedAt: '2026-10-12T00:00:00Z',
    relations: new Map([['public.lead', { relkind: 'r', bytes: 2 ** 31, rows: 10_000_000 }]]),
  }
  const check =
    'ALTER TABLE public.lead ADD CONSTRAINT lead_note_nn CHECK (note IS NOT NULL) NOT VALID;\n'
  const validate = 'ALTER TABLE public.lead VALIDATE CONSTRAINT lead_note_nn;\n'
  const setNotNull = 'ALTER TABLE public.lead ALTER COLUMN note SET NOT NULL;\n'

  it('lets SET NOT NULL pass after a validated CHECK (IS NOT NULL) of the same bundle', () => {
    const r = lint([bundle({ up: check + validate + setNotNull })], { catalog: large })
    expect(finding(r, 'unsafe_not_null')).toBeUndefined()
  })

  it('still blocks it without the CHECK, with a CHECK that was never validated, or on another column', () => {
    expect(
      finding(lint([bundle({ up: setNotNull })], { catalog: large }), 'unsafe_not_null'),
    ).toMatchObject({ blocking: true })
    expect(
      finding(lint([bundle({ up: check + setNotNull })], { catalog: large }), 'unsafe_not_null'),
    ).toMatchObject({ blocking: true })
    const other = 'ALTER TABLE public.lead ALTER COLUMN title SET NOT NULL;\n'
    expect(
      finding(
        lint([bundle({ up: check + validate + other })], { catalog: large }),
        'unsafe_not_null',
      ),
    ).toMatchObject({ blocking: true })
  })

  it('takes a validated CHECK added by an earlier bundle of the same request', () => {
    const first = bundle({ up: check + validate })
    const r = lint([first, bundle({ up: setNotNull })], { catalog: large })
    expect(finding(r, 'unsafe_not_null')).toBeUndefined()
  })

  it('takes a validated CHECK the target already has', () => {
    const proven: CatalogFacts = {
      ...large,
      provenNotNull: new Map([['public.lead.note', ['lead_note_nn']]]),
    }
    expect(
      finding(lint([bundle({ up: setNotNull })], { catalog: proven }), 'unsafe_not_null'),
    ).toBeUndefined()
  })

  it.each(['now()', 'current_timestamp', 'statement_timestamp()', 'transaction_timestamp()'])(
    'does not call the stable default %s a table rewrite',
    (expression) => {
      const r = lint(
        [
          bundle({
            up: `ALTER TABLE public.lead ADD COLUMN seen timestamptz NOT NULL DEFAULT ${expression};\n`,
          }),
        ],
        { catalog: large },
      )
      expect(finding(r, 'volatile_default_rewrite')).toBeUndefined()
      expect(r.bundles[0]?.compatibility.observed).toBe('additive')
    },
  )

  it.each(['clock_timestamp()', 'gen_random_uuid()', 'random()', 'timeofday()'])(
    'still calls the volatile default %s a table rewrite',
    (expression) => {
      const column = expression === 'gen_random_uuid()' ? 'uuid' : 'text'
      const r = lint(
        [
          bundle({
            up: `ALTER TABLE public.lead ADD COLUMN seen ${column} DEFAULT ${expression}::${column};\n`,
          }),
        ],
        { catalog: large },
      )
      expect(finding(r, 'volatile_default_rewrite'), expression).toBeDefined()
    },
  )
})

describe('the review of group F: the recipe, the proof and the lock rule', () => {
  const large: CatalogFacts = {
    source: 'live',
    observedAt: '2026-10-12T00:00:00Z',
    relations: new Map([['public.lead', { relkind: 'r', bytes: 2 ** 31, rows: 10_000_000 }]]),
  }
  const blocking = (r: LintReport) =>
    [...r.findings, ...r.bundles.flatMap((b) => b.findings)].filter((f) => f.blocking)

  it('lets the three-bundle NOT NULL recipe pass with nothing blocking', () => {
    const id1 = ulid()
    const id2 = ulid()
    const id3 = ulid()
    const r = lint(
      [
        bundle({
          id: id1,
          up: 'ALTER TABLE public.lead ADD CONSTRAINT lead_note_nn CHECK (note IS NOT NULL) NOT VALID;\n',
          declared: 'potentially_breaking',
        }),
        bundle({
          id: id2,
          up: 'ALTER TABLE public.lead VALIDATE CONSTRAINT lead_note_nn;\n',
          declared: 'potentially_breaking',
          dependsOn: [id1],
        }),
        bundle({
          id: id3,
          up: 'ALTER TABLE public.lead ALTER COLUMN note SET NOT NULL;\n',
          declared: 'potentially_breaking',
          dependsOn: [id2],
        }),
      ],
      { catalog: large },
    )
    expect(blocking(r).map((f) => f.rule)).toEqual([])
  })

  it('does not call a SET NOT NULL the lint accepts as proven a slow statement', () => {
    const proven: CatalogFacts = {
      ...large,
      provenNotNull: new Map([['public.lead.note', ['lead_note_nn']]]),
    }
    const r = lint(
      [
        bundle({
          up: 'ALTER TABLE public.lead ADD COLUMN x int;\nALTER TABLE public.lead ALTER COLUMN note SET NOT NULL;\n',
        }),
      ],
      { catalog: proven },
    )
    expect(finding(r, 'lock_held_across_slow_statement')).toBeUndefined()
  })

  it('does not call a table created by an earlier bundle of the request large', () => {
    const first = ulid()
    const r = lint(
      [
        bundle({ id: first, up: 'CREATE TABLE public.roles (id int PRIMARY KEY);\n' }),
        bundle({
          up: 'ALTER TABLE public.roles ADD COLUMN d text;\nINSERT INTO public.roles SELECT 1, null;\n',
          dependsOn: [first],
        }),
      ],
      { catalog: large },
    )
    expect(blocking(r).map((f) => f.rule)).not.toContain('lock_held_across_slow_statement')
  })

  it('does not flag a single-row INSERT, and does not double-count a rewrite', () => {
    const one = lint(
      [
        bundle({
          up: 'ALTER TABLE public.lead ADD COLUMN x int;\nINSERT INTO public.lead (id) VALUES (1);\n',
        }),
      ],
      { catalog: large },
    )
    expect(finding(one, 'lock_held_across_slow_statement')).toBeUndefined()
    const twice = lint(
      [
        bundle({
          up: 'ALTER TABLE public.lead ADD COLUMN x int;\nALTER TABLE public.lead ADD COLUMN s bigserial;\n',
        }),
      ],
      { catalog: large },
    )
    expect(finding(twice, 'lock_held_across_slow_statement')).toBeUndefined()
  })

  it('takes a proof back when the constraint is dropped', () => {
    const r = lint(
      [
        bundle({
          up: [
            'ALTER TABLE public.lead ADD CONSTRAINT lead_note_nn CHECK (note IS NOT NULL);',
            'ALTER TABLE public.lead DROP CONSTRAINT lead_note_nn;',
            'ALTER TABLE public.lead ALTER COLUMN note SET NOT NULL;',
          ].join('\n'),
        }),
      ],
      { catalog: large },
    )
    expect(finding(r, 'unsafe_not_null')).toMatchObject({ blocking: true })
  })

  it('prints the statement number the other messages print (0-based)', () => {
    const r = lint(
      [
        bundle({
          up: 'ALTER TABLE public.lead ADD COLUMN x int;\nUPDATE public.lead SET x = 1 WHERE id > 0;\n',
        }),
      ],
      { catalog: large },
    )
    expect(finding(r, 'lock_held_across_slow_statement')?.message).toContain('statement 0')
  })
})

describe('an exclusive lock held across a slow statement (VC-032)', () => {
  const large: CatalogFacts = {
    source: 'live',
    observedAt: '2026-10-12T00:00:00Z',
    relations: new Map([['public.lead', { relkind: 'r', bytes: 2 ** 31, rows: 10_000_000 }]]),
  }
  const addColumn = 'ALTER TABLE public.lead ADD COLUMN flag boolean;\n'
  const backfill = 'UPDATE public.lead SET flag = false WHERE id > 0;\n'
  const validate = 'ALTER TABLE public.lead VALIDATE CONSTRAINT lead_c;\n'

  it('flags a backfill after an ACCESS EXCLUSIVE statement of the same transactional bundle', () => {
    const r = lint([bundle({ up: addColumn + backfill })], { catalog: large })
    expect(finding(r, 'lock_held_across_slow_statement')).toMatchObject({
      blocking: true,
      statementIndex: 1,
    })
  })

  it('flags a validation after one, and names the table', () => {
    const r = lint([bundle({ up: addColumn + validate })], { catalog: large })
    expect(finding(r, 'lock_held_across_slow_statement')?.message).toContain('public.lead')
  })

  it('counts what LOCK TABLE names: every mode that keeps writers out, and no other', () => {
    const held = (mode: string) =>
      finding(
        lint([bundle({ up: `LOCK TABLE public.lead${mode};\n${validate}` })], { catalog: large }),
        'lock_held_across_slow_statement',
      )?.blocking
    for (const mode of [
      '',
      ...['SHARE', 'SHARE ROW EXCLUSIVE', 'EXCLUSIVE', 'ACCESS EXCLUSIVE'].map(
        (m) => ` IN ${m} MODE`,
      ),
    ])
      expect(held(mode), mode).toBe(true)
    for (const mode of ['ACCESS SHARE', 'ROW SHARE', 'ROW EXCLUSIVE', 'SHARE UPDATE EXCLUSIVE'])
      expect(held(` IN ${mode} MODE`), mode).toBeUndefined()
  })

  it('does not count a storage parameter that neither readers nor writers wait for', () => {
    const after = (parameter: string) =>
      finding(
        lint([bundle({ up: `ALTER TABLE public.lead SET (${parameter});\n${backfill}` })], {
          catalog: large,
        }),
        'lock_held_across_slow_statement',
      )
    expect(after('fillfactor = 90')).toBeUndefined()
    expect(after('fillfactor = 90, user_catalog_table = true')).toBeDefined()
  })

  it('stays clean when the statements are split into bundles, or the table is small', () => {
    expect(
      finding(
        lint([bundle({ up: addColumn }), bundle({ up: backfill })], { catalog: large }),
        'lock_held_across_slow_statement',
      ),
    ).toBeUndefined()
    const small: CatalogFacts = {
      ...large,
      relations: new Map([['public.lead', { relkind: 'r', bytes: 1024, rows: 10 }]]),
    }
    expect(
      finding(
        lint([bundle({ up: addColumn + backfill })], { catalog: small }),
        'lock_held_across_slow_statement',
      ),
    ).toBeUndefined()
  })

  it('does not flag a slow statement on another table', () => {
    const r = lint([bundle({ up: `${addColumn}UPDATE public.other SET x = 1 WHERE id > 0;\n` })], {
      catalog: large,
    })
    expect(finding(r, 'lock_held_across_slow_statement')).toBeUndefined()
  })
})

describe('lock risk with and without live catalog facts', () => {
  const catalog = (bytes: number): CatalogFacts => ({
    source: 'live',
    observedAt: '2026-10-12T00:00:00Z',
    relations: new Map([['public.lead', { relkind: 'r', bytes, rows: 10 }]]),
  })
  const up = 'CREATE INDEX lead_note_idx ON public.lead (note);'

  it('marks the size unknown offline and blocks on production (fail closed)', () => {
    const f = finding(lint([bundle({ up })]), 'create_index_without_concurrently')
    expect(f).toMatchObject({ factsUnavailable: true, blocking: true })
  })

  it('decides by the live size: small tables pass, non-trivial ones block on production', () => {
    expect(
      finding(
        lint([bundle({ up })], { catalog: catalog(1024) }),
        'create_index_without_concurrently',
      ),
    ).toBeUndefined()
    expect(
      finding(
        lint([bundle({ up })], { catalog: catalog(2 ** 31) }),
        'create_index_without_concurrently',
      ),
    ).toMatchObject({
      blocking: true,
      factsUnavailable: false,
    })
    expect(
      finding(
        lint([bundle({ up })], { catalog: catalog(2 ** 31), tier: 'nonprod' }),
        'create_index_without_concurrently',
      )?.blocking,
    ).toBe(false)
  })

  it('blocks for the rows that are there, not for a name', () => {
    const facts: CatalogFacts = {
      source: 'live',
      observedAt: '2026-12-23T00:00:00Z',
      relations: new Map([
        ['public.lead', { relkind: 'r', bytes: 2 ** 31, rows: 10_000_000 }],
        ['public.small', { relkind: 'r', bytes: 8192, rows: 10 }],
        ['public.mv', { relkind: 'm', bytes: 8192, rows: 10 }],
        ['public.p', { relkind: 'p', bytes: 2 ** 31, rows: 10_000_000 }],
        ['public.p_1', { relkind: 'r', bytes: 2 ** 31, rows: 10_000_000 }],
      ]),
      links: {
        foreignKeys: [],
        partitions: [{ parent: 'public.p', partition: 'public.p_1', isDefault: false }],
        inheritors: [],
        views: new Set(),
        checkedDomains: new Set(),
        computedDomains: new Set(),
        derivedDomains: [],
        rowColumns: new Set(),
        types: new Map(),
      },
      provenNotNull: new Map([['public.lead.a', ['proof']]]),
    }
    const blocking = (up: string) =>
      lint([bundle({ up })], { catalog: facts })
        .bundles.flatMap((b) => b.findings)
        .filter((f) => f.blocking)
        .map((f): string => f.rule)
        .filter((rule) => /concurrently|slow|not_null|not_valid|rewrite$/.test(rule))
    // A view that is made again is as large as before, a new table is empty.
    expect(
      blocking(
        'DROP MATERIALIZED VIEW public.mv;\nCREATE MATERIALIZED VIEW public.mv AS SELECT 1 AS id;\nCREATE UNIQUE INDEX i ON public.mv (id);\n',
      ),
    ).toEqual([])
    expect(
      blocking(
        'DROP TABLE public.small;\nCREATE TABLE IF NOT EXISTS public.small (a int);\nCREATE INDEX i ON public.small (a);\n',
      ),
    ).toEqual([])
    expect(blocking('CREATE INDEX i ON public.p (id);\n')).not.toEqual([])
    // Partitions go with their table.
    expect(
      blocking(
        'DROP TABLE public.p;\nCREATE TABLE public.p (id int) PARTITION BY RANGE (id);\nCREATE TABLE IF NOT EXISTS public.p_1 PARTITION OF public.p DEFAULT;\nCREATE INDEX i ON public.p (id);\n',
      ),
    ).toEqual([])
    // The lock on a new partition keeps nobody off its table; code can have attached another one.
    expect(
      blocking(
        'CREATE TABLE public.p_2 (LIKE public.p INCLUDING ALL);\nALTER TABLE public.p ATTACH PARTITION public.p_2 DEFAULT;\nALTER TABLE public.p VALIDATE CONSTRAINT c;\n',
      ),
    ).toEqual([])
    const index = 'CREATE INDEX i ON public.lead (id);\n'
    const renamed =
      'ALTER TABLE public.lead RENAME TO lead_old;\nCREATE TABLE public.lead (id int) PARTITION BY RANGE (id);\n'
    expect(
      blocking(
        `${renamed}DO $$ BEGIN EXECUTE 'ALTER TABLE lead ATTACH PARTITION lead_old DEFAULT'; END $$;\n${index}`,
      ),
    ).toContain('create_index_without_concurrently')
    expect(blocking(`${renamed}${index}`)).toEqual([])
    // What the request attached itself does not get lost behind code either.
    const attached =
      'CREATE TABLE public.q (id int) PARTITION BY RANGE (id);\nALTER TABLE public.q ATTACH PARTITION public.lead DEFAULT;\n'
    const code = 'DO $$ BEGIN NULL; END $$;\n'
    for (const sql of [`${attached}${code}`, attached]) {
      expect(blocking(`${sql}CREATE INDEX i ON public.q (id);\n`)).toContain(
        'create_index_without_concurrently',
      )
    }
    // Code does not make a known size unknown: a large table stays large, a small one small.
    const sized = (bytes: number, links: NonNullable<CatalogFacts['links']> | null, up: string) =>
      lint([bundle({ up })], {
        catalog: {
          ...facts,
          links,
          relations: new Map([
            ['public.p', { relkind: 'p', bytes, rows: bytes / 100 }],
            ['public.p_1', { relkind: 'r', bytes, rows: bytes / 100 }],
          ]),
        },
      })
        .bundles.flatMap((b) => b.findings)
        .filter((f) => f.blocking)
        .map((f): string => f.rule)
    const more =
      'DO $$ BEGIN NULL; END $$;\nCREATE TABLE public.p_2 PARTITION OF public.p FOR VALUES FROM (6) TO (7);\n'
    for (const links of [facts.links ?? null, null]) {
      const check = `${more}ALTER TABLE public.p ADD COLUMN n int CHECK (n > 0);\n`
      expect(sized(2 ** 31, links, check)).toContain('add_constraint_without_not_valid')
      const parts = check.replace('TO (7)', 'TO (7) PARTITION BY RANGE (id)')
      const last = parts.split('\n')
      const mixed = [last[1], last[0], ...last.slice(2)].join('\n')
      expect(sized(2 ** 31, links, mixed)).toContain('add_constraint_without_not_valid')
      const rules = sized(8192, links, `${more}CREATE INDEX i ON public.p (id);\n`)
      expect(rules).not.toContain('create_index_without_concurrently')
    }
    const first = `${more.split('\n')[1]}\nCREATE INDEX i ON public.p (id);\n`
    expect(
      sized(8192, { ...(facts.links as NonNullable<typeof facts.links>), partitions: [] }, first),
    ).not.toContain('create_index_without_concurrently')
    // A new table is empty until something writes to it, also through a view of the request.
    const lookup = (between: string) =>
      lint(
        [
          bundle({
            up: `CREATE TABLE public.c (id int, r int);\n${between}ALTER TABLE public.c ADD FOREIGN KEY (r) REFERENCES public.lead (id);\n`,
          }),
        ],
        { catalog: facts },
      )
        .bundles[0]?.statements.at(-1)
        ?.locks.find((l) => l.on === 'public.lead')?.duration
    expect(lookup('CREATE TABLE public.d (id int);\nINSERT INTO public.d VALUES (1);\n')).toBe(
      'brief',
    )
    for (const between of [
      'INSERT INTO public.c VALUES (1, 1);\n',
      'CREATE VIEW public.v AS SELECT * FROM public.c;\nINSERT INTO public.v VALUES (1, 1);\n',
      'INSERT INTO public.lead VALUES (1);\n',
    ]) {
      expect(lookup(between), between).toBe('scan')
    }
    // An unknown type does not hide what reads the rows for certain.
    expect(
      blocking(
        "DO $$ BEGIN CREATE TYPE public.mood AS ENUM ('a'); END $$;\nALTER TABLE public.lead ADD COLUMN z int;\nALTER TABLE public.lead ADD COLUMN m public.mood, VALIDATE CONSTRAINT c;\n",
      ),
    ).toContain('lock_held_across_slow_statement')
    // Drizzle makes an enum like this.
    expect(
      blocking(
        "DO $$ BEGIN CREATE TYPE public.mood AS ENUM ('a'); EXCEPTION WHEN duplicate_object THEN null; END $$;\nALTER TABLE public.lead ADD COLUMN z int;\nALTER TABLE public.lead ADD COLUMN m public.mood;\n",
      ),
    ).toEqual([])
    // A column of the same name goes on another table.
    expect(
      blocking(
        'ALTER TABLE public.small DROP COLUMN a;\nALTER TABLE public.lead ALTER COLUMN a SET NOT NULL;\n',
      ),
    ).not.toContain('unsafe_not_null')
    // The large table under a new name, and the lock it had before.
    expect(
      blocking(
        'ALTER TABLE public.small RENAME TO old;\nALTER TABLE public.lead RENAME TO small;\nALTER TABLE public.small VALIDATE CONSTRAINT c;\nCREATE INDEX i ON public.small (a);\n',
      ),
    ).toEqual(
      expect.arrayContaining([
        'create_index_without_concurrently',
        'lock_held_across_slow_statement',
      ]),
    )
  })

  it('names the way that fits the statement on a large table', () => {
    const facts: CatalogFacts = {
      source: 'live',
      observedAt: '2026-12-23T00:00:00Z',
      relations: new Map([
        ['public.lead', { relkind: 'r', bytes: 2 ** 31, rows: 10_000_000 }],
        ['public.events', { relkind: 'p', bytes: 2 ** 31, rows: 10_000_000 }],
        ['public.small', { relkind: 'r', bytes: 8192, rows: 10 }],
      ]),
      links: {
        foreignKeys: [],
        partitions: [{ parent: 'public.events', partition: 'public.events_1', isDefault: false }],
        inheritors: [],
        views: new Set(),
        checkedDomains: new Set(['public.email']),
        computedDomains: new Set(),
        derivedDomains: [],
        rowColumns: new Set<string>(),
        types: new Map(),
      },
    }
    const of = (up: string, rule: string) => {
      const r = lint([bundle({ up })], { catalog: facts })
      const f = finding(r, rule)
      return f === undefined ? undefined : { blocking: f.blocking, way: f.remediation }
    }
    const index = 'create_index_without_concurrently'
    expect(of('CREATE INDEX i ON public.lead (a);\n', index)).toMatchObject({
      blocking: true,
      way: expect.stringMatching(/^Use CREATE INDEX CONCURRENTLY/),
    })
    expect(of('CREATE INDEX i ON public.events (a);\n', index)).toMatchObject({
      blocking: true,
      way: expect.stringContaining('ON ONLY'),
    })
    expect(of('CREATE INDEX i ON ONLY public.events (a);\n', index)).toBeUndefined()

    const constraint = 'add_constraint_without_not_valid'
    const add = (what: string, table = 'lead') => `ALTER TABLE public.${table} ADD ${what};\n`
    expect(of(add('CHECK (a > 0)'), constraint)?.way).toMatch(/^Add it NOT VALID/)
    expect(of(add('UNIQUE (a)'), constraint)?.way).toMatch(/^A key cannot be added NOT VALID/)
    expect(of(add('COLUMN n int CHECK (n > 0)'), constraint)).toMatchObject({
      blocking: true,
      way: expect.stringMatching(/^Add the column alone and the CHECK/),
    })
    expect(of(add('COLUMN n int UNIQUE'), constraint)?.way).toMatch(/^Add the column alone, build/)
    expect(of(add('COLUMN n int CHECK (n > 0)', 'small'), constraint)).toBeUndefined()
    // Without a size a CHECK beside a new column is no finding.
    const unknown = lint([bundle({ up: add('COLUMN n int CHECK (n > 0)') })])
    expect(finding(unknown, constraint)).toBeUndefined()

    expect(of(add('UNIQUE (a)', 'events'), constraint)?.way).toMatch(/^ALTER TABLE ONLY/)
    expect(of('ALTER TABLE ONLY public.events ADD UNIQUE (a);\n', constraint)).toBeUndefined()
    const foreign = add('FOREIGN KEY (a) REFERENCES public.small', 'events')
    expect(of(foreign, constraint)).toMatchObject({
      blocking: true,
      way: expect.stringContaining('to each partition'),
    })
    // Once the partitions have it this statement ends the way, but not for a CHECK beside it.
    const ready: CatalogFacts = {
      ...facts,
      links: {
        ...(facts.links as NonNullable<CatalogFacts['links']>),
        foreignKeys: [
          {
            from: 'public.events_1',
            to: 'public.small',
            name: 'events_1_a_fkey',
            inherited: false,
            columns: ['a'],
            referenced: ['id'],
            key: 'small_pkey',
            takenOver: { valid: true, primary: true, pairs: ['a=id'], rule: 'saaff' },
          },
        ],
      },
    }
    const blocks = (up: string) =>
      finding(lint([bundle({ up })], { catalog: ready }), constraint)?.blocking
    expect(blocks(foreign)).toBe(false)
    expect(blocks(foreign.replace(';', ', ADD CHECK (a > 0);'))).toBe(true)
    expect(blocks(foreign.replace('(a)', '(b)'))).toBe(true)
    expect(blocks(foreign.replace(';', ' (id);'))).toBe(false)
    expect(blocks(foreign.replace(';', ' ON DELETE CASCADE;'))).toBe(true)
    expect(blocks(foreign.replace(';', ' (other);'))).toBe(true)
    const gone = 'ALTER TABLE public.events_1 DROP CONSTRAINT events_1_a_fkey;\n'
    expect(blocks(`${gone}${foreign}`)).toBe(true)
    expect(
      blocks(`ALTER TABLE public.events ATTACH PARTITION public.more DEFAULT;\n${foreign}`),
    ).toBe(true)
    expect(of(add('EXCLUDE (a WITH =)'), constraint)?.way).toMatch(/exclusion constraint/)

    const rewrite = 'volatile_default_rewrite'
    expect(of(add('COLUMN n public.email'), rewrite)).toMatchObject({
      blocking: true,
      way: expect.stringContaining('base type of the domain'),
    })
    expect(of(add('COLUMN n public.plain'), rewrite)).toBeUndefined()
    const r = lint([bundle({ up: add('COLUMN n public.email') })], { catalog: facts })
    expect(r.bundles[0]?.compatibility.observed).toBe('data_rewrite')
  })

  it('says that a unique index needs distinct rows, on a table that has some', () => {
    const rule = 'unique_needs_distinct_rows'
    const of = (up: string) => finding(lint([bundle({ up })]), rule)
    expect(of('CREATE UNIQUE INDEX i ON public.lead (a);\n')).toMatchObject({
      level: 'info',
      blocking: false,
    })
    expect(of('ALTER TABLE public.lead ADD PRIMARY KEY (a);\n')).toBeDefined()
    expect(of('CREATE INDEX i ON public.lead (a);\n')).toBeUndefined()
    expect(of('ALTER TABLE public.lead ADD UNIQUE USING INDEX i;\n')).toBeUndefined()
    expect(
      of('CREATE TABLE public.t (a int);\nCREATE UNIQUE INDEX i ON public.t (a);\n'),
    ).toBeUndefined()
  })

  it('counts SET NOT NULL as brief once a CHECK proves it', () => {
    const lock = (up: string) =>
      lint([bundle({ up })]).bundles[0]?.statements.at(-1)?.locks[0]?.duration
    const set = 'ALTER TABLE public.lead ALTER COLUMN a SET NOT NULL'
    const proof = 'ALTER TABLE public.lead ADD CONSTRAINT c CHECK (a IS NOT NULL);\n'
    expect(lock(`${set};\n`)).toBe('scan')
    expect(lock(`${proof}${set};\n`)).toBe('brief')
    // PostgreSQL drops the proof first; a new name or code can take it away unseen.
    expect(lock(`${proof}${set}, DROP CONSTRAINT c;\n`)).toBe('scan')
    expect(lock(`${proof}ALTER TABLE public.lead DROP CONSTRAINT c;\n${set};\n`)).toBe('scan')
    expect(lock(`${proof}DO $$ BEGIN END $$;\n${set};\n`)).toBe('scan')
    const known: CatalogFacts = {
      source: 'live',
      observedAt: '2026-12-23T00:00:00Z',
      relations: new Map(),
      provenNotNull: new Map([['public.lead.a', ['c']]]),
    }
    const live = (up: string) =>
      lint([bundle({ up })], { catalog: known }).bundles[0]?.statements.at(-1)?.locks[0]?.duration
    expect(live(`${set};\n`)).toBe('brief')
    expect(live(`${set}, DROP CONSTRAINT c;\n`)).toBe('scan')
    expect(live(`ALTER TABLE public.lead DROP CONSTRAINT c;\n${set};\n`)).toBe('scan')
    expect(live(`ALTER TABLE public.lead DROP CONSTRAINT other;\n${set};\n`)).toBe('brief')
    // The rewrite for a domain beside it stays.
    expect(live(`CREATE DOMAIN public.d AS int NOT NULL;\n${set}, ADD COLUMN n public.d;\n`)).toBe(
      'rewrite',
    )
    // Another command of the statement still reads the rows.
    expect(lock(`${proof}${set}, ADD CHECK (b > 0);\n`)).toBe('scan')
  })

  it('refuses CREATE INDEX CONCURRENTLY on a partitioned table', () => {
    const facts: CatalogFacts = {
      source: 'live',
      observedAt: '2026-10-12T00:00:00Z',
      relations: new Map([['public.events', { relkind: 'p', bytes: 0, rows: 0 }]]),
    }
    const r = lint(
      [bundle({ up: 'CREATE INDEX CONCURRENTLY i ON public.events (at);', transactional: false })],
      {
        catalog: facts,
      },
    )
    expect(finding(r, 'cic_on_partitioned_table')?.blocking).toBe(true)
  })
})

describe('verify.sql', () => {
  it('refuses a DO block and a check without ok', () => {
    expect(
      finding(
        lint([bundle({ up: TABLE, verify: 'DO $$ BEGIN END $$;' })]),
        'verify_statement_without_assertion',
      ),
    ).toBeDefined()
    expect(
      finding(
        lint([bundle({ up: TABLE, verify: 'SELECT 1 AS one;' })]),
        'verify_statement_without_assertion',
      ),
    ).toBeDefined()
  })

  // verification.md §4.2: a finding of a refused verify.sql carries the decided code: a
  // statement form is MIGRATION_STATEMENT_FORBIDDEN, anything else VERIFY_CONSTRUCT_UNSUPPORTED.
  it.each([
    ['DELETE', 'DELETE FROM public.lead;', 'MIGRATION_STATEMENT_FORBIDDEN'],
    ['INSERT', 'INSERT INTO public.lead (id) VALUES (1);', 'MIGRATION_STATEMENT_FORBIDDEN'],
    ['UPDATE', "UPDATE public.lead SET note = 'x';", 'MIGRATION_STATEMENT_FORBIDDEN'],
    ['SELECT INTO', 'SELECT true AS ok INTO public.lead2;', 'MIGRATION_STATEMENT_FORBIDDEN'],
    [
      'FOR UPDATE',
      'SELECT true AS ok FROM public.lead FOR UPDATE;',
      'MIGRATION_STATEMENT_FORBIDDEN',
    ],
    ['DO', 'DO $$ BEGIN PERFORM 1; END $$;', 'MIGRATION_STATEMENT_FORBIDDEN'],
    ['CALL', 'CALL public.p();', 'MIGRATION_STATEMENT_FORBIDDEN'],
    [
      'a function outside the allowlist',
      'SELECT pg_catalog.pg_sleep(1) IS NULL AS ok;',
      'VERIFY_CONSTRUCT_UNSUPPORTED',
    ],
    ['output columns', 'SELECT 1 AS n;', 'VERIFY_CONSTRUCT_UNSUPPORTED'],
    [
      'an unqualified relation',
      'SELECT count(*) > 0 AS ok FROM lead;',
      'VERIFY_CONSTRUCT_UNSUPPORTED',
    ],
  ])('puts the decided code on the finding for %s in verify.sql', (_label, sql, code) => {
    const report = lint([bundle({ up: TABLE, verify: `-- check: c\n${sql}\n` })])
    const found = [...report.findings, ...report.bundles.flatMap((b) => b.findings)].filter(
      (f) => f.file === 'verify.sql' && f.code !== undefined,
    )
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ code, blocking: true, level: 'error' })
    expect(['verify_admission', 'verify_statement_without_assertion']).toContain(found[0]?.rule)
  })

  it('has no code on a finding that is not a verify.sql refusal', () => {
    const report = lint([
      bundle({ up: 'DROP TABLE public.lead;\n', verify: null, declared: 'destructive' }),
    ])
    const all = [...report.findings, ...report.bundles.flatMap((b) => b.findings)]
    expect(all.length).toBeGreaterThan(0)
    expect(all.filter((f) => f.code !== undefined)).toEqual([])
  })

  it('admits a declared consumer function and marks the bundle as consumer code', () => {
    const verify =
      "-- check: tenant isolation\n-- calls: public.visible_leads(uuid)\nSELECT count(*) = 0 AS ok FROM public.visible_leads('00000000-0000-0000-0000-000000000000');\n"
    const r = lint([bundle({ up: TABLE, verify })])
    expect(r.bundles[0]?.verify).toMatchObject({ admitted: true, consumerCode: true })
    expect(r.bundles[0]?.verify.checks[0]).toMatchObject({
      name: 'tenant isolation',
      calls: 'public.visible_leads(uuid)',
    })
    // Without the declaration the same check is refused.
    const undeclared = lint([
      bundle({ up: TABLE, verify: verify.replace('-- calls: public.visible_leads(uuid)\n', '') }),
    ])
    expect(finding(undeclared, 'verify_admission')).toBeDefined()
  })

  it('needs a covering check for a data change, or the statement stays uncovered', () => {
    const up = `${TABLE}UPDATE public.lead SET note = 'x' WHERE id = 1;\n`
    expect(
      finding(lint([bundle({ up, declared: 'data_rewrite' })]), 'uncovered_statement'),
    ).toMatchObject({
      statementIndex: 2,
      blocking: true,
    })
    const covered =
      '-- check: backfilled\n-- covers: 2\nSELECT count(*) = 0 AS ok FROM public.lead WHERE note IS NULL;\n'
    expect(
      finding(
        lint([bundle({ up, verify: covered, declared: 'data_rewrite' })]),
        'uncovered_statement',
      ),
    ).toBeUndefined()
  })
})

describe('the covers directive (TC-073)', () => {
  const up = [1, 2, 3].map((n) => `INSERT INTO public.lead (id) VALUES (${n});\n`).join('')
  const check = (covers: string) =>
    `-- check: seeded\n-- covers: ${covers}\nSELECT count(*) = 3 AS ok FROM public.lead;\n`
  const run = (covers: string) =>
    lint([bundle({ up, verify: check(covers), declared: 'data_rewrite' })])

  it('counts statements from 0, so 0,1,2 covers all three statements', () => {
    const r = run('0,1,2')
    expect(finding(r, 'uncovered_statement')).toBeUndefined()
    expect(finding(r, 'covers_out_of_range')).toBeUndefined()
  })

  it('names the index and the base when an entry is shifted by one', () => {
    const r = run('1,2,3')
    expect(finding(r, 'uncovered_statement')?.message).toMatch(/statement 0 \(counted from 0\)/)
    expect(finding(r, 'covers_out_of_range')).toMatchObject({ level: 'warn' })
    expect(finding(r, 'covers_out_of_range')?.message).toMatch(/3/)
  })

  it('says nothing about the entries when up.sql did not parse (the review of group I)', () => {
    const r = lint([
      bundle({ up: 'SELEC 1 FROM;;', verify: check('0,1,5'), declared: 'data_rewrite' }),
    ])
    expect(finding(r, 'parse_error')).toBeDefined()
    expect(finding(r, 'covers_out_of_range')).toBeUndefined()
  })

  it('documents the base in verification.md', () => {
    const doc = readFileSync(
      new URL('../../../exponetdb-docs/04-migrations/verification.md', import.meta.url),
      'utf8',
    )
    expect(doc).toContain('counted from 0')
  })
})

describe('the graph', () => {
  it('reports an unknown dependency and a cycle with their ids', () => {
    const a = ulid()
    const b = ulid()
    const unknown = lint([bundle({ id: a, up: TABLE, dependsOn: ['01JB2Z6G8M4Q7R9T1V3W5X9999'] })])
    expect(unknown.graph.valid).toBe(false)
    expect(finding(unknown, 'unknown_dependency')?.blocking).toBe(true)
    const cycle = lint([
      bundle({ id: a, up: TABLE, dependsOn: [b] }),
      bundle({
        id: b,
        up: 'CREATE TABLE public.x (id int);\nGRANT SELECT ON public.x TO app;',
        dependsOn: [a],
      }),
    ])
    expect(cycle.graph.errors[0]?.code).toBe('MIGRATION_DEPENDENCY_CYCLE')
    expect(finding(cycle, 'dependency_cycle')?.blocking).toBe(true)
  })

  it('finds two unordered migrations that touch the same table', () => {
    const base = ulid()
    const r = lint([
      bundle({ id: base, up: TABLE }),
      bundle({ up: 'ALTER TABLE public.lead ADD COLUMN a int;', dependsOn: [base] }),
      bundle({ up: 'ALTER TABLE public.lead ADD COLUMN b int;', dependsOn: [base] }),
    ])
    const overlaps = r.bundles
      .flatMap((x) => x.findings)
      .filter((f) => f.rule === 'parallel_object_overlap')
    expect(overlaps).toHaveLength(2)
    expect(overlaps[0]?.blocking).toBe(true)
    expect(r.graph.order[0]).toBe(base)
  })

  it('does not ask for an order the evidence ledger already fixes (round 2, UXT-5 N4)', () => {
    const base = ulid()
    const a = ulid()
    const b = ulid()
    const c = ulid()
    const bundles = [
      bundle({ id: base, up: TABLE }),
      bundle({ id: a, up: 'ALTER TABLE public.lead ADD COLUMN a int;', dependsOn: [base] }),
      bundle({ id: b, up: 'ALTER TABLE public.lead ADD COLUMN b int;', dependsOn: [base] }),
      bundle({ id: c, up: 'ALTER TABLE public.lead ADD COLUMN c int;', dependsOn: [base] }),
    ]
    const overlaps = (r: LintReport) =>
      r.bundles.flatMap((x) => x.findings).filter((f) => f.rule === 'parallel_object_overlap')
    // a and b were applied on the evidence target (in this order); c was not.
    const ordered = lint(bundles, {
      orderedBy: new Map([
        [b, 1],
        [a, 2],
      ]),
    })
    expect(
      overlaps(ordered)
        .map((f) => f.migrationId)
        .sort(),
    ).toEqual([a, b, c, c].sort())
    expect(overlaps(ordered).every((f) => f.message.includes(c) || f.migrationId === c)).toBe(true)
    // Without it every pair overlaps.
    expect(overlaps(lint(bundles))).toHaveLength(6)
  })
})

describe('history and project settings', () => {
  it('reports a checksum mismatch, a comment-only change and a rename against the ledger', () => {
    const id = ulid()
    const applied = lint([bundle({ id, up: TABLE })]).bundles[0]
    const comment = lint([bundle({ id, name: 'renamed', up: `-- reviewed\n${TABLE}` })], {
      applied: new Map([
        [
          id,
          {
            checksum: applied?.checksum ?? '',
            name: 'change',
            sourceDigest: applied?.sourceDigest ?? null,
          },
        ],
      ]),
    })
    expect(rules(comment)).toEqual(
      expect.arrayContaining(['comment_only_change', 'renamed_applied_migration']),
    )
    expect(finding(comment, 'checksum_mismatch')).toBeUndefined()
    const changed = lint([bundle({ id, up: `${TABLE}CREATE TABLE public.extra (id int);` })], {
      applied: new Map([
        [id, { checksum: applied?.checksum ?? '', name: 'change', sourceDigest: null }],
      ]),
    })
    expect(finding(changed, 'checksum_mismatch')?.blocking).toBe(true)
  })

  it('applies project overrides, but never lowers a rule the engine enforces', () => {
    const project: ProjectConfig = {
      ...PROJECT,
      lint: {
        rules: { missing_verify_sql: 'warn', forbidden_statement: 'warn', made_up_rule: 'off' },
      },
    }
    const r = lintBundles([bundle({ up: `${TABLE}SET ROLE x;`, verify: null })], {
      major: 17,
      project,
      tier: 'prod',
    })
    expect(finding(r, 'missing_verify_sql')).toMatchObject({
      level: 'warn',
      blocking: false,
      lowered: { from: 'error', to: 'warn' },
    })
    expect(finding(r, 'forbidden_statement')).toMatchObject({ level: 'error', blocking: true })
    expect(r.overrides).toEqual(
      expect.arrayContaining([
        {
          rule: 'forbidden_statement',
          level: 'warn',
          applied: false,
          reason: 'enforced_by_engine',
        },
        { rule: 'made_up_rule', level: 'off', applied: false, reason: 'unknown_rule' },
      ]),
    )
  })

  it('enforces project invariants for new tables', () => {
    const project: ProjectConfig = { ...PROJECT, invariants: { rowSecurityRequired: ['public'] } }
    const r = lintBundles([bundle({ up: TABLE })], { major: 17, project, tier: 'nonprod' })
    expect(finding(r, 'table_without_rls')?.blocking).toBe(true)
    const ok = lintBundles(
      [bundle({ up: `${TABLE}ALTER TABLE public.lead ENABLE ROW LEVEL SECURITY;` })],
      {
        major: 17,
        project,
        tier: 'nonprod',
      },
    )
    expect(finding(ok, 'table_without_rls')).toBeUndefined()
  })
})

describe('invalid bundles', () => {
  it('reports the refusal without linting further', () => {
    const b = bundle({ up: TABLE })
    const files = new Map(b.files)
    files.set('notes.txt', utf8('x'))
    const r = lint([{ ...b, files }])
    expect(r.bundles[0]).toMatchObject({ valid: false, migrationId: null })
    expect(finding(r, 'parse_error')?.message).toContain('MIGRATION_BUNDLE_INVALID')
  })
})

describe('lint levels and production blocking (maturation F-02, F-03)', () => {
  const NO_GRANT = 'CREATE TABLE public.invoice (id bigint PRIMARY KEY);\n'
  const all = (r: LintReport) => [...r.findings, ...r.bundles.flatMap((b) => b.findings)]

  it('never reports a blocking finding as a warning', () => {
    const bundles = [
      bundle({ up: NO_GRANT }),
      bundle({ up: TABLE, verify: null, lockTimeout: '2m' }),
      bundle({ up: 'CREATE INDEX lead_note ON public.lead (note);', declared: 'additive' }),
    ]
    for (const tier of ['prod', 'nonprod'] as const) {
      for (const f of all(lint(bundles, { tier }))) {
        if (f.blocking) expect(f.level, `${f.rule} on ${tier}`).toBe('error')
        if (f.level === 'warn' || f.level === 'info') expect(f.blocking).toBe(false)
      }
    }
  })

  it('marks table_without_grant on staging as a warning that blocks production', () => {
    const f = finding(lint([bundle({ up: NO_GRANT })], { tier: 'nonprod' }), 'table_without_grant')
    expect(f).toMatchObject({
      level: 'warn',
      blocking: false,
      blocksProduction: true,
      escalatedFrom: null,
    })
    expect(f?.message).toContain('this same bundle')
    expect(f?.message).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON public.invoice')
    expect(f?.remediation).toContain('same bundle')
  })

  it('escalates table_without_grant to an error on production', () => {
    expect(finding(lint([bundle({ up: NO_GRANT })]), 'table_without_grant')).toMatchObject({
      level: 'error',
      blocking: true,
      blocksProduction: true,
      escalatedFrom: 'warn',
    })
  })

  it('keeps advisory findings advisory on both tiers', () => {
    const f = finding(lint([bundle({ up: TABLE, lockTimeout: '2m' })]), 'long_lock_timeout')
    expect(f).toMatchObject({ level: 'warn', blocking: false, blocksProduction: false })
  })

  it('counts a GRANT in a later bundle of the request that depends on the table bundle', () => {
    const first = bundle({ up: NO_GRANT })
    const id = first.directory.slice(0, 26)
    const grant = bundle({
      up: 'GRANT SELECT ON public.invoice TO app;',
      dependsOn: [id],
    })
    const r = lint([first, grant])
    expect(finding(r, 'table_without_grant')).toBeUndefined()
  })

  it('does not count a GRANT in a bundle with no order after the table bundle', () => {
    const first = bundle({ up: NO_GRANT })
    const unrelated = bundle({ up: 'GRANT SELECT ON public.invoice TO app;' })
    const r = lint([first, unrelated])
    expect(finding(r, 'table_without_grant')).toMatchObject({ blocking: true })
  })

  it('does not count a GRANT the table bundle itself depends on', () => {
    const before = bundle({ up: 'GRANT SELECT ON public.invoice TO app;' })
    const first = bundle({ up: NO_GRANT, dependsOn: [before.directory.slice(0, 26)] })
    expect(finding(lint([before, first]), 'table_without_grant')).toMatchObject({ blocking: true })
  })
})

describe('lock severity of tables created in the same bundle (maturation F-12)', () => {
  const NEW =
    'CREATE TABLE public.payment (id bigint PRIMARY KEY, lead bigint);\nCREATE INDEX payment_lead ON public.payment (lead);\nGRANT SELECT ON public.payment TO app;\n'

  it('does not count an index build on a table the transaction created', () => {
    const r = lint([bundle({ up: NEW })])
    expect(r.bundles[0]?.lockSeverity).not.toBe('high')
    expect(r.bundles[0]?.lockSeverity).not.toBe('critical')
  })

  it('still counts an index build on an existing table', () => {
    const r = lint([bundle({ up: 'CREATE INDEX lead_note ON public.lead (note);\n' })])
    expect(['high', 'critical']).toContain(r.bundles[0]?.lockSeverity)
  })

  it('still counts an index build on an existing table next to a new table', () => {
    const r = lint([bundle({ up: `${NEW}CREATE INDEX lead_note ON public.lead (note);\n` })])
    expect(['high', 'critical']).toContain(r.bundles[0]?.lockSeverity)
  })

  it('counts a table created by an earlier bundle, which other sessions can already see', () => {
    const first = bundle({
      up: 'CREATE TABLE public.payment (id bigint PRIMARY KEY, lead bigint);\nGRANT SELECT ON public.payment TO app;\n',
    })
    const second = bundle({
      up: 'CREATE INDEX payment_lead ON public.payment (lead);\n',
      dependsOn: [first.directory.slice(0, 26)],
    })
    const r = lint([first, second])
    expect(['high', 'critical']).toContain(r.bundles[1]?.lockSeverity)
  })
})

describe('IF NOT EXISTS never proves a new table (review REV-MIG P1-1)', () => {
  const EXISTING =
    'CREATE TABLE IF NOT EXISTS public.big (id bigint PRIMARY KEY, c int);\nGRANT SELECT ON public.big TO app;\nALTER TABLE public.big ADD COLUMN d int;\nCREATE INDEX big_c ON public.big (c);\n'
  const NEW =
    'CREATE TABLE public.big (id bigint PRIMARY KEY, c int);\nGRANT SELECT ON public.big TO app;\nALTER TABLE public.big ADD COLUMN d int;\nCREATE INDEX big_c ON public.big (c);\n'

  for (const major of [16, 17, 18] as const) {
    it(`counts every lock after IF NOT EXISTS on PostgreSQL ${major}`, () => {
      const r = lint([bundle({ up: EXISTING, declared: 'potentially_breaking' })], { major })
      expect(['high', 'critical']).toContain(r.bundles[0]?.lockSeverity)
    })

    it(`does not count the locks after an unconditional CREATE TABLE on PostgreSQL ${major}`, () => {
      const r = lint([bundle({ up: NEW, declared: 'potentially_breaking' })], { major })
      expect(['high', 'critical']).not.toContain(r.bundles[0]?.lockSeverity)
    })
  }

  it('treats an IF NOT EXISTS table as one of unknown size for the size-gated rules', () => {
    const r = lint([bundle({ up: EXISTING, declared: 'potentially_breaking' })])
    // CREATE INDEX without CONCURRENTLY on a table that may exist and be large blocks production.
    expect(finding(r, 'create_index_without_concurrently')).toMatchObject({ blocking: true })
    const fresh = lint([bundle({ up: NEW, declared: 'potentially_breaking' })])
    expect(finding(fresh, 'create_index_without_concurrently')?.blocking ?? false).toBe(false)
  })
})

describe('a temporary table is never a new table (review REV-MIG round 2, P1-1b)', () => {
  for (const major of [16, 17, 18] as const) {
    for (const create of [
      'CREATE TEMP TABLE big (id bigint, c int);',
      'CREATE TEMPORARY TABLE big (id bigint, c int);',
      'CREATE LOCAL TEMP TABLE big (id bigint, c int);',
      'CREATE TEMP TABLE big AS SELECT 1 AS c;',
    ]) {
      it(`counts the locks on the live table after "${create}" on PostgreSQL ${major}`, () => {
        const up = `${create}\nALTER TABLE public.big ADD COLUMN d int;\nCREATE INDEX big_c ON public.big (c);\n`
        const r = lint([bundle({ up, declared: 'potentially_breaking' })], { major })
        expect(['high', 'critical']).toContain(r.bundles[0]?.lockSeverity)
        // The live table may be large: the index build blocks production.
        expect(finding(r, 'create_index_without_concurrently')).toMatchObject({ blocking: true })
        // A temporary table needs no grant and is no expectation of the migration.
        expect(finding(r, 'table_without_grant')).toBeUndefined()
      })
    }
  }

  it('needs no verify.sql coverage for a temporary table (nothing persistent to verify)', () => {
    const r = lint([bundle({ up: 'CREATE TEMP TABLE scratch (id int);\n' })])
    expect(finding(r, 'uncovered_statement')).toBeUndefined()
    expect(r.bundles[0]?.statements[0]).toMatchObject({
      kind: 'CREATE TEMP TABLE',
      coverage: 'derived',
    })
  })

  it('keeps UNLOGGED tables persistent and new', () => {
    const up =
      'CREATE UNLOGGED TABLE public.u (id int, c int);\nGRANT SELECT ON public.u TO app;\nCREATE INDEX u_c ON public.u (c);\n'
    const r = lint([bundle({ up })])
    expect(['high', 'critical']).not.toContain(r.bundles[0]?.lockSeverity)
  })
})

describe('newness ends with a drop, a move or a table moved in (review REV-MIG round 3, R3-1, R3-2)', () => {
  const create = 'CREATE TABLE public.big (id bigint, c int);\nGRANT SELECT ON public.big TO app;\n'
  const index = 'CREATE INDEX big_c ON public.big (c);\n'
  const cases: [string, string][] = [
    [
      'dropped, then a live table moved in by SET SCHEMA',
      `${create}DROP TABLE public.big;\nALTER TABLE archive.big SET SCHEMA public;\n${index}`,
    ],
    [
      'dropped, then a live table renamed onto the name',
      `${create}DROP TABLE public.big;\nALTER TABLE public.old_big RENAME TO big;\n${index}`,
    ],
    [
      'renamed away, then a live table renamed onto the name',
      `${create}ALTER TABLE public.big RENAME TO big_new;\nALTER TABLE public.old_big RENAME TO big;\n${index}`,
    ],
    [
      'moved away by SET SCHEMA, then a live table moved in',
      `${create}ALTER TABLE public.big SET SCHEMA scratch;\nALTER TABLE archive.big SET SCHEMA public;\n${index}`,
    ],
    ['a DO block in between', `${create}DO $$ BEGIN PERFORM 1; END $$;\n${index}`],
  ]
  for (const major of [16, 17, 18] as const) {
    for (const [name, up] of cases) {
      it(`counts the index build on ${name} (PostgreSQL ${major})`, () => {
        const r = lint([bundle({ up, declared: 'destructive' })], { major })
        expect(['high', 'critical']).toContain(r.bundles[0]?.lockSeverity)
        expect(finding(r, 'create_index_without_concurrently')).toMatchObject({ blocking: true })
      })
    }

    it(`carries newness with a rename of the new table (PostgreSQL ${major})`, () => {
      const up = `${create}ALTER TABLE public.big RENAME TO big2;\nCREATE INDEX big2_c ON public.big2 (c);\n`
      const r = lint([bundle({ up, declared: 'potentially_breaking' })], { major })
      expect(finding(r, 'create_index_without_concurrently')?.blocking ?? false).toBe(false)
    })

    it(`records ALTER TABLE … SET SCHEMA with an ACCESS EXCLUSIVE lock (PostgreSQL ${major})`, () => {
      const r = lint(
        [
          bundle({
            up: 'ALTER TABLE archive.big SET SCHEMA public;\n',
            declared: 'potentially_breaking',
          }),
        ],
        { major },
      )
      const s = r.bundles[0]?.statements[0]
      expect(s?.kind).toBe('ALTER TABLE SET SCHEMA')
      expect(s?.locks).toEqual([
        expect.objectContaining({ mode: 'ACCESS EXCLUSIVE', on: 'archive.big', severity: 'high' }),
      ])
      expect(['high', 'critical']).toContain(r.bundles[0]?.lockSeverity)
    })
  }
})

describe('pg_temp in the search path (review REV-MIG round 3)', () => {
  it('blocks a bundle whose execution.searchPath names pg_temp or pg_temp_N, on every tier', () => {
    for (const entry of ['pg_temp', 'pg_temp_3']) {
      for (const tier of ['prod', 'nonprod'] as const) {
        const b = bundle({ up: 'CREATE TABLE big (id int);\nGRANT SELECT ON big TO app;\n' })
        const yaml = new TextDecoder()
          .decode(b.files.get('migration.yaml'))
          .replace(
            '  transactional: true',
            `  transactional: true\n  searchPath: ["${entry}", "public"]`,
          )
        const files = new Map(b.files)
        files.set('migration.yaml', new TextEncoder().encode(yaml))
        expect(
          finding(lint([{ ...b, files }], { tier }), 'search_path_temporary_schema'),
          entry,
        ).toMatchObject({
          level: 'error',
          blocking: true,
        })
      }
    }
  })

  it('accepts a quoted "PG_TEMP" schema, which is an ordinary schema', () => {
    const b = bundle({
      up: 'CREATE TABLE "PG_TEMP".big (id int);\nGRANT SELECT ON "PG_TEMP".big TO app;\n',
    })
    expect(finding(lint([b]), 'search_path_temporary_schema')).toBeUndefined()
    expect(lint([b]).bundles[0]?.statements[0]?.details.createdTable).toEqual({
      schema: 'PG_TEMP',
      name: 'big',
    })
  })
})

describe('partition attach and detach lock the partition (review REV-MIG round 4, R4-1)', () => {
  const parent =
    'CREATE TABLE public.p (id bigint, k int) PARTITION BY LIST (k);\nGRANT SELECT ON public.p TO app;\n'
  for (const major of [16, 17, 18] as const) {
    it(`keeps a live table attached to a new parent high (PostgreSQL ${major})`, () => {
      const up = `${parent}ALTER TABLE public.p ATTACH PARTITION public.big FOR VALUES IN (1);\n`
      const r = lint([bundle({ up, declared: 'potentially_breaking' })], { major })
      const locks = r.bundles[0]?.statements[2]?.locks ?? []
      expect(locks).toContainEqual(
        expect.objectContaining({ on: 'public.big', mode: 'ACCESS EXCLUSIVE', duration: 'scan' }),
      )
      expect(['high', 'critical']).toContain(r.bundles[0]?.lockSeverity)
    })

    it(`does not count attaching a table created in the same bundle (PostgreSQL ${major})`, () => {
      const up = `${parent}CREATE TABLE public.p1 (id bigint, k int);\nGRANT SELECT ON public.p1 TO app;\nALTER TABLE public.p ATTACH PARTITION public.p1 FOR VALUES IN (1);\n`
      const r = lint([bundle({ up, declared: 'potentially_breaking' })], { major })
      expect(['high', 'critical']).not.toContain(r.bundles[0]?.lockSeverity)
    })

    it(`locks parent and partition on DETACH, the parent lightly with CONCURRENTLY (PostgreSQL ${major})`, () => {
      const plain = lint(
        [
          bundle({
            up: 'ALTER TABLE public.p DETACH PARTITION public.big;\n',
            declared: 'destructive',
          }),
        ],
        { major },
      )
      expect(plain.bundles[0]?.statements[0]?.locks).toEqual([
        expect.objectContaining({ on: 'public.p', mode: 'ACCESS EXCLUSIVE' }),
        expect.objectContaining({ on: 'public.big', mode: 'ACCESS EXCLUSIVE' }),
      ])
      const concurrent = lint(
        [
          bundle({
            up: 'ALTER TABLE public.p DETACH PARTITION public.big CONCURRENTLY;\n',
            declared: 'destructive',
            transactional: false,
          }),
        ],
        { major },
      )
      expect(concurrent.bundles[0]?.statements[0]?.locks).toEqual([
        expect.objectContaining({ on: 'public.p', mode: 'SHARE UPDATE EXCLUSIVE' }),
        expect.objectContaining({ on: 'public.big', mode: 'ACCESS EXCLUSIVE', severity: 'high' }),
      ])
    })
  }
})

describe('locks known only with the catalog', () => {
  const catalog: CatalogFacts = {
    source: 'live',
    observedAt: '2026-12-23T00:00:00Z',
    relations: new Map(),
    links: {
      foreignKeys: [],
      partitions: [],
      inheritors: [],
      views: new Set(['public.there']),
      checkedDomains: new Set(),
      computedDomains: new Set(),
      derivedDomains: [],
      rowColumns: new Set<string>(),
      types: new Map(),
    },
  }
  const replace = (name: string) => `CREATE OR REPLACE VIEW public.${name} AS SELECT 1 AS a;\n`
  const severities = (ups: string[], ctx: Partial<LintContext> = { catalog }) =>
    lint(
      ups.map((up) => bundle({ up, id: ulid() })),
      ctx,
    ).bundles.map((b) => b.lockSeverity)

  it('locks a replaced view only when it can be there', () => {
    expect(severities([replace('there')])).toEqual(['high'])
    expect(severities([replace('new_one')])).toEqual(['none'])
    // Without a catalog, after a bundle that made it, and after code nobody can read.
    expect(severities([replace('new_one')], {})).toEqual(['high'])
    expect(severities([replace('new_one'), replace('new_one')])).toEqual(['none', 'high'])
    expect(severities(['DO $$ BEGIN END $$;\n', replace('new_one')])).toEqual(['none', 'high'])
    for (const maker of [
      'ALTER SCHEMA old RENAME TO public;\n',
      'CREATE EXTENSION pg_stat_statements SCHEMA public;\n',
      'CREATE SCHEMA s CREATE VIEW new_one AS SELECT 1 AS a;\n',
      'ALTER EXTENSION pg_stat_statements SET SCHEMA public;\n',
      'ALTER VIEW s.new_one SET SCHEMA public;\n',
    ]) {
      expect(severities([maker, replace('new_one')])[1], maker).toBe('high')
    }
    expect(severities(['CREATE TABLE public.a (id int);\n', replace('new_one')])[1]).toBe('none')
  })

  it('does not count what depends on a table of the same transaction', () => {
    const made = 'CREATE TABLE public.nn (id int, b int);\n'
    for (const sql of [
      'ALTER TABLE public.nn DROP COLUMN b CASCADE;',
      'DROP TABLE public.nn CASCADE;',
    ]) {
      expect(severities([`${made}${sql}\n`])).toEqual(['none'])
      expect(severities([`${sql}\n`])).toEqual(['high'])
      // An older table that references it by now loses its foreign key.
      const tied = 'ALTER TABLE public.old ADD FOREIGN KEY (x) REFERENCES public.nn NOT VALID;\n'
      expect(severities([`${made}${tied}${sql}\n`])).toEqual(['high'])
    }
    // A function or schema of that name is something else.
    expect(severities([`${made}DROP FUNCTION public.nn() CASCADE;\n`])).toEqual(['high'])
    expect(severities([`${made}DROP SCHEMA nn CASCADE;\n`])).toEqual(['high'])
  })

  it('keeps the strongest of two locks on one table', () => {
    const statements = (sql: string, links: Partial<NonNullable<CatalogFacts['links']>>) => {
      const r = lint([bundle({ up: sql })], {
        catalog: {
          ...catalog,
          links: {
            foreignKeys: [],
            partitions: [],
            inheritors: [],
            views: new Set(),
            checkedDomains: new Set(),
            computedDomains: new Set(),
            derivedDomains: [],
            rowColumns: new Set<string>(),
            types: new Map(),
            ...links,
          },
        },
      })
      return r.bundles[0]?.statements[0]?.locks.map((l) => [l.on, l.mode, l.severity])
    }
    const key = (n: number) => ({
      from: 'public.a',
      to: `public.b${n}`,
      name: `k${n}`,
      inherited: false,
      key: '',
      columns: ['b'],
      referenced: ['id'],
    })
    expect(
      statements(
        'ALTER TABLE public.a DROP CONSTRAINT k1, ADD FOREIGN KEY (c) REFERENCES public.b1 (id);\n',
        { foreignKeys: [key(1)] },
      ),
    ).toEqual([
      ['public.a', 'ACCESS EXCLUSIVE', 'high'],
      ['public.b1', 'ACCESS EXCLUSIVE', 'high'],
    ])
    const many = statements('DROP TABLE public.a;\n', {
      foreignKeys: Array.from({ length: 250 }, (_, i) => key(i)),
    })
    expect(many).toHaveLength(102)
    expect(many?.at(-1)?.[0]).toBe('150 more locks on linked tables')
  })
})
