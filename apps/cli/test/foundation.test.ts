import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actionDefinition, isActionId, SERVER_PROVIDERS } from '@exponetdb/contracts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse, parseDuration, UsageError } from '../src/cli/args.ts'
import { EXIT, exitFor } from '../src/cli/exit.ts'
import { type CommandSpec, commandName } from '../src/cli/spec.ts'
import { COMMANDS } from '../src/commands/index.ts'
import { completionScript } from '../src/local/completion.ts'
import { run } from '../src/main.ts'
import { OUTPUT_SCHEMA, result } from '../src/output/model.ts'
import { renderHuman, renderJson, renderNdjson, type Terminal } from '../src/output/render.ts'
import { clean, cleanLine, truncate, width } from '../src/output/text.ts'
import { planBlocks } from '../src/output/views.ts'
import { CLI_VERSION } from '../src/version.ts'
import { testIo } from './support.ts'

/**
 * The CLI foundation without a server: the registry (every command has
 * help and dispatches), the parser, terminal safety, the renderer at
 * several widths, the output contract and the exit codes.
 */
let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'exdb-cli-f-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const noNetwork: typeof fetch = () => Promise.reject(new Error('no network in this test'))

async function cli(argv: readonly string[], extra: Partial<Parameters<typeof testIo>[0]> = {}) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await run(
    argv,
    testIo({ configDir: join(dir, 'config'), fetch: noNetwork, stdout, stderr, ...extra }),
  )
  return { code, stdout: stdout.join(''), stderr: stderr.join('') }
}

describe('the command registry', () => {
  it('has unique names and aliases, and every command has help that names it', async () => {
    const names = COMMANDS.flatMap((c) => [c.path, ...(c.aliases ?? [])].map((p) => p.join(' ')))
    expect(new Set(names).size).toBe(names.length)
    for (const c of COMMANDS) {
      const help = await cli([...c.path, '--help'])
      expect(help.code, commandName(c)).toBe(0)
      expect(help.stdout).toContain(`Usage: exponetdb ${commandName(c)}`)
      expect(help.stdout).toContain(c.summary)
      if (c.locality === 'remote') expect(help.stdout).toContain('Runs: against the server')
    }
  })

  it('shows the help of a command under its other names too', async () => {
    for (const c of COMMANDS) {
      for (const alias of c.aliases ?? []) {
        const help = await cli(['help', ...alias])
        expect(help.code, alias.join(' ')).toBe(0)
        expect(help.stdout).toContain(`Usage: exponetdb ${commandName(c)}`)
      }
    }
    const group = await cli(['help', 'database'])
    expect(group.code).toBe(0)
    expect(group.stdout).toContain('target list')
  })

  it('lists every command (and only them) in `commands --json`', async () => {
    const out = await cli(['commands', '--json'])
    expect(out.code).toBe(0)
    const doc = JSON.parse(out.stdout)
    expect(doc.schema).toBe(OUTPUT_SCHEMA)
    expect(doc.data.items.map((i: { command: string }) => i.command)).toEqual(
      COMMANDS.map(commandName),
    )
  })

  it('shows root and group help without a command, and refuses an unknown one with a suggestion', async () => {
    const root = await cli([])
    expect(root.code).toBe(0)
    expect(root.stdout).toContain('Usage: exponetdb <command>')
    const group = await cli(['profile'])
    expect(group.code).toBe(0)
    expect(group.stdout).toContain('profile add')
    const typo = await cli(['profle', 'list'])
    expect(typo.code).toBe(EXIT.usage)
    expect(typo.stderr).toContain('Unknown command: profle list')
    expect(typo.stderr).toContain('Did you mean: exponetdb profile list')
  })

  it('prints the version without the network', async () => {
    for (const argv of [['--version'], ['version']]) {
      const out = await cli(argv)
      expect(out.code).toBe(0)
      // The release train writes CLI_VERSION (versioning.md); the test never pins a number.
      expect(out.stdout).toContain(CLI_VERSION)
    }
    const json = JSON.parse((await cli(['version', '-o', 'json'])).stdout)
    expect(json.data).toMatchObject({
      version: CLI_VERSION,
      commit: 'source',
      outputSchema: OUTPUT_SCHEMA,
    })
  })

  it('generates completion scripts from the registry (no network on Tab)', () => {
    for (const shell of ['bash', 'zsh', 'fish'] as const) {
      const script = completionScript(shell, COMMANDS)
      expect(script).toContain('profile')
      expect(script).toContain('whoami')
      expect(script).not.toMatch(/curl|wget|fetch|exponetdb (login|whoami)/)
    }
    const bad: CommandSpec = { ...(COMMANDS[0] as CommandSpec), path: ['x;rm'] }
    expect(() => completionScript('bash', [bad])).toThrow()
  })
})

