import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

const MAIN = fileURLToPath(new URL('../../../src/main.ts', import.meta.url))
const SHIFTED_CLOCK = fileURLToPath(new URL('./shifted-clock.mjs', import.meta.url))

/** A port nobody listens on now (the program refuses port 0). */
export async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (address === null || typeof address === 'string') throw new Error('no free port')
  return address.port
}

/**
 * A role of the program, the worker unless a drill says otherwise, as an operating system process,
 * so a drill can kill it (`SIGKILL`: no cleanup runs, as in a crash or an out-of-memory kill),
 * freeze it (`SIGSTOP`) or stop it the way a container runtime does (`SIGTERM`).
 */
export class RoleProcess {
  readonly #child: ChildProcess
  readonly #lines: string[] = []

  private constructor(child: ChildProcess) {
    this.#child = child
    let rest = ''
    const collect = (chunk: Buffer) => {
      rest += chunk.toString('utf8')
      const lines = rest.split('\n')
      rest = lines.pop() ?? ''
      this.#lines.push(...lines)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
  }

  static async start(
    env: Readonly<Record<string, string>>,
    options: { readonly clockShiftMs?: number; readonly role?: 'worker' | 'serve' } = {},
  ): Promise<RoleProcess> {
    const shift = options.clockShiftMs
    const role = options.role ?? 'worker'
    const port = await freePort()
    const child = spawn(
      process.execPath,
      [
        '--liftoff-only',
        '--conditions=@exponetdb/source',
        ...(shift === undefined ? [] : ['--import', SHIFTED_CLOCK]),
        MAIN,
        role,
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          EXPONETDB_INTERNAL_LISTEN: `127.0.0.1:${port}`,
          ...env,
          ...(shift === undefined ? {} : { DRILL_CLOCK_SHIFT_MS: String(shift) }),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    const started = new RoleProcess(child)
    const deadline = Date.now() + 60_000
    while (!started.logged('process.started')) {
      if (child.exitCode !== null || Date.now() > deadline) {
        child.kill('SIGKILL')
        throw new Error(`the ${role} did not start:\n${started.log()}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return started
  }

  get running(): boolean {
    return this.#child.exitCode === null && this.#child.signalCode === null
  }

  logged(event: string): boolean {
    return this.#lines.some((l) => l.includes(event))
  }

  log(): string {
    return this.#lines.slice(-60).join('\n')
  }

  /** Freezes the process: its connections stay open and nothing of it runs. */
  freeze(): void {
    this.#child.kill('SIGSTOP')
  }

  thaw(): void {
    this.#child.kill('SIGCONT')
  }

  /** Ends the process at once, without any cleanup of its own. */
  async kill(): Promise<void> {
    await this.#end('SIGKILL')
  }

  /** Asks the process to stop and returns its exit code. */
  async terminate(): Promise<number | null> {
    await this.#end('SIGTERM')
    return this.#child.exitCode
  }

  async #end(signal: 'SIGKILL' | 'SIGTERM'): Promise<void> {
    if (!this.running) return
    const exited = once(this.#child, 'exit')
    this.#child.kill(signal)
    await exited
  }
}
