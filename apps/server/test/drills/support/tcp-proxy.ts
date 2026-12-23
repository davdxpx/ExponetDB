import { createServer, type Server, type Socket, connect as tcpConnect } from 'node:net'

/**
 * A TCP relay in front of the drill's Control Store that can be cut. The target servers have the
 * protocol-aware `FaultProxy` of the test kit; the Control Store connection only needs to go away
 * and come back.
 */
export class TcpProxy {
  readonly #server: Server
  readonly #sockets = new Set<Socket>()
  #refusing = false
  #port = 0

  private constructor(host: string, port: number) {
    this.#server = createServer((client) => {
      this.#track(client)
      if (this.#refusing) {
        client.destroy()
        return
      }
      const upstream = tcpConnect(port, host)
      this.#track(upstream)
      client.pipe(upstream)
      upstream.pipe(client)
      client.on('close', () => upstream.destroy())
      upstream.on('close', () => client.destroy())
    })
  }

  static async start(host: string, port: number): Promise<TcpProxy> {
    const proxy = new TcpProxy(host, port)
    await new Promise<void>((resolve) => proxy.#server.listen(0, '127.0.0.1', resolve))
    const address = proxy.#server.address()
    if (address === null || typeof address === 'string') throw new Error('proxy did not bind')
    proxy.#port = address.port
    return proxy
  }

  get port(): number {
    return this.#port
  }

  /** Drops every connection and refuses new ones until `restore`. */
  cut(): void {
    this.#refusing = true
    for (const s of this.#sockets) s.destroy()
  }

  restore(): void {
    this.#refusing = false
  }

  async stop(): Promise<void> {
    this.cut()
    await new Promise<void>((resolve) => this.#server.close(() => resolve()))
  }

  #track(socket: Socket): void {
    this.#sockets.add(socket)
    socket.on('close', () => this.#sockets.delete(socket))
    socket.on('error', () => socket.destroy())
  }
}
