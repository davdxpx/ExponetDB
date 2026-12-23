import type { Operation } from '@exponetdb/sdk'
import { describe, expect, it } from 'vitest'
import type { Remote, RunContext } from '../src/cli/types.ts'
import { watchOperation } from '../src/cli/watch.ts'
import { operationBlocks, operationNext, waitsForRunBlocks } from '../src/output/views.ts'

/** A data change in pieces (ADR-0049 §7): what a person sees while it runs, rests or is paused. */
const AT = '2026-12-23T10:00:00.000Z'
const LATER = '2026-12-24T10:00:00.000Z'
const ID = 'op_01M61X63D5HKCSD5HSRY5JH14P'
const OTHER = 'op_01M61X63D5HKCSD5HSRY5JH14Q'

type Run = NonNullable<Operation['run']>

const inPieces = (run: Partial<Run> | undefined): Operation => ({
  id: ID,
  kind: 'migration.apply',
  planId: null,
  state: 'running',
  applyOutcome: 'not_started',
  verificationOutcome: 'pending',
  subject: { targetId: null, targetPath: null, clusterId: null, nodeId: null, tier: 'nonprod' },
  actor: { identityId: null, kind: 'system', via: 'system' },
  createdAt: AT,
  updatedAt: AT,
  waitingFor: null,
  approvalUrl: null,
  errorCode: null,
  steps: [],
  nextAction: 'wait',
  migrations: [
    {
      migrationId: '01M61YZHRC4XMS29N5NTJ2HK8A',
      name: 'fill-region',
      applyOutcome: 'not_started',
      verificationOutcome: 'pending',
      statementIndex: 0,
      sqlstate: null,
      errorCode: null,
    },
  ],
  ...(run === undefined
    ? {}
    : {
        run: {
          state: 'running',
          rows: 12_000,
          estimatedRows: 1_000_000,
          waitsFor: [],
          notMeasured: [],
          pause: null,
          stopRequestedAt: null,
          updatedAt: AT,
          waiting: [],
          ...run,
        },
      }),
})

const text = (blocks: ReturnType<typeof operationBlocks>): string =>
  blocks.flatMap((b) => (b.kind === 'text' ? b.lines : [])).join('\n')

describe('operation show: a data change in pieces', () => {
  it('says how far it is and that readers see a mixture until the end', () => {
    const shown = text(operationBlocks(inPieces({})))
    expect(shown).toContain(
      'Running in pieces: 12,000 rows changed, the table has about 1,000,000 (as of 2026-12-23T10:00:00.000Z).',
    )
    const fields = operationBlocks(inPieces({})).flatMap((b) => (b.kind === 'fields' ? b.rows : []))
    expect(fields).toContainEqual(['Apply', 'running'])
    expect(shown).toContain('readers see old and new rows side by side')
  })

  it('says nothing about pieces for any other operation', () => {
    expect(text(operationBlocks(inPieces(undefined)))).not.toContain('piece')
  })

  it('names why it rests and what could not be read', () => {
    const shown = text(
      operationBlocks(
        inPieces({ state: 'waiting', waitsFor: ['standby_behind'], notMeasured: ['archiving'] }),
      ),
    )
    expect(shown).toContain('Resting, goes on by itself')
    expect(shown).toContain('It rests because a standby is behind.')
    expect(shown).toContain('Not readable here: the archiving.')
  })

  it('shows who paused it, until when, how to go on, and who waits meanwhile', () => {
    const o = inPieces({
      state: 'paused',
      pause: { since: AT, endsAt: LATER, reason: 'person', by: 'human #3' },
      waiting: [{ operationId: OTHER, since: AT }],
    })
    const shown = text(operationBlocks(o))
    expect(shown).toContain(`Paused by human #3 at ${AT}.`)
    expect(shown).toContain(`Not continued by ${LATER}, it is stopped.`)
    expect(shown).toContain(`${OTHER} (waits since ${AT})`)
    expect(operationNext(o)).toEqual([
      `exponetdb operation continue ${ID}`,
      `exponetdb operation stop ${ID}`,
    ])
  })

  it('says paused, and names the Web App as the way on for production', () => {
    const paused = inPieces({
      state: 'paused',
      pause: { since: AT, endsAt: LATER, reason: 'no_progress', by: null },
    })
    const o = { ...paused, subject: { ...paused.subject, tier: 'prod' as const } }
    const fields = operationBlocks(o).flatMap((b) => (b.kind === 'fields' ? b.rows : []))
    expect(fields).toContainEqual(['Apply', 'paused'])
    expect(text(operationBlocks(o))).toContain('On production a person continues it in the Web App')
    expect(operationNext(o)).toEqual([`exponetdb operation stop ${ID}`])
  })

  it('tells the one that waits which migration runs and how it can be ended early', () => {
    const shown = text(
      waitsForRunBlocks(inPieces({ state: 'waiting', waitsFor: ['schema_locked'] })),
    )
    expect(shown).toContain(`It waits for ${ID}, which runs 01M61YZHRC4XMS29N5NTJ2HK8A_fill-region`)
    expect(shown).toContain(
      `exponetdb operation stop ${ID}, then resume its migration or give it up.`,
    )
    expect(waitsForRunBlocks(inPieces(undefined))).toEqual([])
  })
})

describe('operation watch: a data change in pieces', () => {
  it('tells its progress, and at the end of the wait that a paused one does not go on by itself', async () => {
    let now = 0
    const lines: string[] = []
    const paused = {
      state: 'paused',
      rows: 300,
      pause: { since: AT, endsAt: LATER, reason: 'person', by: 'human #3' },
    } as const
    const reads = [{ rows: 100 }, { rows: 100 }, { rows: 200 }, paused]
    const ctx = {
      io: {
        now: () => now,
        sleep: async (ms: number) => {
          now += ms
        },
        signal: new AbortController().signal,
      },
      global: { noInput: true },
      progress: (line: string) => lines.push(line),
      hint: () => undefined,
    } as unknown as RunContext
    const remote = {
      context: {},
      sdk: {
        call: async () => ({ ok: true, value: inPieces(reads.shift() ?? paused) }),
      },
    } as unknown as Remote
    const end = await watchOperation(ctx, remote, 'operation watch', inPieces({ rows: 0 }), 30_000)
    expect(lines.map((l) => /: ([\d,]+) rows/.exec(l)?.[1])).toEqual(['0', '100', '200', '300'])
    expect(end.error).toMatchObject({ code: 'WATCH_TIMEOUT' })
    expect(end.error?.message).toContain(`goes on only when it is continued, until ${LATER}`)
    expect(end.next).toEqual([
      `exponetdb operation continue ${ID}`,
      `exponetdb operation stop ${ID}`,
    ])
  })
})
