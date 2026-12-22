import { newUlid } from '@exponetdb/kernel'
import { serverFor, withSuperuser } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bundle, DEFAULTS, type Json } from '../support/mcp-int-world.ts'
import { ServerContainer } from './support/containers.ts'
import { type DrillChange, type DrillWorld, drillWorld, eventually } from './support/drill-world.ts'

/**
 * The Control Store is gone and comes back from a save that is older than the last changes
 * (control-store-runbook.md §4): what the managed databases did meanwhile is missing in it. The
 * databases keep the truth. Nothing may run a second time, no database may be changed on the wrong
 * picture, and the recorded way back (`ledger.reconcile`) must lead to a usable installation.
 */
let d: DrillWorld
let server: ServerContainer
/** At the time of the save: running on staging, and waiting for its approval on production. */
let running: { id: string; change: DrillChange }
let waiting: { id: string; planHash: string; table: string; migrationId: string }
/** Planned, applied and verified after the save: the restored store has never heard of it. */
let forgotten: { id: string; change: DrillChange }

const NOTE = 'Control Store restored from an older save; the target ledger is the truth.'

const call = (method: string, path: string, body?: unknown): Promise<Json> =>
  d.w.owner.browser.call(method, `/api/v1${path}`, body)

/** The sessions since the save are unknown, and so are those a fresh proof replaced: sign in again. */
async function signInAgain(): Promise<void> {
  const { browser, authenticator } = d.w.owner
  const options = await browser.call('POST', '/auth/login/passkey/options', {})
  expect(options.status, options.text).toBe(200)
  const credential = authenticator.assert({
    challenge: options.body.challenge,
    origin: browser.site.origin,
    rpId: browser.site.rpId,
  })
  const signedIn = await browser.call('POST', '/auth/login/passkey', { credential })
  expect(signedIn.status, signedIn.text).toBe(200)
}

async function ended(id: string): Promise<Json['body']> {
  let shown = await call('GET', `/operations/${id}`)
  await eventually(`operation ${id} ends`, async () => {
    shown = await call('GET', `/operations/${id}`)
    expect(shown.status, shown.text).toBe(200)
    return ['succeeded', 'failed', 'verification_failed', 'needs_attention', 'canceled'].includes(
      shown.body.state,
    )
  })
  return shown.body
}

async function approve(operation: { id: string; planHash: string }): Promise<Json> {
  await d.w.owner.reauth()
  return call('POST', `/approvals/${operation.id}/approve`, {
    planHash: operation.planHash,
    acknowledgeSelfApproval: true,
  })
}

const production = (sql: string): Promise<number> =>
  withSuperuser(serverFor(17), d.w.ids.productionDatabase, async (c) =>
    Number((await c.query(sql)).rows[0]?.n),
  )

/** The production database holds the waiting change exactly once. */
async function expectOnceOnProduction(): Promise<void> {
  expect(
    await production(
      `SELECT count(*) AS n FROM pg_catalog.pg_tables WHERE tablename = '${waiting.table}'`,
    ),
  ).toBe(1)
  expect(
    await production(
      `SELECT count(*) AS n FROM exponetdb.schema_migrations WHERE migration_id = '${waiting.migrationId}'`,
    ),
  ).toBe(1)
}

/** Plans and applies the adoption of a target's ledger, with the approval production asks for. */
async function reconcile(target: string): Promise<Json['body']> {
  const planned = await call('POST', `/targets/${target}/ledger/reconcile-plans`, {
    decision: 'adopt_target',
    note: NOTE,
  })
  expect(planned.status, planned.text).toBe(201)
  await d.w.owner.reauth()
  const applied = await call('POST', `/plans/${planned.body.id}/apply`, {})
  expect(applied.status, applied.text).toBe(202)
  if (applied.body.state === 'awaiting_approval') {
    const approved = await approve({ id: applied.body.id, planHash: planned.body.planHash })
    expect(approved.status, approved.text).toBe(200)
  }
  return ended(applied.body.id)
}

