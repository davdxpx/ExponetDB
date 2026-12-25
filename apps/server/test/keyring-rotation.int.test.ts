import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ControlStore, ControlStoreRole } from '@exponetdb/control-store'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { expectOk, type SecretId, systemClock } from '@exponetdb/kernel'
import {
  type Consumer,
  createSecret,
  generateKeyringText,
  keyringStatus,
  parseKeyring,
  readSecret,
} from '@exponetdb/secrets'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCommand } from '../src/commands/index.ts'
import { runGateway, runServe, runWorker } from '../src/roles/roles.ts'

/**
 * The rehearsal of a master key rotation (secrets.md §3.1): the three roles run
 * against PostgreSQL 17, are replaced one after the other as in a deployment,
 * and every running one stays ready and opens its secrets at each step.
 */
type Role = 'serve' | 'worker' | 'gateway'
const ROLES: readonly Role[] = ['worker', 'serve', 'gateway']
const CONSUMER: Record<Role, { login: ControlStoreRole; consumer: Consumer }> = {
  serve: { login: 'exdb_serve', consumer: 'auth' },
  worker: { login: 'exdb_worker', consumer: 'worker' },
  gateway: { login: 'exdb_gateway', consumer: 'gateway' },
}

let db: MigratedTestDatabase
let dir = ''
const secrets = new Map<Role, SecretId>()
const live = new Map<Role, Running>()

interface Running {
  readonly role: Role
  readonly keyring: string
  readonly port: number
  readonly stop: () => Promise<number>
}

const stores = new Map<ControlStoreRole, ControlStore>()
function as(login: ControlStoreRole): ControlStore {
  const store = stores.get(login) ?? db.store(login)
  stores.set(login, store)
  return store
}

const parsed = (text: string) => expectOk(parseKeyring(text), 'keyring')

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_keyrot')
  dir = await mkdtemp(join(tmpdir(), 'exdb-keyrot-'))
})

afterAll(async () => {
  await Promise.all([...live.values()].map((r) => r.stop()))
  await db?.drop()
  await rm(dir, { recursive: true, force: true })
})

async function start(role: Role, keyring: string): Promise<Running> {
  const { login } = CONSUMER[role]
  const common = {
    logLevel: 'error' as const,
    otlpEndpoint: undefined,
    internalListen: { host: '127.0.0.1', port: 0 },
    shutdownTimeoutMs: 10_000,
    keyringEnv: { EXPONETDB_KEYRING: keyring },
    controlStoreUrl: db.url(login),
    installationId: db.installationId,
  }
  const { promise: until, resolve: release } = Promise.withResolvers<void>()
  const listening = Promise.withResolvers<number>()
  const logs: string[] = []
  const hooks = {
    until,
    write: (l: string) => logs.push(l),
    onListening: (p: { internal: number }) => listening.resolve(p.internal),
  }
  const exit =
    role === 'worker'
      ? runWorker(
          { ...common, role, auditExport: { kind: 'file', directory: join(dir, 'export') } },
          hooks,
        )
      : role === 'gateway'
        ? runGateway({ ...common, role, agentListen: undefined }, hooks)
        : runServe(
            {
              ...common,
              role,
              listen: { host: '127.0.0.1', port: 0 },
              publicUrl: 'http://localhost:8080',
              webauthnRpId: undefined,
              trustedProxies: [],
              egressAddresses: [],
              mcpAllowedOrigins: [],
              clientRegistration: 'review',
            },
            hooks,
          )
  const port = await Promise.race([
    listening.promise,
    exit.then((code) => Promise.reject(new Error(`${role} exited ${code}: ${logs.join('\n')}`))),
  ])
  const running: Running = {
    role,
    keyring,
    port,
    stop: () => {
      release()
      return exit
    },
  }
  await expect.poll(() => status(running), { timeout: 20_000 }).toBe(200)
  return running
}

const status = async (r: Running) =>
  (await fetch(`http://127.0.0.1:${r.port}/healthz/ready`)).status

async function seal(role: Role, keyring: string, value: string): Promise<SecretId> {
  const { consumer } = CONSUMER[role]
  // The gateway only reads: its secrets are written by the worker.
  const login = role === 'serve' ? 'exdb_serve' : 'exdb_worker'
  const subject = { purpose: 'test.rotation', subjectId: `test/${value}`, consumer }
  const { secretId } = await as(login).transaction('test.seal', (tx) =>
    createSecret(
      tx,
      parsed(keyring),
      { ...subject, plaintext: Buffer.from(value) },
      { clock: systemClock },
    ),
  )
  return secretId
}

/** What a role must be able to do at any moment: be ready, and open its secret. */
async function check(r: Running, step: string): Promise<void> {
  expect(await status(r), `${step}: ${r.role} is ready`).toBe(200)
  const { login, consumer } = CONSUMER[r.role]
  // The readiness answer is up to 5 s old, so its question is asked again here.
  const { missing, mismatched } = await keyringStatus(as(login), parsed(r.keyring))
  expect([missing, mismatched], `${step}: ${r.role} has every key in use`).toEqual([[], []])
  const secretId = secrets.get(r.role)
  if (secretId === undefined) return
  const value = await readSecret(as(login), parsed(r.keyring), { secretId, consumer })
  expect(Buffer.from(value).toString(), `${step}: ${r.role} opens its secret`).toBe(r.role)
}