describe('the argument parser', () => {
  const spec: CommandSpec = {
    path: ['thing', 'do'],
    summary: 'Test.',
    group: 'general',
    args: [{ name: 'id', description: 'An id.', required: true }],
    flags: [
      { name: 'limit', type: 'number', description: 'n' },
      { name: 'mode', type: 'enum', values: ['fast', 'safe'], description: 'm' },
      { name: 'wait', type: 'duration', description: 'w' },
      { name: 'tags', type: 'list', description: 't' },
      { name: 'force', type: 'boolean', description: 'f' },
    ],
    locality: 'local',
    effect: 'local',
    output: 'X',
    run: async () => result({ command: 'thing do' }),
  }

  it('takes global flags anywhere, --flag=value, -- and negative numbers', () => {
    const p = parse(
      [spec],
      [
        '--json',
        'thing',
        '--server',
        'https://a.test',
        'do',
        'x1',
        '--limit=-3',
        '--mode',
        'safe',
        '--wait',
        '2m',
        '--tags',
        'a, b',
        '-q',
      ],
    )
    expect(p.command?.path).toEqual(['thing', 'do'])
    expect(p.input.args['id']).toBe('x1')
    expect(p.input.flags).toMatchObject({
      limit: -3,
      mode: 'safe',
      wait: 120_000,
      tags: ['a', 'b'],
    })
    expect(p.global).toMatchObject({ output: 'json', server: 'https://a.test', quiet: true })
    const dashes = parse([spec], ['thing', 'do', '--', '--force'])
    expect(dashes.input.args['id']).toBe('--force')
    expect(dashes.input.flags['force']).toBeUndefined()
  })

  it('refuses unknown flags with a suggestion, missing values, bad enums and conflicting repeats', () => {
    const refuse = (argv: string[]) => {
      try {
        parse([spec], argv)
      } catch (e) {
        if (e instanceof UsageError) return [e.message, e.suggestion]
        throw e
      }
      throw new Error('accepted')
    }
    expect(refuse(['thing', 'do', 'x', '--limt', '1'])).toEqual(['Unknown flag: --limt', '--limit'])
    expect(refuse(['thing', 'do', 'x', '--limit'])[0]).toBe('--limit needs a value.')
    expect(refuse(['thing', 'do', 'x', '--mode', 'fsat'])).toEqual([
      '--mode is one of fast, safe.',
      '--mode fast',
    ])
    expect(refuse(['thing', 'do', 'x', '--limit', '1', '--limit', '2'])[0]).toContain('given twice')
    expect(refuse(['thing', 'do'])[0]).toBe('Missing argument <id>.')
    expect(refuse(['thing', 'do', ''])[0]).toBe('Argument <id> is empty.')
    expect(refuse(['thing', 'do', 'x', 'y'])[0]).toBe('Unexpected argument: y')
    expect(refuse(['thing', 'do', 'x', '--json', '-o', 'table'])[0]).toBe(
      '--json and --output disagree.',
    )
  })

  it('takes every server provider of the contract and refuses another with a suggestion', () => {
    const create = COMMANDS.find((c) => commandName(c) === 'server create')
    expect(create?.flags?.find((f) => f.name === 'provider')?.values).toEqual(SERVER_PROVIDERS)
    for (const provider of SERVER_PROVIDERS) {
      const p = parse(COMMANDS, ['server', 'create', 'db-01', '--provider', provider])
      expect(p.input.flags['provider'], provider).toBe(provider)
    }
    try {
      parse(COMMANDS, ['server', 'create', 'db-01', '--provider', 'hetzner_clod'])
      throw new Error('accepted')
    } catch (e) {
      if (!(e instanceof UsageError)) throw e
      expect(e.message).toContain('--provider is one of hetzner_cloud, hetzner_robot,')
      expect(e.suggestion).toBe('--provider hetzner_cloud')
    }
  })

  it('reads durations', () => {
    expect(parseDuration('250ms')).toBe(250)
    expect(parseDuration('30')).toBe(30_000)
    expect(parseDuration('1h')).toBe(3_600_000)
    expect(parseDuration('1d')).toBeUndefined()
    expect(parseDuration('-1s')).toBeUndefined()
  })
})

