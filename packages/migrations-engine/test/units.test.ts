import { analyzeMigrationSql, loadParser } from '@exponetdb/postgres/parser'
import { describe, expect, it } from 'vitest'
import { droppedObjects, statementKind } from '../src/analysis.ts'
import { compareLedger, recordKey } from '../src/divergence.ts'
import {
  aggregate,
  namesNoStatement,
  type PlanContent,
  type Progress,
  resumeLog,
  resumeStart,
  satisfies,
  serverVersion,
  stateChanges,
} from '../src/index.ts'
import { type LastAttempt, madeByStatement, type ResumeLog, readBack } from '../src/resume.ts'
import { assertWritable } from '../src/target.ts'

describe('version ranges of requires', () => {
  it('compares dotted numeric versions and fails closed on anything else', () => {
    expect(satisfies('>=16 <19', '17.2')).toBe(true)
    expect(satisfies('>=16 <19', '19.0')).toBe(false)
    expect(satisfies('=16', '16.4')).toBe(true)
    expect(satisfies('16', '17.0')).toBe(false)
    expect(satisfies('>=0.7.0', '0.8.1')).toBe(true)
    expect(satisfies('>=0.7.0', '0.6.9')).toBe(false)
    expect(satisfies('>=1.5', '1.5.1-beta')).toBe(false)
    expect(satisfies('nonsense', '1.0')).toBe(false)
    expect(serverVersion(170002)).toBe('17.2')
    expect(serverVersion(160014)).toBe('16.14')
  })
})

describe('what a plan says it drops', () => {
  it('names a part of a table with its table', async () => {
    await loadParser(17)
    const analysis = analyzeMigrationSql(
      17,
      [
        'ALTER TABLE public.accounts DROP COLUMN email;',
        'ALTER TABLE public.accounts DROP CONSTRAINT accounts_owner_fk;',
        'DROP TABLE public.old_accounts;',
        'DROP INDEX accounts_idx;',
      ].join('\n'),
    )
    if (!analysis.ok) throw new Error('does not parse')
    expect(droppedObjects(analysis.statements)).toEqual([
      'column public.accounts.email',
      'constraint public.accounts.accounts_owner_fk',
      'table public.old_accounts',
      'index accounts_idx',
    ])
  })
})

