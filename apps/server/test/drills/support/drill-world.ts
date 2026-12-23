import { newUlid } from '@exponetdb/kernel'
import {
  FaultProxy,
  serverFor,
  superuserClient,
  testTargets,
  withSuperuser,
} from '@exponetdb/testkit'
import { expect } from 'vitest'
import {
  bundle,
  DEFAULTS,
  type Json,
  type McpWorld,
  mcpWorld,
  OWNER_ROLE,
} from '../../support/mcp-int-world.ts'
import type { Person } from '../../support/node-world.ts'
import { TcpProxy } from './tcp-proxy.ts'
import { WorkerProcess } from './worker-process.ts'

/**
 * The world of the fault drills (exponetdb-docs/14-roadmap/fault-drills.md): the real program over
 * a real Control Store and a real PostgreSQL 17 target. Operations are run by worker processes the
 * drill can kill, freeze or cut off; both of their connections (Control Store, target) go through
 * proxies. What the product *shows* is read through the REST API, as a person sees it. What is
 * *true* is read by a superuser on a connection of its own past the proxies.
 */
const pg17 = serverFor(17)

/** Every state in which nothing happens any more without a new request. */
const FINAL = new Set(['succeeded', 'failed', 'verification_failed', 'canceled'])

export interface Shown {
  readonly id: string
  readonly state: string
  readonly applyOutcome: string
  readonly verificationOutcome: string
  readonly errorCode: string | null
}

/** What the target database really holds of one drill migration. */
export interface Truth {
  readonly tableExists: boolean
  /** Rows the migration's INSERT left: 2 would mean it ran twice. */
  readonly effects: number
  readonly ledgerRows: number
  readonly passedVerifications: number
}

export interface DrillChange {
  readonly migrationId: string
  readonly table: string
  readonly planId: string
}

export interface DrillWorld {
  readonly w: McpWorld
  readonly target: FaultProxy
  readonly store: TcpProxy
  startWorker(options?: {
    readonly clockShiftMs?: number
    readonly drainMs?: number
  }): Promise<WorkerProcess>
  /** Ends every worker still running, frozen ones included. */
  stopWorkers(): Promise<void>
  /**
   * Plans a migration on the staging target: a table, one row in `drill_effects`, and one row in
   * `drill_gate`. A drill that locks `drill_gate` stops the migration at its last statement.
   */
  plan(options?: { readonly as?: Person; readonly verify?: boolean }): Promise<DrillChange>
  /** A new plan for a change that was not applied, from the stored files. */
  planAgain(change: DrillChange): Promise<DrillChange>
  apply(change: DrillChange, as?: Person): Promise<string>
  /** Applies a change that must be refused, and returns the code of the refusal. */
  refusedApply(change: DrillChange): Promise<string>
  /** A person asks for the verification of an applied change again. */
  verifyAgain(operationId: string): Promise<void>
  show(operationId: string): Promise<Shown>
  truth(change: DrillChange): Promise<Truth>
  /**
   * Watches an operation until it is final or needs a person, and compares what is shown with what
   * is true at every look: a wrong claim fails the drill even if it is corrected later.
   */
  settle(operationId: string, change: DrillChange, ms?: number): Promise<Shown>
  expectShownIsTrue(shown: Shown, truth: Truth): void
  /** Holds `drill_gate` until the returned function is called. */
  closeGate(): Promise<() => Promise<void>>
  /** Waits until the migration stands at the closed gate, inside its transaction. */
  atGate(): Promise<void>
  /** Ends the in-process pools to the Control Store (nothing can be shown afterwards). */
  closeStores(): Promise<void>
  /** A change after the drill goes through: nothing was left behind that blocks the target. */
  expectUsable(): Promise<void>
  close(): Promise<void>
}

