/**
 * The break-glass v2 end-to-end walk (maturation BG-UI) on the walkthrough
 * lab: the night responder of walkthrough UXT-4, now with a way through.
 *
 * 1. Staging is stopped (`docker stop exdb-lab-walk-staging`).
 * 2. The owner plans a production hotfix (REST, a new bundle): denied by
 *    `migration.staging-evidence`, which break-glass can override.
 * 3. In the Web App the owner opens the plan, sees the break-glass panel,
 *    activates in degraded mode (no channel configured), re-plans under the
 *    grant and applies the new plan with a fresh proof.
 * 4. The admin sees the banner, approves the plan; it applies and verifies.
 * 5. The owner revokes the grant from the banner; the admin acknowledges
 *    and records the review on the grant page.
 *
 * Every step is a screenshot in `--out` (default
 * `.exdb-walkthrough/break-glass`). Lab only: nothing else is contacted.
 *
 *   bun tooling/dev/walkthrough/break-glass-e2e.ts [--out dir] [--keep-staging-down]
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  identity,
  loadPlaywright,
  type PageLike,
  readJson,
  STACK_FILE,
  STATE_DIR,
  sessionOf,
} from './lib.ts'
import { reauth, signIn } from './login.ts'

const args = process.argv.slice(2)
const outAt = args.indexOf('--out')
const OUT = outAt === -1 ? join(STATE_DIR, 'break-glass') : (args[outAt + 1] as string)
mkdirSync(OUT, { recursive: true })
const stack = readJson<{ targets: Record<string, string> }>(STACK_FILE)
if (stack === undefined) throw new Error('no lab: run tooling/dev/walkthrough/up.sh first')
const PROD = stack.targets['production'] ?? 'demo/app/production'
const origin = identity('owner').origin
/** The Playwright page methods this walk uses beyond `PageLike`. */
interface Page extends PageLike {
  $(selector: string): Promise<{ fill(v: string): Promise<void>; click(): Promise<void> } | null>
  evaluate<T, A = undefined>(fn: (arg: A) => T, arg?: A): Promise<T>
  reload(): Promise<unknown>
  waitForTimeout(ms: number): Promise<void>
}
const log: string[] = []
const say = (line: string): void => {
  log.push(line)
  console.log(line)
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
function ulid(): string {
  let time = Date.now()
  let head = ''
  for (let i = 0; i < 10; i++) {
    head = CROCKFORD[time % 32] + head
    time = Math.floor(time / 32)
  }
  let tail = ''
  for (let i = 0; i < 16; i++) tail += CROCKFORD[Math.floor(Math.random() * 32)]
  return head + tail
}

const docker = (...a: string[]): string => execFileSync('docker', a, { encoding: 'utf8' }).trim()

// ----- 1. staging down, 2. a denied production hotfix -----
say('1. stopping the lab staging database')
docker('stop', 'exdb-lab-walk-staging')

const owner = await sessionOf('owner')
const ownerPk = identity('owner').passkey
const id = ulid()
const name = 'hotfix-orders-note'
// A column of its own per run, so the walk can run again on the same lab.
const column = `support_note_${id.slice(-6).toLowerCase()}`
const bundle = {
  directory: `${id}_${name}`,
  files: {
    'migration.yaml': [
      'schema: exponetdb.migration/v1',
      `id: ${id}`,
      `name: ${name}`,
      'description: "Hotfix: a note column on orders for the support team."',
      'dependsOn: []',
      'execution:',
      '  transactional: true',
      'compatibility:',
      '  declared: additive',
      'verification:',
      '  expectations: auto',
      '  runtimeChecks: verify.sql',
      '',
    ].join('\n'),
    'up.sql': `ALTER TABLE public.orders ADD COLUMN ${column} text;\n`,
    'verify.sql': `-- check: the column exists\nSELECT count(*) = 1 AS ok FROM pg_catalog.pg_attribute WHERE attrelid = 'public.orders'::regclass AND attname = '${column}' AND NOT attisdropped;\n`,
  },
}
await owner.reauth(ownerPk)
const denied = await owner.call(
  'POST',
  `/api/v1/targets/${encodeURIComponent(PROD)}/migrations/plans`,
  {
    bundles: [bundle],
    defaults: {
      lockTimeout: '5s',
      statementTimeout: '15m',
      role: 'migrator',
      searchPath: ['public'],
    },
  },
)
say(
  `2. production hotfix plan: HTTP ${denied.status} ${denied.body?.id ?? ''} decision=${denied.body?.decision ?? denied.body?.code}`,
)
if (denied.body?.id === undefined) throw new Error(`no plan: ${denied.text.slice(0, 400)}`)
const deniedPlan = String(denied.body.id)

// ----- the browser part -----
const pw = loadPlaywright()
const browser = await pw.chromium.launch()
const desktop = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }
const ownerContext = await browser.newContext(desktop)
const ownerPage = (await ownerContext.newPage()) as Page
await signIn(ownerPage, 'owner')
let n = 3
async function shot(page: PageLike, what: string): Promise<void> {
  const file = join(OUT, `${String(n).padStart(2, '0')}-${what}.png`)
  n += 1
  await page.screenshot({ path: file, fullPage: false })
  say(`   screenshot ${file}`)
}

