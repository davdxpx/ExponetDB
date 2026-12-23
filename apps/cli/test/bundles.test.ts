import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EXIT } from '../src/cli/exit.ts'
import { FakeApi, ok, refusal, ulid } from './fake-api.ts'

/**
 * The commands for the stored migrations of a project against a fake server whose answers are
 * checked against the contract.
 */
const PRJ = ulid('prj', 1)
const T = '2026-10-26T11:59:00.000Z'
const SUM = (c: string) => `sha256:c1:${c.repeat(64)}`
const HASH = `sha256:${'a'.repeat(64)}`
const M = (n: number) => `01J${String(n).padStart(23, '0')}`

let api: FakeApi
beforeEach(() => {
  api = new FakeApi()
  return api.open()
})
afterEach(() => api.close())

const show = async (...argv: string[]) => {
  const out = await api.cli(argv)
  expect(out.code, out.stderr).toBe(0)
  return out.stdout
}

describe('migration promotion', () => {
  const environment = (slug: string, tier: string, over: Record<string, unknown> = {}) => ({
    slug,
    displayName: slug,
    tier,
    evidenceFrom: tier === 'prod' ? 'staging' : null,
    rank: tier === 'prod' ? 2 : 1,
    target: {
      id: ulid('tgt', tier === 'prod' ? 2 : 1),
      path: `demo/platform/${slug}`,
      lifecycle: 'active',
      generation: 1,
    },
    mirror: {
      observedAt: T,
      ledgerStateHash: `sha256:ls1:${'d'.repeat(64)}`,
      baselineId: null,
      divergent: false,
      divergence: null,
      entriesOutsideStream: 0,
    },
    ...over,
  })
  const cell = (slug: string, state: string, checksumMatches: boolean | null = null) => ({
    environment: slug,
    state,
    checksum: checksumMatches === null ? null : SUM('b'),
    checksumMatches,
    appliedAt: checksumMatches === null ? null : T,
    verification: null,
    observedAt: T,
  })
  const bundle = (n: number, name: string, staging: unknown, production: unknown) => ({
    migrationId: M(n),
    name,
    revision: 1,
    checksum: SUM('b'),
    dependsOn: [],
    states: [staging, production],
  })
  const stream = (over: Record<string, unknown> = {}) =>
    ok('getMigrationStream', {
      projectId: PRJ,
      graph: { valid: true, errors: [] },
      heads: [],
      baselines: [],
      bundles: [
        bundle(1, 'done', cell('staging', 'verified', true), cell('production', 'verified', true)),
        bundle(2, 'ready', cell('staging', 'verified', true), cell('production', 'not_applied')),
        bundle(3, 'changed', cell('staging', 'verified', false), cell('production', 'unknown')),
        bundle(4, 'unchecked', cell('staging', 'applied', true), cell('production', 'not_applied')),
        bundle(5, 'broken', cell('staging', 'not_applied'), cell('production', 'failed', true)),
      ],
      bundleCount: 5,
      truncated: false,
      environments: [environment('staging', 'nonprod'), environment('production', 'prod')],
      source: 'cached',
      observedAt: T,
      ...over,
    })
  const serve = (answer = stream()) => api.on('GET', `/projects/${PRJ}/migrations`, answer)

  it('shows how far each migration is in every environment', async () => {
    serve()
    const text = await show('migration', 'promotion', PRJ)
    expect(text).toMatch(/MIGRATION\s+NAME\s+STAGING\s+PRODUCTION/)
    expect(text).toMatch(/done\s+verified\s+verified/)
    expect(text).toMatch(/changed\s+verified \(other content\)\s+unknown/)
    expect(text).toMatch(/broken\s+not applied\s+applied, verification failed/)
    expect(text).toContain('not live from the databases')
  })

  it('lists what is open in production, with what staging says about the same content', async () => {
    serve()
    const text = await show('migration', 'promotion', PRJ, '--environment', 'production')
    expect(text).not.toMatch(/\bdone\b|\bbroken\b/)
    expect(text).toMatch(/ready\s+1\s+not applied\s+staging: verified\n/)
    expect(text).toMatch(/changed\s+1\s+unknown\s+staging: verified \(other content\)/)
    expect(text).toMatch(/unchecked\s+1\s+not applied\s+staging: applied, not verified/)
    expect(text).toContain('--stored --target demo/platform/production')
    expect(text).toContain(
      'Not listed, but not in order in production: 1 applied, verification failed.',
    )
    const json = JSON.parse(
      await show('migration', 'promotion', PRJ, '--environment', 'production', '--json'),
    ).data
    expect(json.filtered).toEqual({ shown: 3, of: 5 })
  })

  it('never reads missing evidence as good evidence', async () => {
    const line = async (production: Record<string, unknown>, staging = {}) => {
      serve(
        stream({
          environments: [
            environment('staging', 'nonprod', staging),
            environment('production', 'prod', production),
          ],
        }),
      )
      return await show('migration', 'promotion', PRJ, '--environment', 'production')
    }
    expect(await line({ evidenceFrom: null })).toMatch(/ready.*missing: no environment gives it/)
    expect(await line({}, { mirror: null })).toMatch(/ready.*staging: unknown/)
    expect(await line({}, { target: null })).toMatch(/ready.*staging: unknown/)
  })

  it('counts what is applied with other content, which no plan can take', async () => {
    serve(
      stream({
        bundles: [
          bundle(1, 'x', cell('staging', 'verified', true), cell('production', 'verified', false)),
        ],
        bundleCount: 1,
      }),
    )
    const text = await show('migration', 'promotion', PRJ, '--environment', 'production')
    expect(text).toContain('not in order in production: 1 verified (other content).')
  })

  it('asks for no evidence outside production', async () => {
    serve()
    const text = await show('migration', 'promotion', PRJ, '--environment', 'staging')
    expect(text).toMatch(/broken\s+1\s+not applied\s+not required/)
  })

  it('says when the list is cut, the order is not valid or a ledger differs', async () => {
    serve(
      stream({
        bundleCount: 1200,
        truncated: true,
        graph: { valid: false, errors: [{ code: 'CYCLE', migrationIds: [M(1), M(2)] }] },
        environments: [
          environment('staging', 'nonprod', {
            mirror: {
              ...environment('staging', 'nonprod').mirror,
              divergent: true,
              divergence: { missing: [], checksumDiffers: [], unrecorded: [M(9)] },
            },
          }),
          environment('production', 'prod', { target: null, mirror: null }),
        ],
      }),
    )
    const text = await show('migration', 'promotion', PRJ)
    expect(text).toContain('only the last 5 are listed')
    expect(text).toContain(`CYCLE            ${M(2)}`)
    expect(text).toContain('the ledger differs')
    expect(text).toContain('none, or not visible to you')
    expect(text).not.toMatch(/NAME\s+STAGING\s+PRODUCTION/)
    const none = await api.cli(['migration', 'promotion', PRJ, '--environment', 'production'])
    expect(none.code).toBe(EXIT.usage)
    expect(none.stderr).toContain('has no target')
  })

  it('names the environments when the given one does not exist', async () => {
    serve()
    const out = await api.cli(['migration', 'promotion', PRJ, '--environment', 'prod'])
    expect(out.code).toBe(EXIT.usage)
    expect(out.stderr).toContain('staging, production')
  })
})

