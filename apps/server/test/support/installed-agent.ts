import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, expect } from 'vitest'
import {
  AGENT_DIR,
  eventually,
  type HostWorld,
  LabUnavailable,
  run,
  SYSTEMD,
} from './host-world.ts'

/**
 * A node agent at the places a real host has it (node-runbook.md §2), for the scenarios about its
 * installation: the shipped units under their own names, the programs in /usr, the state in /var/lib.
 * It needs a real systemd and refuses a machine that already has an agent; everything it puts there
 * is removed afterwards. The releases are signed with the update lab's key, which only end-to-end
 * builds trust.
 */
export const LIB = '/usr/lib/exponetdb-node'
export const STATE = '/var/lib/exponetdb-node'
export const ETC = '/etc/exponetdb-node'
export const UPDATE = '/var/lib/exponetdb-node-update'
export const HELPER_STATE = '/var/lib/exponetdb-node-helper'
/** The records and the logs of the backup programs that the root helper starts. */
export const ENGINE = '/var/lib/exponetdb-node-engine'
/** The units of the backup programs that the root helper started. */
const RUNS = 'exponetdb-run-*.service'
const LAB = '/etc/exponetdb-update-lab.json'
const DOC = '/usr/share/doc/exponetdb-node'
export const AGENT_UNIT = 'exponetdb-node.service'
export const HELPER_SOCKET = 'exponetdb-node-helper.socket'
export const HELPER_UNIT = 'exponetdb-node-helper.service'
const GUARD_UNITS = ['exponetdb-node-update-guard.service', 'exponetdb-node-update-settle.service']
const COPIED_UNITS = [AGENT_UNIT, HELPER_UNIT, HELPER_SOCKET]
const UNITS = [...COPIED_UNITS, ...GUARD_UNITS]
const SYSTEM = '/etc/systemd/system'
/** What an installed and enrolled agent has on a host; all of it is the test's to remove. */
const PATHS = [LIB, STATE, ETC, UPDATE, HELPER_STATE, ENGINE, LAB, DOC]
const AGENT = '/usr/bin/exponetdb-node'
const HELPER = '/usr/sbin/exponetdb-node-helper'
const DROP_IN = '10-exponetdb-lab.conf'

export class InstalledAgent {
  readonly #w: HostWorld
  /** The test put something on the machine; it is removed afterwards. */
  #installed = false
  #since = ''

  constructor(w: HostWorld) {
    this.#w = w
  }

  get #pack(): string {
    return join(this.#w.dir, 'pack')
  }