describe('the kind of a statement in a plan', () => {
  it.each([
    ['WITH x AS (DELETE FROM a RETURNING id) INSERT INTO b SELECT id FROM x', 'INSERT WITH DELETE'],
    ['INSERT INTO b VALUES (1) ON CONFLICT (id) DO UPDATE SET id = 2', 'INSERT WITH UPDATE'],
    ['INSERT INTO b SELECT public.f()', 'INSERT WITH FUNCTION CALL'],
    ['EXPLAIN ANALYZE DELETE FROM a', 'EXPLAIN ANALYZE WITH DELETE'],
    ['TRUNCATE a CASCADE', 'TRUNCATE CASCADE'],
    [
      'ALTER TABLE a DROP COLUMN b CASCADE, ADD c int DEFAULT public.f(), OWNER TO x, DISABLE ROW LEVEL SECURITY, NO FORCE ROW LEVEL SECURITY',
      'ALTER TABLE CASCADE ROW SECURITY OFF OWNER AND MORE',
    ],
    [
      'ALTER TABLE a ALTER b TYPE int USING public.f(b), OWNER TO x, ENABLE ROW LEVEL SECURITY, DISABLE TRIGGER t',
      'ALTER TABLE TRIGGER OFF OWNER WITH FUNCTION CALL ROW SECURITY ON',
    ],
    ['ALTER TABLE a DISABLE TRIGGER t', 'ALTER TABLE TRIGGER OFF'],
    ['ALTER TABLE a DISABLE TRIGGER USER', 'ALTER TABLE TRIGGER OFF'],
    ['ALTER TABLE a DISABLE TRIGGER ALL', 'ALTER TABLE TRIGGER OFF'],
    ['ALTER TABLE a ENABLE REPLICA TRIGGER t', 'ALTER TABLE TRIGGER OFF'],
    ['ALTER TABLE a ENABLE TRIGGER t', 'ALTER TABLE TRIGGER ON'],
    ['ALTER TABLE a ENABLE ALWAYS TRIGGER t', 'ALTER TABLE TRIGGER ON'],
    ['ALTER TABLE a DISABLE TRIGGER t, ENABLE TRIGGER u', 'ALTER TABLE TRIGGER OFF TRIGGER ON'],
    ['ALTER TABLE a DISABLE RULE r', 'ALTER TABLE RULE OFF'],
    ['ALTER TABLE a ENABLE REPLICA RULE r', 'ALTER TABLE RULE OFF'],
    ['ALTER TABLE a ENABLE RULE r', 'ALTER TABLE RULE ON'],
    ['ALTER TABLE a DETACH PARTITION b', 'ALTER TABLE DETACH PARTITION'],
    ['ALTER VIEW a SET (security_invoker = false)', 'ALTER TABLE VIEW SECURITY'],
    ['ALTER TABLE a DISABLE ROW LEVEL SECURITY', 'ALTER TABLE ROW SECURITY OFF'],
    [
      'ALTER TABLE a ENABLE ROW LEVEL SECURITY, NO FORCE ROW LEVEL SECURITY',
      'ALTER TABLE NO FORCE ROW SECURITY ROW SECURITY ON',
    ],
    [
      'ALTER TABLE a DROP COLUMN b CASCADE, ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY, DISABLE TRIGGER ALL',
      'ALTER TABLE CASCADE TRIGGER OFF ROW SECURITY ON AND MORE',
    ],
    [
      'ALTER TABLE a ENABLE ROW LEVEL SECURITY, NO FORCE ROW LEVEL SECURITY, DISABLE TRIGGER ALL, OWNER TO x',
      'ALTER TABLE TRIGGER OFF NO FORCE ROW SECURITY OWNER AND MORE',
    ],
    [
      'ALTER TABLE a ENABLE ROW LEVEL SECURITY, ENABLE ROW LEVEL SECURITY, ENABLE ROW LEVEL SECURITY, DISABLE TRIGGER t',
      'ALTER TABLE TRIGGER OFF ROW SECURITY ON',
    ],
    ['ALTER VIEW a RESET (check_option)', 'ALTER TABLE VIEW SECURITY'],
  ])('%s', async (sql, kind) => {
    await loadParser(17)
    const analysis = analyzeMigrationSql(17, sql)
    if (!analysis.ok) throw new Error('does not parse')
    expect(analysis.statements.map(statementKind)).toEqual([kind])
  })
})

const row = (position: number, over: Partial<Progress>): Progress => ({
  position,
  migrationId: `01M4A0000000000000000000${position}0`,
  name: 'm',
  applyOutcome: 'applied',
  verificationOutcome: 'passed',
  statementIndex: null,
  sqlstate: null,
  errorCode: null,
  gate: null,
  ...over,
})

describe('the operation verification outcome', () => {
  it('is passed only when every planned migration was applied and passed', () => {
    expect(aggregate([row(0, {}), row(1, {})], 2)).toBe('passed')
    expect(
      aggregate(
        [
          row(0, {}),
          row(1, { applyOutcome: 'not_applied', verificationOutcome: 'not_applicable' }),
        ],
        2,
      ),
    ).toBe('partial')
    expect(aggregate([row(0, { verificationOutcome: 'failed' })], 2)).toBe('failed')
    expect(aggregate([row(0, { verificationOutcome: 'error' })], 1)).toBe('error')
    // An applied migration whose verification never ran is not passed.
    expect(aggregate([row(0, { verificationOutcome: 'pending' })], 1)).toBe('error')
  })
})