describe('migration bundle show and file', () => {
  const file = { bytes: 10, digest: HASH }
  const revision = (n: number, files: Record<string, unknown>) => ({
    revision: n,
    verifyDigest: null,
    rollbackDigest: null,
    sourceDigest: HASH,
    bundleDigest: SUM(String(n)),
    files,
    source: null,
    ingestedAt: T,
  })
  let text = (name: string, n: number) => `-- ${name} of ${n}\nSELECT 1;\n`
  const both = { 'migration.yaml': file, 'up.sql': file }
  beforeEach(() => {
    text = (name, n) => `-- ${name} of ${n}\nSELECT 1;\n`
    api.on(
      'GET',
      `/projects/${PRJ}/bundles/${M(2)}`,
      ok('getBundle', {
        projectId: PRJ,
        migrationId: M(2),
        name: 'ready',
        checksum: SUM('2'),
        transactional: false,
        dependsOn: [M(1)],
        revisions: [revision(2, { ...both, 'down.sql': file }), revision(1, both)],
        superseded: [{ checksum: SUM('1'), ingestedAt: T }],
      }),
    )
    for (const [n, name] of [
      [2, 'up.sql'],
      [1, 'up.sql'],
      [2, 'down.sql'],
    ] as const) {
      api.on('GET', `/projects/${PRJ}/bundles/${M(2)}/revisions/${n}/files/${name}`, () =>
        ok('getBundleFile', {
          migrationId: M(2),
          revision: n,
          file: name,
          text: text(name, n),
          bytes: 10,
          digest: HASH,
        }),
      )
    }
  })

  it('shows the revisions with their files and the checksums that were never applied', async () => {
    const text = await show('migration', 'bundle', 'show', PRJ, M(2))
    expect(text).toMatch(/Runs in a transaction:?\s+no/)
    expect(text).toMatch(/2\s+1m ago\s+up\.sql, down\.sql, migration\.yaml/)
    expect(text).toContain('EARLIER CHECKSUM, NEVER APPLIED')
  })

  it('shows the newest up.sql by default', async () => {
    const shown = await show('migration', 'bundle', 'file', PRJ, M(2))
    expect(shown).toContain('-- up.sql of 2\nSELECT 1;')
    expect(shown).not.toContain('Careful')
  })

  it.each([
    [
      'a carriage return after a comment',
      '-- note\rDROP TABLE x;',
      '-- note⟨U+000D⟩\nDROP TABLE x;',
    ],
    [
      'an escape sequence around a statement',
      'SELECT 1 /*\u001b]*/; DROP TABLE x; /*\u0007*/;',
      'SELECT 1 /*⟨U+001B⟩]*/; DROP TABLE x; /*⟨U+0007⟩*/;',
    ],
    ['an 8-bit introducer', 'SELECT 1;\u009d DROP TABLE x;', 'SELECT 1;⟨U+009D⟩ DROP TABLE x;'],
    ['a blank that belongs to the name', 'DROP TABLE x\u00a0;', 'DROP TABLE x⟨U+00A0⟩;'],
    ['a direction override', '-- \u202eok', '-- ⟨U+202E⟩ok'],
  ])('hides no SQL behind %s, and warns', async (_what, stored, shown) => {
    text = () => stored
    const out = await show('migration', 'bundle', 'file', PRJ, M(2))
    expect(out).toContain(shown)
    expect(out).toContain('Careful')
    const json = JSON.parse(await show('migration', 'bundle', 'file', PRJ, M(2), '--json'))
    expect(json.data.text).toBe(stored)
  })

  it('takes a file and a revision, and says that down.sql never runs by itself', async () => {
    expect(await show('migration', 'bundle', 'file', PRJ, M(2), '--revision', '1')).toContain(
      '-- up.sql of 1',
    )
    expect(await show('migration', 'bundle', 'file', PRJ, M(2), 'down.sql')).toContain(
      'never runs automatically',
    )
  })

  it.each([
    [['down.sql', '--revision', '1'], 'Revision 1 of'],
    [['--revision', '7'], 'has no revision 7'],
    [['notes.txt'], '<file> is one of'],
  ])('refuses %j and says what there is', async (rest, message) => {
    const out = await api.cli(['migration', 'bundle', 'file', PRJ, M(2), ...rest])
    expect(out.code).toBe(EXIT.usage)
    expect(out.stderr).toContain(message)
    expect(api.requests.some((r) => r.path.includes('/files/'))).toBe(false)
  })
})

