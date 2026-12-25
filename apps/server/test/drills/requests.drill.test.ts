import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { freePort } from '../support/free-port.ts'
import { Browser, ORIGIN, type Person } from '../support/node-world.ts'
import { type CommitFault, CommitProxy } from './support/commit-proxy.ts'
import { type DrillChange, type DrillWorld, drillWorld, type Shown } from './support/drill-world.ts'
import { RoleProcess } from './support/role-process.ts'

/**
 * The part of ExponetDB that takes the requests of people (`serve`) dies or is replaced while it
 * answers one. The person does not know then whether the request counted. What the next `serve`
 * shows must be what is true, and the same request sent again must do no harm.
 */
let d: DrillWorld
let store: CommitProxy
let port = 0
let serve: RoleProcess
/** The owner, signed in, talking to the process and not to the program inside the test. */
let owner: Person

beforeAll(async () => {
  d = await drillWorld('exdb_drill_requests')
  const url = new URL(d.w.db.url('exdb_serve'))
  store = await CommitProxy.start(url.hostname, Number(url.port))
  port = await freePort()
  const browser = new Browser((input, init) => {
    const { pathname, search } = new URL(input)
    return fetch(`http://127.0.0.1:${port}${pathname}${search}`, init)
  })
  for (const [name, value] of d.w.owner.browser.jar) browser.jar.set(name, value)
  owner = { ...d.w.owner, browser }
  await startServe()
})

afterEach(async () => {
  store.forget()
  await d.stopWorkers()
  if (!serve.running) await startServe()
})

afterAll(async () => {
  await serve?.kill()
  await store?.stop()
  await d?.close()
})

async function startServe(): Promise<void> {
  const url = new URL(d.w.db.url('exdb_serve'))
  url.hostname = '127.0.0.1'
  url.port = String(store.port)
  serve = await RoleProcess.start(
    {
      EXPONETDB_CONTROL_STORE_URL: url.toString(),
      EXPONETDB_INSTALLATION_ID: d.w.db.installationId,
      EXPONETDB_KEYRING: d.w.keyringText,
      EXPONETDB_LISTEN: `127.0.0.1:${port}`,
      EXPONETDB_PUBLIC_URL: ORIGIN,
      EXPONETDB_SHUTDOWN_TIMEOUT_MS: '20000',
    },
    { role: 'serve' },
  )
}

/** The transaction that accepts an operation, and the one that cancels it. */
const ACCEPTS = /INSERT INTO operations\.operations\b/
const CANCELS = /UPDATE operations\.operations\b/

const send = (path: string) => owner.browser.call('POST', path, {})
const applyPath = (change: DrillChange) => `/api/v1/plans/${change.planId}/apply`
const cancelPath = (id: string) => `/api/v1/operations/${id}/cancel`

/**
 * Sends a request and returns once its COMMIT is caught. Nobody may have an answer then: one that
 * goes out before the COMMIT is done would promise what is not there yet.
 */
async function sendInto(fault: CommitFault, statement: RegExp, path: string) {
  const commit = store.catchCommit(statement, fault)
  const response = send(path)
  const answer = response.then(
    (r) => `${r.status} ${r.text.slice(0, 300)}`,
    () => 'no answer',
  )
  expect(await Promise.race([commit.reached.then(() => 'caught'), answer])).toBe('caught')
  const later = new Promise<string>((resolve) => setTimeout(resolve, 1_000, 'still open'))
  expect(await Promise.race([answer, later])).toBe('still open')
  return { commit, response, answer }
}

/** `serve` is killed when the COMMIT is caught, and the next one takes its place. */
async function dieAt(fault: CommitFault, statement: RegExp, path: string): Promise<void> {
  const { answer } = await sendInto(fault, statement, path)
  await serve.kill()
  expect(await answer).toBe('no answer')
  await startServe()
}

/** What the running `serve` shows. */
async function shown(id: string): Promise<Shown> {
  const r = await owner.browser.call('GET', `/api/v1/operations/${id}`)
  expect(r.status, r.text).toBe(200)
  return r.body as Shown
}

const operationsOf = async (planId: string): Promise<string[]> => {
  const r = await owner.browser.call('GET', `/api/v1/operations?planId=${planId}`)
  expect(r.status, r.text).toBe(200)
  return r.body.items.map((o: { id: string }) => o.id)
}

const DONE = { state: 'succeeded', applyOutcome: 'applied', verificationOutcome: 'passed' }

describe('the part that takes the requests', () => {
  it('dies before a change is accepted: nothing runs, and the same request starts it once', async () => {
    const change = await d.plan()
    await dieAt('hold', ACCEPTS, applyPath(change))
    expect(await operationsOf(change.planId)).toEqual([])
    await d.startWorker()
    const id = await d.apply(change, owner)
    await d.settle(id, change)
    expect(await shown(id)).toMatchObject(DONE)
    expect(await operationsOf(change.planId)).toEqual([id])
  })

  it('dies after a change was accepted, before it said so: the change runs once, and the same request finds it', async () => {
    const change = await d.plan()
    await dieAt('hide_reply', ACCEPTS, applyPath(change))
    const [id = '', ...more] = await operationsOf(change.planId)
    expect([id === '', more]).toEqual([false, []])
    expect(await d.apply(change, owner)).toBe(id)
    await d.startWorker()
    await d.settle(id, change)
    expect(await d.apply(change, owner)).toBe(id)
    expect(await shown(id)).toMatchObject(DONE)
    expect((await d.truth(change)).effects).toBe(1)
  })

  it('dies before a cancellation counts: the change is still waiting, and runs', async () => {
    const change = await d.plan()
    const id = await d.apply(change, owner)
    await dieAt('hold', CANCELS, cancelPath(id))
    expect(await shown(id)).toMatchObject({ state: 'queued', applyOutcome: 'not_started' })
    await d.startWorker()
    await d.settle(id, change)
    expect(await shown(id)).toMatchObject(DONE)
  })

  it('dies after a cancellation counted, before it said so: nothing runs, and it shows as canceled', async () => {
    const change = await d.plan()
    const id = await d.apply(change, owner)
    await dieAt('hide_reply', CANCELS, cancelPath(id))
    const canceled = { state: 'canceled', applyOutcome: 'not_started' }
    expect(await shown(id)).toMatchObject(canceled)
    // Sent again: refused, because there is nothing left to cancel, and nothing changes.
    const again = await send(cancelPath(id))
    expect([again.status, again.body.code]).toEqual([409, 'OPERATION_NOT_CANCELABLE'])
    await d.startWorker()
    await d.expectUsable()
    expect(await shown(id)).toMatchObject(canceled)
    expect((await d.truth(change)).effects).toBe(0)
  })

  it('is stopped for an update while it accepts a change: the request still gets its answer', async () => {
    const change = await d.plan()
    const { commit, response } = await sendInto('hold', ACCEPTS, applyPath(change))
    const stopped = serve.terminate()
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    const waited = serve.running
    commit.release()
    expect(waited).toBe(true)
    const accepted = await response
    expect(accepted.status, accepted.text).toBe(202)
    expect(await stopped).toBe(0)
    await startServe()
    await d.startWorker()
    await d.settle(accepted.body.id, change)
    expect(await shown(accepted.body.id)).toMatchObject(DONE)
    expect(await operationsOf(change.planId)).toEqual([accepted.body.id])
  })
})
