import { createServer } from 'node:net'

/** Below the ports the system gives out by itself (from 32768 on Linux, from 49152 elsewhere). */
const FIRST = 20_000
const COUNT = 12_000

let last = 0

/**
 * A port for a listener that has to know its number before it starts. The
 * system never gives it to anybody else: a port of its own choice that is let
 * go again may go to the next listener on port 0, or to a connection, before
 * the one it was chosen for takes it, also while that one restarts. No two
 * calls of a process give the same port, and processes next to each other
 * start 50 ports apart.
 */
export async function freePort(): Promise<number> {
  for (let tries = 0; tries < 1000; tries++) {
    last += 1
    const port = FIRST + ((process.pid * 50 + last) % COUNT)
    if (await isFree(port)) return port
  }
  throw new Error('no free port')
}

function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)))
  })
}