export async function eventually(what: string, check: () => Promise<boolean>, ms = 60_000) {
  const deadline = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`not reached in ${ms} ms: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** Long enough to stand at the gate for a whole drill. */
const LONG_WAIT = { ...DEFAULTS, lockTimeout: '120s' } as const

/** Why a plan was refused, without the whole plan. */
function explain(planned: Json): string {
  const rules = planned.body?.policyRules ?? []
  return rules.length === 0
    ? planned.text.slice(0, 500)
    : rules
        .filter((r: { result: string }) => r.result === 'fail')
        .map((r: { message: string }) => r.message)
        .join(' ')
}

/** Fails when the product claims something about the change that is not so. */
function expectShownIsTrue(shown: Shown, truth: Truth): void {
  const seen = JSON.stringify({ shown, truth })
  // Never twice, never half: a transactional migration is there with its ledger row or not at all.
  expect(truth.effects, seen).toBeLessThanOrEqual(1)
  expect([truth.tableExists, truth.ledgerRows], seen).toEqual(
    truth.effects === 1 ? [true, 1] : [false, 0],
  )
  if (shown.state === 'succeeded') {
    expect(shown.applyOutcome, seen).toBe('applied')
    expect(shown.verificationOutcome, seen).toBe('passed')
    expect(truth.passedVerifications, seen).toBeGreaterThan(0)
  }
  if (shown.applyOutcome === 'applied') expect(truth.effects, seen).toBe(1)
  if (shown.applyOutcome === 'not_applied') expect(truth.effects, seen).toBe(0)
  if (FINAL.has(shown.state)) {
    // A final answer is an answer: it never leaves open whether the change is there.
    expect(['applied', 'not_applied', 'not_started'], seen).toContain(shown.applyOutcome)
    if (shown.applyOutcome === 'not_started') expect(truth.effects, seen).toBe(0)
  }
}

export async function drillWorld(name: string): Promise<DrillWorld> {
  const target = await FaultProxy.start(testTargets(), pg17)
  const w = await mcpWorld(name, { targetPort: target.port })
  const { ids, owner } = w
  const storeUrl = new URL(w.db.url('exdb_worker'))
  const store = await TcpProxy.start(storeUrl.hostname, Number(storeUrl.port))
  storeUrl.hostname = '127.0.0.1'
  storeUrl.port = String(store.port)
  const workers: WorkerProcess[] = []
  const database = ids.stagingDatabase
  await withSuperuser(pg17, database, async (c) => {
    for (const table of ['drill_effects', 'drill_gate']) {
      await c.query(`CREATE TABLE public.${table} (migration text NOT NULL)`)
      await c.query(`ALTER TABLE public.${table} OWNER TO ${OWNER_ROLE}`)
      await c.query(`GRANT SELECT ON public.${table} TO exponetdb_verifier`)
    }
  })
  let previous = ''

  const world: DrillWorld = {
    w,
    target,
    store,
    async startWorker(options) {
      const worker = await WorkerProcess.start(
        {
          EXPONETDB_CONTROL_STORE_URL: storeUrl.toString(),
          EXPONETDB_INSTALLATION_ID: w.db.installationId,
          EXPONETDB_KEYRING: w.keyringText,
          EXPONETDB_SHUTDOWN_TIMEOUT_MS: String(options?.drainMs ?? 20_000),
        },
        options,
      )
      workers.push(worker)
      return worker
    },
    async stopWorkers() {
      for (const worker of workers) {
        worker.thaw()
        await worker.kill()
      }
    },
    expectShownIsTrue,
    async plan(options = {}) {
      let migrationId = newUlid(Date.now())
      while (migrationId <= previous) migrationId = newUlid(Date.now())
      previous = migrationId
      const table = `drill_${migrationId.toLowerCase()}`
      const planned = await (options.as ?? owner).browser.call(
        'POST',
        `/api/v1/targets/${ids.stagingTarget}/migrations/plans`,
        {
          bundles: [
            bundle({
              id: migrationId,
              name: 'drill',
              up: [
                `CREATE TABLE public.${table} (id int PRIMARY KEY);`,
                `INSERT INTO public.drill_effects (migration) VALUES ('${migrationId}');`,
                `INSERT INTO public.drill_gate (migration) VALUES ('${migrationId}');`,
                '',
              ].join('\n'),
              ...(options.verify === true
                ? {
                    verify: `-- check: the row is there\nSELECT count(*) = 1 AS ok FROM public.drill_effects WHERE migration = '${migrationId}';\n`,
                  }
                : {}),
            }),
          ],
          defaults: LONG_WAIT,
        },
      )
      expect([planned.status, planned.body?.decision], explain(planned)).toEqual([201, 'allow'])
      return { migrationId, table, planId: planned.body.id }
    },
    async planAgain(change) {
      const planned = await owner.browser.call(
        'POST',
        `/api/v1/targets/${ids.stagingTarget}/migrations/plans`,
        { migrationIds: [change.migrationId], defaults: LONG_WAIT },
      )
      expect([planned.status, planned.body?.decision], explain(planned)).toEqual([201, 'allow'])
      return { ...change, planId: planned.body.id }
    },
    async apply(change, as = owner) {
      const applied = await as.browser.call('POST', `/api/v1/plans/${change.planId}/apply`, {})
      expect(applied.status, applied.text).toBe(202)
      return applied.body.id
    },
    async refusedApply(change) {
      const refused = await owner.browser.call('POST', `/api/v1/plans/${change.planId}/apply`, {})
      expect(refused.status, refused.text).toBe(503)
      return refused.body.code
    },
    async verifyAgain(operationId) {
      const r = await owner.browser.call(
        'POST',
        `/api/v1/operations/${operationId}/retry-verification`,
        {},
      )
      expect(r.status, r.text).toBeLessThan(300)
      // Until the worker takes it up it is shown as before.
      await eventually('the verification is taken up again', async () => {
        const { state, verificationOutcome } = await world.show(operationId)
        return state !== 'needs_attention' || verificationOutcome !== 'error'
      })
    },
    async show(operationId) {
      const r = await owner.browser.call('GET', `/api/v1/operations/${operationId}`)
      expect(r.status, r.text).toBe(200)
      return r.body as Shown
    },
    truth: (change) =>
      withSuperuser(pg17, database, async (c) => {
        const r = await c.query(
          `SELECT to_regclass($2) IS NOT NULL AS "tableExists",
                  (SELECT count(*)::int FROM public.drill_effects WHERE migration = $1) AS effects,
                  (SELECT count(*)::int FROM exponetdb.schema_migrations WHERE migration_id = $1) AS "ledgerRows",
                  (SELECT count(*)::int FROM exponetdb.migration_verifications
                    WHERE migration_id = $1 AND status = 'passed') AS "passedVerifications"`,
          [change.migrationId, `public.${change.table}`],
        )
        return r.rows[0] as Truth
      }),
    async settle(operationId, change, ms = 150_000) {
      const deadline = Date.now() + ms
      for (;;) {
        // The claim first, then the fact: a change that lands in between never looks like a lie.
        const shown = await world.show(operationId)
        // An unknown outcome is not the end: a worker asks the target again by itself.
        const done =
          FINAL.has(shown.state) ||
          (shown.state === 'needs_attention' && shown.applyOutcome !== 'unknown')
        if (done || shown.applyOutcome === 'applied') {
          expectShownIsTrue(shown, await world.truth(change))
        }
        if (done) return shown
        if (Date.now() > deadline) {
          throw new Error(
            `not settled in ${ms} ms: ${JSON.stringify(shown)}\n${workers.map((x) => x.log()).join('\n---\n')}`,
          )
        }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    },
    async closeGate() {
      const holder = await superuserClient(pg17, database)
      await holder.query('BEGIN')
      await holder.query('LOCK TABLE public.drill_gate IN EXCLUSIVE MODE')
      let open = false
      return async () => {
        if (open) return
        open = true
        // The server may have crashed meanwhile, which opened the gate too.
        await holder.query('ROLLBACK').catch(() => undefined)
        await holder.end().catch(() => undefined)
      }
    },
    atGate: () =>
      eventually('the migration waits at the gate', () =>
        withSuperuser(pg17, database, async (c) => {
          const r = await c.query(
            `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
              WHERE l.relation = 'public.drill_gate'::regclass AND NOT l.granted
                AND a.usename = 'exponetdb_migrator'`,
          )
          return (r.rowCount ?? 0) > 0
        }),
      ),
    async closeStores() {
      await store.stop()
      await w.reads.stop()
      await w.settled()
    },
    async expectUsable() {
      const change = await world.plan()
      const shown = await world.settle(await world.apply(change), change)
      expect(shown).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    },
    async close() {
      await world.stopWorkers()
      await store.stop()
      await target.stop()
      await w.stop()
    },
  }
  return world
}
