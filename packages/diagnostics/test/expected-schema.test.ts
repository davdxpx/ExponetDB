import {
  type CanonicalDocument,
  type CanonicalEntry,
  entryId,
  makeEntry,
} from '@exponetdb/postgres'
import { describe, expect, it } from 'vitest'
import {
  type AppliedMigration,
  carryForward,
  chainSeen,
  type ExpectedChain,
  followMigrations,
  hasUnproven,
  runsBehindGaps,
} from '../src/index.ts'

const BASE = { fingerprint: 'S0', operationId: 'op_base' }

function migration(
  before: string | null,
  after: string | null,
  over: Partial<AppliedMigration> = {},
): AppliedMigration {
  return {
    origin: 'exponetdb',
    operationId: `op_${after}`,
    fingerprintBefore: before,
    fingerprintAfter: after,
    reverted: false,
    unproven: false,
    verification: 'passed',
    startedAfterBaseline: true,
    ...over,
  }
}
const path = (baseline: typeof BASE, applied: readonly AppliedMigration[]) =>
  followMigrations(baseline, applied).map((s) => s.fingerprint)

describe('the expected schema follows verified migrations', () => {
  it('stays at the baseline when nothing was applied after it', () => {
    expect(followMigrations(BASE, [])).toEqual([BASE])
    expect(path(BASE, [migration('S0', 'S1', { startedAfterBaseline: false })])).toEqual(['S0'])
  })

  it('goes through every verified migration that starts where the one before ended', () => {
    expect(followMigrations(BASE, [migration('S0', 'S1'), migration('S1', 'S2')])).toEqual([
      BASE,
      { fingerprint: 'S1', operationId: 'op_S1' },
      { fingerprint: 'S2', operationId: 'op_S2' },
    ])
  })

  it.each(['failed', 'partial', 'error', null])(
    'stops before a migration whose latest verification is %s',
    (verification) => {
      expect(
        path(BASE, [
          migration('S0', 'S1'),
          migration('S1', 'S2', { verification }),
          migration('S2', 'S3'),
        ]),
      ).toEqual(['S0', 'S1'])
    },
  )

  it('stops where a change made outside lies between two migrations', () => {
    expect(
      path(BASE, [migration('S0', 'S1'), migration('S1x', 'S2'), migration('S2', 'S3')]),
    ).toEqual(['S0', 'S1'])
    // Also when a later migration starts from the baseline again.
    expect(path(BASE, [migration('S0x', 'S1'), migration('S0', 'S2')])).toEqual(['S0'])
  })

  it('stops at a row without a schema, and at one ExponetDB did not apply', () => {
    expect(path(BASE, [migration('S0', null), migration('S0', 'S2')])).toEqual(['S0'])
    expect(path(BASE, [migration('S0', 'S1', { origin: 'legacy_import' })])).toEqual(['S0'])
  })

  it('stops at an interrupted migration nobody can vouch for', () => {
    expect(path(BASE, [migration('S0', 'S1', { unproven: true }), migration('S1', 'S2')])).toEqual([
      'S0',
    ])
  })

  it('knows an unproven migration after the baseline until an import reviewed the schema', () => {
    const resumed = migration('S0', 'S1', { unproven: true })
    const reviewed = migration('S1', 'S1', { origin: 'baseline' })
    expect(hasUnproven(BASE, [resumed])).toBe(true)
    expect(hasUnproven(BASE, [resumed, reviewed])).toBe(false)
    expect(hasUnproven(BASE, [reviewed, resumed])).toBe(true)
    expect(hasUnproven(BASE, [{ ...resumed, reverted: true }])).toBe(false)
    expect(hasUnproven(BASE, [{ ...resumed, startedAfterBaseline: false }])).toBe(false)
  })

  it('passes over a rolled back migration only when the schema came back', () => {
    const undone = migration('S0', 'S1', { reverted: true })
    expect(path(BASE, [undone, migration('S0', 'S2')])).toEqual(['S0', 'S2'])
    expect(path(BASE, [undone, migration('S1', 'S2')])).toEqual(['S0'])
  })

  it('follows the later migrations of the operation that recorded the baseline', () => {
    const early = { startedAfterBaseline: false }
    const op = { operationId: 'op_base', ...early }
    expect(
      path(BASE, [migration('S9', 'S0', op), migration('S0', 'S1', op), migration('S1', 'S2')]),
    ).toEqual(['S0', 'S1', 'S2'])
  })

  it('does not replay a migration older than an accepted baseline with the same schema', () => {
    // S0 -> S1 was undone by hand and S0 accepted: S1 is not expected again.
    expect(path(BASE, [migration('S0', 'S1', { startedAfterBaseline: false })])).toEqual(['S0'])
  })
})

