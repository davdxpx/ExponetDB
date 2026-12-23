import '@testing-library/jest-dom/vitest'
import type { OperationRead } from '@exponetdb/sdk/operations'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  BIDI,
  ChangesWorld,
  hostilePlan,
  mountChanges,
  OP,
  OP2,
  operationFor,
  PLAN,
} from './support.tsx'

/** A data change that runs in pieces (ADR-0049 §7), and the operation that waits for it. */
afterEach(cleanup)

const AT = '2026-10-13T08:00:00.000Z'
const ENDS = '2026-10-14T08:00:00.000Z'

type Run = NonNullable<OperationRead['run']>

const runOf = (over: Partial<Run> = {}): Run => ({
  state: 'running',
  rows: 250_000,
  estimatedRows: 1_000_000,
  waitsFor: [],
  notMeasured: [],
  pause: null,
  stopRequestedAt: null,
  updatedAt: AT,
  waiting: [],
  ...over,
})

const PAUSED = runOf({
  state: 'paused',
  pause: { since: AT, endsAt: ENDS, reason: 'person', by: 'human #3' },
})

function inPieces(id: string, run: Run, over: Partial<OperationRead> = {}): OperationRead {
  return operationFor(id, {
    state: 'running',
    applyOutcome: 'not_started',
    approvalUrl: null,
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
    run,
    ...over,
  })
}

async function open(...operations: OperationRead[]) {
  const world = new ChangesWorld()
  world.plans.set(PLAN, hostilePlan())
  for (const operation of operations) world.operations.set(operation.id, operation)
  mountChanges(`/changes/operations/${OP}`, world)
  const frame = await waitFor(() => {
    const element = document.querySelector(`[data-plan-frame][data-operation="${OP}"]`)
    if (!(element instanceof HTMLElement)) throw new Error('no operation yet')
    return element
  })
  return { world, frame }
}

const block = (name: string) =>
  document.querySelector(`[data-operation-block="${name}"]`) as HTMLElement | null

const actions = () =>
  [...document.querySelectorAll('[data-operation-actions] button')].map((b) => b.textContent)

describe('a data change in pieces', () => {
  it('shows how far it is, that readers see a mixture, and offers pause and stop', async () => {
    const { frame } = await open(inPieces(OP, runOf()))
    const run = block('run') as HTMLElement
    expect(run).toHaveTextContent('250,000 rows changed; the table has about 1,000,000.')
    expect(run).toHaveTextContent('readers see old and new rows side by side')
    expect(within(run).getByRole('progressbar', { name: 'Rows changed so far' })).toHaveAttribute(
      'aria-valuenow',
      '250000',
    )
    expect(actions()).toEqual(['Pause', 'Stop'])
    expect(await axeViolations(frame)).toEqual([])
  })

  it('never shows a full bar while it runs, however small the estimate was', async () => {
    await open(inPieces(OP, runOf({ rows: 5_000, estimatedRows: 1_000 })))
    const bar = within(block('run') as HTMLElement).getByRole('progressbar')
    expect(Number(bar.getAttribute('aria-valuenow'))).toBeLessThan(
      Number(bar.getAttribute('aria-valuemax')),
    )
  })

  it('shows no bar without an estimate, and none before the first piece', async () => {
    await open(inPieces(OP, runOf({ rows: null, estimatedRows: null })))
    const run = block('run') as HTMLElement
    expect(within(run).queryByRole('progressbar')).toBeNull()
    expect(run).toHaveTextContent('No piece is finished yet.')
  })

  it('says why it rests and what could not be read; an unknown reason is shown as it is', async () => {
    await open(
      inPieces(
        OP,
        runOf({
          state: 'waiting',
          waitsFor: ['standby_behind', 'something_new' as never],
          notMeasured: ['archiving'],
        }),
      ),
    )
    const run = block('run') as HTMLElement
    expect(run).toHaveTextContent('Resting; it goes on by itself')
    expect(within(run).getByText('A standby is behind.')).toBeVisible()
    expect(within(run).getByText('something_new')).toBeVisible()
    expect(within(run).getByText('Whether the archiving of the change log keeps up.')).toBeVisible()
  })

  it('says that a piece is still at work while it is pausing, and when the numbers were written', async () => {
    await open(inPieces(OP, { ...PAUSED, state: 'pausing' }))
    const run = block('run') as HTMLElement
    expect(run).toHaveTextContent('Pausing after the piece at work')
    expect(run).toHaveTextContent(/As of .*2026-10-13 08:00 UTC/)
    expect(document.querySelector('[data-indicator="apply"]')).not.toHaveTextContent('Paused')
    expect(actions()).toEqual(['Continue', 'Stop'])
  })

  it('names who paused it, its end and who waits, and continues it once', async () => {
    const { world } = await open(
      inPieces(OP, { ...PAUSED, waiting: [{ operationId: OP2, since: AT }] }),
    )
    world.steerAnswer = (id) => inPieces(id, runOf())
    const run = block('run') as HTMLElement
    expect(run).toHaveTextContent('Paused by human #3')
    expect(run).toHaveTextContent('If nobody continues it by 2026-10-14 08:00 UTC, it is stopped.')
    expect(within(run).getByRole('link', { name: OP2 })).toHaveAttribute(
      'href',
      `/changes/operations/${OP2}`,
    )
    expect(document.querySelector('[data-indicator="apply"]')).toHaveTextContent('Paused')
    expect(actions()).toEqual(['Continue', 'Stop'])
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Continue change' }))
    expect(await screen.findByText(`Operation ${OP} goes on.`)).toBeVisible()
    expect(world.sent.filter((s) => s.method === 'POST').map((s) => s.path)).toEqual([
      `/api/v1/operations/${OP}/continue`,
    ])
    await waitFor(() => expect(actions()).toEqual(['Pause', 'Stop']))
  })

  it('shows a refused stop in the dialog, with its text and code', async () => {
    const { world } = await open(inPieces(OP, runOf()))
    world.failures.set(`/operations/${OP}/stop`, {
      status: 409,
      code: 'OPERATION_NOT_STEERABLE',
      message: 'It ended meanwhile.',
    })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Stop' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent('are not undone')
    await user.click(within(dialog).getByRole('button', { name: 'Stop change' }))
    expect(await within(dialog).findByText(/OPERATION_NOT_STEERABLE/)).toBeVisible()
  })

  it('offers nothing more once it is stopping', async () => {
    await open(inPieces(OP, runOf({ state: 'stopping', stopRequestedAt: AT })))
    expect(block('run')).toHaveTextContent('Stopping after the piece at work')
    expect(actions()).toEqual([])
  })
})

