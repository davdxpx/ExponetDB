import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  EnrollRequestSchema,
  HeartbeatRequestSchema,
  HelloRequestSchema,
  NODE_CAPABILITY_KEYS,
  type StandbyCheckResult,
  StandbyCheckResultSchema,
  type StandbySourceCheckResult,
  StandbySourceCheckResultSchema,
} from '@exponetdb/contracts'
import type { ControlStore } from '@exponetdb/control-store'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { type JobId, type JsonObject, newId } from '@exponetdb/kernel'
import {
  b64u,
  bindProof,
  decodeToken,
  ed25519PrivateKey,
  nodeSigningKeyProofValue,
  rawPublicKey,
  signCanonical,
  signResult,
  tlsKeyProofValue,
  tokenKeys,
  x25519PrivateKey,
} from '@exponetdb/kernel/node'
import {
  beginStandby,
  bindStandbyCopyJob,
  openStandbyCopy,
  recordStandbyCopy,
  type StandbyStep,
  standbyBuilt,
} from '@exponetdb/registry'
import {
  generateKeyringText,
  type Keyring,
  parseKeyring,
  registerActiveKey,
} from '@exponetdb/secrets'
import {
  AgentGateway,
  bindPendingNodes,
  createEnrollmentToken,
  initPki,
  loadGatewayPki,
  type Presented,
  revealEnrollmentToken,
} from '../src/index.ts'

/**
 * A primary and its standby as their agents would answer for them: both nodes enroll with the
 * proofs an agent computes, and every answer is signed. The hosts are a few fields that the steps
 * change; no released agent has the `standby.*` capabilities yet (ADR-0043 §8).
 */

