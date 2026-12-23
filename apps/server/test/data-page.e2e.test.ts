import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { runAsSuperuser, serverFor, withSuperuser } from '@exponetdb/testkit'
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadWebAssets } from '../src/composition/access.ts'
import { type McpWorld, mcpWorld } from './support/mcp-int-world.ts'
import { ORIGIN, RP_ID } from './support/node-world.ts'

/**
 * The data page in a real Chromium against a real PostgreSQL 17: a person
 * chooses a table, filters by the value of a cell, cancels a read that takes
 * too long, and finds each read in the audit. A value of a row must reach
 * neither the address nor the audit nor the logs. With `EXDB_TOUR_DIR` set,
 * the stops are also written there as pictures (light, dark, phone).
 */
const WEB_DIST =
  process.env['EXDB_TEST_WEB_DIST'] ?? fileURLToPath(new URL('../../web/dist/', import.meta.url))
const TOUR_DIR = process.env['EXDB_TOUR_DIR']
const DESKTOP = { width: 1440, height: 1000 }
const PHONE = { width: 390, height: 844 }
/** A value of a row: allowed on the page, nowhere else. */
const CANARY = 'canary-7d20@example.com'
const pg17 = serverFor(17)

let w: McpWorld
let browser: Browser
let context: BrowserContext
let page: Page
let staging = ''
/** Every address the browser asked for or showed. */
const addresses: string[] = []

/** While set, a read of rows does not reach the server: a slow line. */
let holdQueries: Promise<void> | undefined

async function route(ctx: BrowserContext): Promise<void> {
  await ctx.route('**/*', async (r) => {
    const request = r.request()
    if (!request.url().startsWith(`${ORIGIN}/`)) {
      await r.abort()
      return
    }
    addresses.push(request.url())
    if (request.method() === 'POST' && request.url().endsWith('/queries')) await holdQueries
    const body = request.postDataBuffer()
    const served = await w.app.request(request.url(), {
      method: request.method(),
      headers: await request.allHeaders(),
      ...(body === null ? {} : { body }),
    })
    const out: Record<string, string> = {}
    served.headers.forEach((value, name) => {
      if (name !== 'set-cookie') out[name] = value
    })
    const cookies = served.headers.getSetCookie()
    if (cookies.length > 0) out['set-cookie'] = cookies.join('\n')
    await r.fulfill({
      status: served.status,
      headers: out,
      body: Buffer.from(await served.arrayBuffer()),
    })
  })
}

async function visit(path: string): Promise<void> {
  await page.goto(`${ORIGIN}${path}`)
  await page.locator('main').waitFor()
  await page.waitForLoadState('networkidle')
}

async function shot(name: string): Promise<void> {
  if (TOUR_DIR === undefined) return
  await mkdir(TOUR_DIR, { recursive: true })
  await writeFile(`${TOUR_DIR}/${name}.png`, await page.screenshot())
}

const tables = () => page.getByRole('list', { name: 'Tables of this database' })
const grid = () => page.getByRole('grid', { name: 'Rows of the object' })

