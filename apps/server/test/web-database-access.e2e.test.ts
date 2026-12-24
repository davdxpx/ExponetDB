import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { runAsSuperuser, serverFor } from '@exponetdb/testkit'
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadWebAssets } from '../src/composition/access.ts'
import { type McpWorld, mcpWorld } from './support/mcp-int-world.ts'
import { ORIGIN, RP_ID } from './support/node-world.ts'

/**
 * The page "Database access" in a real browser, over a real PostgreSQL: roles, policies, a view
 * that leads around them and a role whose name carries markup. What the page says is compared with
 * what the database was built to be, in both themes and at the width of a phone.
 */
const WEB_DIST = fileURLToPath(new URL('../../web/dist/', import.meta.url))
const SHOTS = fileURLToPath(new URL('../test-results/web-database-access/', import.meta.url))
const AXE_SOURCE = readFileSync(
  createRequire(new URL('../../web/package.json', import.meta.url)).resolve('axe-core/axe.min.js'),
  'utf8',
)
const HOSTILE = 'shop_<script>alert(1)</script>\u202E'
const ROLES = [
  'shop_owner',
  'shop_app',
  'shop_reports',
  'shop_support',
  'shop_importer',
  HOSTILE,
] as const

const pg17 = serverFor(17)
let w: McpWorld
let browser: Browser
let context: BrowserContext
let page: Page
let rolesMade = false
const problems: string[] = []

/** Roles belong to the whole server: what they own and hold in the database goes first. */
async function dropRoles(): Promise<void> {
  const names = ROLES.map((r) => `"${r}"`).join(', ')
  await runAsSuperuser(pg17, w.ids.stagingDatabase, [`DROP OWNED BY ${names} CASCADE`])
  await runAsSuperuser(pg17, w.ids.productionDatabase, [`DROP OWNED BY ${names} CASCADE`])
  await runAsSuperuser(pg17, 'postgres', [`DROP ROLE ${names}`])
}

async function route(ctx: BrowserContext): Promise<void> {
  await ctx.route(`${ORIGIN}/**`, async (r) => {
    const request = r.request()
    const body = request.postDataBuffer()
    const served = await w.app.request(request.url(), {
      method: request.method(),
      headers: await request.allHeaders(),
      ...(body === null ? {} : { body }),
    })
    const headers: Record<string, string> = {}
    served.headers.forEach((value, name) => {
      if (name !== 'set-cookie') headers[name] = value
    })
    const cookies = served.headers.getSetCookie()
    if (cookies.length > 0) headers['set-cookie'] = cookies.join('\n')
    await r.fulfill({
      status: served.status,
      headers,
      body: Buffer.from(await served.arrayBuffer()),
    })
  })
}

const base = (): string => `${ORIGIN}/t/${w.ids.slug}/platform/staging`

/** axe-core against WCAG 2.2 AA; no rule is disabled. */
async function violations(): Promise<string[]> {
  const found = (await page.evaluate(
    `axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] })
      .then((r) => r.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target + ' ' + n.failureSummary) })))`,
  )) as { id: string; nodes: string[] }[]
  return found.map((v) => `${v.id}: ${v.nodes.join(' | ')}`)
}

/**
 * The colors move to a new theme; they are measured and pictured where they end. An animation that
 * the page cancels meanwhile (a new style, an element that goes) rejects its `finished`: that is an
 * end too, and what replaced it is waited for. One that never ends is not.
 */
async function settled(): Promise<void> {
  await page.evaluate(`(async () => {
    const running = () => document.getAnimations().filter((a) =>
      a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime))
    for (let now = running(); now.length > 0; now = running()) {
      await Promise.allSettled(now.map((a) => a.finished))
    }
  })()`)
}

/** The page scrolls inside the shell: a window as tall as the page shows all of it in one picture. */
async function picture(file: string, width: number): Promise<void> {
  const height = (await page.evaluate("document.querySelector('main').scrollHeight")) as number
  await page.setViewportSize({ width, height: Math.min(height + 120, 8_000) })
  await page.screenshot({ path: `${SHOTS}${file}.png` })
}

/** Pictures in both themes and at the width of a phone, where nothing may stick out sideways. */
async function look(name: string): Promise<void> {
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 1280, height: 900 })
    await settled()
    expect(await violations(), `${name}, ${theme}`).toEqual([])
    await picture(`${name}-${theme}`, 1280)
  }
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 390, height: 844 })
  await settled()
  expect(
    await page.evaluate(
      "(() => { const m = document.querySelector('main'); return m.scrollWidth - m.clientWidth })()",
    ),
    `${name}, phone`,
  ).toBeLessThanOrEqual(0)
  await picture(`${name}-phone`, 390)
  await page.setViewportSize({ width: 1280, height: 900 })
}