describe('terminal safety', () => {
  const hostile = [
    'a\u001b[2J\u001b[Hb', // clear screen, cursor home
    'c\u001b]8;;https://evil.test\u0007link\u001b]8;;\u0007d', // OSC 8 hyperlink
    'e\u001b]52;c;Y2xpcA==\u0007f', // OSC 52 clipboard
    'g\u001bP+q\u001b\\h', // DCS
    'i\u009b31mj', // 8-bit CSI
    'k\u009d0;title\u009cl', // 8-bit OSC
    'm‮evil‬n', // bidi override
    'o⁦p⁩q', // isolates
    'r\u0007\u0008s\u007f', // BEL, BS, DEL
  ]

  it('removes escape sequences, C1 controls and bidi steering, and keeps the text', () => {
    expect(hostile.map(clean)).toEqual([
      'ab',
      'clinkd',
      'ef',
      'gh',
      'ij',
      'kl',
      'meviln',
      'opq',
      'rs',
    ])
    expect(clean('tab\there\nnext')).toBe('tab\there\nnext')
    expect(cleanLine('one\ntwo\tthree')).toBe('one two three')
  })

  it('measures width by grapheme and truncates with a visible mark', () => {
    expect(width('abc')).toBe(3)
    expect(width('数据库')).toBe(6)
    expect(width('é')).toBe(1)
    expect(width('👍🏽')).toBe(2)
    expect(truncate('数据库数据库', 7)).toBe('数据库…')
    expect(truncate('abcdef', 4, true)).toBe('abc~')
    expect(truncate('abc', 3)).toBe('abc')
  })

  it('renders hostile remote text inert in every format', () => {
    const r = result({
      command: 'x',
      data: { name: hostile[1] },
      items: [{ name: hostile[0] }],
      blocks: [
        { kind: 'header', title: hostile[2] ?? '', context: [['Server', hostile[3] ?? '']] },
        { kind: 'fields', rows: [['Name', hostile[4] ?? '']] },
        { kind: 'table', columns: [{ title: 'NAME' }], rows: [[hostile[6] ?? '']] },
      ],
      error: { code: 'X', message: hostile[5] ?? '', remediation: hostile[7] ?? '' },
      next: [hostile[8] ?? ''],
    })
    const { out, err } = renderHuman(r, { columns: 80, color: false, ascii: false, quiet: false })
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for control characters
    const controls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/
    for (const line of [...out, ...err]) expect(line).not.toMatch(controls)
    // JSON escapes them (data stays data); the document is one line of valid JSON per record.
    for (const line of renderNdjson(r, {})) expect(line).not.toMatch(controls)
    expect(renderJson(r, {})).not.toMatch(controls)
  })
})

