import { createServer, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { ControlStore, checkRestoredStore, type RestoreCheckOptions } from '../src/index.ts'

/**
 * A server that answers and never closes the connection, as a pooler, a proxy or a broken path can
 * (PostgreSQL itself closes when the client says goodbye). The verification of a migration runs on
 * a connection of its own while the migration lock is held, so waiting for that close without end
 * would hang a migration after its check had passed.
 */
const message = (type: string, body: Buffer = Buffer.alloc(0)): Buffer => {
  const head = Buffer.alloc(5)
  head.write(type, 'latin1')
  head.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([head, body])
}
const READY = message('Z', Buffer.from('I'))

const started: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of started.splice(0)) await stop()
})

const REFUSED = message('E', Buffer.from('SFATAL\0VFATAL\0C53300\0Mrefused\0\0'))

async function answering(options: { readonly closes: boolean; readonly refuses?: boolean }) {
  const sockets: Socket[] = []
  let gone = false
  let goodbye = false
  // `allowHalfOpen`: the end of the client's side must not end this one by itself.
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.push(socket)
    socket.on('error', () => {
      gone = true
      socket.destroy()
    })
    socket.once('data', () => {
      socket.write(
        options.refuses === true ? REFUSED : Buffer.concat([message('R', Buffer.alloc(4)), READY]),
      )
      socket.on('data', (sent: Buffer) => {
        const type = sent.toString('latin1', 0, 1)
        if (type === 'Q') socket.write(Buffer.concat([message('C', Buffer.from('SET\0')), READY]))
        if (type === 'X') {
          goodbye = true
          if (options.closes) socket.end()
        }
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
    store: new ControlStore({
      url: `postgres://exdb_migrate@127.0.0.1:${address.port}/app?sslmode=disable`,
      role: 'exdb_migrate',
    }),
    /** Whether the client said goodbye, as the protocol asks, and did not only drop the socket. */
    saidGoodbye: () => goodbye,
    /** Whether the client's side is gone: what is still sent is refused. */
    clientGone: async () => {
      for (let i = 0; i < 20 && !gone; i++) {
        sockets.at(-1)?.write('x')
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      return gone
    },
  }
}

describe('closing a connection of its own', () => {
  it.each([
    ['a result', async () => 'verified', 'verified'],
    ['an error', () => Promise.reject(new Error('the check failed')), 'the check failed'],
  ])(
    'ends within seconds when the server never closes, with %s kept',
    async (_case, body, outcome) => {
      const { store, saidGoodbye, clientGone } = await answering({ closes: false })
      const began = performance.now()
      const got = await store
        .isolated(async (session) => {
          await session.query('test.isolated', 'SET lock_timeout = 0')
          return body()
        })
        .catch((error: unknown) => (error instanceof Error ? error.message : error))
      expect(got).toBe(outcome)
      expect(performance.now() - began).toBeLessThan(5_000)
      expect(saidGoodbye()).toBe(true)
      expect(await clientGone()).toBe(true)
    },
  )

  it('ends a restore check within seconds when its server refuses and never closes', async () => {
    const { port, clientGone } = await answering({ closes: false, refuses: true })
    const began = performance.now()
    await expect(
      checkRestoredStore({
        restoredUrl: `postgres://postgres@127.0.0.1:${port}/postgres?sslmode=disable`,
        dump: { database: 'app' },
      } as RestoreCheckOptions),
    ).rejects.toMatchObject({ sqlstate: '53300' })
    expect(performance.now() - began).toBeLessThan(5_000)
    expect(await clientGone()).toBe(true)
  })

  it('does not wait for the limit when the server closes', async () => {
    const { store, saidGoodbye } = await answering({ closes: true })
    const began = performance.now()
    await store.isolated((session) => session.query('test.isolated', 'SET lock_timeout = 0'))
    expect(performance.now() - began).toBeLessThan(1_500)
    expect(saidGoodbye()).toBe(true)
  })
})