  release(name: string): string {
    return join(this.#w.dir, 'releases', name)
  }

  /**
   * Refuses an unfit machine, then settles how the shipped units run in the test. With
   * `updateDeadlineSeconds` the agent can be updated through ExponetDB; agents up to 0.9 cannot.
   */
  async prepare(options: { readonly updateDeadlineSeconds?: number } = {}): Promise<void> {
    if (!SYSTEMD) throw new LabUnavailable('platform', 'the scenario needs systemd as PID 1')
    const units = ['', '.d'].flatMap((end) => UNITS.map((u) => join(SYSTEM, `${u}${end}`)))
    const present = [...PATHS, AGENT, HELPER, ...units].filter((path) => existsSync(path))
    if (present.length > 0) {
      throw new LabUnavailable(
        'environment',
        `this machine has a node agent: ${present.join(', ')}`,
      )
    }
    const deadline = options.updateDeadlineSeconds
    if (deadline !== undefined) {
      await run('go', ['build', '-o', this.#pack, './packaging/update-lab/pack'], {
        cwd: AGENT_DIR,
      })
    }

    this.#installed = true
    this.#since = this.#w.logMark().since
    if (deadline !== undefined) {
      await writeFile(LAB, (await run(this.#pack, ['-settings', String(deadline)])).stdout)
    }
    const group = (await run('id', ['-gn', this.#w.agentUser])).stdout.trim()
    const clock = 'Environment=EXPONETDB_NODE_E2E_CLOCK=synchronized'
    const faults = (program: string, path: string) =>
      `Environment=EXPONETDB_${program}_E2E_FAULTS=${path}`
    await dropIn(AGENT_UNIT, [
      '[Service]',
      `User=${this.#w.agentUser}`,
      `Group=${group}`,
      clock,
      faults('NODE', join(STATE, 'faults')),
      ...(deadline === undefined ? [] : [`Environment=EXPONETDB_NODE_E2E_UPDATE=${LAB}`]),
    ])
    await dropIn(HELPER_SOCKET, ['[Socket]', `SocketGroup=${group}`])
    const helperKey =
      deadline === undefined ? [] : [`Environment=EXPONETDB_NODE_HELPER_E2E_UPDATE=${LAB}`]
    await dropIn(HELPER_UNIT, [
      '[Service]',
      clock,
      faults('NODE_HELPER', join(HELPER_STATE, 'faults')),
      ...helperKey,
    ])
    if (deadline === undefined) return
    for (const unit of GUARD_UNITS) await dropIn(unit, ['[Service]', ...helperKey])
  }

  /** Builds the agent and the root helper of one version; end-to-end builds append `-e2e` to it. */
  async build(
    version: string,
    source = AGENT_DIR,
  ): Promise<{ readonly agent: string; readonly helper: string }> {
    const out = (binary: string) => join(this.#w.dir, `${binary}-${version}`)
    await Promise.all(
      ['exponetdb-node', 'exponetdb-node-helper'].map((binary) =>
        run(
          'go',
          [
            'build',
            '-tags',
            'e2e',
            '-ldflags',
            `-X main.version=${version}`,
            '-o',
            out(binary),
            `./cmd/${binary}`,
          ],
          { cwd: source },
        ),
      ),
    )
    return { agent: out('exponetdb-node'), helper: out('exponetdb-node-helper') }
  }

  /** Packs a release; one from another source is packed by its own tool, with its own units. */
  async packRelease(
    name: string,
    version: string,
    agent?: string,
    source = AGENT_DIR,
  ): Promise<void> {
    const programs = await this.build(version, source)
    let pack = this.#pack
    if (source !== AGENT_DIR) {
      pack = join(this.#w.dir, `pack-${version}`)
      await run('go', ['build', '-o', pack, './packaging/update-lab/pack'], { cwd: source })
    }
    await run(
      pack,
      ['-version', `${version}-e2e`, '-out', this.release(name)].concat([
        '-helper',
        programs.helper,
        '-agent',
        agent ?? programs.agent,
      ]),
      { cwd: source },
    )
  }

  /** Installs a packed release with its own root helper, in the layout for updates. */
  async install(name: string, options: { readonly enable: boolean }): Promise<void> {
    const from = this.release(name)
    const helper = (await readdir(from)).find((file) => file.startsWith('exponetdb-node-helper-'))
    if (helper === undefined) throw new Error(`no root helper in ${from}`)
    const program = join(from, helper)
    await chmod(program, 0o755)
    await run(
      program,
      [
        'install',
        ...(options.enable ? ['--enable'] : []),
        '--from',
        from,
        '--manifest',
        join(from, 'manifest.json'),
        '--signature',
        join(from, 'manifest.json.sig'),
      ],
      { env: { ...process.env, EXPONETDB_NODE_HELPER_E2E_UPDATE: LAB } },
    )
  }

  /**
   * Installs the programs and units of a release one by one, as node-runbook.md §2.2 tells an operator to for a
   * release without the layout for updates. Links that a later release put there go first.
   */
  async copy(
    programs: { readonly agent: string; readonly helper: string },
    systemd: string,
  ): Promise<void> {
    for (const unit of UNITS) {
      for (const dir of ['', 'multi-user.target.wants', 'sockets.target.wants']) {
        await rm(join(SYSTEM, dir, unit), { force: true })
      }
    }
    await run('install', ['-m', '0755', programs.agent, AGENT])
    await run('install', ['-m', '0755', programs.helper, HELPER])
    await run('install', [
      '-m',
      '0644',
      ...COPIED_UNITS.map((unit) => join(systemd, unit)),
      `${SYSTEM}/`,
    ])
    await run('systemctl', ['daemon-reload'])
    await run('systemctl', ['enable', HELPER_SOCKET, AGENT_UNIT])
  }

  async start(): Promise<void> {
    await run('systemctl', ['start', HELPER_SOCKET, AGENT_UNIT])
  }

  async stop(): Promise<void> {
    await run('systemctl', ['stop', AGENT_UNIT, HELPER_SOCKET, HELPER_UNIT])
  }

  /** Enrolls the installed agent as an operator does (node-runbook.md §3) and starts it. */
  async enroll(config: { readonly pgbackrestConfig?: string } = {}): Promise<void> {
    const w = this.#w
    const uid = Number((await run('id', ['-u', w.agentUser])).stdout.trim())
    const gid = Number((await run('id', ['-g', w.agentUser])).stdout.trim())
    await run('install', ['-d', '-m', '0700', '-o', String(uid), '-g', String(gid), STATE])
    await mkdir(ETC, { mode: 0o755 })
    const configPath = join(ETC, 'config.json')
    await writeFile(
      configPath,
      JSON.stringify({
        schema: 'exponetdb.node-config/v1',
        stateDirectory: STATE,
        helperSocket: '/run/exponetdb-node/helper.sock',
        agentUser: w.agentUser,
        disabledCapabilities: [],
        instances: [w.instance],
        ...config,
      }),
      { mode: 0o644 },
    )
    const prepared = {
      uid,
      gid,
      state: STATE,
      helperDir: HELPER_STATE,
      configPath,
      trustPath: join(ETC, 'helper-trust.json'),
      faults: join(STATE, 'faults'),
      helperFaults: join(HELPER_STATE, 'faults'),
    }
    const token = await w.enrollmentToken()
    // The installed program, as the operator runs it.
    await copyFile(AGENT, join(w.dir, 'exponetdb-node'))
    const enrolled = await w.runEnroll(prepared, token)
    expect(enrolled.ok, enrolled.stderr).toBe(true)
    const nodeId = /enrolled as (nod_[0-9A-Z]{26})/.exec(enrolled.stdout)?.[1] ?? ''
    await run(HELPER, ['trust', '--agent-state', STATE])
    w.node = { ...prepared, nodeId, token }
    await this.start()
    await w.nodeOnline()
  }

  /** What the units logged since the scenario began. */
  async logs(): Promise<string> {
    const units = UNITS.flatMap((unit) => ['-u', unit])
    return (await run('journalctl', ['--no-pager', '--since', this.#since, ...units])).stdout
  }

  /** Takes everything off the machine again. */
  async remove(): Promise<void> {
    if (!this.#installed) return
    // A helper that hangs may take minutes to stop, and nothing here needs its end.
    await run('systemctl', ['kill', '--signal=KILL', ...UNITS, RUNS]).catch(() => undefined)
    // One call would stop nothing where one of the units is not installed.
    await run('systemctl', ['stop', RUNS]).catch(() => undefined)
    await run('systemctl', ['stop', ...UNITS]).catch(() => undefined)
    for (const unit of UNITS) {
      await rm(join(SYSTEM, `${unit}.d`), { recursive: true, force: true })
    }
    const wants = ['multi-user.target.wants', 'sockets.target.wants']
    const links = ['', ...wants].flatMap((dir) => UNITS.map((unit) => join(SYSTEM, dir, unit)))
    for (const path of [AGENT, HELPER, ...links, ...PATHS]) {
      await rm(path, { recursive: true, force: true })
    }
    await run('systemctl', ['daemon-reload'])
  }

  /** The version the control plane shows for the node. */
  async shownVersion(): Promise<string> {
    const r = await this.#w.call('GET', `/api/v1/nodes/${this.#w.requireNode().nodeId}`)
    expect(r.status).toBe(200)
    return r.body.agentVersion
  }

  /** Waits until the node says that it runs this version. */
  async shows(version: string): Promise<void> {
    await eventually(
      `${version} to be shown`,
      () => this.shownVersion(),
      (now) => now === version,
      60_000,
    )
  }
}

async function dropIn(unit: string, lines: readonly string[]): Promise<void> {
  const path = join(SYSTEM, `${unit}.d`, DROP_IN)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${lines.join('\n')}\n`, { mode: 0o644 })
}

/** An agent for one host scenario: its log after a failed test, and the machine as it was afterwards. */
export function installedAgent(w: HostWorld): InstalledAgent {
  const host = new InstalledAgent(w)
  afterEach(async (context) => {
    if (context.task.result?.state !== 'fail') return
    console.error((await host.logs()).split('\n').slice(-200).join('\n'))
  })
  afterAll(() => host.remove(), 120_000)
  return host
}