describe('the human renderer names the data of a refusal (TC-022)', () => {
  const terminal = { columns: 100, color: false, ascii: false, quiet: false }
  const A = '01M5X840BP8JXGEQGS0PHPTB58'
  const B = '01M5X840BMQPER7PK6WH64NR2J'
  const refused = (code: string, details: unknown) =>
    renderHuman(
      result({ command: 'migration plan', error: { code, message: 'refused', details } }),
      terminal,
    ).err

  it('prints the bundle and the ids a dependency refusal lacks', () => {
    expect(refused('MIGRATION_DEPENDENCY_UNKNOWN', { migrationId: A, missing: [B] })).toEqual(
      expect.arrayContaining([`  migrationId: ${A}`, `  missing: ${B}`]),
    )
    expect(refused('MIGRATION_DEPENDENCY_MISSING', { missing: [A, B] })).toContain(
      `  missing: ${A}, ${B}`,
    )
    expect(refused('MIGRATION_DEPENDENCY_CYCLE', { cycle: [A, B] })).toContain(
      `  cycle: ${A} → ${B}`,
    )
  })

  it('says what made a plan stale and which ledger rows disagree (VC-153)', () => {
    const stale = refused('PLAN_STALE', {
      planId: 'pln_01M5X840BP8JXGEQGS0PHPTB58',
      changedBindings: [
        { binding: 'content', actual: 'invalid' },
        { binding: 'fingerprint\u001b[31mred', actual: 'x\u001b[0m' },
      ],
    })
    expect(stale).toContain('  changed: content (actual: invalid)')
    expect(stale.some((l) => l.startsWith('  changed: fingerprint'))).toBe(true)
    expect(stale.join('\n').includes('\u001b')).toBe(false)
    expect(refused('LEDGER_DIVERGENCE', { unrecorded: [A], missing: [B] })).toEqual(
      expect.arrayContaining([`  unrecorded: ${A}`, `  missing: ${B}`]),
    )
    expect(refused('CLUSTER_IDENTITY_MISMATCH', { pinned: '1', observed: '2' })).toEqual(
      expect.arrayContaining(['  pinned: 1', '  observed: 2']),
    )
  })

  it('cuts a long list and keeps hostile text inert', () => {
    const many = Array.from({ length: 8 }, (_, i) => `01M5X840BP8JXGEQGS0PHPTB5${i}`)
    const lines = refused('MIGRATION_DEPENDENCY_MISSING', { missing: many })
    expect(lines).toContain(`  missing: ${many.slice(0, 5).join(', ')}, … 3 more`)
    const hostile = refused('MIGRATION_DEPENDENCY_UNKNOWN', {
      migrationId: 'x\u001b[31mred',
      missing: ['a\nb'],
    })
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for control characters
    const controls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/
    for (const line of hostile) expect(line).not.toMatch(controls)
  })
})

describe('the help of a plan command (TC-057)', () => {
  it('says --wait applies to --apply only, and that a plan alone applies nothing', async () => {
    for (const path of [
      ['node', 'postgres', 'reload'],
      ['project', 'update'],
    ]) {
      const help = (await cli([...path, '--help'])).stdout
      expect(help, path.join(' ')).toMatch(/--wait[^\n]*--apply/)
      expect(help, path.join(' ')).toContain('Without --apply nothing is applied')
    }
  })

  it('does so for every command that only plans (the review of group I)', async () => {
    const planning = COMMANDS.filter(
      (c) => c.effect === 'plan' && (c.flags ?? []).some((f) => f.name === 'apply'),
    )
    expect(planning.length).toBeGreaterThan(10)
    const plain = planning
      .filter((c) =>
        (c.flags ?? []).some((f) => f.name === 'wait' && !f.description.startsWith('With --apply')),
      )
      .map((c) => c.path.join(' '))
    expect(plain).toEqual([])
  })

  it('keeps the plain wording for a command that applies at once', async () => {
    const help = (await cli(['migration', 'apply', '--help'])).stdout
    expect(help).toMatch(/--wait\s+Wait until applied and verified \(the default\)/)
  })
})

