/**
 * Example: sign in to the walkthrough lab and take a screenshot of the main
 * pages (README.md in this directory).
 *
 *   node tooling/dev/walkthrough/screenshot.ts [who] [out-dir] [path ...]
 *   node tooling/dev/walkthrough/screenshot.ts owner /tmp/shots / /targets /access/people
 *
 * Defaults: `owner`, `.exdb-walkthrough/screenshots`, and the overview, the
 * databases, the staging target, its schema, the plans and the people. Runs
 * under Node 24 or Bun; Playwright comes from `loadPlaywright` (lib.ts).
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { loadPlaywright, STATE_DIR } from './lib.ts'
import { signIn } from './login.ts'

const [who = 'owner', out = join(STATE_DIR, 'screenshots'), ...given] = process.argv.slice(2)
const paths =
  given.length > 0
    ? given
    : [
        '/',
        '/targets',
        '/t/demo/app/staging',
        '/t/demo/app/staging/schema',
        '/changes/plans',
        '/access/people',
      ]

mkdirSync(out, { recursive: true })
const browser = await loadPlaywright().chromium.launch()
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'reduce',
  })
  const page = await context.newPage()
  await signIn(page, who)
  for (const path of paths) {
    await page.goto(new URL(path, page.url()).href)
    await page.locator('main').waitFor()
    await page.waitForLoadState('networkidle')
    const name = path === '/' ? 'overview' : path.replace(/^\//, '').replace(/[^a-z0-9]+/gi, '-')
    const file = join(out, `${who}-${name}.png`)
    await page.screenshot({ path: file })
    console.log(file)
  }
} finally {
  await browser.close()
}