/** How many reads of `letters` the database is executing right now, asked of the database itself. */
function slowReads(): Promise<number> {
  return withSuperuser(pg17, w.ids.stagingDatabase, async (c) => {
    const { rows } = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'active'
          AND pid <> pg_backend_pid() AND query LIKE '%FROM "public"."letters"%'`,
    )
    return rows[0]?.n ?? -1
  })
}

/** Opens the table of long texts by a link (which reads nothing) and asks for a text inside them. */
async function startSlowRead(): Promise<void> {
  await visit(`${staging}/data?object=${encodeURIComponent('["table","public","letters"]')}`)
  await page.getByRole('button', { name: 'Filter rows' }).click()
  await page.getByRole('combobox', { name: 'Column' }).click()
  await page.getByRole('option', { name: 'body' }).click()
  await page.getByRole('combobox', { name: 'Operator' }).click()
  await page.getByRole('option', { name: 'Matches, ignoring case' }).click()
  await page.getByRole('textbox', { name: 'Value' }).fill('%zz%')
  await page.getByRole('button', { name: 'Add filter' }).click()
  expect(await slowReads()).toBe(0)
  await page.getByRole('button', { name: 'Read rows' }).click()
}

/** The events of the reads of rows, as their stored JSON text. */
async function readEvents(): Promise<string[]> {
  await w.settled()
  const { rows } = await w.db.asSuperuser((c) =>
    c.query<{ event: unknown }>(
      "SELECT event FROM audit.audit_events WHERE action = 'data.read' ORDER BY seq",
    ),
  )
  return rows.map((r) => (typeof r.event === 'string' ? r.event : JSON.stringify(r.event)))
}

beforeAll(async () => {
  const web = await loadWebAssets([WEB_DIST])
  if (web === undefined) {
    throw new Error('the Web App is not built: run `bun run --cwd apps/web build` first')
  }
  w = await mcpWorld('exdb_e2e_data', { web })
  staging = `/t/${w.ids.slug}/platform/staging`
  await runAsSuperuser(pg17, w.ids.stagingDatabase, [
    'CREATE TABLE public.customers (id bigint PRIMARY KEY, email text NOT NULL, city text, joined timestamptz NOT NULL)',
    `INSERT INTO public.customers
       SELECT n, CASE WHEN n = 3 THEN '${CANARY}' ELSE 'person' || n || '@example.com' END,
              (ARRAY['Berlin', 'Hamburg', 'Wien', NULL])[1 + n % 4],
              timestamptz '2026-01-01 08:00:00.123456+00' + n * interval '1 hour'
         FROM generate_series(1, 500) n`,
    'CREATE TABLE public.orders (id bigint PRIMARY KEY, customer_id bigint NOT NULL REFERENCES public.customers (id), status text NOT NULL, total numeric(10,2) NOT NULL, details jsonb NOT NULL)',
    `INSERT INTO public.orders
       SELECT n, 1 + n % 500, (ARRAY['paid', 'open', 'canceled'])[1 + n % 3], n % 900 + 0.5,
              jsonb_build_object('items', n % 7)
         FROM generate_series(1, 200000) n`,
    'CREATE INDEX orders_customer ON public.orders (customer_id)',
    "CREATE VIEW public.open_orders AS SELECT * FROM public.orders WHERE status = 'open'",
    // 400 values of 20 MB each, small on disk: a filter that looks inside them reads for far longer
    // than a test waits, so only a cancel (or the time limit) ends it.
    'CREATE TABLE public.letters (id integer PRIMARY KEY, body text NOT NULL)',
    "INSERT INTO public.letters VALUES (1, repeat('a', 20000000))",
    'INSERT INTO public.letters SELECT n, body FROM public.letters, generate_series(2, 400) n',
    'ANALYZE',
  ])

  // A schema read is reused for 30 s: wait until the one from before the new tables is too old.
  const objects = `/api/v1/targets/${encodeURIComponent(`${w.ids.slug}/platform/staging`)}/schema/objects?kinds=table`
  await vi.waitFor(
    async () => {
      const read = await w.owner.browser.call('GET', objects)
      expect(read.text).toContain('customers')
    },
    { timeout: 45_000, interval: 1_000 },
  )

  browser = await chromium.launch({ headless: true })
  context = await browser.newContext({
    viewport: DESKTOP,
    deviceScaleFactor: TOUR_DIR === undefined ? 1 : 2,
    reducedMotion: 'reduce',
  })
  await route(context)
  page = await context.newPage()
  page.setDefaultTimeout(10_000)
  page.on('framenavigated', (frame) => addresses.push(frame.url()))
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable', { enableUI: false })
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  await cdp.send('WebAuthn.addCredential', {
    authenticatorId,
    credential: w.owner.authenticator.forVirtualAuthenticator(RP_ID),
  })
  await page.goto(`${ORIGIN}/login`)
  await page.click('#passkey-sign-in')
  await page.waitForURL(`${ORIGIN}/account`)
  await page.locator('main').waitFor()
}, 300_000)

afterAll(async () => {
  await browser?.close()
  await w?.stop()
})

describe('the data page', () => {
  it('opens from the rail, reads a chosen table and filters by a cell', async () => {
    await visit(staging)
    await page.locator('a[href$="/platform/staging/data"]').first().click()
    await tables().waitFor()
    // The server reads no plain view, so the page offers none.
    expect(await tables().getByRole('button').allInnerTexts()).not.toContainEqual(
      expect.stringContaining('open_orders'),
    )
    // The rail lies over the page while the pointer rests on it.
    await page.mouse.move(900, 900)
    expect(await readEvents()).toHaveLength(0)
    await shot('desktop-light-1-choose')

    await tables()
      .getByRole('button', { name: /^customers/ })
      .click()
    await grid().waitFor()
    await grid().getByText(CANARY).click()
    await shot('desktop-light-2-rows')
    await page.getByRole('button', { name: 'Filter by this value' }).click()
    await page.getByText('1 row loaded, 4 columns').waitFor()
    await shot('desktop-light-3-filtered')

    // Exact to the microsecond: the value of a cell finds its own row again.
    await grid().getByText('2026-01-01T11:00:00.123456Z').click()
    await page.getByRole('button', { name: 'Filter by this value' }).click()
    await expect
      .poll(async () => (await readEvents()).length, { timeout: 10_000 })
      .toBeGreaterThanOrEqual(3)
    await page.getByText('1 row loaded, 4 columns').waitFor()
  })

  it('says what a read costs before it is made', async () => {
    await visit(`${staging}/data`)
    await tables()
      .getByRole('button', { name: /^orders/ })
      .click()
    await grid().getByText('canceled').first().click()
    await page.getByRole('button', { name: 'Filter by this value' }).click()
    await page.getByText('100 rows loaded, 5 columns').waitFor()
    await page.getByRole('button', { name: 'What does this read cost?' }).click()
    await page.getByText('An estimate of the database.').waitFor()
    await page.getByText(/^About [0-9,]+ rows match\.$/).waitFor()
    await shot('desktop-light-5-cost')
  })

  it('opens the object a person presses in the schema browser', async () => {
    await visit(`${staging}/schema/tables`)
    await page.getByRole('button', { name: 'customers' }).click()
    await page.getByRole('tab', { name: 'Rows' }).waitFor()
    expect(new URL(page.url()).searchParams.get('object')).toBe('["table","public","customers"]')
  })

  it('ends a read that takes too long on the database', async () => {
    await startSlowRead()
    // It runs on the database, and goes on running, before anybody cancels it.
    await expect.poll(slowReads, { timeout: 10_000 }).toBe(1)
    await page.getByRole('button', { name: 'Cancel this read' }).click()
    await page.getByText('The read was canceled. No rows were returned.').waitFor()
    await expect.poll(slowReads, { timeout: 5_000 }).toBe(0)
    await shot('desktop-light-4-canceled')
  })

  it('holds a cancel that is pressed long before the read begins', async () => {
    let begin = () => {}
    const held = new Promise<void>((resolve) => {
      begin = resolve
    })
    holdQueries = held
    try {
      await startSlowRead()
      await page.getByRole('button', { name: 'Cancel this read' }).click()
      await page.getByText('The server is not running this read yet').waitFor()
      await shot('desktop-light-4-cancel-waiting')
      // Longer than a person or a slow line would need: the cancel is not given up.
      await new Promise((resolve) => setTimeout(resolve, 5_000))
      expect(await slowReads()).toBe(0)
    } finally {
      holdQueries = undefined
      begin()
    }
    await page.getByText('The read was canceled. No rows were returned.').waitFor()
    await expect.poll(slowReads, { timeout: 5_000 }).toBe(0)
  })

  it('ends a read on the database when the page is left', async () => {
    await startSlowRead()
    await expect.poll(slowReads, { timeout: 10_000 }).toBe(1)
    await page.locator('a[href$="/platform/staging/schema"]').first().click()
    await page.mouse.move(900, 900)
    await expect.poll(slowReads, { timeout: 10_000 }).toBe(0)
  })

  it('looks right in the dark and on a phone', async () => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
    await visit(`${staging}/data`)
    await tables()
      .getByRole('button', { name: /^orders/ })
      .click()
    await grid().waitFor()
    await shot('desktop-dark-1-rows')
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
    await page.setViewportSize(PHONE)
    await visit(`${staging}/data`)
    await shot('phone-1-choose')
    await tables()
      .getByRole('button', { name: /^orders/ })
      .click()
    await grid().waitFor()
    // The list has stepped aside, and nothing is wider than the screen.
    expect(await tables().isVisible()).toBe(false)
    expect(await page.evaluate<number>('document.documentElement.scrollWidth')).toBeLessThanOrEqual(
      PHONE.width,
    )
    await shot('phone-2-rows')
    await grid().scrollIntoViewIfNeeded()
    await shot('phone-3-grid')
    await page.setViewportSize(DESKTOP)
  })

  it('records each read with who and where, and no value of a row anywhere', async () => {
    const events = await readEvents()
    expect(events.length).toBeGreaterThanOrEqual(5)
    for (const event of events) {
      expect(event).toContain(w.ids.stagingTarget)
      expect(event).not.toContain(CANARY)
    }
    expect(addresses.join('\n')).not.toMatch(/canary-7d20/)
    expect(w.logLines.join('\n')).not.toMatch(/canary-7d20/)
    await page.goBack().catch(() => undefined)
    expect(page.url()).not.toMatch(/canary-7d20/)
  })
})