describe('a refused node plan names the capability, the field and the reason (TC-056)', () => {
  const terminal = { columns: 100, color: false, ascii: false, quiet: false }
  const refused = (code: string, details: unknown, remediation?: string) =>
    renderHuman(
      result({
        command: 'node postgres roles',
        error: {
          code,
          message: 'refused',
          ...(remediation === undefined ? {} : { remediation }),
          details,
        },
      }),
      terminal,
    ).err

  it('prints the capability that must be inspected first', () => {
    expect(refused('NODE_OBSERVATION_STALE', { capability: 'agent.diagnostics@2' })).toContain(
      '  capability: agent.diagnostics@2',
    )
  })

  it('prints the reason of a registry conflict and the field of a validation failure', () => {
    expect(refused('REGISTRY_CONFLICT', { reason: 'ca_bundle_lacks_postgres_ca' })).toContain(
      '  reason: ca_bundle_lacks_postgres_ca',
    )
    expect(
      refused('VALIDATION_FAILED', {
        errors: [{ path: '/args/database', code: 'invalid', message: 'Required.' }],
      }),
    ).toContain('  /args/database: Required.')
  })
})

describe('the plan view shows the change of a node plan (TC-001)', () => {
  const terminal = { columns: 110, color: false, ascii: false, quiet: false }
  const plan = (kind: string, content: object, analysis: object) =>
    ({
      id: 'pln_01M00000000000000000000007',
      kind,
      kindVersion: 1,
      class: 'high',
      state: 'active',
      planHash: `sha256:pv1:${'b'.repeat(64)}`,
      createdAt: '2026-10-28T10:00:00.000000Z',
      expiresAt: '2026-10-28T10:15:00.000000Z',
      subject: {
        targetId: null,
        targetPath: null,
        clusterId: 'cls_01M00000000000000000000001',
        nodeId: 'nod_01M00000000000000000000001',
        tier: 'nonprod',
      },
      decision: 'allow',
      requirements: [],
      overriddenRules: [],
      approvals: { required: 0, given: 0 },
      change: { content, analysis },
    }) as unknown as Parameters<typeof planBlocks>[0]
  const shown = (p: Parameters<typeof planBlocks>[0]) =>
    renderHuman(result({ command: 'plan show', blocks: planBlocks(p) }), terminal).out.join('\n')

  it('shows the pg_hba rules before and after and the access it protects', () => {
    const text = shown(
      plan(
        'postgres.hba.apply',
        {
          change: {
            managedRules: [
              {
                type: 'hostssl',
                database: ['all'],
                user: ['app'],
                address: '10.8.0.0/16',
                method: 'scram-sha-256',
                map: null,
              },
              {
                type: 'local',
                database: ['all'],
                user: ['all'],
                address: null,
                method: 'reject',
                map: null,
              },
            ],
            protectedAccess: [
              {
                role: 'exdb_reader',
                database: 'postgres',
                address: '10.8.1.1',
                method: 'scram-sha-256',
              },
            ],
          },
        },
        {
          managedBlockBefore: ['hostssl all app 10.8.0.0/16 scram-sha-256'],
          foreignRules: 3,
          managedRulesAfter: 2,
          protectedAccess: {
            requested: 1,
            derived: [
              {
                role: 'exdb_migrator',
                database: 'postgres',
                address: '10.8.1.1',
                method: 'scram-sha-256',
              },
            ],
          },
        },
      ),
    )
    // After: the rules the plan writes, one per line, as pg_hba.conf reads them.
    expect(text).toMatch(/After:\s+hostssl all app 10\.8\.0\.0\/16 scram-sha-256/)
    expect(text).toContain('local all all reject')
    // Before: the managed block now in the file.
    expect(text).toMatch(/Before:\s+hostssl all app 10\.8\.0\.0\/16 scram-sha-256/)
    expect(text).toMatch(/Foreign rules kept:\s+3/)
    // The access the plan keeps: the requested and the derived one.
    expect(text).toContain('exdb_reader postgres 10.8.1.1')
    expect(text).toContain('exdb_migrator postgres 10.8.1.1')
  })

  it('shows what a restart would sever, per role, and what else it waits for', () => {
    const text = shown(
      plan(
        'postgres.restart',
        { change: {}, targetIds: ['tgt_01M00000000000000000000005'] },
        {
          observed: {
            shutdownMode: 'fast',
            pendingRestart: ['shared_buffers'],
            connections: [
              { role: 'staging_app', count: 9 },
              { role: null, count: 1 },
            ],
            activeBackups: 1,
            activeMaintenance: 0,
            replicationSlots: [{ name: 'standby_a', active: true }],
          },
        },
      ),
    )
    expect(text).toMatch(/staging_app\s+9/)
    expect(text).toMatch(/Pending restart:\s+shared_buffers/)
    expect(text).toMatch(/Active backups:\s+1/)
    expect(text).toContain('standby_a')
    expect(text).toContain('tgt_01M00000000000000000000005')
  })

  it('shows the config parameters, the role steps, the extension steps and the certificate names', () => {
    expect(
      shown(
        plan(
          'postgres.config.apply',
          {
            change: {
              changes: [
                { name: 'work_mem', value: '8MB' },
                { name: 'max_wal_size', value: null },
              ],
              reload: true,
            },
          },
          { parameters: [{ name: 'work_mem', effect: 'reload' }], needsRestart: false },
        ),
      ),
    ).toMatch(/work_mem\s+8MB/)
    expect(
      shown(
        plan(
          'postgres.roles.apply',
          { change: { steps: [{ op: 'grant_membership', role: 'reports', member: 'analyst' }] } },
          { steps: [{ op: 'grant_membership', role: 'reports', classification: 'high' }] },
        ),
      ),
    ).toMatch(/grant_membership\s+reports/)
    expect(
      shown(
        plan(
          'postgres.extensions.apply',
          {
            change: {
              database: 'staging',
              steps: [{ op: 'create', name: 'pg_stat_statements', version: '1.11' }],
            },
          },
          { database: 'staging', installedBefore: [] },
        ),
      ),
    ).toMatch(/create\s+pg_stat_statements/)
    expect(
      shown(
        plan(
          'postgres.tls.rotate',
          { change: { dnsNames: ['pg.exdb.test'], ipAddresses: ['10.8.1.1'], validityDays: 30 } },
          { certificateBefore: { notAfter: '2026-11-30T00:00:00Z' } },
        ),
      ),
    ).toMatch(/pg\.exdb\.test/)
  })

  it('keeps hostile text from a rule inert', () => {
    const text = shown(
      plan(
        'postgres.hba.apply',
        {
          change: {
            managedRules: [
              {
                type: 'host',
                database: 'a\u001b[31mb',
                user: 'all',
                address: '1.2.3.4/32',
                method: 'reject',
              },
            ],
            protectedAccess: [],
          },
        },
        {
          managedBlockBefore: [],
          foreignRules: 0,
          managedRulesAfter: 1,
          protectedAccess: { requested: 0, derived: [] },
        },
      ),
    )
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for control characters
    const controls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/
    expect(text).not.toMatch(controls)
  })
})

