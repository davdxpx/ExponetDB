import { describe, expect, it } from 'vitest'
import { withVerificationResults } from '../src/interfaces/mcp/registry.ts'

/**
 * The bounded verification summary of `operation_get` (maturation AGT;
 * REV-AGT P2-2): the newest 5 runs, at most 10 failures each, `truncated`
 * whenever anything was cut, never a value.
 */
function run(i: number, failures: number, total = failures) {
  const failure = (j: number) => ({
    file: null,
    statement: null,
    kind: 'column',
    object: `public.t${j}`,
    failed: ['missing'],
    excused: j === 0,
  })
  return {
    verificationId: `vfy_${i}`,
    migrationId: `m${i}`,
    status: failures === 0 ? 'passed' : 'failed',
    finishedAt: `2026-12-05T10:00:0${i}.000Z`,
    structural: {
      status: failures === 0 ? 'passed' : 'failed',
      checks: 20,
      failed: total,
      firstFailure: null,
      failures: Array.from({ length: failures }, (_, j) => failure(j)),
      failuresTotal: total,
    },
    runtime: { status: 'passed', checks: 1, failed: 0, firstFailure: null },
    engine: { status: 'skipped', checks: 0, failed: 0, firstFailure: null },
  }
}

describe('withVerificationResults', () => {
  it('leaves an answer without runs as it is', () => {
    const op = { id: 'op_1', verifications: [] }
    expect(withVerificationResults(op)).toBe(op)
    expect(withVerificationResults(null)).toBeNull()
  })

  it('keeps the newest five runs, newest first, untruncated when everything fits', () => {
    const out = withVerificationResults({ verifications: [run(1, 0), run(2, 2)] }) as {
      verificationResults: {
        runs: { verificationId: string; failures: unknown[] }[]
        truncated: boolean
      }
    }
    expect(out.verificationResults.truncated).toBe(false)
    expect(out.verificationResults.runs.map((r) => r.verificationId)).toEqual(['vfy_2', 'vfy_1'])
    expect(out.verificationResults.runs[0]?.failures).toEqual([
      {
        layer: 'structural',
        kind: 'column',
        object: 'public.t0',
        failed: ['missing'],
        excused: true,
      },
      {
        layer: 'structural',
        kind: 'column',
        object: 'public.t1',
        failed: ['missing'],
        excused: false,
      },
    ])
  })

  it('cuts at 5 runs and 10 failures and says so', () => {
    const many = withVerificationResults({
      verifications: [1, 2, 3, 4, 5, 6, 7].map((i) => run(i, 0)),
    }) as { verificationResults: { runs: { verificationId: string }[]; truncated: boolean } }
    expect(many.verificationResults.runs).toHaveLength(5)
    expect(many.verificationResults.runs[0]?.verificationId).toBe('vfy_7')
    expect(many.verificationResults.truncated).toBe(true)

    const wide = withVerificationResults({ verifications: [run(1, 15)] }) as {
      verificationResults: {
        runs: { failures: unknown[]; failedChecks: number }[]
        truncated: boolean
      }
    }
    expect(wide.verificationResults.runs[0]?.failures).toHaveLength(10)
    expect(wide.verificationResults.runs[0]?.failedChecks).toBe(15)
    expect(wide.verificationResults.truncated).toBe(true)

    // The REST read already held fewer failures than exist: also cut.
    const partial = withVerificationResults({ verifications: [run(1, 3, 250)] }) as {
      verificationResults: { truncated: boolean }
    }
    expect(partial.verificationResults.truncated).toBe(true)
  })
})