say('3. the owner opens the denied plan')
await ownerPage.goto(`${origin}/changes/plans/${deniedPlan}`)
await ownerPage.waitForSelector('[data-break-glass-panel] button', { timeout: 20_000 })
// The callback runs in the browser; the tooling tsconfig has no DOM lib, so its globals are typed here.
type Doc = { querySelector(selector: string): { scrollIntoView(): void } | null }
await ownerPage.evaluate(() =>
  (globalThis as unknown as { document: Doc }).document
    .querySelector('[data-break-glass-panel]')
    ?.scrollIntoView(),
)
await shot(ownerPage, 'denied-plan-break-glass-available')

say('4. activation in degraded mode')
await ownerPage.click('[data-break-glass-panel] button:has-text("Activate break-glass")')
await ownerPage.waitForSelector('[role="dialog"] >> text=Rules to override')
await ownerPage.fill(
  '[role="dialog"] textarea',
  'Staging is down and orders need a support note column for the outage tonight.',
)
await ownerPage.fill('[role="dialog"] input[maxlength="64"]', 'INC-2026-1205')
await ownerPage.fill('[role="dialog"] input[type="number"]', '2')
await ownerPage.click('[role="dialog"] button[role="checkbox"][id$="-ack"]')
await ownerPage.fill(`[role="dialog"] input[data-typed-target]`, PROD)
await shot(ownerPage, 'activation-dialog-degraded')
await ownerPage.click('[role="dialog"] button[type="submit"]')
await reauth(ownerPage, 'owner', 10_000)
await ownerPage.waitForSelector('[data-activated]', { timeout: 20_000 })
await shot(ownerPage, 'activated')

say('5. re-plan under the grant')
await ownerPage.click('[data-activated] button:has-text("Re-plan under this grant")')
await ownerPage.waitForURL((url) => !url.pathname.endsWith(deniedPlan), { timeout: 20_000 })
const newPlan = new URL(ownerPage.url()).pathname.split('/').pop() as string
await ownerPage.waitForSelector('text=Overridden by break-glass', { timeout: 20_000 })
await shot(ownerPage, 'plan-under-grant')

say('6. apply with a fresh proof')
await ownerPage.click('button:has-text("Apply")')
const typed = await ownerPage.$('[role="alertdialog"] input')
if (typed !== null) await typed.fill(PROD)
await shot(ownerPage, 'apply-confirmation')
await ownerPage.click('[role="alertdialog"] button:has-text("Apply plan")')
await reauth(ownerPage, 'owner', 10_000)
await ownerPage
  .waitForSelector('text=/awaiting.approval|Operation op_/i', { timeout: 20_000 })
  .catch(() => undefined)
await shot(ownerPage, 'applied-awaiting-approval')

