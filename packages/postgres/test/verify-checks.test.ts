import { beforeAll, describe, expect, it } from 'vitest'
import {
  analyzeVerifyFile,
  declaredFunction,
  loadParser,
  SUPPORTED_MAJORS,
  verifyDirectives,
} from '../src/parser/index.ts'

beforeAll(async () => {
  for (const major of SUPPORTED_MAJORS) await loadParser(major)
})

describe.each(SUPPORTED_MAJORS)('verify.sql checks with the PostgreSQL %i grammar', (major) => {
  it('names checks by the line comments before them, never by text inside a statement', () => {
    const text = `-- leading file comment
-- check: index exists
SELECT pg_catalog.to_regclass('public.leads_idx') IS NOT NULL AS ok;

-- covers: 0, 2
SELECT '-- check: not a directive' <> '' AS ok;

/* -- check: inside a block comment */
SELECT $q$
-- calls: public.evil(int)
$q$ <> '' AS ok;
`
    const checks = verifyDirectives(major, text)
    expect(checks?.map((c) => [c.name, c.covers, c.calls])).toEqual([
      ['index exists', [], null],
      ['check_1', ['0', '2'], null],
      ['check_2', [], null],
    ])
    const file = analyzeVerifyFile(major, text)
    expect(file.ok).toBe(true)
    if (file.ok) {
      expect(file.checks[0]?.text.startsWith('SELECT')).toBe(true)
      expect(file.checks[2]?.text).toContain('$q$')
    }
  })

  it('allows a declared consumer function only in the check that declares it', () => {
    const declared = `-- check: tenant isolation
-- calls: app.visible_leads(uuid)
SELECT count(*) = 0 AS ok FROM app.visible_leads('00000000-0000-0000-0000-000000000000');
`
    const file = analyzeVerifyFile(major, declared)
    expect(file.ok).toBe(true)
    if (file.ok) {
      expect(file.checks[0]?.calls).toBe('app.visible_leads(uuid)')
      expect(file.checks[0]?.functions).toContain('app.visible_leads')
    }
    const leaked = `${declared}
-- check: second
SELECT count(*) = 0 AS ok FROM app.visible_leads('00000000-0000-0000-0000-000000000000');
`
    const refused = analyzeVerifyFile(major, leaked)
    expect(refused).toMatchObject({
      ok: false,
      refusal: { reason: 'function', construct: 'app.visible_leads' },
      check: { index: 1, name: 'second' },
    })
  })

  it('refuses malformed declarations, other statement classes and other output columns', () => {
    expect(declaredFunction('app.f(int, text)')).toBe('app.f')
    expect(declaredFunction('f(int)')).toBeNull()
    expect(analyzeVerifyFile(major, '-- calls: nope\nSELECT true AS ok;')).toMatchObject({
      ok: false,
      refusal: { reason: 'user_code' },
    })
    expect(analyzeVerifyFile(major, 'SELECT true AS ok, 1 AS n;')).toMatchObject({
      ok: false,
      refusal: { reason: 'output_columns' },
    })
    expect(analyzeVerifyFile(major, 'DELETE FROM public.t;')).toMatchObject({
      ok: false,
      refusal: { code: 'MIGRATION_STATEMENT_FORBIDDEN' },
    })
    expect(analyzeVerifyFile(major, 'SELECT true AS ok FROM public.t FOR UPDATE;')).toMatchObject({
      ok: false,
      refusal: { reason: 'locking_clause', code: 'MIGRATION_STATEMENT_FORBIDDEN' },
    })
    expect(analyzeVerifyFile(major, 'SELECT true AS ok, 1 AS n;')).toMatchObject({
      ok: false,
      refusal: { code: 'VERIFY_CONSTRUCT_UNSUPPORTED' },
    })
    expect(analyzeVerifyFile(major, 'SELECT (')).toMatchObject({ ok: false, check: null })
  })
})

/**
 * VC-015: `(.*?)\s*$` retried the trailing white-space match from every position of the lazy
 * group, so a directive value with a long run of white space before a last character took time
 * quadratic in the run. The directive is matched linearly and trimmed afterwards.
 */
describe('a directive value with a long run of white space (VC-015)', () => {
  const timed = (spaces: number) => {
    const text = `-- check: a${' '.repeat(spaces)}b\nSELECT true AS ok;\n`
    const started = performance.now()
    const checks = verifyDirectives(SUPPORTED_MAJORS[0] ?? 17, text)
    return { ms: performance.now() - started, name: checks?.[0]?.name }
  }

  it('is read in linear time and keeps the name', () => {
    // The parse bound is 256 KiB; 200,000 spaces is as much padding as one line can carry.
    const SMALL = 25_000
    const LARGE = 200_000
    // Eight times the input: linear is about 8 (less with the fixed cost of the parse; 8 measured
    // locally), quadratic about 64 in theory and 40 to 63 measured with the old lazy expression
    // (2026-12-07: 13.1 to 13.5 s on LARGE). The bound sits between them; a quadratic expression
    // also fails the absolute bound by a factor of 60.
    const GROWTH_BOUND = 24
    const ABSOLUTE_MS = 200
    timed(1000) // warm-up
    // The full parallel run of the workspace starves a process in bursts, so a block of large runs
    // measured after a block of small runs read a burst as growth once (8.05 against 8 on CI). The
    // sizes are measured in pairs, back to back and alternating which goes first, and the growth is
    // the lowest ratio of a pair: a burst slows both runs of a pair it covers, so only a burst that
    // hits the large run but not the small one of every pair reads as growth.
    let growth = Number.POSITIVE_INFINITY
    let large = Number.POSITIVE_INFINITY
    let slowPairs = 0
    const pairs: string[] = []
    const names = new Set<string | undefined>()
    for (let round = 0; round < 9; round++) {
      const ms: Record<number, number> = {}
      for (const spaces of round % 2 === 0 ? [SMALL, LARGE] : [LARGE, SMALL]) {
        const r = timed(spaces)
        names.add(r.name?.slice(0, 1))
        ms[spaces] = r.ms
      }
      const [s, l] = [ms[SMALL] ?? 0, ms[LARGE] ?? 0]
      // A floor of 1 ms keeps timer noise out of the ratio when the small run is very fast.
      growth = Math.min(growth, l / Math.max(s, 1))
      large = Math.min(large, l)
      pairs.push(`${s.toFixed(2)}/${l.toFixed(2)}`)
      // A quadratic reading takes seconds per run, so the loop ends early: at once when a large
      // run takes ten times the absolute bound (13 s quadratic; the unit timeout is 30 s, REV-CIR
      // R2-P3-1), otherwise only after two slow pairs, so one stalled run (a burst on the large
      // run alone) does not end it and the later pairs judge (REV-CIR P2-1).
      if (l > 10 * ABSOLUTE_MS) break
      if (l > ABSOLUTE_MS && ++slowPairs >= 2) break
    }
    expect([...names]).toEqual(['a'])
    expect(growth, `pairs (ms, small/large): ${pairs.join(' ')}`).toBeLessThan(GROWTH_BOUND)
    expect(large).toBeLessThan(ABSOLUTE_MS)
  })
})