describe('the human renderer', () => {
  const r = result({
    command: 'thing list',
    blocks: [
      {
        kind: 'header',
        title: 'Targets',
        context: [
          ['Server', 'https://db.example.test'],
          ['Profile', 'local'],
          ['Installation', 'ins_01M4QPP4T3E31ANKDVSR7T3YHS'],
        ],
      },
      {
        kind: 'table',
        columns: [
          { title: 'ID' },
          { title: 'NAME', flexible: true },
          { title: 'TIER' },
          { title: 'STATE' },
        ],
        rows: [
          [
            'tgt_01M4QPP4T3E31ANKDVSR7T3YHS',
            'Customer analytics warehouse (Frankfurt, primary)',
            'prod',
            'active',
          ],
          ['tgt_01M4QN37EYQ6X0NFPAQRPK5FAG', 'Staging', 'nonprod', 'suspended'],
        ],
      },
      {
        kind: 'fields',
        rows: [
          ['Plan', 'pln_01M4QN37EYQ6X0NFPAQRPK5FAG'],
          ['Note', null],
        ],
      },
    ],
  })

  for (const columns of [40, 60, 80, 120]) {
    it(`fits ${columns} columns without losing an id`, () => {
      const terminal: Terminal = { columns, color: false, ascii: false, quiet: false }
      const { out } = renderHuman(r, terminal)
      for (const line of out) expect(width(line), line).toBeLessThanOrEqual(Math.max(columns, 80))
      const text = out.join('\n')
      expect(text).toContain('tgt_01M4QPP4T3E31ANKDVSR7T3YHS')
      expect(text).toContain('pln_01M4QN37EYQ6X0NFPAQRPK5FAG')
      if (columns >= 80)
        for (const line of out) expect(width(line), line).toBeLessThanOrEqual(columns)
    })
  }

  it('says unknown for a missing value and uses no color without a terminal', () => {
    const { out } = renderHuman(r, { columns: 120, color: false, ascii: true, quiet: false })
    expect(out.join('\n')).toContain('Note:')
    expect(out.join('\n')).toMatch(/Note:\s+unknown/)
    expect(out.join('\n')).not.toContain('\u001b')
  })
})

