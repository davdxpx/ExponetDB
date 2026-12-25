import { createServer, type Socket } from 'node:net'
import { TLSSocket } from 'node:tls'
import { loginPassword, testTargets } from '@exponetdb/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ConnectionBudget,
  type ConnectionSpec,
  ROLE_NAMES,
  TargetError,
  TargetSession,
} from '../src/index.ts'

/**
 * A server that refuses or falls silent and never closes the connection, as a pooler, a proxy or a
 * broken path can (PostgreSQL itself closes after it refused). The driver waits for the server to
 * close, so without a deadline of its own the caller would wait for ever, and with it the worker's
 * whole round of health samples.
 */

/** One backend message: a type byte, its length, its body. */
const message = (type: string, body: Buffer = Buffer.alloc(0)): Buffer => {
  const head = Buffer.alloc(5)
  head.write(type, 'latin1')
  head.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([head, body])
}
const REFUSED = message('E', Buffer.from('SFATAL\0VFATAL\0C53300\0Mrefused\0\0'))
const READY = message('Z', Buffer.from('I'))
const SIGNED_IN = Buffer.concat([message('R', Buffer.alloc(4)), READY])

/** The answer to a simple query: one row of text columns. */
function row(values: Readonly<Record<string, string>>): Buffer {
  const count = Buffer.alloc(2)
  count.writeInt16BE(Object.keys(values).length)
  const columns = Object.keys(values).map((name) => {
    const rest = Buffer.alloc(18)
    rest.writeInt32BE(25, 6) // text
    rest.writeInt16BE(-1, 10)
    rest.writeInt32BE(-1, 12)
    return Buffer.concat([Buffer.from(`${name}\0`), rest])
  })
  const cells = Object.values(values).map((value) => {
    const length = Buffer.alloc(4)
    length.writeInt32BE(Buffer.byteLength(value))
    return Buffer.concat([length, Buffer.from(value)])
  })
  return Buffer.concat([
    message('T', Buffer.concat([count, ...columns])),
    message('D', Buffer.concat([count, ...cells])),
    message('C', Buffer.from('SELECT 1\0')),
    READY,
  ])
}

interface Unclosed {
  readonly port: number
  /** Whether the client's side is gone: what the server still sends is refused. */
  readonly clientGone: () => Promise<boolean>
}

const started: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of started.splice(0)) await stop()
})

/** Answers the TLS request, then the startup packet and each query with the next of `answers`; never closes. */
async function unclosed(tls: string, ...answers: Buffer[]): Promise<Unclosed> {
  const t = testTargets()
  const sockets: Socket[] = []
  let gone = false
  // `allowHalfOpen`: the end of the client's side must not end this one by itself.
  const server = createServer({ allowHalfOpen: true }, (plain) => {
    sockets.push(plain)
    const lost = () => {
      gone = true
      plain.destroy()
    }
    plain.on('error', lost)
    plain.once('data', () => {
      if (tls !== '') plain.write(tls)
      if (tls !== 'S') return
      const secure = new TLSSocket(plain, {
        isServer: true,
        allowHalfOpen: true,
        cert: t.serverCertPem,
        key: t.serverKeyPem,
      } as ConstructorParameters<typeof TLSSocket>[1])
      sockets.push(secure)
      secure.on('error', lost)
      let next = 0
      secure.on('data', () => {
        const answer = answers[next++]
        if (answer !== undefined) secure.write(answer)
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  started.push(async () => {
    for (const s of sockets) s.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the server did not bind')
  return {
    port: address.port,
    clientGone: async () => {
      for (let i = 0; i < 20 && !gone; i++) {
        sockets.at(-1)?.write('x')
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      return gone
    },
  }
}

/** The refusal of `open`, how long it took, and whether the budget has its place back. */
async function opened(server: Unclosed) {
  const t = testTargets()
  const spec: ConnectionSpec = {
    endpoint: {
      host: '127.0.0.1',
      port: server.port,
      tlsServerName: t.serverName,
      caPem: t.caPem,
    },
    database: 'app',
    role: 'observer',
    user: ROLE_NAMES.observer,
    password: loginPassword(ROLE_NAMES.observer),
    applicationName: 'exponetdb/test/unclosed',
  }
  const pool = new ConnectionBudget(1)
  const began = performance.now()
  const error = await TargetSession.open(spec, {
    budget: { pool, key: 'one' },
    limits: { connectTimeoutMs: 1000 },
    guardProtocol: 'simple',
  }).then(
    () => undefined,
    (e: unknown) => e,
  )
  const tookMs = performance.now() - began
  const release = await pool.acquire('one', 50)
  release()
  if (!(error instanceof TargetError)) throw new Error('expected a refusal')
  return { error, tookMs }
}

const GUARDED = row({
  system_identifier: '1',
  database: 'app',
  database_oid: '2',
  version_num: '170000',
  pid: '3',
  backend_start: '2026-01-01',
  ssl: 't',
  superuser: 'f',
  login: 'exdb_observer',
})

describe('a server that never closes the connection', () => {
  it.each([
    ['never answers', '', [], 'TARGET_UNAVAILABLE', 'connect_timeout'],
    ['has no TLS', 'N', [], 'TARGET_TLS_FAILED', 'tls_unavailable'],
    ['refuses the connection', 'S', [REFUSED], 'TARGET_UNAVAILABLE', 'too_many_connections'],
    [
      'refuses the first query',
      'S',
      [SIGNED_IN, REFUSED],
      'TARGET_UNAVAILABLE',
      'too_many_connections',
    ],
    [
      'refuses the settings',
      'S',
      [SIGNED_IN, GUARDED, REFUSED],
      'TARGET_UNAVAILABLE',
      'too_many_connections',
    ],
  ])(
    'is left within seconds when it %s, with the reason for it',
    async (_case, tls, answers, code, reason) => {
      const server = await unclosed(tls, ...answers)
      const { error, tookMs } = await opened(server)
      expect(error).toMatchObject({ code, reason })
      // The driver's connect deadline (1 s here), then 2 s for the server to close.
      expect(tookMs).toBeLessThan(5_000)
      expect(await server.clientGone()).toBe(true)
    },
  )
})