beforeAll(async () => {
  d = await drillWorld('exdb_drill_restored')
  server = await ServerContainer.controlStore(d.w.db)
  const { ids, owner } = d.w
  await d.startWorker()
  // On staging first: production asks for the same content applied and verified there.
  const migrationId = newUlid(Date.now())
  const table = `later_${migrationId.toLowerCase()}`
  const files = {
    bundles: [
      bundle({
        id: migrationId,
        name: 'later',
        up: `CREATE TABLE public.${table} (id int PRIMARY KEY);\nGRANT SELECT ON public.${table} TO exponetdb_verifier;\n`,
        verify: `-- check: readable\nSELECT count(*) >= 0 AS ok FROM public.${table};\n`,
      }),
    ],
    defaults: DEFAULTS,
  }
  const staged = await call('POST', `/targets/${ids.stagingTarget}/migrations/plans`, files)
  expect(staged.status, staged.text).toBe(201)
  const onStaging = await call('POST', `/plans/${staged.body.id}/apply`, {})
  expect(await ended(onStaging.body.id)).toMatchObject({ state: 'succeeded' })
  const planned = await call('POST', `/targets/${ids.productionTarget}/migrations/plans`, {
    migrationIds: [migrationId],
    defaults: DEFAULTS,
  })
  expect([planned.status, planned.body.decision], JSON.stringify(planned.body.policyRules)).toEqual(
    [201, 'require'],
  )
  // The drill's own tables on staging are drift, so this needs a person's approval.
  await owner.reauth()
  const asked = await call('POST', `/plans/${planned.body.id}/apply`, {})
  expect(asked.body?.state, asked.text).toBe('awaiting_approval')
  waiting = { id: asked.body.id, planHash: planned.body.planHash, table, migrationId }

  const change = await d.plan()
  const open = await d.closeGate()
  try {
    running = { id: await d.apply(change), change }
    await d.atGate()
    await server.save(d.w.db.name, '/tmp/drill-save.sql')
  } finally {
    await open()
  }

  expect(await d.settle(running.id, change)).toMatchObject({ state: 'succeeded' })
  const approved = await approve(waiting)
  expect(approved.status, approved.text).toBe(200)
  expect(await ended(waiting.id)).toMatchObject({ state: 'succeeded' })
  await expectOnceOnProduction()
  const later = await d.plan({ verify: true })
  forgotten = { id: await d.apply(later), change: later }
  expect(await d.settle(forgotten.id, later)).toMatchObject({ state: 'succeeded' })

  await d.stopWorkers()
  await server.loseAndRestore(d.w.db.name, '/tmp/drill-save.sql')
  await eventually('the API answers from the restored store', async () => {
    const r = await call('GET', '/me')
    return r.status === 401 && r.body.code === 'SESSION_EXPIRED'
  })
  await signInAgain()
  expect((await call('GET', `/operations/${running.id}`)).body.state).toBe('running')
  expect((await call('GET', `/operations/${forgotten.id}`)).status).toBe(404)
  expect((await call('GET', `/operations/${waiting.id}`)).body.state).toBe('awaiting_approval')
})

afterAll(async () => {
  await d?.close()
})

describe('a Control Store restored from an older save', () => {
  it('finds out that the change it knew as running was applied, and runs it no second time', async () => {
    await d.startWorker()
    const shown = await d.settle(running.id, running.change)
    expect(shown.applyOutcome).toBe('applied')
    expect(await d.truth(running.change)).toMatchObject({ effects: 1, ledgerRows: 1 })
  })

  it('does not run an approved change again that production already has', async () => {
    const again = await approve(waiting)
    // The approval itself is valid; the apply finds another ledger than the plan was made for.
    expect(again.status, again.text).toBe(200)
    expect(await ended(waiting.id)).toMatchObject({ state: 'failed', errorCode: 'PLAN_STALE' })
    await expectOnceOnProduction()
  })

  it('refuses every new change until the ledger of the database is adopted', async () => {
    for (const target of [d.w.ids.stagingTarget, d.w.ids.productionTarget]) {
      const refused = await call('POST', `/targets/${target}/migrations/plans`, {
        migrationIds: [waiting.migrationId],
        defaults: DEFAULTS,
      })
      expect([refused.status, refused.body.code], refused.text).toEqual([409, 'LEDGER_DIVERGENCE'])
    }
  })

  it('is usable again after the adoption, and knows what happened without it', async () => {
    for (const target of [d.w.ids.stagingTarget, d.w.ids.productionTarget]) {
      expect(await reconcile(target), target).toMatchObject({
        state: 'succeeded',
        verificationOutcome: 'passed',
      })
      const status = await call('GET', `/targets/${target}/migrations`)
      expect(status.status, status.text).toBe(200)
      expect(status.text).toContain(
        target === d.w.ids.stagingTarget ? forgotten.change.migrationId : waiting.migrationId,
      )
    }
    await expectOnceOnProduction()
    expect(await d.truth(forgotten.change)).toMatchObject({ effects: 1, ledgerRows: 1 })
    await d.expectUsable()
  })
})
