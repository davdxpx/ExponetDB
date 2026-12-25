import '@testing-library/jest-dom/vitest'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../../packages/ui/test/support/axe.ts'
import {
  type Answer,
  BrowseWorld,
  fingerprintFixture,
  mountBrowse,
  objectFixture,
  orderRows,
  ordersObject,
  overviewFixture,
  project,
  type RunBody,
  ref,
  resultFixture,
} from './browse-support.tsx'

// The data page with the real data grid: choosing a table reads it, a link reads nothing.
vi.mock('../../src/shell/app-shell.tsx', async () => ({
  AppShell: (await import('../target/test-shell.tsx')).TestShell,
}))

afterEach(cleanup)

const PAGE = '/t/shop/platform/staging/data'
const ORDERS = '?object=%5B%22table%22%2C%22public%22%2C%22orders%22%5D'

function world(): BrowseWorld {
  const w = new BrowseWorld()
  project(w)
  w.sample('shop/platform/staging')
  w.overview = overviewFixture()
  w.fingerprint = fingerprintFixture()
  w.permissions = ['data.read']
  w.refs = [
    ref({ name: 'orders' }),
    ref({ name: 'users' }),
    ref({ name: 'open_orders', kind: 'view' }),
    ref({ name: 'orders_idx', kind: 'index' }),
  ]
  w.objects.set('table|"public"."orders"', ordersObject())
  w.objects.set(
    'table|"public"."users"',
    objectFixture(ref({ name: 'users' }), {
      columns: ordersObject().columns,
      constraints: [],
    }),
  )
  return w
}

function sql(w: BrowseWorld, index: number): RunBody {
  return w.runs()[index]?.body as RunBody
}

const list = () => screen.findByRole('list', { name: 'Tables of this database' })
const table = async (name: RegExp) => within(await list()).findByRole('button', { name })
const grid = () => screen.findByRole('grid', { name: 'Rows of the object' })

/** An answer the test gives when it wants to. */
function held(): { readonly answer: Promise<Answer>; readonly give: (answer: Answer) => void } {
  let give: (answer: Answer) => void = () => undefined
  const answer = new Promise<Answer>((resolve) => {
    give = resolve
  })
  return { answer, give: (value) => give(value) }
}

