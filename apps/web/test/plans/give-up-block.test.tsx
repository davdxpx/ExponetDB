import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { GiveUpBlock, giveUpOf } from '../../src/features/plans/give-up-block.tsx'

/** The part of a plan that gives a stopped migration up: what stays, what goes, what nobody can prove. */

const giveUp = (over: Record<string, unknown> = {}) => ({
  giveUp: {
    finished: [
      { statementIndex: 0, kind: 'CREATE INDEX' },
      { statementIndex: 1, kind: 'unknown' },
    ],
    finishedCount: 2,
    statements: 5,
    cleanup: { indexOid: '4711', schema: 'app', name: 'orders_note_idx' },
    stopped: {
      statementIndex: 2,
      kind: 'CREATE INDEX',
      nothingElseLeft: true,
      invalidIndex: null,
    },
    ...over,
  },
})
const part = (name: string) => document.querySelector(`[data-give-up="${name}"]`)

describe('GiveUpBlock', () => {
  it('names what stays, the index that is dropped and where it stopped', () => {
    render(<GiveUpBlock content={giveUp()} />)
    expect(part('stays')).toHaveTextContent('Statement 1 CREATE INDEXStatement 2')
    expect(part('dropped')).toHaveTextContent('app.orders_note_idx')
    expect(part('stopped')).toHaveTextContent('Statement 3 CREATE INDEX')
    expect(part('never-ran')).toHaveTextContent('Later statements: 2')
    expect(screen.queryByText(/may have left something/)).toBeNull()
  })

  it('warns when the database does not show whether the stopped statement left something', () => {
    render(
      <GiveUpBlock
        content={giveUp({
          cleanup: null,
          stopped: {
            statementIndex: 2,
            kind: 'REINDEX',
            nothingElseLeft: false,
            invalidIndex: null,
          },
        })}
      />,
    )
    expect(screen.getByText('Statement 3 may have left something behind')).toBeVisible()
    expect(part('dropped')).toHaveTextContent('Nothing.')
  })

  it('counts what it does not list and shows an index that stays invalid', () => {
    render(
      <GiveUpBlock
        content={giveUp({
          finished: Array.from({ length: 12 }, (_, i) => ({ statementIndex: i, kind: 'VACUUM' })),
          finishedCount: 300,
          cleanup: null,
          stopped: {
            statementIndex: 300,
            kind: 'DROP INDEX',
            nothingElseLeft: true,
            invalidIndex: { schema: 'app', name: 'old_idx' },
          },
        })}
      />,
    )
    expect(part('stays')).toHaveTextContent('And 290 more statements')
    expect(part('stays')).toHaveTextContent('app.old_idx')
  })

  it('never reads a part it does not know as "nothing"', () => {
    for (const content of [
      undefined,
      {},
      { giveUp: { finished: 'x' } },
      giveUp({ cleanup: undefined }),
      giveUp({ cleanup: { schema: 'app' } }),
      giveUp({ finishedCount: null }),
      giveUp({ stopped: { statementIndex: 2 } }),
      giveUp({ finished: [{ kind: 'VACUUM' }] }),
    ]) {
      expect(giveUpOf(content)).toBeUndefined()
    }
    render(<GiveUpBlock content={{}} />)
    expect(screen.getByText('What stays and what goes cannot be shown')).toBeVisible()
    expect(screen.queryByText('Nothing.')).toBeNull()
  })
})
