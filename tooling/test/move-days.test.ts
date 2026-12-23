import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SCRIPT = fileURLToPath(new URL('../smoke/move-days.sh', import.meta.url))
const move = (days: string, dump: string) =>
  spawnSync('bash', [SCRIPT, days], { input: dump, encoding: 'utf8' })

describe('the older export of the restore rehearsal', () => {
  it('keeps every distance: across midnight, a month, a leap day and a year', () => {
    const rows = [
      // A link made before midnight that ends after it (the row a rehearsal at 23:32 UTC failed on).
      ['2026-12-22 23:32:00.5+00', '2026-12-23 00:32:00.5+00'],
      ['2026-12-31 23:59:59.999999+00', '2027-01-01 00:00:00+00'],
      ['2028-02-29 12:00:00+00', '2028-03-01 12:00:00+00'],
      ['2026-12-22 23:30:00-03:30', '2026-12-23 04:30:00+01'],
      // Three days apart: a date that was moved must not be moved again.
      ['2026-12-19 08:00:00+00', '2026-12-22 08:00:00+00'],
    ] as const
    const moved = move('3', `${rows.map((r) => r.join('\t')).join('\n')}\n`)
    expect([moved.status, moved.stderr]).toEqual([0, ''])
    const at = (text: string) => Date.parse(text.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'))
    const lines = moved.stdout.trimEnd().split('\n')
    expect(lines).toHaveLength(rows.length)
    for (const [i, row] of rows.entries()) {
      const after = (lines[i] ?? '').split('\t')
      expect(after.map(at)).toEqual(row.map((t) => at(t) - 3 * 86_400_000))
    }
    expect(lines[0]).toBe('2026-12-19 23:32:00.5+00\t2026-12-20 00:32:00.5+00')
  })

  it('moves the bounds of partitions with their rows and leaves everything else as it is', () => {
    const dump = [
      "ALTER TABLE ONLY audit.e ATTACH PARTITION audit.e_y2027m01 FOR VALUES FROM ('2027-01-01 00:00:00+00') TO ('2027-02-01 00:00:00+00');",
      'a\tinfinity\t-infinity\t\\N\t2027-01-01\t{"at":"2027-01-01T00:30:00.000Z"}\t12027-01-01 00:00:00+00',
      '',
    ].join('\n')
    expect(move('3', dump).stdout).toBe(
      dump
        .replace("FROM ('2027-01-01", "FROM ('2026-12-29")
        .replace("TO ('2027-02-01", "TO ('2027-01-29"),
    )
  })

  it('refuses an export without a point in time and a number of days that is none', () => {
    expect(move('3', 'SELECT 1;\n').status).toBe(1)
    for (const days of ['0', '-3', '1.5', '3 weeks']) expect(move(days, '').status).toBe(2)
  })
})