describe('runs behind a gap', () => {
  const runs = (applied: readonly AppliedMigration[]) =>
    runsBehindGaps(BASE, applied).map((run) => run.map((s) => s.fingerprint))

  it('start anew after a gap and after a migration nobody can vouch for', () => {
    expect(
      runs([
        migration('S0', 'S1'),
        migration('S1x', 'S2'),
        migration('S2', 'S3'),
        migration('S3', 'S4', { verification: 'failed' }),
        migration('S4', 'S5'),
      ]),
    ).toEqual([
      ['S1x', 'S2', 'S3'],
      ['S4', 'S5'],
    ])
    expect(runs([migration('S0', 'S1')])).toEqual([])
  })
})

describe('the chain a snapshot saw while a migration finished', () => {
  const chain = (applied: readonly AppliedMigration[]): ExpectedChain => ({
    baseline: {} as ExpectedChain['baseline'],
    states: followMigrations(BASE, applied),
    behind: runsBehindGaps(BASE, applied),
    applied: applied.map((m) => m.operationId),
    unproven: false,
    unknown: false,
  })
  const one = migration('S0', 'S1')
  const seen = (before: AppliedMigration[], after: AppliedMigration[], fingerprint: string) => {
    const c = chainSeen(chain(before), chain(after), fingerprint)
    return c && [c.states, ...c.behind].map((run) => run.map((s) => s.fingerprint))
  }

  it('is the whole chain when it did not move, wherever the schema is', () => {
    // Back at an earlier state by hand: the later states stay expected.
    expect(seen([one], [one], 'S0')).toEqual([['S0', 'S1']])
    const gap = [one, migration('S1x', 'S2')]
    expect(seen(gap, gap, 'S1')).toEqual([
      ['S0', 'S1'],
      ['S1x', 'S2'],
    ])
  })

  it('is the corrected chain when only a verification changed meanwhile', () => {
    const failed = { ...migration('S0', 'S1'), verification: 'failed' as const }
    const [one, two] = [migration('S0', 'S1'), migration('S1', 'S2')]
    // The second one was undone by hand: the snapshot shows S1, and S2 stays expected.
    const seen = chainSeen(chain([failed, two]), chain([one, two]), 'S1')
    expect(seen?.states.map((s) => s.fingerprint)).toEqual(['S0', 'S1', 'S2'])
  })

  it('ends at the new state the snapshot shows', () => {
    const more = [one, migration('S1', 'S2'), migration('S2', 'S3')]
    expect(seen([one], more, 'S2')).toEqual([['S0', 'S1', 'S2']])
    expect(seen([one], more, 'S1')).toEqual([['S0', 'S1']])
    const behind = [one, migration('S1x', 'S2'), migration('S2', 'S3')]
    expect(seen([one, migration('S1x', 'S2')], behind, 'S3')).toEqual([
      ['S0', 'S1'],
      ['S1x', 'S2', 'S3'],
    ])
  })

  it('leaves out a migration whose start the snapshot shows', () => {
    expect(seen([one], [one, migration('S1x', 'S2')], 'S1x')).toEqual([['S0', 'S1'], ['S1x']])
  })

  it('is unknown when the snapshot shows none of them', () => {
    expect(seen([one], [one, migration('S1x', 'S2')], 'S1y')).toBeUndefined()
  })
})

