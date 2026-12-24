import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { type ClientHttp2Session, connect as http2Connect } from 'node:http2'
import { request as httpsRequest } from 'node:https'
import { createServer, connect as netConnect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import type { AgentApi } from '@exponetdb/application'
import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { newId, systemClock } from '@exponetdb/kernel'
import {
  certificatePem,
  issueCertificate,
  loadGatewayPki,
  mintGatewayIdentity,
} from '@exponetdb/nodes'
import { createLogger } from '@exponetdb/observability'
import { generateKeyringText, parseKeyring } from '@exponetdb/secrets'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCommand } from '../src/commands/index.ts'
import { composeGateway } from '../src/composition/gateway.ts'
import { createRuntime } from '../src/composition/runtime.ts'
import type { GatewayConfig } from '../src/config/env.ts'
import { listenAgentApi } from '../src/interfaces/gateway/agent-listener.ts'
import { runGateway } from '../src/roles/roles.ts'

/**
 * The gateway's agent listener and the PKI ceremony against PostgreSQL 17
 * (control-plane.md §3, §5): `exponetdb node-pki init` as the worker only,
 * the root key in a new 0600 file and nowhere else, the listener opened only
 * once the PKI exists, HTTP/2 over TLS 1.3 only, the gateway chain carrying
 * the pinned root, client certificates required except for enrollment, and
 * the catalog's error codes.
 */

let db: MigratedTestDatabase
let dir = ''
const keyring = generateKeyringText('k2026a')
const SERVER_NAME = 'gateway.exdb.test'

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_gateway')
  dir = await mkdtemp(join(tmpdir(), 'exdb-gateway-'))
})

afterAll(async () => {
  await db?.drop()
  await rm(dir, { recursive: true, force: true })
})

function io(env: Record<string, string>) {
  const out: string[] = []
  const err: string[] = []
  return {
    io: { env, stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) },
    out,
    err,
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const address = s.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      s.close(() => resolve(port))
    })
  })
}

async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const v = await fn().catch(() => undefined as T)
    if ((v !== undefined && ok(v)) || Date.now() > deadline) {
      return v
    }
    await new Promise((r) => setTimeout(r, 200))
  }
}

interface Answer {
  readonly status: number
  readonly body: Record<string, unknown>
  readonly alpn: string | false | undefined
}

function agentRequest(
  port: number,
  ca: string,
  path: string,
  options: { body?: string; headers?: Record<string, string>; method?: string } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const session = http2Connect(`https://127.0.0.1:${port}`, {
      ca,
      servername: SERVER_NAME,
      minVersion: 'TLSv1.3',
    })
    session.on('error', reject)
    const req = session.request({
      ':method': options.method ?? 'POST',
      ':path': path,
      'content-type': 'application/json',
      ...options.headers,
    })
    let status = 0
    const chunks: Buffer[] = []
    req.on('response', (h) => {
      status = Number(h[':status'])
    })
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const alpn = session.alpnProtocol
      session.close()
      const text = Buffer.concat(chunks).toString('utf8')
      resolve({ status, body: text === '' ? {} : JSON.parse(text), alpn })
    })
    req.on('error', reject)
    if (options.body === undefined) {
      req.end()
    } else {
      req.end(options.body)
    }
  })
}

const PROTOCOL = {
  'x-exponetdb-protocol': 'exponetdb.node/v1',
  'x-exponetdb-agent-version': '1.0.0',
}

/** A well-formed enrollment; its proofs are noise. */
function enrollBody(tokenId: string, redeemKey: string): string {
  const b = (n: number) => randomBytes(n).toString('base64url')
  return JSON.stringify({
    tokenId,
    redeemKey,
    tlsKey: b(32),
    tlsKeyProof: b(64),
    nodeSigningKey: b(32),
    nodeSigningKeyProof: b(64),
    nodeEncryptionKey: b(32),
    bindProof: b(32),
    agentVersion: '1.0.0',
    protocolMajors: [1],
    host: {
      hostname: 'db-host-01',
      os: 'ubuntu 24.04',
      kernel: '6.8.0',
      cpus: 8,
      memoryBytes: 1 << 30,
      machineIdHash: `sha256:${'3'.repeat(64)}`,
    },
  })
}

