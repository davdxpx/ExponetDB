/**
 * A smoke walk of the walkthrough lab (README.md in this directory): signs
 * each named person in with Playwright and visits the main pages, records
 * per page the final URL, the page heading, the shown alerts, the failed
 * `/api/v1` reads and the browser console errors, and takes a screenshot.
 *
 *   node tooling/dev/walkthrough/walk.ts [--out <dir>] [--who owner,admin,...] [--password] [path ...]
 *
 * Defaults: every person of identities.json, `.exdb-walkthrough/walk/`, and
 * the pages in `PAGES`. `--password` signs in with password and TOTP instead
 * of the passkey. Writes `<out>/report.json` and prints one line per page.
 * Exits 1 when a page did not render (no `main`) or redirected to /login.
 * A refused read (HTTP 403 for a person without the permission) is
 * recorded, not a failure: it is what the role should see.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadPlaywright, readIdentities, STATE_DIR } from './lib.ts'
import { signIn } from './login.ts'

export const PAGES = [
  '/',
  '/targets',
  '/t/demo/app/staging',
  '/t/demo/app/staging/migrations',
  '/t/demo/app/staging/schema',
  '/t/demo/app/production',
  '/changes/plans',
  '/changes/operations',
  '/approvals',
  '/infrastructure/clusters',
  '/infrastructure/servers',
  '/access/people',
  '/audit',
  '/settings/installation',
  '/account/security',
] as const

const args = process.argv.slice(2)
const option = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`)
  if (at < 0) return undefined
  const value = args[at + 1]
  args.splice(at, 2)
  return value
}
const out = option('out') ?? join(STATE_DIR, 'walk')
const whoList = option('who')
const passwordAt = args.indexOf('--password')
const method = passwordAt < 0 ? 'passkey' : 'password'
if (passwordAt >= 0) args.splice(passwordAt, 1)
const people = whoList?.split(',') ?? Object.keys(readIdentities().identities)
const pages = args.length > 0 ? args : [...PAGES]

interface PageResult {
  who: string
  path: string
  finalPath: string
  ms: number
  heading: string
  alerts: string[]
  failedReads: string[]
  consoleErrors: string[]
  screenshot: string
  ok: boolean
}

mkdirSync(out, { recursive: true })
const results: PageResult[] = []
const browser = await loadPlaywright().chromium.launch()
try {
  for (const who of people) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      reducedMotion: 'reduce',
    })
    // biome-ignore lint/suspicious/noExplicitAny: Playwright is loaded at run time without its types.
    const page = (await context.newPage()) as any
    const failedReads: string[] = []
    const consoleErrors: string[] = []
    page.on('response', (r: { url(): string; status(): number }) => {
      const url = new URL(r.url())
      if (url.pathname.startsWith('/api/') && r.status() >= 400) {
        failedReads.push(`${r.status()} ${url.pathname}`)
      }
    })
    page.on('console', (m: { type(): string; text(): string }) => {
      if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200))
    })
    const started = Date.now()
    await signIn(page, who, { method })
    console.log(`${who}: signed in with ${method} in ${Date.now() - started} ms`)
    for (const path of pages) {
      failedReads.length = 0
      consoleErrors.length = 0
      const t = Date.now()
      await page.goto(new URL(path, page.url()).href)
      const rendered = await page
        .locator('main')
        .waitFor({ timeout: 15_000 })
        .then(() => true)
        .catch(() => false)
      await page.waitForLoadState('networkidle').catch(() => undefined)
      const finalPath = new URL(page.url()).pathname
      const heading = rendered
        ? (
            (await page
              .locator('main h1')
              .first()
              .textContent({ timeout: 2_000 })
              .catch(() => '')) ?? ''
          ).trim()
        : ''
      const alerts = rendered
        ? (await page.locator('main [role="alert"]').allTextContents())
            .map((a: string) => a.trim().slice(0, 160))
            .filter((a: string) => a !== '')
        : []
      const name = path === '/' ? 'overview' : path.replace(/^\//, '').replace(/[^a-z0-9]+/gi, '-')
      const screenshot = join(out, `${who}-${name}.png`)
      await page.screenshot({ path: screenshot })
      const ok = rendered && !finalPath.startsWith('/login')
      const result: PageResult = {
        who,
        path,
        finalPath,
        ms: Date.now() - t,
        heading,
        alerts,
        failedReads: [...new Set(failedReads)],
        consoleErrors: [...new Set(consoleErrors)],
        screenshot,
        ok,
      }
      results.push(result)
      const notes = [
        ...result.failedReads.map((f) => `api ${f}`),
        ...(alerts.length > 0 ? [`alert "${alerts[0]}"`] : []),
      ]
      console.log(
        `  ${ok ? 'ok  ' : 'FAIL'} ${path.padEnd(34)} ${String(result.ms).padStart(5)} ms  ${heading.slice(0, 40).padEnd(40)} ${notes.join('; ')}`,
      )
    }
    await context.close()
  }
} finally {
  await browser.close()
}
writeFileSync(join(out, 'report.json'), `${JSON.stringify(results, null, 2)}\n`)
const failed = results.filter((r) => !r.ok)
console.log(
  `${results.length - failed.length}/${results.length} pages rendered; report ${join(out, 'report.json')}`,
)
process.exitCode = failed.length > 0 ? 1 : 0