describe('an expected schema carried past a gap', () => {
  const entry = (name: string, v: number) => makeEntry('table', ['public', name], { v })
  const doc = (tables: Record<string, number>): CanonicalDocument => ({
    header: {} as CanonicalDocument['header'],
    entries: Object.entries(tables).map(([n, v]) => entry(n, v)),
  })
  const carry = (e: Record<string, number>, b: Record<string, number>, a: Record<string, number>) =>
    carryForward(doc(e), doc(b), doc(a)).document.entries.map(
      (x) => `${x.key[1]}:${x.attributes['v']}`,
    )

  it('takes over what the run added, changed and removed', () => {
    expect(carry({ a: 1, b: 1 }, { a: 1, b: 1 }, { a: 2, c: 1 })).toEqual(['a:2', 'c:1'])
  })

  it('names what the run changed without finding it as expected', () => {
    type Tables = Record<string, number>
    const conflicts = (e: Tables, b: Tables, a: Tables) =>
      carryForward(doc(e), doc(b), doc(a)).conflicts.map((c) => c.key[1])
    expect(conflicts({ a: 1 }, { a: 9 }, { a: 2 })).toEqual(['a'])
    expect(conflicts({}, { a: 9 }, { a: 2 })).toEqual(['a'])
    expect(conflicts({ a: 1 }, {}, { a: 2 })).toEqual(['a'])
    // Removed by the run, untouched by it, or brought back to what is expected.
    expect(conflicts({ a: 1 }, { a: 9 }, {})).toEqual([])
    expect(conflicts({ a: 1 }, { a: 9 }, { a: 9, b: 1 })).toEqual([])
    expect(conflicts({ a: 1 }, { a: 9 }, { a: 1 })).toEqual([])
    expect(conflicts({}, { a: 9 }, {})).toEqual([])
  })

  it('names what the run may have renamed after it was changed by hand', () => {
    type Entries = readonly CanonicalEntry[]
    const moved = (e: Entries, b: Entries, a: Entries) =>
      carryForward(
        { ...doc({}), entries: e },
        { ...doc({}), entries: b },
        { ...doc({}), entries: a },
      ).moved.map((c) => c.key.slice(1).join('.'))
    const [a1, a9, b1, b9, c1] = [
      entry('a', 1),
      entry('a', 9),
      entry('b', 1),
      entry('b', 9),
      entry('c', 1),
    ]
    expect(moved([a1], [a9], [b9])).toEqual(['a'])
    expect(moved([], [a9], [b9])).toEqual(['a'])
    // Onto a name that was there before, and two exchanged names.
    expect(moved([a1, b1], [a9, b1], [b9])).toEqual(['a'])
    expect(moved([a1, b1], [a9, b1], [a1, b9])).toEqual(['a'])
    expect(moved([a1, b1], [a9, b1], [entry('a', 2), entry('b', 2)])).toEqual(['a'])
    // Onto the name of one that looks just the same: what was expected of it is lost.
    expect(moved([a1, b9], [a9, b9], [b9])).toEqual(['a'])
    // Made by hand altogether: nothing was expected of it.
    expect(moved([b9], [a9, b9], [b9])).toEqual([])
    // As expected before, or nothing it could be now.
    expect(moved([a1], [a1], [b1])).toEqual([])
    expect(moved([a1, c1], [a9, c1], [c1])).toEqual([])
    // A part of a table can get a new name together with its table.
    const column = (table: string, name: string) => makeEntry('column', ['public', table, name], {})
    const [t, u] = [entry('t', 1), entry('u', 1)]
    expect(moved([t], [t, column('t', 'hand')], [u, column('u', 'other')])).toEqual(['t.hand'])
    expect(moved([t], [t, column('t', 'hand')], [t, u, column('u', 'other')])).toEqual(['t.hand'])
    expect(moved([t], [t, column('t', 'hand')], [t, u])).toEqual([])
    // The run brought back what was expected.
    expect(moved([a1], [b1], [a1])).toEqual([])
    // Archived and made anew, also when the part got a new name with its table.
    const fk = (table: string, name: string, definition: string) =>
      makeEntry('constraint', ['public', table, name], { definition })
    expect(
      moved(
        [t, fk('t', 'fk', 'x')],
        [t, fk('t', 'fk', 'by hand')],
        [t, u, fk('t', 'fk', 'x'), fk('u', 'u_fk', 'by hand')],
      ),
    ).toEqual(['t.fk'])
    // A conflict that looks as expected again is still one when the object is renamed.
    const open = carryForward(
      { ...doc({}), entries: [a1] },
      { ...doc({}), entries: [a1] },
      { ...doc({}), entries: [b1] },
      new Set([entryId(a1)]),
    )
    expect([open.moved.length, open.gone.size]).toEqual([1, 0])
    // Created while the default privileges were changed by hand.
    const granted = makeEntry('table', ['public', 'n'], { acl: ['x'] })
    const defaults = makeEntry('default_privileges', ['o', '', 'r'], { acl: ['x'] })
    expect(moved([], [defaults], [defaults, granted])).toEqual(['n'])
    expect(moved([defaults], [defaults], [defaults, granted])).toEqual([])
    // Made anew under its name.
    const plain = makeEntry('table', ['public', 'n'], {})
    expect(moved([plain], [plain, defaults], [granted, defaults])).toEqual(['n'])
    const view = (sql: string, acl: string) =>
      makeEntry('view', ['public', 'v'], { sql, acl: [acl] })
    expect(
      moved([view('1', 'a')], [view('by hand', 'a'), defaults], [view('1', 'x'), defaults]),
    ).toEqual(['v'])
    const elsewhere = makeEntry('default_privileges', ['o', 'other', 'r'], { acl: ['x'] })
    expect(moved([], [elsewhere], [elsewhere, granted])).toEqual([])
  })

  it('keeps the expected entry of an object the run did not find as expected', () => {
    // Changed, removed and added by hand before the run, which then changed it.
    expect(carry({ a: 1 }, { a: 9 }, { a: 2 })).toEqual(['a:1'])
    // Removed by the run: nothing of the change by hand is left.
    expect(carry({ a: 1 }, { a: 9 }, {})).toEqual([])
    expect(carry({ a: 1 }, {}, { a: 2 })).toEqual(['a:1'])
    expect(carry({}, { a: 9 }, { a: 2 })).toEqual([])
    // Only what was still as expected moves on.
    const e = makeEntry('table', ['public', 't'], { acl: 'x', size: 1 })
    const b = makeEntry('table', ['public', 't'], { acl: 'by hand', size: 1 })
    const a = makeEntry('table', ['public', 't'], { acl: 'run', size: 2 })
    const of = (x: CanonicalEntry): CanonicalDocument => ({ ...doc({}), entries: [x] })
    expect(carryForward(of(e), of(b), of(a)).document.entries).toEqual([
      makeEntry('table', ['public', 't'], { acl: 'x', size: 2 }),
    ])
    // Left alone by the run: not its change.
    expect(carry({ a: 1 }, { a: 9, b: 9 }, { a: 9, b: 9 })).toEqual(['a:1'])
  })
})