describe('bindings against the target now', () => {
  const content = {
    target: { serverVersionNum: 170002, databaseOid: '16384' },
    expectedState: {
      schemaFingerprint: `fp1:17:${'a'.repeat(64)}`,
      ledgerStateHash: `sha256:ls1:${'b'.repeat(64)}`,
      extensions: { vector: '0.8.0' },
      executionRoles: {},
    },
  } as unknown as PlanContent
  const same = {
    ledgerStateHash: `sha256:ls1:${'b'.repeat(64)}`,
    givenUpSeq: null,
    fingerprint: `fp1:17:${'a'.repeat(64)}`,
    serverVersionNum: 170002,
    extensions: { vector: '0.8.0' },
    databaseOid: '16384',
  }
  it('names every binding that changed', () => {
    expect(stateChanges(content, same)).toEqual([])
    expect(
      stateChanges(content, {
        ...same,
        ledgerStateHash: `sha256:ls1:${'c'.repeat(64)}`,
        fingerprint: `fp1:17:${'d'.repeat(64)}`,
        serverVersionNum: 170003,
        extensions: { vector: '0.8.1' },
        databaseOid: '99999',
      }).map((b) => b.binding),
    ).toEqual(['ledger', 'fingerprint', 'server_version', 'database', 'extensions'])
    expect(
      stateChanges(content, { ...same, extensions: { vector: '0.8.0', pg_trgm: '1.6' } }).map(
        (b) => b.binding,
      ),
    ).toEqual(['extensions'])
  })
})