describe('node-pki init and the gateway agent listener', () => {
  it('runs the ceremony as the worker only, writes the root key once, and opens the listener', async () => {
    const out = join(dir, 'root-key.pem')
    const args = [
      'node-pki',
      'init',
      '--gateway-url',
      'https://10.8.2.2:7443',
      '--server-name',
      SERVER_NAME,
      '--root-key-out',
      out,
    ]
    const asServe = io({
      EXPONETDB_CONTROL_STORE_URL: db.url('exdb_serve'),
      EXPONETDB_KEYRING: keyring,
    })
    expect(await runCommand(args, asServe.io)).toBe(2)
    expect(asServe.err.join('')).toContain('worker_login_required')
    await expect(stat(out)).rejects.toThrow()

    const asWorker = io({
      EXPONETDB_CONTROL_STORE_URL: db.url('exdb_worker'),
      EXPONETDB_KEYRING: keyring,
    })
    expect(await runCommand(args, asWorker.io)).toBe(0)
    const report = JSON.parse(asWorker.out.join(''))
    expect(report.rootFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(asWorker.out.join('')).not.toContain('PRIVATE KEY')
    expect(((await stat(out)).mode & 0o777).toString(8)).toBe('600')
    // A second ceremony is refused and leaves no file behind.
    const again = join(dir, 'root-key-2.pem')
    expect(await runCommand([...args.slice(0, -1), again], asWorker.io)).toBe(1)
    await expect(stat(again)).rejects.toThrow()
    // The root key is nowhere in the Control Store.
    const pki = await db.asSuperuser((c) =>
      c.query('SELECT root_certificate, root_fingerprint FROM nodes.pki'),
    )
    expect(pki.rows[0].root_fingerprint).toBe(report.rootFingerprint)

    const port = await freePort()
    let release: () => void = () => undefined
    const until = new Promise<void>((resolve) => {
      release = resolve
    })
    let internal = 0
    const config: GatewayConfig = {
      logLevel: 'warn',
      otlpEndpoint: undefined,
      internalListen: { host: '127.0.0.1', port: 0 },
      shutdownTimeoutMs: 10_000,
      keyringEnv: { EXPONETDB_KEYRING: keyring },
      role: 'gateway',
      controlStoreUrl: db.url('exdb_gateway'),
      installationId: db.installationId,
      agentListen: { host: '127.0.0.1', port },
    }
    const exit = runGateway(config, {
      until,
      write: () => undefined,
      onListening: (p) => {
        internal = p.internal
      },
    })
    const ready = await eventually(
      async () => (await fetch(`http://127.0.0.1:${internal}/healthz/ready`)).status,
      (s) => s === 200,
    )
    expect(ready).toBe(200)

    const der: Buffer = pki.rows[0].root_certificate
    const rootPem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END CERTIFICATE-----\n`
    // HTTP/2 over TLS 1.3, verified against the agent root for the server name.
    const malformed = await agentRequest(port, rootPem, '/agent/v1/enroll', {
      headers: PROTOCOL,
      body: '{"tokenId":1}',
    })
    expect(malformed.alpn).toBe('h2')
    expect(malformed).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } })
    expect(await agentRequest(port, rootPem, '/agent/v1/enroll', { body: '{}' })).toMatchObject({
      status: 400,
      body: { code: 'NODE_PROTOCOL_UNSUPPORTED' },
    })
    // Every endpoint but enrollment needs a client certificate.
    expect(
      await agentRequest(port, rootPem, '/agent/v1/hello', { headers: PROTOCOL, body: '{}' }),
    ).toMatchObject({ status: 403, body: { code: 'NODE_CERTIFICATE_REFUSED', retryable: false } })
    // A piece of the agent release needs the node's certificate too (ADR-0042 §3).
    expect(
      await agentRequest(port, rootPem, `/agent/v1/jobs/${newId('job', Date.now())}/package`, {
        headers: PROTOCOL,
        body: '{}',
      }),
    ).toMatchObject({ status: 403, body: { code: 'NODE_CERTIFICATE_REFUSED' } })
    expect(
      await agentRequest(port, rootPem, '/agent/v1/enroll', { headers: PROTOCOL, method: 'GET' }),
    ).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } })
    // Duplicate members are not JSON here.
    expect(
      await agentRequest(port, rootPem, '/agent/v1/enroll', {
        headers: PROTOCOL,
        body: '{"tokenId":"a","tokenId":"b"}',
      }),
    ).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } })

    // TLS 1.2 and HTTP/1.1 are refused.
    await expect(
      new Promise((resolve, reject) => {
        const s = tlsConnect({
          host: '127.0.0.1',
          port,
          ca: rootPem,
          servername: SERVER_NAME,
          maxVersion: 'TLSv1.2',
        })
        s.on('secureConnect', () => {
          s.end()
          resolve('connected')
        })
        s.on('error', reject)
      }),
    ).rejects.toThrow()
    // An HTTP/1.1 client gets Node's bare refusal for a non-HTTP/2 client:
    // 403, no agent API, connection closed.
    const http1 = await new Promise<{ status: number | undefined; body: string }>(
      (resolve, reject) => {
        const req = httpsRequest(
          {
            host: '127.0.0.1',
            port,
            ca: rootPem,
            servername: SERVER_NAME,
            method: 'POST',
            path: '/agent/v1/enroll',
            headers: PROTOCOL,
          },
          (res) => {
            let body = ''
            res.on('data', (c) => {
              body += String(c)
            })
            res.on('end', () => resolve({ status: res.statusCode, body }))
          },
        )
        req.on('error', reject)
        req.end('{}')
      },
    ).catch(() => ({ status: undefined, body: '' }))
    expect(http1.status === undefined || http1.status === 403).toBe(true)
    expect(http1.body).not.toContain('VALIDATION_FAILED')

    // The agent-version header is part of the protocol.
    expect(
      await agentRequest(port, rootPem, '/agent/v1/enroll', {
        headers: { 'x-exponetdb-protocol': 'exponetdb.node/v1' },
        body: '{}',
      }),
    ).toMatchObject({ status: 400, body: { code: 'NODE_PROTOCOL_UNSUPPORTED' } })
    // An enrollment body is small; 1 MiB is for authenticated requests.
    expect(
      await agentRequest(port, rootPem, '/agent/v1/enroll', {
        headers: PROTOCOL,
        body: JSON.stringify({ tokenId: 'x'.repeat(17 * 1024) }),
      }),
    ).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } })
    expect(
      await agentRequest(port, rootPem, '/agent/v1/enroll', {
        headers: { ...PROTOCOL, 'content-type': 'application/jsonx' },
        body: '{}',
      }),
    ).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED' } })
    // Requests without a client certificate are limited per address.
    const codes: unknown[] = []
    for (let i = 0; i < 45; i++) {
      const r = await agentRequest(port, rootPem, '/agent/v1/enroll', {
        headers: PROTOCOL,
        body: '{}',
      })
      codes.push(r.body['code'])
    }
    expect(codes).toContain('RATE_LIMITED')

    release()
    expect(await exit).toBe(0)
  }, 60_000)

  it('is reachable again soon after its clock, ahead at the start, was put right', async () => {
    const parsed = parseKeyring(keyring)
    if (!parsed.ok) throw new Error('keyring')
    const store = db.store('exdb_gateway')
    const pki = await loadGatewayPki(store, parsed.value)
    if (pki === undefined) throw new Error('no PKI')
    let aheadMs = 6 * 3_600_000
    const port = await freePort()
    const gateway = composeGateway(
      {
        agentListen: { host: '127.0.0.1', port },
        installationId: db.installationId,
        shutdownTimeoutMs: 1000,
      } as GatewayConfig,
      { store, keyring: parsed.value },
      createRuntime({
        role: 'gateway',
        logLevel: 'info',
        otlpEndpoint: undefined,
        clock: { nowMs: () => Date.now() + aheadMs },
        write: () => undefined,
      }),
      { identityCheckMs: 50 },
    )
    const rootPem = certificatePem(pki.rootCertificate)
    const ask = () =>
      agentRequest(port, rootPem, '/agent/v1/enroll', { headers: PROTOCOL, body: '{}' })
    await gateway.start()
    try {
      await expect(ask()).rejects.toMatchObject({
        cause: { code: 'CERT_NOT_YET_VALID' },
      })
      aheadMs = 0
      const answer = await eventually(ask, (a) => a.status === 422, 5_000)
      expect(answer).toMatchObject({ status: 422 })
    } finally {
      await gateway.stop()
    }
  })

  it('keeps TLS 1.3 only after the identity swap and resets a stalled body', async () => {
    const parsed = parseKeyring(keyring)
    if (!parsed.ok) throw new Error('keyring')
    const pki = await loadGatewayPki(db.store('exdb_gateway'), parsed.value)
    if (pki === undefined) throw new Error('no PKI')
    const logs: string[] = []
    const refuse = async () => {
      throw Object.assign(new Error('refused'), { code: 'NODE_ENROLLMENT_REFUSED' })
    }
    const api = { enroll: refuse } as unknown as AgentApi
    const listener = await listenAgentApi({
      host: '127.0.0.1',
      port: 0,
      identity: mintGatewayIdentity(pki, systemClock),
      clientRootPem: certificatePem(pki.rootCertificate),
      api,
      logger: createLogger({ role: 'gateway', level: 'info', write: (l) => logs.push(l) }),
      bodyDeadlineMs: 300,
    })
    const rootPem = certificatePem(pki.rootCertificate)
    const tls12 = () =>
      new Promise((resolve, reject) => {
        const socket = tlsConnect({
          host: '127.0.0.1',
          port: listener.port,
          ca: rootPem,
          servername: SERVER_NAME,
          maxVersion: 'TLSv1.2',
        })
        socket.on('secureConnect', () => {
          socket.end()
          resolve(socket.getProtocol())
        })
        socket.on('error', reject)
      })
    try {
      await expect(tls12()).rejects.toThrow()
      // The daily swap: setSecureContext resets the versions its options omit.
      listener.setIdentity(mintGatewayIdentity(pki, systemClock))
      await expect(tls12()).rejects.toThrow()
      const answered = await agentRequest(listener.port, rootPem, '/agent/v1/enroll', {
        headers: PROTOCOL,
        body: '{}',
      })
      expect(answered).toMatchObject({ status: 422, alpn: 'h2' })

      // A body that stalls is reset without an answer (the agent retries).
      const outcome = await new Promise<string>((resolve) => {
        const session = http2Connect(`https://127.0.0.1:${listener.port}`, {
          ca: rootPem,
          servername: SERVER_NAME,
        })
        session.on('error', () => resolve('session_error'))
        const req = session.request({
          ':method': 'POST',
          ':path': '/agent/v1/enroll',
          'content-type': 'application/json',
          ...PROTOCOL,
        })
        req.on('response', (h) => resolve(`answered ${h[':status']}`))
        req.on('close', () => {
          resolve(`reset ${req.rstCode}`)
          session.close()
        })
        req.on('error', () => undefined)
        req.write('{"tokenId":')
      })
      expect(outcome).toBe('reset 8')

      // A refused enrollment is logged as a warning with its token id; the
      // redeem key never appears.
      const tokenId = 'ent_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z'
      const redeemKey = randomBytes(32).toString('base64url')
      const refused = await agentRequest(listener.port, rootPem, '/agent/v1/enroll', {
        headers: PROTOCOL,
        body: enrollBody(tokenId, redeemKey),
      })
      expect(refused).toMatchObject({ status: 401, body: { code: 'NODE_ENROLLMENT_REFUSED' } })
      const line = logs.find((l) => l.includes('agent.refused'))
      expect(line).toContain(tokenId)
      expect(line).toContain('NODE_ENROLLMENT_REFUSED')
      expect(logs.join('\n')).not.toContain(redeemKey)
    } finally {
      await listener.close(1000)
    }
  }, 30_000)

  it('closes connections without a certificate by count and age, never one that enrolls or is of a node', async () => {
    const parsed = parseKeyring(keyring)
    if (!parsed.ok) throw new Error('keyring')
    const pki = await loadGatewayPki(db.store('exdb_gateway'), parsed.value)
    if (pki === undefined) throw new Error('no PKI')
    const logs: string[] = []
    let enrollments = 0
    const api = {
      enroll: async () => {
        enrollments += 1
        await new Promise((r) => setTimeout(r, 1000))
        throw Object.assign(new Error('refused'), { code: 'NODE_ENROLLMENT_REFUSED' })
      },
    } as unknown as AgentApi
    const rootPem = certificatePem(pki.rootCertificate)
    const listener = await listenAgentApi({
      host: '127.0.0.1',
      port: 0,
      identity: mintGatewayIdentity(pki, systemClock),
      clientRootPem: rootPem,
      api,
      logger: createLogger({ role: 'gateway', level: 'info', write: (l) => logs.push(l) }),
      limits: {
        unknown: 6,
        unknownPerAddress: 4,
        unknownMs: 2500,
        enrolling: 1,
        answerMs: 500,
        perNode: 2,
      },
      closedReportMs: 500,
    })
    const open: Socket[] = []
    const alive = () => open.filter((s) => !s.closed).length
    /** Says nothing after the TCP connection is there. */
    const silent = (localAddress: string) =>
      new Promise<void>((resolve) => {
        const socket = netConnect({ host: '127.0.0.1', port: listener.port, localAddress })
        socket.on('error', () => undefined)
        socket.once('connect', resolve)
        socket.resume()
        open.push(socket)
      })
    const agent = (nodeId: string, hours: number) => {
      const key = generateKeyPairSync('ed25519')
      const der = issueCertificate(
        {
          profile: 'node',
          serial: new Uint8Array(randomBytes(16)),
          commonName: nodeId,
          publicKey: {
            algorithm: 'ed25519',
            raw: new Uint8Array(
              Buffer.from(key.publicKey.export({ format: 'jwk' }).x ?? '', 'base64url'),
            ),
          },
          notBefore: new Date(Date.now() - 60_000),
          notAfter: new Date(Date.now() + hours * 3_600_000),
          uri: `urn:exponet:exponetdb:node:${db.installationId}:${nodeId}`,
        },
        pki.issuing,
      )
      const identity = {
        cert: certificatePem(der) + certificatePem(pki.issuingCaCertificate),
        key: key.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      }
      return () => {
        const session = http2Connect(`https://127.0.0.1:${listener.port}`, {
          ca: rootPem,
          servername: SERVER_NAME,
          ...identity,
        })
        session.on('error', () => undefined)
        return session
      }
    }
    const heartbeat = (session: ClientHttp2Session) =>
      new Promise<number>((resolve, reject) => {
        const req = session.request({
          ':method': 'POST',
          ':path': '/agent/v1/heartbeat',
          'content-type': 'application/json',
          ...PROTOCOL,
        })
        req.on('response', (h) => resolve(Number(h[':status'])))
        req.on('error', reject)
        req.resume()
        req.end('{}')
      })
    try {
      // One address holds four at most, all of them together six, and the new one stays.
      for (let i = 0; i < 6; i += 1) await silent('127.0.0.2')
      expect(
        await eventually(
          async () => alive(),
          (n) => n === 4,
        ),
      ).toBe(4)
      expect(open.at(-1)?.closed).toBe(false)
      for (let i = 0; i < 4; i += 1) await silent('127.0.0.3')
      expect(
        await eventually(
          async () => alive(),
          (n) => n === 6,
        ),
      ).toBe(6)

      // A node gets in while the share is full, and stays when the rest is closed for its age.
      const connectNode = agent('nod_01J00000000000000000000001', 2)
      const first = connectNode()
      expect(await heartbeat(first)).toBe(422)
      expect(
        await eventually(
          async () => alive(),
          (n) => n === 0,
          5_000,
        ),
      ).toBe(0)
      expect(await heartbeat(first)).toBe(422)

      // A TLS session without a certificate that never asks for anything ends as well.
      const idle = http2Connect(`https://127.0.0.1:${listener.port}`, {
        ca: rootPem,
        servername: SERVER_NAME,
      })
      idle.on('error', () => undefined)
      await new Promise((r) => idle.once('connect', r))
      // The same node with the certificate it had before.
      const replaced = agent('nod_01J00000000000000000000001', 1)
      const other = replaced()
      expect(await heartbeat(other)).toBe(422)
      expect(
        await eventually(
          async () => idle.destroyed,
          (d) => d,
          5_000,
        ),
      ).toBe(true)

      // The third connection of a node ends the oldest one with its oldest certificate.
      const second = connectNode()
      expect(await heartbeat(second)).toBe(422)
      expect(
        await eventually(
          async () => other.destroyed,
          (d) => d,
          5_000,
        ),
      ).toBe(true)
      const again = replaced()
      await new Promise((r) => again.once('close', r))
      expect([first.destroyed, second.destroyed]).toEqual([false, false])

      // An enrollment at work is not among those a rush closes, and only so many run at once.
      const enroll = () =>
        agentRequest(listener.port, rootPem, '/agent/v1/enroll', {
          headers: PROTOCOL,
          body: enrollBody('ent_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', randomBytes(32).toString('base64url')),
        })
      const running = enroll()
      await eventually(
        async () => enrollments,
        (n) => n === 1,
      )
      expect(await enroll()).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } })
      for (let i = 0; i < 20; i += 1) await silent('127.0.0.1')
      expect(await running).toMatchObject({ status: 401 })
      expect(enrollments).toBe(1)

      // Neither a client that never takes its answer nor one that hangs up keeps the place: the
      // first gives it back with the answer, the second only when its enrollment is done.
      const enrollThen = (settings: { initialWindowSize?: number }, hangUp: boolean) => {
        const session = http2Connect(`https://127.0.0.1:${listener.port}`, {
          ca: rootPem,
          servername: SERVER_NAME,
          settings,
        })
        session.on('error', () => undefined)
        const req = session.request({
          ':method': 'POST',
          ':path': '/agent/v1/enroll',
          'content-type': 'application/json',
          ...PROTOCOL,
        })
        req.on('error', () => undefined)
        req.end(enrollBody('ent_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z', randomBytes(32).toString('base64url')))
        if (hangUp) setTimeout(() => session.destroy(), 300)
        return session
      }
      const deaf = enrollThen({ initialWindowSize: 0 }, false)
      const deafClosed = new Promise((r) => deaf.once('close', r))
      await new Promise((r) => setTimeout(r, 1200))
      enrollThen({}, true)
      await new Promise((r) => setTimeout(r, 600))
      expect(enrollments).toBe(3)
      expect(await enroll()).toMatchObject({ status: 429 })
      await deafClosed
      await new Promise((r) => setTimeout(r, 700))
      expect(await enroll()).toMatchObject({ status: 401 })

      const lines = await eventually(
        async () => logs.filter((l) => l.includes('agent.connections_closed')),
        (l) =>
          ['share', 'age', 'node'].every((reason) => l.join().includes(`"reason":"${reason}"`)),
      )
      expect(lines.join()).toMatch(/"count":[1-9][0-9]*,"reason":"node"/)
      expect(lines.join()).toMatch(/"count":[1-9][0-9]*,"reason":"age"/)
      expect(lines.join()).toMatch(/"count":[1-9][0-9]*,"reason":"share"/)
      for (const s of [first, second]) s.destroy()
    } finally {
      for (const s of open) s.destroy()
      await listener.close(1000)
    }
  }, 30_000)
})
