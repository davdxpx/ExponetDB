import { randomInt } from 'node:crypto'
import type { Socket } from 'node:net'

/**
 * Who may hold how many of the agent listener's connections
 * ([control-plane.md §5](../../../../../exponetdb-docs/07-node-agent/control-plane.md#5-gateway)).
 *
 * A connection counts as unknown until TLS has verified a client certificate on it, and stays
 * unknown when it has none (enrollment). Unknown connections have a share of their own and a short
 * life, so they never take the places of the nodes. When the share is full, one of them goes, picked
 * at random and never the new one: whoever fills it cannot know which, and a node, whose handshake
 * takes milliseconds, gets in after a few attempts at most unless the flood is very fast. An
 * enrollment whose request is complete leaves the share, since its token is spent while it runs.
 */
export interface ConnectionLimits {
  readonly unknown: number
  readonly unknownPerAddress: number
  /** How long an unknown connection may exist. */
  readonly unknownMs: number
  /** Enrollments at work at the same time, and how long the connection of one may wait for it. */
  readonly enrolling: number
  readonly enrollingMs: number
  /** How long its connection may take to receive the answer. */
  readonly answerMs: number
  readonly perNode: number
}

/** Why a limit ended a connection. */
export type ClosedFor = 'share' | 'age' | 'node'

interface Unknown {
  readonly socket: Socket
  readonly address: string
  readonly timer: NodeJS.Timeout
}

interface Verified {
  readonly socket: Socket
  readonly notAfterMs: number
}

/** The far end of a connection; the TLS socket over a TCP socket has the same. */
type Peer = Pick<Socket, 'remoteAddress' | 'remotePort'>
const keyOf = (peer: Peer): string => `${peer.remoteAddress} ${peer.remotePort}`

export class Connections {
  readonly #limits: ConnectionLimits
  readonly #onClosed: (reason: ClosedFor) => void
  /** In the order they came. */
  readonly #unknown = new Map<string, Unknown>()
  readonly #nodes = new Map<string, Set<Verified>>()
  #enrolling = 0

  constructor(limits: ConnectionLimits, onClosed: (reason: ClosedFor) => void) {
    this.#limits = limits
    this.#onClosed = onClosed
  }

  /** A new TCP connection, before its handshake. */
  opened(socket: Socket): void {
    const address = socket.remoteAddress
    // Gone before it was accepted.
    if (address === undefined) {
      socket.destroy()
      return
    }
    const key = keyOf(socket)
    const timer = this.#closeAfter(socket, this.#limits.unknownMs)
    this.#unknown.set(key, { socket, address, timer })
    socket.once('close', () => {
      if (this.#unknown.get(key)?.socket === socket) this.#forget(key)
    })
    const all = [...this.#unknown.values()]
    const same = all.filter((u) => u.address === address)
    if (same.length > this.#limits.unknownPerAddress) this.#endOneOf(same)
    else if (all.length > this.#limits.unknown) this.#endOneOf(all)
  }

  /**
   * The request of an enrollment is complete. The caller runs it and calls the answer when it is
   * done. `undefined`: too many are at work, or the connection is gone and nobody would get the
   * certificate, so it must not start.
   */
  enrolling(peer: Peer): (() => void) | undefined {
    if (this.#enrolling >= this.#limits.enrolling) return undefined
    const socket = this.#forget(keyOf(peer))
    if (socket === undefined || socket.destroyed) return undefined
    this.#enrolling += 1
    let timer = this.#closeAfter(socket, this.#limits.enrollingMs)
    socket.once('close', () => clearTimeout(timer))
    return () => {
      // Counted by the work and not by the connection: one that is lost does not end the work, and
      // one that does not take its answer is not work.
      this.#enrolling -= 1
      clearTimeout(timer)
      if (!socket.destroyed) timer = this.#closeAfter(socket, this.#limits.answerMs)
    }
  }

  /** TLS verified the certificate of a node on a connection. */
  verified(peer: Peer, nodeId: string, notAfterMs: number): void {
    const socket = this.#forget(keyOf(peer))
    if (socket === undefined || socket.destroyed) return
    const held = this.#nodes.get(nodeId) ?? new Set<Verified>()
    this.#nodes.set(nodeId, held)
    const own: Verified = { socket, notAfterMs }
    held.add(own)
    socket.once('close', () => {
      held.delete(own)
      if (held.size === 0) this.#nodes.delete(nodeId)
    })
    if (held.size <= this.#limits.perNode) return
    // The oldest connection of the oldest certificate: one that the node has replaced, wherever
    // it is used, never ends a connection of its successor.
    const first = [...held].reduce((a, b) => (b.notAfterMs < a.notAfterMs ? b : a))
    held.delete(first)
    this.#close(first.socket, 'node')
  }

  #closeAfter(socket: Socket, ms: number): NodeJS.Timeout {
    return setTimeout(() => this.#close(socket, 'age'), ms).unref()
  }

  #forget(key: string): Socket | undefined {
    const unknown = this.#unknown.get(key)
    clearTimeout(unknown?.timer)
    this.#unknown.delete(key)
    return unknown?.socket
  }

  /** The last of them is the new one. */
  #endOneOf(unknown: readonly Unknown[]): void {
    const one = unknown[randomInt(unknown.length - 1)]
    if (one === undefined) return
    this.#forget(keyOf(one.socket))
    this.#close(one.socket, 'share')
  }

  #close(socket: Socket, reason: ClosedFor): void {
    socket.destroy()
    this.#onClosed(reason)
  }
}