describe('the data page', () => {
  it('lists tables only (the server reads no view), and reads no row until one is chosen', async () => {
    const w = world()
    mountBrowse(PAGE, w)
    const items = within(await list()).getAllByRole('button')
    expect(items.map((item) => item.textContent)).toEqual(['orderspublic', 'userspublic'])
    expect(screen.getByText('No table chosen yet')).toBeInTheDocument()
    expect(w.runs()).toHaveLength(0)
    expect(screen.queryByRole('link', { name: 'Who has read data here' })).toBeNull()
  })

  it('reads the first page once when a table is chosen, and again for another table', async () => {
    const w = world()
    const { router } = mountBrowse(PAGE, w)
    const user = userEvent.setup()
    await user.click(await table(/^orders/))
    await grid()
    expect(w.runs()).toHaveLength(1)
    expect(sql(w, 0).sql).toBe('SELECT *\nFROM "public"."orders"\nORDER BY "id" ASC\nLIMIT 101')
    expect(router.state.location.search).toEqual({
      object: '["table","public","orders"]',
    })
    expect(await table(/^orders/)).toHaveAttribute('aria-current', 'true')

    await user.click(await table(/^users/))
    await waitFor(() => expect(w.runs()).toHaveLength(2))
    expect(sql(w, 1).sql).toContain('FROM "public"."users"')

    // Going back is no press: the table is there, its rows are not read again.
    act(() => router.history.back())
    expect(await screen.findByRole('button', { name: 'Read rows' })).toBeInTheDocument()
    expect(w.runs()).toHaveLength(2)
    act(() => router.history.forward())
    await waitFor(async () => expect(await table(/^users/)).toHaveAttribute('aria-current', 'true'))
    expect(await screen.findByRole('button', { name: 'Read rows' })).toBeInTheDocument()
    expect(w.runs()).toHaveLength(2)
  })

  it('reads nothing for a link to a table', async () => {
    const w = world()
    mountBrowse(`${PAGE}${ORDERS}`, w)
    expect(await screen.findByRole('button', { name: 'Read rows' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'See its structure' })).toHaveAttribute(
      'href',
      expect.stringContaining('/schema/tables?object='),
    )
    expect(w.runs()).toHaveLength(0)
  })

  it('says so for a link to something that has no rows', async () => {
    const w = world()
    mountBrowse(`${PAGE}?object=%5B%22index%22%2C%22public%22%2C%22orders_idx%22%5D`, w)
    expect(await screen.findByText(/Only the rows of tables are shown here/)).toBeInTheDocument()
    expect(w.runs()).toHaveLength(0)
  })

  it('filters by the value of a cell, as a parameter and never in the address', async () => {
    const w = world()
    const { router } = mountBrowse(PAGE, w)
    const user = userEvent.setup()
    await user.click(await table(/^orders/))
    await user.click(within(await grid()).getAllByText('paid')[0] as HTMLElement)
    await user.click(screen.getByRole('button', { name: 'Filter by this value' }))
    await waitFor(() => expect(w.runs()).toHaveLength(2))
    expect(sql(w, 1).sql).toContain('WHERE "status" = $1')
    expect(sql(w, 1).sql).not.toContain('paid')
    expect(sql(w, 1).params).toEqual(['paid'])
    expect(router.state.location.href).not.toContain('paid')
    const filters = screen.getByRole('list', { name: 'Filters, all of which must hold' })
    expect(within(filters).getAllByRole('listitem')).toHaveLength(1)
  })

  it('ends a running read on the database and says that nothing was returned', async () => {
    const w = world()
    const running = held()
    w.run = () => running.answer
    const canceled: string[] = []
    w.cancel = (queryId) => {
      canceled.push(queryId)
      running.give({
        status: 409,
        body: { code: 'QUERY_CANCELED', message: 'The query was canceled before it finished.' },
      })
      return { status: 200, body: { queryId, outcome: 'canceled' } }
    }
    mountBrowse(PAGE, w)
    const user = userEvent.setup()
    await user.click(await table(/^orders/))
    await user.click(await screen.findByRole('button', { name: 'Cancel this read' }))
    expect(
      await screen.findByText('The read was canceled. No rows were returned.'),
    ).toBeInTheDocument()
    expect(canceled).toEqual([sql(w, 0).queryId])
    expect(screen.queryByText('The server refused this read')).toBeNull()
    expect(screen.queryByText('No rows')).toBeNull()
  })

  it('asks again when the cancel arrives before the read has started', async () => {
    const w = world()
    const running = held()
    w.run = () => running.answer
    let asked = 0
    w.cancel = (queryId) => {
      asked += 1
      if (asked === 1) return { status: 200, body: { queryId, outcome: 'finished' } }
      running.give({ status: 409, body: { code: 'QUERY_CANCELED', message: 'Canceled.' } })
      return { status: 200, body: { queryId, outcome: 'canceled' } }
    }
    mountBrowse(PAGE, w)
    const user = userEvent.setup()
    await user.click(await table(/^orders/))
    await user.click(await screen.findByRole('button', { name: 'Cancel this read' }))
    expect(
      await screen.findByText('The read was canceled. No rows were returned.'),
    ).toBeInTheDocument()
    expect(asked).toBe(2)
  })

  it('holds a pressed cancel until the read begins, and says what it waits for', async () => {
    const w = world()
    const running = held()
    w.run = () => running.answer
    let begun = false
    w.cancel = (queryId) => {
      if (!begun) return { status: 200, body: { queryId, outcome: 'finished' } }
      running.give({ status: 409, body: { code: 'QUERY_CANCELED', message: 'Canceled.' } })
      return { status: 200, body: { queryId, outcome: 'canceled' } }
    }
    mountBrowse(PAGE, w)
    const user = userEvent.setup()
    await user.click(await table(/^orders/))
    await user.click(await screen.findByRole('button', { name: 'Cancel this read' }))
    expect(await screen.findByText(/The server is not running this read yet/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel this read' })).toBeDisabled()
    begun = true
    expect(
      await screen.findByText('The read was canceled. No rows were returned.'),
    ).toBeInTheDocument()
  })

  it('repeats a cancel that fails, and says so when it goes on failing', async () => {
    const w = world()
    const running = held()
    w.run = () => running.answer
    let failing = 2
    w.cancel = (queryId) => {
      failing -= 1
      if (failing >= 0) return { status: 503, body: { code: 'UNAVAILABLE', message: 'Busy.' } }
      running.give({ status: 409, body: { code: 'QUERY_CANCELED', message: 'Canceled.' } })
      return { status: 200, body: { queryId, outcome: 'canceled' } }
    }
    mountBrowse(PAGE, w)
    const user = userEvent.setup()
    await user.click(await table(/^orders/))
    await user.click(await screen.findByRole('button', { name: 'Cancel this read' }))
    expect(
      await screen.findByText('The read was canceled. No rows were returned.'),
    ).toBeInTheDocument()

    cleanup()
    const down = world()
    down.run = () => new Promise<Answer>(() => {})
    down.cancel = () => ({ status: 503, body: { code: 'UNAVAILABLE', message: 'Busy.' } })
    mountBrowse(PAGE, down)
    await user.click(await table(/^orders/))
    await user.click(await screen.findByRole('button', { name: 'Cancel this read' }))
    expect(await screen.findByText(/UNAVAILABLE/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel this read' })).toBeEnabled()
  })

  it('stops asking for the cancel once the read has its answer', async () => {
    const w = world()
    const running = held()
    w.run = () => running.answer
    let asked = 0
    w.cancel = (queryId) => {
      asked += 1
      return { status: 200, body: { queryId, outcome: 'finished' } }
    }
    mountBrowse(PAGE, w)
    const user = userEvent.setup()
    await user.click(await table(/^orders/))
    await user.click(await screen.findByRole('button', { name: 'Cancel this read' }))
    await waitFor(() => expect(asked).toBeGreaterThan(0))
    running.give({ status: 200, body: resultFixture() })
    await screen.findByRole('grid')
    const until = asked
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(asked).toBe(until)
  })

  it('keeps the rows when the read of the next page is canceled', async () => {
    const w = world()
    const running = held()
    w.run = (_body, call) =>
      call === 1 ? { status: 200, body: resultFixture({ rows: orderRows(101) }) } : running.answer
    w.cancel = (queryId) => {
      running.give({ status: 409, body: { code: 'QUERY_CANCELED', message: 'Canceled.' } })
      return { status: 200, body: { queryId, outcome: 'canceled' } }
    }
    mountBrowse(PAGE, w)
    const user = userEvent.setup()
    await user.click(await table(/^orders/))
    await user.click(await screen.findByRole('button', { name: 'Load more rows' }))
    await user.click(await screen.findByRole('button', { name: 'Cancel this read' }))
    expect(await screen.findByText('The read of the next page was canceled.')).toBeInTheDocument()
    expect(screen.getByText('100 rows loaded, 3 columns')).toBeInTheDocument()
  })

  it('cancels a read that a new filter replaces, and shows only the new answer', async () => {
    const w = world()
    const first = held()
    w.run = (_body, call) =>
      call === 1 ? first.answer : { status: 200, body: resultFixture({ rows: orderRows(2) }) }
    const canceled: string[] = []
    w.cancel = (queryId) => {
      canceled.push(queryId)
      return { status: 200, body: { queryId, outcome: 'canceled' } }
    }
    mountBrowse(PAGE, w)
    const user = userEvent.setup()
    await user.click(await table(/^orders/))
    await user.click(await screen.findByRole('button', { name: 'Filter rows' }))
    await user.click(await screen.findByRole('combobox', { name: 'Column' }))
    await user.click(await screen.findByRole('option', { name: 'status' }))
    await user.type(screen.getByLabelText('Value'), 'paid')
    await user.click(screen.getByRole('button', { name: 'Add filter' }))
    await waitFor(() => expect(w.runs()).toHaveLength(2))
    expect(canceled).toEqual([sql(w, 0).queryId])
    await act(async () => first.give({ status: 200, body: resultFixture({ rows: orderRows(50) }) }))
    expect(await screen.findByText('2 rows loaded, 3 columns')).toBeInTheDocument()
  })

  it('points a person who may read the audit to the reads of this database', async () => {
    const w = world()
    w.permissions = ['data.read', 'audit.read']
    mountBrowse(PAGE, w)
    const href = (await screen.findByRole('link', { name: 'Who has read data here' })).getAttribute(
      'href',
    )
    expect(href).toMatch(/^\/audit\?action=data\.read&target=tgt_[0-9A-Z]{26}$/)
  })

  it('names the missing permission instead of a list that leads nowhere', async () => {
    const w = world()
    w.permissions = []
    mountBrowse(PAGE, w)
    expect(await screen.findByText(/data\.read:nonprod/)).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Tables of this database' })).toBeNull()
  })

  it('says why a table that another page names can be missing here', async () => {
    const w = world()
    mountBrowse(`${PAGE}?object=%5B%22table%22%2C%22cron%22%2C%22job%22%5D`, w)
    expect(await screen.findByText(/^Tables of an extension/)).toBeInTheDocument()
    cleanup()
    const none = world()
    none.refs = []
    mountBrowse(`${PAGE}?q=job&schema=cron`, none)
    expect(await screen.findByText(/^Tables of an extension/)).toBeInTheDocument()
    expect(none.runs()).toHaveLength(0)
  })

  it('still leads to the structure of a linked table when its rows may not be read', async () => {
    const w = world()
    w.permissions = []
    mountBrowse(`${PAGE}${ORDERS}`, w)
    expect(await screen.findByText(/data\.read:nonprod/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'See its structure' })).toHaveAttribute(
      'href',
      expect.stringContaining('/schema/tables?object='),
    )
  })

  it('leads to the structure as well when the data reads of the database are switched off', async () => {
    const w = world()
    w.grants = [
      { permission: 'data.read', scopes: [{ kind: 'global' }] },
      { permission: 'access.read', scopes: [{ kind: 'global' }] },
    ]
    w.policy = {
      rules: [
        {
          id: 'data.read',
          version: 1,
          description: 'Who may read rows.',
          appliesTo: ['query.run'],
          severity: 'deny',
          defaults: { mode: 'by_tier', sensitiveColumns: [] },
          settings: [
            {
              scopeKind: 'installation',
              scopeId: 'installation',
              revision: 2,
              params: { mode: 'disabled', sensitiveColumns: [] },
              createdAt: new Date().toISOString(),
              operationId: null,
            },
          ],
        },
      ],
    }
    mountBrowse(`${PAGE}${ORDERS}`, w)
    expect(await screen.findByText('Data reads are off for this target')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'See its structure' })).toHaveAttribute(
      'href',
      expect.stringContaining('/schema/tables?object='),
    )
    expect(w.runs()).toHaveLength(0)
  })

  it('has no accessibility violation with rows shown', async () => {
    const w = world()
    mountBrowse(PAGE, w)
    const user = userEvent.setup()
    await user.click(await table(/^orders/))
    await grid()
    expect(await axeViolations(document.body)).toEqual([])
  })
})

describe('the states of the list of tables', () => {
  it('shows a failed read as failed, never as an empty list', async () => {
    const w = world()
    w.failures.set('/schema/objects', { status: 503, code: 'TARGET_UNREACHABLE' })
    mountBrowse(PAGE, w)
    expect((await screen.findAllByText(/TARGET_UNREACHABLE/)).length).toBeGreaterThan(0)
    expect(screen.queryByText(/found no object/)).toBeNull()
  })

  it('says that an empty list was read', async () => {
    const w = world()
    w.refs = []
    mountBrowse(PAGE, w)
    expect(await screen.findByText(/The read succeeded and found no object/)).toBeInTheDocument()
  })

  it('names an incomplete list as partial, and never as empty', async () => {
    const w = world()
    w.objectsComplete = false
    mountBrowse(PAGE, w)
    expect(await screen.findByText(/Showing part of tables/)).toBeInTheDocument()
    expect(await table(/^orders/)).toBeInTheDocument()
    cleanup()
    const none = world()
    none.objectsComplete = false
    none.refs = []
    mountBrowse(PAGE, none)
    expect(
      await screen.findByText(/No object was read, and the snapshot is incomplete/),
    ).toBeInTheDocument()
    expect(screen.getByText(/^Tables of an extension/)).toBeInTheDocument()
    expect(screen.queryByText(/found no object/)).toBeNull()
  })

  it('does not call an old incomplete list empty', async () => {
    const w = world()
    w.objectsComplete = false
    w.refs = []
    w.objectsObservedAt = new Date(Date.now() - 10 * 60_000).toISOString()
    mountBrowse(PAGE, w)
    expect(await screen.findByText(/Showing an earlier read of tables/)).toBeInTheDocument()
    expect(screen.getByText(/No object was read, and the snapshot is incomplete/)).toBeVisible()
    expect(screen.queryByText(/found no object/)).toBeNull()
  })

  it('shows an old list as stale, with a refresh', async () => {
    const w = world()
    w.objectsObservedAt = new Date(Date.now() - 10 * 60_000).toISOString()
    mountBrowse(PAGE, w)
    expect(await screen.findByText(/Showing an earlier read of tables/)).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Refresh' }).length).toBeGreaterThan(0)
    expect(await table(/^orders/)).toBeInTheDocument()
  })
})

describe('a read that is left behind', () => {
  function hanging() {
    const w = world()
    w.run = () => new Promise<Answer>(() => {})
    const canceled: string[] = []
    // The first cancel arrives before the read has started.
    w.cancel = (queryId) => {
      canceled.push(queryId)
      return {
        status: 200,
        body: { queryId, outcome: canceled.length < 2 ? 'finished' : 'canceled' },
      }
    }
    return { w, canceled }
  }

  it('is ended on the database when another table is chosen', async () => {
    const { w, canceled } = hanging()
    mountBrowse(PAGE, w)
    await userEvent.click(await table(/^orders/))
    await waitFor(() => expect(w.runs()).toHaveLength(1))
    await userEvent.click(await table(/^users/))
    await waitFor(() => expect(w.runs()).toHaveLength(2))
    const first = sql(w, 0).queryId
    await waitFor(() => expect(canceled).toEqual([first, first]))
  })

  it('is ended when the page is left', async () => {
    const { w, canceled } = hanging()
    const { router } = mountBrowse(PAGE, w)
    await userEvent.click(await table(/^orders/))
    await waitFor(() => expect(w.runs()).toHaveLength(1))
    await act(() => router.navigate({ href: '/t/shop/platform/staging/schema' }))
    await waitFor(() => expect(canceled.length).toBeGreaterThanOrEqual(1))
  })

  it('does not begin when a person comes back to a table whose press was never served', async () => {
    const w = world()
    let open = () => {}
    w.delays.set(
      'orders',
      new Promise<void>((resolve) => {
        open = resolve
      }),
    )
    const { router } = mountBrowse(PAGE, w)
    await userEvent.click(await table(/^orders/))
    await act(async () => router.history.back())
    await waitFor(() => expect(router.state.location.search).not.toHaveProperty('object'))
    await act(async () => router.history.forward())
    await act(async () => open())
    expect(await screen.findByRole('button', { name: 'Read rows' })).toBeEnabled()
    expect(w.runs()).toHaveLength(0)
  })
})

describe('what a read costs', () => {
  const ask = () => screen.findByRole('button', { name: 'What does this read cost?' })

  it('plans the same statement with the same values, and only on a press', async () => {
    const w = world()
    w.objects.set(
      'table|"public"."orders"',
      ordersObject({
        constraints: [
          { name: 'pk', type: 'primary_key', definition: 'PRIMARY KEY (id)', validated: true },
        ],
      }),
    )
    mountBrowse(PAGE, w)
    await userEvent.click(await table(/^orders/))
    await screen.findByRole('grid')
    await userEvent.click(screen.getByRole('button', { name: 'Filter rows' }))
    await userEvent.click(screen.getByRole('combobox', { name: 'Column' }))
    await userEvent.click(await screen.findByRole('option', { name: 'status' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Value' }), 'open')
    await userEvent.click(screen.getByRole('button', { name: 'Add filter' }))
    await waitFor(() => expect(w.runs()).toHaveLength(2))
    expect(w.explains()).toHaveLength(0)

    await userEvent.click(await ask())
    expect(await screen.findByText('A read the database notices.')).toBeInTheDocument()
    expect(screen.getByText('About 66,000 rows match.')).toBeInTheDocument()
    expect(screen.getByText(/No index starts with/)).toHaveTextContent('status')
    const sent = w.explains()[0]?.body as RunBody & { analyze?: boolean }
    expect(sent.sql).toBe(sql(w, 1).sql)
    expect(sent.params).toEqual(['open'])
    expect(sent.analyze).toBeUndefined()
    expect(w.runs()).toHaveLength(2)
    expect(await axeViolations(document.body)).toEqual([])

    // The answer was for that filter: without it the question is open again.
    await userEvent.click(screen.getByRole('button', { name: 'Remove filter' }))
    await waitFor(() => expect(screen.queryByText('A read the database notices.')).toBeNull())
  })

  it('says a refusal with its code', async () => {
    const w = world()
    w.explain = () => ({ status: 403, body: { code: 'PERMISSION_DENIED', message: 'No.' } })
    mountBrowse(`${PAGE}${ORDERS}`, w)
    await userEvent.click(await ask())
    expect(await screen.findByText(/The cost could not be read: .*PERMISSION_DENIED/)).toBeVisible()
    expect(w.runs()).toHaveLength(0)
  })
})