describe('the output contract', () => {
  it('prints exactly one JSON document, with hints kept off stdout', async () => {
    const out = await cli([
      'profile',
      'add',
      'local',
      '--server',
      'https://db.example.test',
      '--use',
      '--json',
    ])
    expect(out.code).toBe(0)
    const doc = JSON.parse(out.stdout)
    expect(doc).toMatchObject({
      schema: OUTPUT_SCHEMA,
      command: 'profile add',
      status: 'ok',
      data: { name: 'local', current: true },
    })
    expect(doc.next).toEqual(['exponetdb login --profile local'])
  })

  it('prints NDJSON items then one final record', async () => {
    await cli(['profile', 'add', 'a', '--server', 'https://a.example.test'])
    await cli(['profile', 'add', 'b', '--server', 'https://b.example.test'])
    const out = await cli(['profile', 'list', '-o', 'ndjson'])
    const records = out.stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(records.map((r) => r.type)).toEqual(['item', 'item', 'result'])
    expect(records.every((r) => r.schema === OUTPUT_SCHEMA)).toBe(true)
    expect(records[0].data.name).toBe('a')
  })

  it('reports an error as an error record with its exit code', async () => {
    const out = await cli(['profile', 'remove', 'nope', '--output', 'ndjson'])
    expect(out.code).toBe(EXIT.usage)
    const last = JSON.parse(out.stdout.trim().split('\n').at(-1) ?? '')
    expect(last).toMatchObject({ type: 'error', error: { code: 'usage' } })
  })

  it('follows EXPONETDB_OUTPUT and the profile default, and flags win', async () => {
    await cli([
      'profile',
      'add',
      'p',
      '--server',
      'https://p.example.test',
      '--default-output',
      'json',
      '--use',
    ])
    const shown = (await cli(['profile', 'show'])).stdout
    expect(() => JSON.parse(shown)).not.toThrow()
    expect((await cli(['profile', 'show', '-o', 'table'])).stdout).toMatch(
      /Profile:\s+p \(current\)/,
    )
    const env = await cli(['profile', 'show'], { env: { EXPONETDB_OUTPUT: 'ndjson' } })
    expect(JSON.parse(env.stdout.trim()).type).toBe('result')
  })
})