describe('the event log of an incomplete non-transactional start', () => {
  const OP1 = 'op_01M4A000000000000000000001'
  const OP2 = 'op_01M4A000000000000000000002'
  let seq = 0
  const ev = (event: string, operationId: string, detail: Record<string, unknown> = {}) => ({
    seq: String(++seq),
    at: '2026-10-12T00:00:00Z',
    migrationId: '01M4A000000000000000000000',
    operationId,
    event,
    detail: detail as never,
  })

  it('finds the first statement without a done event and the failure recorded for it', () => {
    seq = 0
    const log = resumeLog([
      ev('nontx_started', OP1, { statements: 3 }),
      ev('nontx_statement_done', OP1, { statementIndex: 0 }),
      ev('nontx_failed', OP1, { statementIndex: 1, sqlstate: '55P03' }),
    ])
    expect(log).toMatchObject({ originalOperationId: OP1, next: 1, failed: { sqlstate: '55P03' } })
    expect(log?.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    if (log === null) throw new Error('log')
    expect(resumeStart(log, 'failed_without_effect', 3, false)).toBe(1)
    expect(resumeStart(log, 'present', 3, false)).toBe(2)
    expect(resumeStart(log, 'invalid_index', 3, false)).toBeNull()
    expect(resumeStart(log, 'invalid_index', 3, true)).toBe(1)
    expect(resumeStart(log, 'ambiguous', 3, true)).toBeNull()
    expect(resumeStart(log, 'unreadable', 3, true)).toBeNull()
  })

  it('treats a crash gap as no recorded failure: the readback decides, never a blind re-run', () => {
    seq = 0
    const log = resumeLog([
      ev('nontx_started', OP1),
      ev('nontx_statement_done', OP1, { statementIndex: 0 }),
    ])
    expect(log).toMatchObject({ next: 1, failed: null })
  })

  it('follows a resume that failed again, and an L0 failure after the last statement', () => {
    seq = 0
    const events = [
      ev('nontx_started', OP1),
      ev('nontx_statement_done', OP1, { statementIndex: 0 }),
      ev('nontx_failed', OP1, { statementIndex: 1, sqlstate: '55P03' }),
      ev('nontx_statement_done', OP2, { statementIndex: 1, resume: { of: OP1 } }),
      ev('nontx_failed', OP2, { statementIndex: 2, gate: { layer: 'L0' } }),
    ]
    const log = resumeLog(events)
    expect(log).toMatchObject({
      originalOperationId: OP1,
      next: 2,
      failed: { gate: { layer: 'L0' } },
    })
    if (log === null) throw new Error('log')
    expect(resumeStart(log, 'all_done', 2, false)).toBe(2)
    // Any new event changes the digest the plan bound.
    const later = resumeLog([...events, ev('nontx_failed', OP2, { statementIndex: 2 })])
    expect(later?.digest).not.toBe(log.digest)
  })

  it('has nothing to resume once closed, recorded or never started', () => {
    seq = 0
    expect(resumeLog([])).toBeNull()
    expect(
      resumeLog([
        ev('nontx_started', OP1),
        ev('nontx_failed', OP1, { statementIndex: 0, sqlstate: '22012' }),
        ev('ledger_reconciled', OP1, { resolution: 'not_applied' }),
      ]),
    ).toBeNull()
    expect(
      resumeLog([
        ev('nontx_started', OP1),
        ev('nontx_statement_done', OP1, { statementIndex: 0 }),
        ev('applied', OP1),
      ]),
    ).toBeNull()
    // A later start after a closed one is incomplete again.
    expect(
      resumeLog([ev('nontx_started', OP1), ev('ledger_reconciled', OP1), ev('nontx_started', OP2)]),
    ).toMatchObject({ originalOperationId: OP2, next: 0 })
  })
})

describe('namesNoStatement', () => {
  it('holds for the check after the last statement and for a cleanup, not for a guard', () => {
    expect(namesNoStatement({ layer: 'L0', checks: 1, failed: 1, first: 'x' })).toBe(true)
    expect(namesNoStatement({ cleanup: 'drop_invalid_index' })).toBe(true)
    expect(namesNoStatement({ guard: 'current_user' })).toBe(false)
    expect(namesNoStatement(null)).toBe(false)
  })
})

describe('the ledger against its mirror (ledger.md §5)', () => {
  const row = (migrationId: string, checksum = 'c', operationId = 'op_a') => ({
    migrationId,
    checksum,
    operationId,
  })

  it('agrees when every mirrored row is live unchanged, and heals rows a known operation wrote', () => {
    expect(compareLedger([row('A')], [row('A')], new Set())).toBeNull()
    // Committed on the target, crashed before the mirror: the operation is known.
    expect(
      compareLedger(
        [row('A')],
        [row('A'), row('B', 'c', 'op_b')],
        new Set([recordKey('op_b', 'B')]),
      ),
    ).toBeNull()
    // VC-063: the same operation id on a migration it never listed is no proof.
    expect(
      compareLedger(
        [row('A')],
        [row('A'), row('B', 'c', 'op_b')],
        new Set([recordKey('op_b', 'A')]),
      ),
    ).toEqual({ missing: [], checksumDiffers: [], unrecorded: ['B'] })
  })

  it('names missing, changed and unrecorded rows', () => {
    expect(
      compareLedger(
        [row('A'), row('B'), row('C')],
        [row('A', 'other'), row('C', 'c', 'op_x'), row('D', 'c', 'op_unknown')],
        new Set([recordKey('op_a', 'A')]),
      ),
    ).toEqual({ missing: ['B'], checksumDiffers: ['A', 'C'], unrecorded: ['D'] })
  })

  it('names at most 16 rows per class', () => {
    const live = Array.from({ length: 40 }, (_, i) => row(`X${i}`, 'c', 'op_unknown'))
    expect(compareLedger([], live, new Set())?.unrecorded).toHaveLength(16)
  })
})

describe('the procedural classification on the wire (OD-55 (c))', () => {
  it('names exactly the reasons the analyzer produces', async () => {
    const { MigrationPlanContentSchema } = await import('@exponetdb/contracts')
    const { PROCEDURAL_REASONS } = await import('@exponetdb/postgres/parser')
    const facts = MigrationPlanContentSchema.shape.facts
    const reasons = facts.shape.proceduralReasons.unwrap().element.options
    expect([...reasons]).toEqual([...PROCEDURAL_REASONS])
  })
})

// VC-073 and VC-071: a change is refused before any statement on a standby and on a copy of the database.
describe('a target that takes no writes', () => {
  const state = (inRecovery: boolean, databaseOid: string) => ({ inRecovery, databaseOid })

  it('is refused as TARGET_READ_ONLY while the PostgreSQL behind it is in recovery', () => {
    expect(() => assertWritable(state(true, '16517'), '16517')).toThrowError(
      expect.objectContaining({ code: 'TARGET_READ_ONLY' }),
    )
  })

  it('is refused as TARGET_IDENTITY_MISMATCH naming both oids when a copy took the name', () => {
    expect(() => assertWritable(state(false, '32766'), '16517')).toThrowError(
      expect.objectContaining({
        code: 'TARGET_IDENTITY_MISMATCH',
        details: { reason: 'database_oid', recordedOid: '16517', observedOid: '32766' },
      }),
    )
  })

  it('takes a primary with the recorded oid, and a target whose oid was never recorded', () => {
    expect(() => assertWritable(state(false, '16517'), '16517')).not.toThrow()
    expect(() => assertWritable(state(false, '16517'), null)).not.toThrow()
  })
})

describe('the readback of a failed DETACH PARTITION ... CONCURRENTLY (the review of group F)', () => {
  it('is ambiguous, never failed_without_effect: a half-done detach leaves the partition pending', async () => {
    await loadParser(17)
    const analysis = analyzeMigrationSql(
      17,
      'ALTER TABLE public.p DETACH PARTITION public.c CONCURRENTLY;',
    )
    if (!analysis.ok) throw new Error('does not parse')
    // The reader answers nothing: the readback must not need the catalog to be careful.
    const reader = { query: async () => [] } as never
    const log = {
      originalOperationId: 'op_01M6EQRJQVZSSRPXN13CT3ZBS2',
      startedSeq: '1',
      digest: 'sha256:x',
      next: 0,
      failed: { operationId: 'op_01M6EQRJQVZSSRPXN13CT3ZBS2', sqlstate: '57014', gate: null },
      nextBy: 'op_01M6EQRJQVZSSRPXN13CT3ZBS2',
      index: {},
    }
    const last = { operationId: log.originalOperationId }
    const back = await readBack(reader, analysis.statements, log, last, ['public'])
    expect(back.state).toBe('ambiguous')
  })
})

describe('whose INVALID index it is (give-up and resume cleanup)', () => {
  const A = 'op_01M6EQRJQVZSSRPXN13CT3ZBS2'
  const B = 'op_01M6EQRJQVZSSRPXN13CT3ZBS3'
  const log = (over: Partial<ResumeLog>): ResumeLog => ({
    originalOperationId: A,
    startedSeq: '1',
    digest: 'sha256:x',
    next: 1,
    failed: null,
    nextBy: A,
    index: { before: null },
    ...over,
  })
  const failedBy = (operationId: string) => ({ operationId, sqlstate: '55P03', gate: null })
  const resumed = (
    readback: 'absent' | 'invalid_index' | 'failed_without_effect',
    oid?: string,
  ) => ({
    operationId: B,
    resume: {
      readback,
      cleanup: oid === undefined ? null : { indexOid: oid, schema: 'public', name: 'i' },
    },
  })
  it.each<[string, ResumeLog, LastAttempt, boolean | null]>([
    [
      'the failure names it',
      log({ failed: failedBy(A), index: { before: null, left: '7' } }),
      { operationId: A },
      true,
    ],
    [
      'the failure names none',
      log({ failed: failedBy(A), index: { before: null, left: null } }),
      { operationId: A },
      false,
    ],
    [
      'the failure is of an earlier version',
      log({ failed: failedBy(A), index: {} }),
      { operationId: A },
      null,
    ],
    ['it was there before', log({ index: { before: '7' } }), { operationId: A }, false],
    ['a lost attempt, none before', log({}), { operationId: A }, true],
    ['a lost attempt of an earlier version', log({ index: {} }), { operationId: A }, null],
    [
      'a lost attempt, another one before',
      log({ index: { before: '5' } }),
      { operationId: A },
      null,
    ],
    ['a lost resume that saw none', log({}), resumed('absent'), true],
    ['a lost resume, another one before', log({ index: { before: '5' } }), resumed('absent'), null],
    ['a lost resume that dropped another one first', log({}), resumed('invalid_index', '6'), true],
    ['a lost resume that had not dropped it yet', log({}), resumed('invalid_index', '7'), true],
    [
      'a lost resume planned by an earlier version',
      log({ index: {} }),
      resumed('invalid_index', '7'),
      null,
    ],
    [
      'a lost resume after a failure that left none',
      log({ failed: failedBy(A), index: { before: null, left: null } }),
      resumed('failed_without_effect'),
      null,
    ],
    [
      'a lost resume that was to drop one of unknown origin',
      log({ index: {} }),
      {
        operationId: B,
        resume: {
          readback: 'invalid_index',
          cleanup: { indexOid: '7', schema: 'public', name: 'i', unproven: true },
        },
      },
      null,
    ],
    [
      'a lost resume that was to drop another one of unknown origin',
      log({ index: {} }),
      {
        operationId: B,
        resume: {
          readback: 'invalid_index',
          cleanup: { indexOid: '6', schema: 'public', name: 'i', unproven: true },
        },
      },
      null,
    ],
  ])('%s', (_, events, last, made) => {
    expect(madeByStatement(events, last, '7')).toBe(made)
  })
})
