import { createServer, type Server, type Socket, connect as tcpConnect } from 'node:net'

/** What happens to the COMMIT that was waited for. */
export type CommitFault =
  /** It does not reach the server until `release`. */
  | 'hold'
  /** The server runs it, and its answer goes nowhere. */
  | 'hide_reply'

export interface CaughtCommit {
  /** Resolves when the COMMIT is there: held back, or run by the server. */
  readonly reached: Promise<void>
  /** Lets a held COMMIT through. */
  release(): void
}

interface Waiting {
  readonly statement: RegExp
  readonly fault: CommitFault
  readonly reach: () => void
  readonly released: Promise<void>
}

const SSL_REQUEST = 80877103

/**
 * A relay in front of the Control Store that finds the COMMIT of one kind of transaction. One
 * request of a person is several transactions; the drill names the one it means by a statement in
 * it. The connections of the tests to the Control Store are not encrypted, so the relay reads them.
 */
export class CommitProxy {
  readonly #server: Server
  readonly #sockets = new Set<Socket>()
  #waiting: Waiting | undefined
  #port = 0

  private constructor(host: string, port: number) {
    this.#server = createServer((client) => {
      const upstream = tcpConnect(port, host)
      for (const socket of [client, upstream]) {
        this.#sockets.add(socket)
        socket.on('close', () => this.#sockets.delete(socket))
        socket.on('error', () => socket.destroy())
      }
      client.on('close', () => upstream.destroy())
      upstream.on('close', () => client.destroy())
      this.#relay(client, upstream)
    })
  }

  static async start(host: string, port: number): Promise<CommitProxy> {
    const proxy = new CommitProxy(host, port)
    await new Promise<void>((resolve) => proxy.#server.listen(0, '127.0.0.1', resolve))
    const address = proxy.#server.address()
    if (address === null || typeof address === 'string') throw new Error('proxy did not bind')
    proxy.#port = address.port
    return proxy
  }

  get port(): number {
    return this.#port
  }

  /** Waits for the next COMMIT of a transaction that ran a matching statement. */
  catchCommit(statement: RegExp, fault: CommitFault): CaughtCommit {
    let reach: () => void = () => undefined
    let release: () => void = () => undefined
    const reached = new Promise<void>((resolve) => {
      reach = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    this.#waiting = { statement, fault, reach, released }
    return { reached, release }
  }

  /** Forgets a COMMIT that was waited for and never came. */
  forget(): void {
    this.#waiting = undefined
  }

  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy()
    await new Promise<void>((resolve) => this.#server.close(() => resolve()))
  }

  #relay(client: Socket, upstream: Socket): void {
    let started = false
    /** The statements since the last BEGIN. */
    let transaction: string[] = []
    let hidden: Waiting | undefined
    let buffer = Buffer.alloc(0)
    upstream.on('data', (chunk: Buffer) => {
      // The answer is here, so the server is done with the COMMIT.
      if (hidden !== undefined) hidden.reach()
      else client.write(chunk)
    })
    client.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const head = started ? 1 : 0
        if (buffer.length < head + 4) return
        const length = head + buffer.readInt32BE(head)
        if (buffer.length < length) return
        const message = buffer.subarray(0, length)
        buffer = buffer.subarray(length)
        if (!started) {
          started = message.readInt32BE(4) !== SSL_REQUEST
          upstream.write(message)
          continue
        }
        const text = statementText(message)
        if (text === undefined) {
          upstream.write(message)
          continue
        }
        if (/^BEGIN\b/i.test(text)) transaction = []
        transaction.push(text)
        const waiting = this.#waiting
        if (
          waiting !== undefined &&
          /^COMMIT\b/i.test(text) &&
          transaction.some((statement) => waiting.statement.test(statement))
        ) {
          this.#waiting = undefined
          if (waiting.fault === 'hide_reply') {
            hidden = waiting
          } else {
            waiting.reach()
            void waiting.released.then(() => upstream.write(message))
            continue
          }
        }
        upstream.write(message)
      }
    })
  }
}

/** The text of a simple query or of a `Parse` message. */
function statementText(message: Buffer): string | undefined {
  const type = String.fromCharCode(message[0] ?? 0)
  if (type === 'Q') return message.toString('utf8', 5).split('\0')[0]
  if (type === 'P') return message.toString('utf8', 5).split('\0')[1]
  return undefined
}