describe('profiles', () => {
  it('stores profiles privately, switches and removes them, and never stores a token', async () => {
    expect(
      (await cli(['profile', 'add', 'one', '--server', 'https://one.example.test/'])).code,
    ).toBe(0)
    expect(
      (
        await cli([
          'profile',
          'add',
          'two',
          '--server',
          'https://two.example.test',
          '--auth',
          'api-key',
          '--key-file',
          'k.txt',
        ])
      ).code,
    ).toBe(0)
    const path = join(dir, 'config', 'profiles.json')
    expect(((await stat(path)).mode & 0o777).toString(8)).toBe('600')
    const shown = JSON.parse((await cli(['profile', 'show', 'two', '--json'])).stdout)
    expect(shown.data).toMatchObject({
      server: 'https://two.example.test',
      auth: { method: 'api-key', keyFile: join(dir, 'config', 'k.txt') },
    })
    expect((await cli(['profile', 'add', 'one', '--server', 'https://x.example.test'])).code).toBe(
      EXIT.usage,
    )
    expect((await cli(['profile', 'use', 'two'])).code).toBe(0)
    expect(
      JSON.parse((await cli(['profile', 'list', '--json'])).stdout).data.items.find(
        (p: { current: boolean }) => p.current,
      ).name,
    ).toBe('two')
    expect((await cli(['profile', 'remove', 'two'])).code).toBe(0)
    expect(
      (await cli(['profile', 'add', 'Bad_Name', '--server', 'https://x.example.test'])).code,
    ).toBe(EXIT.usage)
    expect((await cli(['profile', 'add', 'h', '--server', 'http://db.example.test'])).code).toBe(
      EXIT.usage,
    )
  })

  it('refuses a named profile with another --server', async () => {
    await cli(['profile', 'add', 'one', '--server', 'https://one.example.test'])
    const out = await cli(['whoami', '--profile', 'one', '--server', 'https://two.example.test'])
    expect(out.code).toBe(EXIT.usage)
    expect(out.stderr).toContain('The profile one belongs to https://one.example.test')
  })
})

describe('exit codes', () => {
  it('maps the error catalog to the documented codes', () => {
    expect(exitFor('INSUFFICIENT_SCOPE')).toBe(3)
    expect(exitFor('REAUTH_REQUIRED')).toBe(3)
    expect(exitFor('APPROVAL_REQUIRED')).toBe(4)
    expect(exitFor('STAGING_EVIDENCE_MISSING')).toBe(4)
    expect(exitFor('TRANSPORT_FAILED')).toBe(5)
    expect(exitFor('installation_changed')).toBe(5)
    expect(exitFor('OUTCOME_UNKNOWN')).toBe(6)
    expect(exitFor('VALIDATION_FAILED')).toBe(2)
    expect(exitFor('MIGRATION_CHECKSUM_MISMATCH')).toBe(1)
  })

  it('exits 5 when the server cannot be reached', async () => {
    const out = await cli(['whoami', '--server', 'https://db.example.test'])
    expect(out.code).toBe(EXIT.unavailable)
  })
})

describe('every command can be run by the CLI (TC-033)', () => {
  it('names no action that the CLI client kind is refused', () => {
    const refused = COMMANDS.filter((c) => {
      const action = c.action
      return (
        action !== undefined &&
        isActionId(action) &&
        !actionDefinition(action).clientKinds.includes('cli')
      )
    }).map((c) => `${c.path.join(' ')} (${c.action})`)
    // `access grants` listed an action of the browser session only: it always answered
    // PERMISSION_DENIED and sent the owner to an administrator.
    expect(refused).toEqual([])
  })
})