describe('an operation that waits for a run in pieces', () => {
  const waits = operationFor(OP, {
    state: 'queued',
    approvalUrl: null,
    waitingFor: { operationId: OP2 },
  })

  it('names the migration, since when, who paused it and how to free the database', async () => {
    const { frame } = await open(waits, inPieces(OP2, PAUSED))
    await waitFor(() => expect(block('waits-for')).toHaveTextContent('fill-region'))
    const box = block('waits-for') as HTMLElement
    expect(within(box).getByRole('link', { name: OP2 })).toHaveAttribute(
      'href',
      `/changes/operations/${OP2}`,
    )
    expect(box).toHaveTextContent('Paused by human #3')
    expect(box).toHaveTextContent('then resume its migration or give it up')
    // The run belongs to the other operation: nothing of it is steered from here.
    expect(actions()).toEqual(['Cancel operation'])
    expect(await axeViolations(frame)).toEqual([])
  })

  it('says that the other operation could not be read when that read failed', async () => {
    const world = new ChangesWorld()
    world.plans.set(PLAN, hostilePlan())
    world.operations.set(OP, waits)
    world.failures.set(`GET /api/v1/operations/${OP2}`, {
      status: 500,
      code: 'INTERNAL',
      message: 'The operation store is unavailable.',
    })
    mountChanges(`/changes/operations/${OP}`, world)
    await waitFor(() =>
      expect(block('waits-for')).toHaveTextContent('What it does could not be read:'),
    )
    expect(block('waits-for')).toHaveTextContent(OP2)
  })

  it('says nothing about pieces when the other operation has none', async () => {
    await open(waits, operationFor(OP2, { state: 'running', approvalUrl: null }))
    await waitFor(() => expect(block('waits-for')).not.toBeNull())
    expect(block('waits-for')).not.toHaveTextContent('A pause does not free')
  })

  it('marks hidden characters in the name of the migration', async () => {
    const other = inPieces(OP2, runOf())
    const hostile = {
      ...other,
      migrations: other.migrations?.map((m) => ({ ...m, name: `a${BIDI}b` })),
    }
    await open(waits, hostile)
    await waitFor(() => expect(block('waits-for')).toHaveTextContent('It runs in pieces:'))
    expect(block('waits-for')?.textContent).not.toContain(BIDI)
  })
})