beforeAll(async () => {
  const web = await loadWebAssets([WEB_DIST])
  if (web === undefined) {
    throw new Error('the Web App is not built: run `bun run --cwd apps/web build` first')
  }
  await mkdir(SHOTS, { recursive: true })
  w = await mcpWorld('exdb_e2e_access', { web })
  await runAsSuperuser(pg17, 'postgres', [
    'CREATE ROLE shop_owner NOLOGIN',
    'CREATE ROLE shop_app LOGIN',
    'CREATE ROLE shop_reports LOGIN',
    'CREATE ROLE shop_support LOGIN',
    'CREATE ROLE shop_importer LOGIN BYPASSRLS',
    `CREATE ROLE "${HOSTILE}" LOGIN`,
    'GRANT shop_owner TO shop_support WITH INHERIT FALSE, SET TRUE',
  ])
  rolesMade = true
  await runAsSuperuser(pg17, w.ids.stagingDatabase, [
    'CREATE TABLE public.orders (id bigint PRIMARY KEY, shop text, total numeric)',
    'CREATE TABLE public.customers (id bigint PRIMARY KEY, shop text, email text)',
    'ALTER TABLE public.orders OWNER TO shop_owner',
    'ALTER TABLE public.customers OWNER TO shop_owner',
    'ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY',
    'ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY',
    'CREATE POLICY own_shop ON public.orders USING (shop = current_user)',
    'CREATE POLICY own_customers ON public.customers USING (shop = current_user)',
    'CREATE VIEW public.revenue AS SELECT shop, sum(total) AS total FROM public.orders GROUP BY shop',
    'ALTER VIEW public.revenue OWNER TO shop_owner',
    'GRANT SELECT, INSERT, UPDATE ON public.orders, public.customers TO shop_app',
    'GRANT SELECT (id, shop) ON public.customers TO shop_reports',
    'GRANT SELECT ON public.revenue TO shop_reports',
    'GRANT SELECT, INSERT ON public.orders TO shop_importer',
    `GRANT SELECT ON public.orders TO "${HOSTILE}"`,
  ])

  // The same shop, with what people forget: a policy, a grant, and a view of another owner.
  await runAsSuperuser(pg17, w.ids.productionDatabase, [
    'CREATE TABLE public.orders (id bigint PRIMARY KEY, shop text, total numeric)',
    'CREATE TABLE public.customers (id bigint PRIMARY KEY, shop text, email text)',
    'CREATE TABLE public.refunds (id bigint PRIMARY KEY)',
    'ALTER TABLE public.orders OWNER TO shop_owner',
    'ALTER TABLE public.customers OWNER TO shop_owner',
    'ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY',
    'CREATE POLICY own_shop ON public.orders USING (true)',
    'CREATE VIEW public.revenue WITH (security_invoker) AS SELECT shop, sum(total) AS total FROM public.orders GROUP BY shop',
    'ALTER VIEW public.revenue OWNER TO shop_owner',
    'GRANT SELECT, INSERT, UPDATE, DELETE ON public.orders, public.customers TO shop_app',
    'GRANT SELECT ON public.revenue, public.orders TO shop_reports',
    'GRANT SELECT, INSERT ON public.orders TO shop_importer',
    `GRANT SELECT ON public.orders TO "${HOSTILE}"`,
  ])

  browser = await chromium.launch({ headless: true })
  context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 2,
  })
  await context.addInitScript({ content: AXE_SOURCE })
  await route(context)
  page = await context.newPage()
  page.on('pageerror', (e) => problems.push(e.message))
  page.on('dialog', (d) => {
    problems.push(`dialog: ${d.message()}`)
    void d.dismiss()
  })
  page.on('console', (m) => {
    if (/Content.Security.Policy/i.test(m.text())) problems.push(m.text())
  })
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
}, 300_000)

afterAll(async () => {
  await browser?.close()
  if (rolesMade) await dropRoles()
  await w?.stop()
})