/** Replaces each role by one with `keyring`; the new one answers before the old one leaves. */
async function deploy(keyring: string, step: string): Promise<void> {
  for (const role of ROLES) {
    const old = live.get(role)
    const next = await start(role, keyring)
    for (const r of [...live.values(), next]) await check(r, `${step}, ${role} doubled`)
    live.set(role, next)
    expect(await old?.stop()).toBe(old === undefined ? undefined : 0)
    // Worker first: the others then run with secrets that were just moved.
    if (role === 'worker') await rewrapNow()
    for (const r of live.values()) await check(r, `${step}, ${role} replaced`)
  }
}

/** Makes the worker's re-wrap task due and waits until it ran. */
async function rewrapNow(): Promise<void> {
  let before: unknown
  // The first worker registers its tasks a moment after it is ready. A run that is under way would
  // set the time of the next one when it ends.
  await expect
    .poll(
      () =>
        db.asSuperuser(async (c) => {
          const { rows } = await c.query(
            `UPDATE control.maintenance_tasks SET next_run_at = now()
              WHERE task = 'secrets.rewrap' AND lease_owner IS NULL RETURNING now() AS at`,
          )
          before = rows[0]?.at
          return rows.length
        }),
      { timeout: 10_000 },
    )
    .toBe(1)
  await expect
    .poll(
      () =>
        db.asSuperuser(async (c) => {
          const { rows } = await c.query(
            `SELECT last_started_at >= $1 AND lease_owner IS NULL AS done, last_outcome
               FROM control.maintenance_tasks WHERE task = 'secrets.rewrap'`,
            [before],
          )
          return rows[0]
        }),
      { timeout: 30_000, interval: 250 },
    )
    .toMatchObject({ done: true, last_outcome: 'succeeded' })
}

/** The operator's command on a keyring file, as in the runbook. */
async function step(command: string, text: string, keyId: string): Promise<string> {
  const [input, output] = [join(dir, `${randomUUID()}.json`), join(dir, `${randomUUID()}.json`)]
  await writeFile(input, text, { mode: 0o600 })
  const err: string[] = []
  const code = await runCommand(
    ['keyring', command, '--input', input, '--key-id', keyId, '--output', output],
    { env: {}, stdout: () => undefined, stderr: (t: string) => err.push(t) },
  )
  expect(code, err.join('')).toBe(0)
  expect((await stat(output)).mode & 0o777).toBe(0o600)
  return readFile(output, 'utf8')
}

async function report(keyring: string) {
  const out: string[] = []
  const code = await runCommand(['keyring', 'status'], {
    env: { EXPONETDB_CONTROL_STORE_URL: db.url('exdb_worker'), EXPONETDB_KEYRING: keyring },
    stdout: (t: string) => out.push(t),
    stderr: () => undefined,
  })
  const { keys } = JSON.parse(out.join('')) as {
    keys: { keyId: string; references: number; removable: boolean }[]
  }
  return { code, keys: new Map(keys.map((k) => [k.keyId, k])) }
}

describe('a master key rotation while the roles run', () => {
  const first = generateKeyringText('k1')
  let added = ''
  let activated = ''

  it('step 1: every role learns the new key, and nothing is sealed with it yet', async () => {
    await deploy(first, 'start')
    for (const role of ROLES) secrets.set(role, await seal(role, first, role))
    added = await step('add-key', first, 'k2')
    await deploy(added, 'step 1')
    const { code, keys } = await report(added)
    expect(code).toBe(0)
    expect(keys.get('k2')).toMatchObject({ references: 0, removable: false })
  })

  it('step 2: the roles change to the new key one by one, and all secrets move to it', async () => {
    activated = await step('activate-key', added, 'k2')
    await deploy(activated, 'step 2')
    const { code, keys } = await report(activated)
    expect(code).toBe(0)
    expect(keys.get('k2')?.references).toBeGreaterThanOrEqual(ROLES.length)
    expect(keys.get('k1')).toMatchObject({ references: 0, removable: true })
  })

  it('one role back on step 1 writes with the old key, which then is in use again', async () => {
    const back = await start('serve', added)
    secrets.set('serve', await seal('serve', added, 'serve'))
    for (const r of [...live.values(), back]) await check(r, 'one role back')
    expect((await report(activated)).keys.get('k1')).toMatchObject({
      references: 1,
      removable: false,
    })
    expect(await back.stop()).toBe(0)
    await rewrapNow()
    expect((await report(activated)).keys.get('k1')?.removable).toBe(true)
  })

  it('refuses to remove or activate the key in use, and says why', async () => {
    for (const command of ['remove-key', 'activate-key']) {
      const input = join(dir, `${randomUUID()}.json`)
      await writeFile(input, activated, { mode: 0o600 })
      const err: string[] = []
      const code = await runCommand(
        ['keyring', command, '--input', input, '--key-id', 'k2', '--output', `${input}.out`],
        { env: {}, stdout: () => undefined, stderr: (t: string) => err.push(t) },
      )
      expect([code, err.join('')]).toEqual([2, 'exponetdb: refused (key_is_active)\n'])
      await expect(stat(`${input}.out`)).rejects.toThrow('ENOENT')
    }
  })

  it('step 3: the roles run without the old key', async () => {
    const last = await step('remove-key', activated, 'k1')
    expect(last).not.toContain('"k1"')
    await deploy(last, 'step 3')
    expect(await report(last)).toMatchObject({ code: 0 })
  })

  it('shows why step 1 comes first: a role that lacks a key in use is not ready', async () => {
    const jumped = await step('activate-key', await step('add-key', activated, 'k3'), 'k3')
    await seal('worker', jumped, 'jumped')
    await Promise.all(
      [...live.values()].map((r) =>
        expect.poll(() => status(r), { timeout: 20_000, message: r.role }).toBe(503),
      ),
    )
  })
})
