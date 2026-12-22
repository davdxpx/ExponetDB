import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { serverFor } from '@exponetdb/testkit'
import type { McpWorld } from '../../support/mcp-int-world.ts'

/**
 * The disposable server containers of a drill, treated as machines that can fail: the process is
 * killed as in a power loss, or the disk is filled until PostgreSQL gets "No space left on
 * device". A drill that does this needs servers of its own; nothing else may run on them.
 */
const run = promisify(execFile)

async function docker(...args: string[]): Promise<string> {
  const { stdout } = await run('docker', args, { timeout: 90_000 })
  return stdout.trim()
}

/** A small file system every container has: Docker's 64 MiB tmpfs. */
const SMALL = '/dev/shm'

export class ServerContainer {
  readonly #name: string

  private constructor(name: string) {
    this.#name = name
  }

  /** The PostgreSQL 17 server of the managed targets. */
  static target(): ServerContainer {
    const name = serverFor(17).container
    if (name === undefined) throw new Error('EXDB_TEST_TARGETS names no container')
    return new ServerContainer(name)
  }

  /** The server EXDB_TEST_PG_URL names (the Control Store), found by its published port. */
  static async controlStore(db: McpWorld['db']): Promise<ServerContainer> {
    const { hostname, port } = new URL(process.env['EXDB_TEST_PG_URL'] ?? '')
    if (hostname !== '127.0.0.1') throw new Error('the drills break a local container only')
    const name = await docker('ps', '--filter', `publish=${port}`, '--format', '{{.Names}}')
    if (name === '' || name.includes('\n')) throw new Error(`no single container on port ${port}`)
    const container = new ServerContainer(name)
    // The very server the tests use, not another one that happens to have this port.
    const identity = 'SELECT system_identifier::text AS id FROM pg_control_system()'
    const here = await db.asSuperuser(async (c) => (await c.query(identity)).rows[0]?.id)
    if (here !== (await container.sql('postgres', identity))) {
      throw new Error(`${name} is not the server of EXDB_TEST_PG_URL`)
    }
    return container
  }

  /** Kills the server without a shutdown; PostgreSQL recovers from its log at the next start. */
  async crash(): Promise<void> {
    await docker('kill', '--signal', 'KILL', this.#name)
  }

  async start(): Promise<void> {
    await docker('start', this.#name)
    for (let i = 0; i < 120; i++) {
      const ready = await this.sql('postgres', 'SELECT 1').catch(() => '')
      if (ready === '1') return
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    throw new Error(`${this.#name} did not come back`)
  }

  /** Runs one statement as the superuser on the container's own socket. */
  async sql(database: string, statement: string): Promise<string> {
    return docker(
      'exec',
      '-u',
      'postgres',
      this.#name,
      ...['psql', '-U', 'postgres'],
      ...['-v', 'ON_ERROR_STOP=1', '-d', database, '-tAc', statement],
    )
  }

  /** Saves a database as it is now, with its grants and settings, to a file in the container. */
  async save(database: string, file: string): Promise<void> {
    await docker(
      ...['exec', '-u', 'postgres', this.#name, 'pg_dump', '-U', 'postgres'],
      ...['--create', '-f', file, database],
    )
  }

  /** Deletes a database under its users, then builds it again from a saved file. */
  async loseAndRestore(database: string, file: string): Promise<void> {
    await this.sql('postgres', `DROP DATABASE "${database}" WITH (FORCE)`)
    await docker(
      ...['exec', '-u', 'postgres', this.#name, 'psql', '-X', '-q', '-U', 'postgres'],
      ...['-v', 'ON_ERROR_STOP=1', '-d', 'postgres', '-o', '/dev/null', '-f', file],
    )
    await docker('exec', this.#name, 'rm', '-f', file)
  }

  /** Moves a database onto the small file system. Every connection to it is dropped. */
  async moveToSmallDisk(database: string): Promise<void> {
    await docker('exec', '-u', 'postgres', this.#name, 'mkdir', '-p', `${SMALL}/drill`)
    const known = await this.sql(
      'postgres',
      `SELECT count(*) FROM pg_tablespace WHERE spcname = 'drill'`,
    )
    if (known === '0') {
      await this.sql('postgres', `CREATE TABLESPACE drill LOCATION '${SMALL}/drill'`)
    }
    await this.#exclusive(database, 'drill')
  }

  /** Back to the ordinary disk, so the small one can go away with the container. */
  async moveBack(database: string): Promise<void> {
    await this.#exclusive(database, 'pg_default')
    await this.sql('postgres', 'DROP TABLESPACE drill')
  }

  async #exclusive(database: string, tablespace: string): Promise<void> {
    await this.sql('postgres', `ALTER DATABASE "${database}" ALLOW_CONNECTIONS false`)
    try {
      await this.sql(
        'postgres',
        `SELECT count(pg_terminate_backend(pid, 5000)) FROM pg_stat_activity WHERE datname = '${database}'`,
      )
      await this.sql('postgres', `ALTER DATABASE "${database}" SET TABLESPACE ${tablespace}`)
    } finally {
      await this.sql('postgres', `ALTER DATABASE "${database}" ALLOW_CONNECTIONS true`)
    }
  }

  /** Fills the small file system to the last byte. */
  async fillDisk(): Promise<void> {
    // dd ends with an error when nothing is left, which is the point.
    const script = `dd if=/dev/zero of=${SMALL}/ballast bs=64k 2>/dev/null; dd if=/dev/zero of=${SMALL}/ballast2 bs=512 2>/dev/null; df --output=avail ${SMALL} | tail -1`
    const free = await docker('exec', this.#name, 'sh', '-c', script)
    if (Number(free) !== 0) throw new Error(`the disk is not full: ${free} KiB left`)
  }

  async freeDisk(): Promise<void> {
    await docker('exec', this.#name, 'rm', '-f', `${SMALL}/ballast`, `${SMALL}/ballast2`)
  }
}