describe('migration discard and migration purge-revisions', () => {
  const path = `/projects/${PRJ}/bundles/${M(2)}/discard`
  const answer = (status: string) =>
    ok('discardBundle', { migrationId: M(2), revision: 3, status, discardedAt: T })

  it('sends the reason without its blanks, and none when there is none', async () => {
    api.on('POST', path, answer('discarded'))
    expect(await show('migration', 'discard', PRJ, M(2), '--reason', ' Replaced ')).toContain(
      `Revision 3 of ${M(2)} is no longer pending`,
    )
    await show('migration', 'discard', PRJ, M(2), '--reason', '  ')
    expect(api.requests.map((r) => r.body)).toEqual([{ reason: 'Replaced' }, {}])
  })

  it('does not say "discarded" when nothing changed', async () => {
    api.on('POST', path, answer('unchanged'))
    const text = await show('migration', 'discard', PRJ, M(2))
    expect(text).toContain('Nothing changed')
  })

  it('passes the refusal of a migration in use on', async () => {
    api.on(
      'POST',
      path,
      refusal(409, 'MIGRATION_BUNDLE_NOT_DISCARDABLE', {
        details: { migrationId: M(2), reason: 'in_use', planIds: [ulid('pln', 4)] },
      }),
    )
    const out = await api.cli(['migration', 'discard', PRJ, M(2)])
    expect(out.code).not.toBe(EXIT.ok)
    expect(out.stderr).toContain('MIGRATION_BUNDLE_NOT_DISCARDABLE')
    expect(out.stderr + out.stdout).toContain(ulid('pln', 4))
  })

  it('plans a purge, lists every revision it would delete, and applies nothing', async () => {
    const revisions = [1, 2].map((revision) => ({
      migrationId: M(8),
      revision,
      bundleDigest: SUM('8'),
      bytes: 10,
    }))
    api.on(
      'POST',
      `/projects/${PRJ}/bundle-revisions/purge`,
      ok('planRevisionPurge', {
        id: ulid('pln', 8),
        kind: 'migration.revisions.purge',
        kindVersion: 1,
        class: 'high',
        state: 'active',
        planHash: HASH,
        createdAt: T,
        expiresAt: T,
        actor: { identityId: ulid('idn', 7), kind: 'human', via: 'cli' },
        clientId: null,
        subject: { targetId: null, targetPath: null, clusterId: null, nodeId: null, tier: 'prod' },
        contentChecksum: HASH,
        decision: 'allow',
        requirements: [],
        overriddenRules: [],
        approvals: { required: 0, given: 0 },
        change: { content: { projectId: PRJ, reason: 'Clean up', revisions }, analysis: null },
      }),
    )
    const text = await show('migration', 'purge-revisions', PRJ, '--reason', 'Clean up')
    expect(text).toMatch(
      new RegExp(`DELETED FOR GOOD\\s+REVISION\\n.*\\n?${M(8)}\\s+1\\n${M(8)}\\s+2`),
    )
    expect(api.requests.map((r) => r.method)).toEqual(['POST'])
    expect((await api.cli(['migration', 'purge-revisions', PRJ])).code).toBe(EXIT.usage)
  })
})