const clock = { nowMs: () => Date.now() }
const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../../../tooling/fixtures/node-capabilities/${name}.result.json`, import.meta.url),
      'utf8',
    ),
  )

export interface Hosts {
  primary: StandbySourceCheckResult
  standby: StandbyCheckResult
  slots: string[]
  slotsTotal?: number
  roleLocked: boolean
  /** The primary cannot lock the role. */
  lockFails: boolean
  /** Directories an erasure cannot remove. */
  undeletable: number
}

/** `failed` before the effect; `began` after it: what happened then is only on the host. */
export type Fault = 'failed' | 'began'

export interface Pair {
  readonly clusterId: string
  readonly primaryServerId: string
  readonly serverId: string
  readonly primaryNodeId: string
  readonly nodeId: string
  readonly cluster: JsonObject
  readonly hosts: Hosts
  /** The apply jobs the agents ran, with their arguments. */
  readonly ran: { readonly capability: string; readonly args: JsonObject }[]
  readonly faults: Map<string, Fault>
  /** Called with a capability before its answer. */
  before: (capability: string) => void | Promise<void>
}

export interface StandbyWorld {
  readonly db: MigratedTestDatabase
  readonly worker: ControlStore
  readonly serve: ControlStore
  readonly keyring: Keyring
  operation(kind: string): Promise<string>
  /** A `standby.place@1` of a later rebuild on the standby's host, as its record. */
  place(p: Pair, epoch: number, succeeded: boolean): Promise<void>
  /** An epoch that a rebuild took and that never reached the standby's host. */
  takeEpoch(p: Pair, epoch: number): Promise<string>
  /** Writes past the guards: how such a row comes to be is proven elsewhere. */
  seed(sql: string, params: readonly unknown[]): Promise<void>
  /** A production cluster with a standby ExponetDB built, or an attempt that ended half-way. */
  pair(options?: { readonly attempt?: boolean; readonly agents?: 'none can' }): Promise<Pair>
  close(): Promise<void>
}

export async function standbyWorld(prefix: string): Promise<StandbyWorld> {
  const db = await migratedTestDatabase(prefix)
  const worker = db.store('exdb_worker')
  const serve = db.store('exdb_serve')
  const gatewayStore = db.store('exdb_gateway')
  const parsed = parseKeyring(generateKeyringText('k1'))
  if (!parsed.ok) throw new Error('test keyring')
  const keyring = parsed.value
  await registerActiveKey(worker, keyring)
  await worker.transaction('test.pki', (tx) =>
    initPki(tx, keyring, clock, { gatewayUrl: 'https://10.8.2.2:7443', serverName: 'gw.internal' }),
  )
  const pki = await loadGatewayPki(gatewayStore, keyring)
  if (pki === undefined) throw new Error('no PKI')
  const gateway = new AgentGateway({
    store: gatewayStore,
    pki,
    clock,
    installationId: db.installationId,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
  })

  const seed = (sql: string, params: readonly unknown[]) =>
    db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query("SET LOCAL session_replication_role = 'replica'")
      await c.query(sql, [...params])
      await c.query('COMMIT')
    })
  const operation = async (kind: string) => {
    const id = newId('op', Date.now())
    await seed(
      `INSERT INTO operations.operations (operation_id, kind, kind_version, state, apply_outcome, verification_outcome,
                                          actor_kind, client_kind)
       VALUES ($1, $2, 1, 'queued', 'not_started', 'pending', 'system', 'system')`,
      [id, kind],
    )
    return id
  }
  const server = async () => {
    const id = newId('srv', Date.now())
    await worker.query(
      'test.server',
      `INSERT INTO registry.servers (server_id, display_name, provider, labels, created_by_operation_id)
       VALUES ($1, 'db host', 'other', '{}', $2)`,
      [id, await operation('registry.test')],
    )
    return id
  }

  async function takeEpoch(p: Pair, epoch: number) {
    const operationId = await operation('cluster.standby.rebuild')
    await seed(
      `INSERT INTO registry.cluster_epochs (cluster_id, epoch, operation_id, taken_at) VALUES ($1, $2, $3, now())`,
      [p.clusterId, epoch, operationId],
    )
    return operationId
  }
  async function place(p: Pair, epoch: number, succeeded: boolean) {
    await placeJob(p.nodeId, await takeEpoch(p, epoch), succeeded)
  }
  async function placeJob(nodeId: string, operationId: string, succeeded: boolean) {
    await seed(
      `INSERT INTO nodes.jobs (job_id, node_id, operation_id, capability, envelope, args_hash, nonce, not_before,
                               expires_at, state, run_seconds, completion, outcome, completed_at,
                               node_signature_valid, created_at, state_changed_at)
       SELECT $1, $2, $3, 'standby.place@1', '{}', $4, $5, now(), now() + interval '1 minute', 'completed', 60,
              '{}', $6, now(), true, clock_timestamp(), now()`,
      [
        newId('job', Date.now()),
        nodeId,
        operationId,
        `sha256:${'b'.repeat(64)}`,
        b64u(new Uint8Array(randomBytes(16))),
        succeeded ? 'succeeded' : 'failed',
      ],
    )
  }

  let stopped = false
  const loops: Promise<void>[] = []

  async function agent(
    serverId: string,
    clusters: readonly JsonObject[],
    can: (capability: string) => boolean,
    answer: (capability: string, args: JsonObject) => Promise<JsonObject | Fault>,
  ): Promise<string> {
    const tokenId = newId('ent', Date.now())
    const identityId = newId('idn', Date.now())
    const operationId = await operation('node.test')
    await worker.transaction('test.token', (tx) =>
      createEnrollmentToken(tx, { tokenId, serverId, revealBy: identityId, operationId }),
    )
    const { token } = await serve.transaction('test.reveal', (tx) =>
      revealEnrollmentToken(tx, keyring, clock, {
        tokenId,
        identityId,
        installationId: db.installationId,
      }),
    )
    const decoded = decodeToken(token)
    if (!decoded.ok) throw new Error(decoded.reason)
    const t = decoded.token
    const k = tokenKeys(t.secret, t.tokenId)
    const [tls, nsk, nek] = [randomBytes(32), randomBytes(32), randomBytes(32)].map(
      (b) => new Uint8Array(b),
    ) as [Uint8Array, Uint8Array, Uint8Array]
    const tlsKey = b64u(rawPublicKey(ed25519PrivateKey(tls)))
    const nodeSigningKey = b64u(rawPublicKey(ed25519PrivateKey(nsk)))
    const nodeEncryptionKey = b64u(rawPublicKey(x25519PrivateKey(nek)))
    const host = {
      hostname: 'db-host',
      os: 'ubuntu 24.04',
      kernel: '6.8.0',
      cpus: 8,
      memoryBytes: 1 << 30,
      machineIdHash: `sha256:${'3'.repeat(64)}`,
    }
    const enrolled = await gateway.enroll(
      EnrollRequestSchema.parse({
        tokenId: t.tokenId,
        redeemKey: b64u(k.redeem),
        tlsKey,
        tlsKeyProof: signCanonical(tls, tlsKeyProofValue(t.tokenId, tlsKey)),
        nodeSigningKey,
        nodeSigningKeyProof: signCanonical(
          nsk,
          nodeSigningKeyProofValue(t.tokenId, nodeSigningKey),
        ),
        nodeEncryptionKey,
        bindProof: bindProof(k.bind, {
          installationId: t.installationId,
          serverId: t.serverId,
          tokenId: t.tokenId,
          nodeSigningKey,
          nodeEncryptionKey,
        }),
        agentVersion: '1.0.0',
        protocolMajors: [1],
        host,
      }),
    )
    await bindPendingNodes(worker, keyring, clock, db.installationId)
    const { nodeId } = enrolled
    const presented: Presented = {
      nodeId,
      certificate: new Uint8Array(Buffer.from(enrolled.certificateChain[0] ?? '', 'base64url')),
    }
    await gateway.hello(
      presented,
      HelloRequestSchema.parse({
        nodeId,
        agentVersion: '1.0.0',
        protocolMajors: [1],
        capabilities: NODE_CAPABILITY_KEYS.filter(can).map((key) => {
          const [name, major] = key.split('@')
          return { name, major: Number(major) }
        }),
        clusters,
        host,
        clock: { agentTime: new Date().toISOString() },
        journal: { inFlight: [] },
      }),
    )
    await gateway.heartbeat(
      presented,
      HeartbeatRequestSchema.parse({
        nodeId,
        sentAt: new Date().toISOString(),
        host: {
          cpuPercent: 3,
          memoryUsedBytes: 1024,
          load1: 0.5,
          load5: 0.4,
          load15: 0.3,
          mounts: [{ path: '/', usedBytes: 25, totalBytes: 100, inodesUsedPercent: 1 }],
        },
        clusters: [],
        nodeCertificateExpiresAt: enrolled.certificateExpiresAt,
        clockSkewMs: 0,
        inFlightJobs: [],
        agent: {
          queueSize: 0,
          bufferedResults: 0,
          lastErrors: [],
          journal: { usedBytes: 16, limitBytes: 64 },
        },
      }),
    )
    const turn = async () => {
      const { job } = await gateway.claim(presented, { nodeId, waitSeconds: 0 })
      if (job === null) {
        await new Promise((r) => setTimeout(r, 20))
        return
      }
      const envelope = job as unknown as {
        jobId: JobId
        argsHash: string
        args: JsonObject
        capability: { name: string; major: number }
      }
      const { jobId, capability } = envelope
      await gateway.start(presented, jobId, { jobId, nodeId, startedAt: new Date().toISOString() })
      const said = await answer(`${capability.name}@${capability.major}`, envelope.args)
      const finishedAt = new Date().toISOString()
      const base = { jobId, nodeId, finishedAt, rejectionReason: null }
      const unsigned =
        typeof said === 'string'
          ? {
              ...base,
              outcome: 'failed' as const,
              result: null,
              steps:
                said === 'began'
                  ? [
                      {
                        index: 0,
                        name: capability.name.split('.').at(-1) ?? '',
                        state: 'failed' as const,
                        at: finishedAt,
                        message: null,
                      },
                    ]
                  : [],
              outputExcerpt: 'it did not work',
            }
          : {
              ...base,
              outcome: 'succeeded' as const,
              result: said,
              steps: [],
              outputExcerpt: null,
            }
      const { installationId } = db
      const { argsHash } = envelope
      const value = signResult(nsk, { installationId, nodeId, jobId, argsHash }, unsigned)
      await gateway.complete(presented, jobId, {
        ...unsigned,
        nodeSignature: { alg: 'Ed25519' as const, value },
      })
    }
    loops.push(
      (async () => {
        while (!stopped) await turn().catch(() => new Promise((r) => setTimeout(r, 20)))
      })(),
    )
    return nodeId
  }

  let made = 0
  async function pair(options: Parameters<StandbyWorld['pair']>[0] = {}): Promise<Pair> {
    const [primaryServerId, serverId] = [await server(), await server()]
    const clusterId = newId('cls', Date.now())
    const systemIdentifier = String(7_800_000_000_000_000_000n + BigInt(++made))
    await seed(
      `INSERT INTO registry.clusters (cluster_id, server_id, management_mode, display_name, state, system_identifier,
         server_version_num, ca_bundle, created_at, created_by_operation_id, confirmed_at, confirmed_by_operation_id,
         declared_tier, declared_tier_at, declared_tier_by_operation_id)
       VALUES ($1, $2, 'agent', 'main', 'active', $3, 170005, $4, now(), $5, now(), $5, 'prod', now(), $5)`,
      [
        clusterId,
        primaryServerId,
        systemIdentifier,
        '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n',
        await operation('registry.test'),
      ],
    )
    const hosts: Hosts = {
      primary: {
        ...StandbySourceCheckResultSchema.parse(fixture('standby.source.check@1')),
        epoch: 1,
        access: null,
      },
      standby: {
        ...StandbyCheckResultSchema.parse(fixture('standby.check@1')),
        epoch: 1,
        place: 'standby',
        running: true,
        data: null,
        lastStep: 'standby',
        recordedTimeline: 3,
        ...(options.attempt === true
          ? {
              place: 'empty',
              running: false,
              lastStep: 'none',
              epoch: null,
              recordedTimeline: null,
              unfinishedCopies: { count: 1, bytes: 4096 },
            }
          : {}),
      },
      slots: ['exponetdb_standby_1', 'somebody_else'],
      roleLocked: false,
      lockFails: false,
      undeletable: 0,
    }
    const cluster = { localName: '17/main', systemIdentifier }
    const ran: Pair['ran'][number][] = []
    const faults = new Map<string, Fault>()
    const answer = async (capability: string, args: JsonObject): Promise<JsonObject | Fault> => {
      await made_.before(capability)
      const fault = faults.get(capability)
      if (fault !== undefined) return fault
      const epoch = Number(args['epoch'])
      switch (capability) {
        case 'standby.source.check@1':
          return { ...hosts.primary }
        case 'standby.check@1':
          return { ...hosts.standby } as unknown as JsonObject
        case 'replication.inspect@1':
          return {
            ...(fixture('replication.inspect@1') as JsonObject),
            slots: hosts.slots.map((name) => ({
              name,
              physical: true,
              active: false,
              walStatus: 'reserved',
              retainedBytes: 0,
            })),
            slotsTotal: hosts.slotsTotal ?? hosts.slots.length,
          }
      }
      ran.push({ capability, args })
      switch (capability) {
        case 'standby.stop@1': {
          const wasRunning = hosts.standby.running
          hosts.standby = {
            ...hosts.standby,
            running: false,
            epoch,
            data: hosts.standby.place === 'standby' ? { timeline: 3, walLsn: '3/5E000148' } : null,
          }
          return { wasRunning }
        }
        case 'standby.source.close@1': {
          const slotDropped = hosts.slots.includes(String(args['slot']))
          hosts.slots = hosts.slots.filter((s) => s !== args['slot'])
          hosts.roleLocked ||= args['lockRole'] === true && !hosts.lockFails
          hosts.primary = { ...hosts.primary, epoch }
          return { slotDropped, roleLocked: hosts.roleLocked }
        }
        case 'standby.erase@1': {
          const left = hosts.undeletable
          hosts.standby = {
            ...hosts.standby,
            epoch,
            place: 'empty',
            data: null,
            unfinishedCopies: { count: 0, bytes: 0 },
            replacedEpochs: hosts.standby.replacedEpochs.slice(0, left),
          }
          return { removed: true, remaining: left }
        }
      }
      return 'failed'
    }
    const can = (key: string) => options.agents !== 'none can' || !key.startsWith('standby.')
    const reported = {
      ...cluster,
      port: 5432,
      version: '17.6',
      dataDirectory: '/var/lib/postgresql/17/main',
      running: true,
    }
    const primaryNodeId = await agent(primaryServerId, [reported], can, answer)
    const nodeId = await agent(serverId, [], can, answer)
    const made_: Pair = {
      clusterId,
      primaryServerId,
      serverId,
      primaryNodeId,
      nodeId,
      cluster,
      hosts,
      ran,
      faults,
      before: () => undefined,
    }
    const step: StandbyStep = {
      operationId: await operation('cluster.standby.create'),
      clusterId,
      serverId,
    }
    await worker.transaction('test.build', async (tx) => {
      const epoch = await beginStandby(tx, step, 'create')
      const runId = newId('run', Date.now())
      const { operationId } = step
      await openStandbyCopy(tx, { runId, clusterId, epoch, nodeId, operationId })
      await bindStandbyCopyJob(tx, runId, {
        jobId: newId('job', Date.now()),
        argsHash: `sha256:${'a'.repeat(64)}`,
      })
      if (options.attempt === true) {
        await recordStandbyCopy(tx, runId, { state: 'failed', errorCode: 'STANDBY_SLOT_LOST' })
        return
      }
      await recordStandbyCopy(tx, runId, { state: 'succeeded' })
      await standbyBuilt(tx, step)
    })
    if (options.attempt !== true) await placeJob(nodeId, step.operationId, true)
    return made_
  }

  return {
    db,
    worker,
    serve,
    keyring,
    operation,
    place,
    takeEpoch,
    seed,
    pair,
    async close() {
      stopped = true
      await Promise.all(loops)
      await db.drop()
    },
  }
}