say('7. the admin: banner, approval')
const adminContext = await browser.newContext(desktop)
const adminPage = (await adminContext.newPage()) as Page
await signIn(adminPage, 'admin')
await adminPage.goto(`${origin}/`)
await adminPage.waitForSelector('[data-banner="notification"]', { timeout: 30_000 })
await shot(adminPage, 'admin-banner-activation')
// UXT-4 N3: the approver sees the grant's end in the queue and on the plan before approving.
await adminPage.goto(`${origin}/approvals`)
await adminPage.waitForSelector('[data-approval-grant="open"]', { timeout: 20_000 })
await shot(adminPage, 'admin-approvals-grant-end')
await adminPage.goto(`${origin}/changes/plans/${newPlan}`)
await adminPage.waitForSelector(
  '[data-check="break-glass"]:has-text("An approval is accepted only until then")',
  { timeout: 20_000 },
)
await shot(adminPage, 'admin-plan-grant-row')
await adminPage.click('button:has-text("Approve")', { timeout: 20_000 })
const adminTyped = await adminPage.$('[role="alertdialog"] input')
if (adminTyped !== null) await adminTyped.fill(PROD)
await adminPage.click('[role="alertdialog"] button:has-text("Approve plan")')
await reauth(adminPage, 'admin', 10_000)
await adminPage.waitForSelector('text=Approved', { timeout: 20_000 }).catch(() => undefined)
await shot(adminPage, 'admin-approved')

say('8. the operation applies and verifies')
let verified = false
for (let i = 0; i < 90 && !verified; i++) {
  const plan = await owner.call('GET', `/api/v1/plans/${newPlan}`)
  const op = plan.body?.operationId
  if (typeof op === 'string') {
    const read = await owner.call('GET', `/api/v1/operations/${op}`)
    say(
      `   operation ${op}: ${read.body?.state} apply=${read.body?.applyOutcome} verification=${read.body?.verificationOutcome}`,
    )
    if (['succeeded', 'failed', 'verification_failed', 'canceled'].includes(read.body?.state)) {
      verified = read.body?.state === 'succeeded'
      break
    }
  }
  await new Promise((r) => setTimeout(r, 2000))
}
await ownerPage.reload()
await ownerPage.waitForTimeout(2000)
await shot(ownerPage, 'operation-verified')

say('9. the banner for the activator, at 390 px too')
await ownerPage.goto(`${origin}/targets`)
await ownerPage.waitForSelector('[data-banner="mine"]', { timeout: 20_000 }).catch(() => undefined)
await shot(ownerPage, 'owner-banner')
const phone = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
})
const phonePage = (await phone.newPage()) as Page
await signIn(phonePage, 'owner')
await phonePage.goto(`${origin}/settings/break-glass?target=${encodeURIComponent(PROD)}`)
await phonePage.waitForTimeout(2500)
await shot(phonePage, 'phone-390-settings')

say('10. revoke from the banner')
await ownerPage
  .click('[data-banner="mine"] button:has-text("Revoke")', { timeout: 20_000 })
  .catch(() => undefined)
const confirm = await ownerPage.$('[role="alertdialog"] button:has-text("Revoke grant")')
if (confirm !== null) {
  await shot(ownerPage, 'revoke-confirmation')
  await confirm.click()
}
await ownerPage.waitForTimeout(2500)
await shot(ownerPage, 'revoked')

say('11. the admin acknowledges and reviews')
await adminPage.goto(`${origin}/settings/notifications`)
await adminPage.waitForTimeout(2500)
await shot(adminPage, 'admin-inbox')
const grants = await owner.call('GET', `/api/v1/me/break-glass-grants`)
const grantId = grants.body?.items?.[0]?.grantId as string | undefined
if (grantId !== undefined) {
  await adminPage.goto(`${origin}/settings/break-glass/${grantId}`)
  await adminPage.waitForSelector('[data-review-section]', { timeout: 20_000 })
  await shot(adminPage, 'grant-timeline-and-checklist')
  await adminPage.fill(
    '[data-review-section] textarea',
    'Hotfix applied under break-glass while staging was down; staging caught up afterwards. Grant revoked by the activator.',
  )
  await adminPage.click('[data-review-section] button:has-text("Record review")')
  await adminPage.click('[role="alertdialog"] button:has-text("Record review")')
  await reauth(adminPage, 'admin', 10_000)
  await adminPage
    .waitForSelector('text=Review recorded.', { timeout: 20_000 })
    .catch(() => undefined)
  await shot(adminPage, 'reviewed')
}

await browser.close()
if (!args.includes('--keep-staging-down')) docker('start', 'exdb-lab-walk-staging')
say(
  `done: denied plan ${deniedPlan}, plan under grant ${newPlan}, grant ${grantId ?? '?'}, verified=${verified}`,
)