describe('the page "Database access" over a real database', () => {
  it('names who gets past the policies, and leads to a role and a table', async () => {
    await page.goto(`${base()}/access`)
    const out = page.locator('[data-roles="standouts"]')
    await out.waitFor()
    const line = (role: string) =>
      out.locator('> li', { has: page.getByText(role, { exact: true }) }).first()
    expect(await line('shop_importer').textContent()).toContain('Ignores every row policy')
    expect(await line('shop_owner').textContent()).toContain(
      'Owns tables whose policies do not hold the owner (2)',
    )
    expect(await line('shop_support').textContent()).toContain('after SET ROLE shop_owner')
    // The view reads as its owner, so the role behind the reports sees every shop.
    const around = page.locator('[data-roles="elsewhere"]')
    expect(await around.textContent()).toContain('shop_reports')
    expect(await around.textContent()).toContain('Sees rows of 1 table past its policies')
    // A role whose name carries markup is text, with its invisible character named.
    await page.getByRole('searchbox', { name: 'Find a role' }).fill('<script>')
    await page.getByRole('table').getByText('⟨U+202E⟩').waitFor()
    expect(await page.locator('script:not([src])').count()).toBe(0)
    await page.getByRole('searchbox', { name: 'Find a role' }).fill('')
    await look('all-roles')

    await page.getByRole('table').getByRole('link', { name: 'shop_reports' }).click()
    await page.getByRole('heading', { name: 'Role shop_reports' }).waitFor()
    await page.locator('[data-list="past"]').waitFor()
    expect(await page.locator('[data-list="past"]').textContent()).toContain(
      'public.revenue shows rows of public.orders',
    )
    expect(await page.getByRole('table').first().textContent()).toContain('SELECT (id, shop)')
    await look('one-role')

    await page.locator('[data-list="past"]').getByRole('link', { name: 'public.orders' }).click()
    await page.getByRole('heading', { name: 'Who can use public.orders' }).waitFor()
    const reach = page.locator('[data-roles="reach"]')
    await reach.waitFor()
    expect(await reach.textContent()).toContain('policy own_shop')
    expect(await page.getByRole('table', { name: 'Views' }).textContent()).toContain(
      'public.revenue',
    )
    await look('one-table')
    expect(problems).toEqual([])
  })

  it('measures colors where they end, also when the page cancels a change of them', async () => {
    await page.evaluate(`
      const fade = (ms) => document.body.animate([{ opacity: 0.5 }, { opacity: 1 }], ms)
      const first = fade(60_000)
      fade({ duration: 100, iterations: Infinity }).id = 'endless'
      setTimeout(() => {
        first.cancel()
        fade(200).finished.then(() => { window.replaced = true })
      }, 100)
    `)
    await settled()
    expect(await page.evaluate('window.replaced')).toBe(true)
    await page.evaluate("document.getAnimations().find((a) => a.id === 'endless').cancel()")
  })

  it('compares two environments and says first what one of them does not protect', async () => {
    await page.goto(`${base()}/access`)
    await page
      .locator('main')
      .getByRole('link', { name: 'Compare the access of two environments' })
      .click()
    await page.waitForURL(`${base()}/access/compare`)
    await page
      .locator('[data-compare-picker]')
      .getByRole('link', { name: /production/ })
      .click()
    await page
      .getByRole('heading', {
        name: 'Row security is off in production for 1 table that has it in staging',
      })
      .waitFor()
    const entry = (list: string, name: string) =>
      page
        .locator(`[data-list="${list}"] > li`, {
          has: page.locator('p').first().getByText(name, { exact: true }),
        })
        .first()
    const text = async (list: string, name: string) =>
      (await entry(list, name).innerText()).replace(/\s+/g, ' ')
    expect(await text('roles', 'shop_reports')).toContain(
      'Reads public.orders staging Past the policies by another way production The policies decide',
    )
    expect(await text('relations', 'public.customers')).toContain(
      'Row security staging On production Off',
    )
    expect(await text('relations', 'public.orders')).toContain(
      'Policy own_shop is not the same: condition',
    )
    expect(await page.locator('main').innerText()).not.toContain('current_user')
    expect(await page.locator('[data-list="one-side"]').innerText()).toContain('public.refunds')
    expect(await page.locator('[data-list="found"]').innerText()).toContain(
      '1 role reads past the policies of a table in staging, but not of that table in production',
    )
    const leavesOpen = page.getByRole('link', { name: /^Not everything can be compared/ })
    await leavesOpen.click()
    await page.locator('#not-compared').getByRole('heading').waitFor()
    expect(new URL(page.url()).hash).toBe('#not-compared')
    expect(await page.locator('[data-list="limits"]').isVisible()).toBe(true)
    await look('comparison')
    expect(problems).toEqual([])
  })

  it('is reached from the detail of a table and from the page of the roles', async () => {
    await page.goto(`${base()}/schema/roles`)
    await page.locator('main').getByRole('link', { name: 'Database access' }).click()
    await page.waitForURL(`${base()}/access`)
    await page.goto(`${base()}/access?relation=public.gone`)
    await page.getByText('NOT_FOUND').first().waitFor()
    expect(problems).toEqual([])
  })
})
