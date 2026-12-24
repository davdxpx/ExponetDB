import { gzipSync } from 'node:zlib'
import { WORKER_ACTOR } from '@exponetdb/operations'
import { ConnectionBudget, TargetError } from '@exponetdb/postgres'
import {
  Connector,
  findTarget,
  planEndpointAdd,
  planEndpointRetire,
  planEnvironmentCreate,
  planExecutionRoleExceptionDeclare,
  planExecutionRoleExceptionRevoke,
  planProductCreate,
  planProjectCreate,
  planTargetRegister,
  type RegistryActor,
  suspendForIdentityMismatch,
  type TargetRecord,
} from '@exponetdb/registry'
import {
  FaultProxy,
  runAsSuperuser,
  serverFor,
  superuserClient,
  type TestServer,
  testTargets,
  withQuietServer,
  withRolesHeld,
} from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  actor,
  drive,
  type Harness,
  harness,
  planContent,
  readyCluster,
  registerDatabase,
  run,
  targetDatabase,
} from '../../registry/test/harness.ts'
import {
  currentBaseline,
  currentSchema,
  DiagnosticsError,
  DocumentCorrupt,
  driftCheckView,
  dueDriftTargets,
  findingView,
  type HealthDeps,
  latestSnapshot,
  listDriftChecks,
  listFindings,
  listSchemaObjectsView,
  listSessions,
  listTargetRoles,
  listTargetSettings,
  loadDocument,
  lockGraph,
  MigrationBaselineStore,
  type MigrationFindingCode,
  maintainSamplePartitions,
  objectLabel,
  openFindingCount,
  openFindings,
  RegistrationSnapshotStore,
  readStatuses,
  recordDriftFailure,
  recordFinding,
  recordLedgerWatch,
  recordMigrationFinding,
  runDriftCheck,
  sampleTarget,
  schemaFingerprintView,
  schemaObject,
  schemaOverviewView,
  searchSchemaView,
  targetHealthView,
  WORKER_AUDIT_PARTY,
} from '../src/index.ts'

/**
 * Diagnostics on real PostgreSQL (G4 items 5 to 8): the registration
 * snapshot and baseline written by the real port, schema reads from stored
 * and live documents, drift checks with deduplicated findings and security
 * severity, the health sampler with both protocols per path (a pooler that
 * hangs the extended protocol), the identity probe that suspends a target
 * through the Operations Engine, and stored documents that refuse to load
 * when they do not verify.
 */
let h: Harness
let a: RegistryActor
const pg17: TestServer = serverFor(17)
const slug = `diag${Date.now().toString(36)}`
let clusterId = ''
let projectId = ''
let target: TargetRecord
let databaseName = ''

const HOSTILE = 'x"; DROP TABLE y; --'
const SCHEMA = [
  'CREATE TABLE public.accounts (id bigint PRIMARY KEY, email text NOT NULL, owner_id uuid)',
  'ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE public.accounts FORCE ROW LEVEL SECURITY',
  'CREATE POLICY own_rows ON public.accounts FOR SELECT USING (owner_id IS NOT NULL)',
  "COMMENT ON TABLE public.accounts IS 'customer accounts'",
  "CREATE FUNCTION public.helper(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT $1 + 1'",
  'CREATE SCHEMA audit_archive',
  'CREATE TABLE audit_archive.old (id integer)',
  `CREATE TABLE public."${HOSTILE.replace(/"/g, '""')}" (id integer)`,
]

const snapshotDeps = () => ({
  store: h.serve,
  connector: h.serveConnector,
  installationId: h.db.installationId,
})
const workerDeps = () => ({
  store: h.worker,
  connector: h.workerConnector,
  installationId: h.db.installationId,
})
const healthDeps = (over: Partial<HealthDeps> = {}): HealthDeps => ({
  ...workerDeps(),
  probeDeadlineMs: 2000,
  suspend: (targetId, observed) =>
    suspendForIdentityMismatch(
      h.worker,
      { policy: h.context.policy, kinds: h.kinds, systemActor: WORKER_ACTOR },
      targetId,
      observed,
    ),
  ...over,
})

async function fresh(t: TargetRecord): Promise<TargetRecord> {
  const found = await findTarget(h.worker, t.targetId)
  if (found === undefined) throw new Error('target vanished')
  return found
}

async function registerTarget(
  envSlug: string,
  label: string,
  schema: readonly string[] = SCHEMA,
): Promise<TargetRecord> {
  const env = await run(h, a, (tx) =>
    planEnvironmentCreate(tx, h.context, a, String(productId), {
      slug: envSlug,
      displayName: envSlug,
      tier: 'nonprod',
    }),
  )
  const environmentId = String((await planContent(h, env.plan.planId))['environmentId'])
  const name = await targetDatabase(pg17, label, [...schema])
  const databaseId = await registerDatabase(h, a, clusterId, name)
  const r = await run(h, a, (tx) =>
    planTargetRegister(tx, h.context, a, {
      projectId: projectId as never,
      environmentId: environmentId as never,
      databaseId: databaseId as never,
    }),
  )
  expect(r.operation).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
  const t = await findTarget(h.worker, String((await planContent(h, r.plan.planId))['targetId']))
  if (t === undefined) throw new Error('target not registered')
  databaseName = t.placement?.databaseName ?? ''
  return t
}

let productId = ''

beforeAll(async () => {
  h = await harness('exdb_it_diag', {
    snapshots: (input) =>
      new RegistrationSnapshotStore({
        store: input.worker,
        connector: input.workerConnector,
        installationId: input.installationId,
      }),
  })
  a = actor()
  const product = await run(h, a, (tx) =>
    planProductCreate(tx, h.context, a, { slug, displayName: 'Diag' }),
  )
  productId = String((await planContent(h, product.plan.planId))['productId'])
  const project = await run(h, a, (tx) =>
    planProjectCreate(tx, h.context, a, {
      product: slug,
      slug: 'platform',
      displayName: 'Platform',
      managedScope: { excludeSchemas: ['audit_archive'] },
    }),
  )
  projectId = String((await planContent(h, project.plan.planId))['projectId'])
  clusterId = await readyCluster(h, a, pg17, 'ip', 'diagnostics pg17')
  target = await registerTarget('staging', 'diag')
})

afterAll(async () => {
  await h?.close()
})

const ddl = (statements: readonly string[]) => runAsSuperuser(pg17, databaseName, statements)

const nothing = { node: null, backups: null } as const

describe('registration snapshot and baseline (the real port)', () => {
  it('stores a complete registration snapshot as the baseline, with the scope and the schemas outside it', async () => {
    const baseline = await currentBaseline(h.worker, target)
    expect(baseline).toMatchObject({ reason: 'registration', generation: 1 })
    const snapshot = await latestSnapshot(h.worker, target)
    expect(snapshot).toMatchObject({
      purpose: 'registration',
      complete: true,
      excludedSchemas: ['audit_archive'],
      fingerprint: baseline?.fingerprint,
    })
    const document = await loadDocument(h.worker, baseline?.fingerprint ?? '')
    expect(document.header.scope).toEqual({ include: 'all', exclude: ['audit_archive'] })
    expect(document.entries.some((e) => e.key[0] === 'audit_archive')).toBe(false)
    expect(document.entries.some((e) => e.class === 'policy' && e.key[2] === 'own_rows')).toBe(true)
  })
})

describe('schema reads', () => {
  it('reads live, then reuses the stored document within the reuse window', async () => {
    const live = await currentSchema(snapshotDeps(), target, 0)
    expect(live.source).toBe('live')
    const cached = await currentSchema(snapshotDeps(), target)
    expect(cached.source).toBe('cached')
    expect(cached.snapshot.fingerprint).toBe(live.snapshot.fingerprint)
  })

  /** Makes every stored read too old, and holds the next live one until `open` is called. */
  async function held() {
    await h.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `UPDATE observation.schema_snapshots SET taken_at = taken_at - interval '1 hour'`,
      )
      await c.query('COMMIT')
    })
    const real = h.serveConnector.forTarget.bind(h.serveConnector)
    let open = (_: 'read' | 'fail') => {}
    const gate = new Promise<'read' | 'fail'>((r) => {
      open = r
    })
    const connector = vi
      .spyOn(h.serveConnector, 'forTarget')
      .mockImplementationOnce(async (...args) => {
        if ((await gate) === 'fail') throw new Error('no way there')
        return real(...args)
      })
    // Counts who has found that no stored read is young enough, and asks for a live one next.
    const query = h.serve.query.bind(h.serve)
    let asked = 0
    const queries = vi.spyOn(h.serve, 'query').mockImplementation(async (...args) => {
      const result = await query(...args)
      if (args[0] === 'observation.snapshots.latest') asked += 1
      return result
    })
    const page = [1, 2, 3, 4].map(() => currentSchema(snapshotDeps(), target))
    try {
      await vi.waitFor(() => expect(asked).toBe(4), { timeout: 10_000, interval: 5 })
      await new Promise((r) => setTimeout(r, 20))
      expect(connector).toHaveBeenCalledTimes(1)
    } catch (error) {
      open('read')
      await Promise.allSettled(page)
      connector.mockRestore()
      throw error
    } finally {
      queries.mockRestore()
    }
    return { open, page, connector }
  }

  it('reads once for all views that ask while a read is under way, and an always live one reads for itself', async () => {
    const { open, page, connector } = await held()
    try {
      const always = await currentSchema(snapshotDeps(), target, 0)
      open('read')
      const shown = new Set((await Promise.all(page)).map((s) => s.snapshot.snapshotId))
      expect(shown.size).toBe(1)
      expect(shown.has(always.snapshot.snapshotId)).toBe(false)
      expect(connector).toHaveBeenCalledTimes(2)
      // The next one uses the stored read.
      expect((await currentSchema(snapshotDeps(), target)).source).toBe('cached')
      expect(connector).toHaveBeenCalledTimes(2)
    } finally {
      open('read')
      connector.mockRestore()
    }
  })

  it('never lets a drift check join a read that began before it', async () => {
    const { open, page, connector } = await held()
    try {
      // As `serve`, with the very store and connector of the views.
      const { check } = await runDriftCheck(snapshotDeps(), await fresh(target), 'schedule')
      expect(connector).toHaveBeenCalledTimes(2)
      expect(connector.mock.calls[1]?.[2]).toContain('drift_check')
      open('read')
      const [view] = await Promise.all(page)
      expect(check.snapshotId).toMatch(/^smp_/)
      expect(check.snapshotId).not.toBe(view?.snapshot.snapshotId)
      // The tests of the list of checks count from none.
      await h.db.asSuperuser(async (c) => {
        await c.query('BEGIN')
        await c.query('SET LOCAL session_replication_role = replica')
        await c.query('DELETE FROM observation.drift_checks WHERE check_id = $1', [check.checkId])
        await c.query('COMMIT')
      })
    } finally {
      open('read')
      connector.mockRestore()
    }
  })

  it('goes on for the others when one view no longer waits', async () => {
    const { open, page, connector } = await held()
    try {
      const [first, ...others] = page
      const gaveUp = Promise.race([first, Promise.reject(new Error('gave up'))])
      await expect(gaveUp).rejects.toThrow('gave up')
      open('read')
      const shown = new Set((await Promise.all(others)).map((s) => s.snapshot.snapshotId))
      expect(shown.size).toBe(1)
      expect(connector).toHaveBeenCalledTimes(1)
    } finally {
      open('read')
      connector.mockRestore()
    }
  })

  it('tells all who wait that the read failed, and keeps nothing of it', async () => {
    const { open, page, connector } = await held()
    try {
      open('fail')
      for (const r of await Promise.allSettled(page)) {
        expect(r).toMatchObject({ status: 'rejected', reason: { message: 'no way there' } })
      }
      expect((await currentSchema(snapshotDeps(), target)).source).toBe('live')
      expect(connector).toHaveBeenCalledTimes(2)
    } finally {
      connector.mockRestore()
    }
  })

  it('finds that no stored read is young enough without going through all of them', async () => {
    let text = ''
    let values: readonly unknown[] = []
    await latestSnapshot(
      {
        query: async (_name: string, statement: string, params: readonly unknown[]) => {
          text = statement
          values = params
          return { rows: [], rowCount: 0 }
        },
      } as never,
      target,
      { maxAgeMs: 30_000 },
    )
    const plan = await h.db.asSuperuser(async (c) => {
      await c.query('SET enable_seqscan = off')
      return (await c.query(`EXPLAIN ${text}`, [...values])).rows
    })
    expect(JSON.stringify(plan)).toMatch(/Index Cond: [^"]*taken_at/)
  })

  it('shows managed schemas with counts and the excluded schema as unmanaged', async () => {
    const view = schemaOverviewView(target, await currentSchema(snapshotDeps(), target))
    const byName = new Map(view.schemas.map((s) => [s.name, s]))
    expect(byName.get('public')).toMatchObject({ managed: true })
    expect(byName.get('public')?.objectCounts).toMatchObject({ table: 2, policy: 1, function: 1 })
    expect(byName.get('audit_archive')).toEqual({
      name: 'audit_archive',
      managed: false,
      objectCounts: {},
    })
    expect(view).toMatchObject({ complete: true, pgMajor: 17, visibility: { gapCount: 0 } })
  })

  it('returns the fingerprint with its document digest, always live', async () => {
    const current = await currentSchema(snapshotDeps(), target, 0)
    const view = await schemaFingerprintView(h.serve, target, current)
    expect(view).toMatchObject({
      canonicalizer: 'fp1',
      pgMajor: 17,
      complete: true,
      source: 'live',
      fingerprint: (await currentBaseline(h.worker, target))?.fingerprint,
    })
    expect(view.documentDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('searches names, hostile ones included, as data', async () => {
    const current = await currentSchema(snapshotDeps(), target)
    const accounts = searchSchemaView(current, { q: 'ACCOUNTS', kinds: ['table'] }, { limit: 10 })
    expect(accounts.items.map((r) => r.name)).toEqual(['accounts'])
    const hostile = searchSchemaView(current, { q: 'drop table' }, { limit: 10 })
    expect(hostile.items).toEqual([expect.objectContaining({ kind: 'table', name: HOSTILE })])
    const paged = searchSchemaView(current, { q: 'o' }, { limit: 1 })
    expect(paged.items).toHaveLength(1)
    expect(paged.nextCursor).not.toBeNull()
    const next = searchSchemaView(current, { q: 'o' }, { limit: 1, cursor: paged.nextCursor ?? '' })
    expect(next.items[0]).not.toEqual(paged.items[0])
  })

  it('lists the objects of the live snapshot without a search term, hostile names as data, filters and parents included', async () => {
    const current = await currentSchema(snapshotDeps(), target)
    const all = listSchemaObjectsView(current, {}, { limit: 200 })
    expect(all.total).toBe(current.document.entries.length)
    expect(all).toMatchObject({
      nextCursor: null,
      fingerprint: current.snapshot.fingerprint,
      complete: true,
      source: current.source,
      observedAt: current.snapshot.takenAt,
    })
    expect(all.items.map((i) => i.name)).toContain(HOSTILE)
    const tables = listSchemaObjectsView(
      current,
      { kinds: ['table'], schema: 'public' },
      { limit: 1 },
    )
    expect(tables.total).toBe(2)
    expect(tables.items).toHaveLength(1)
    const rest = listSchemaObjectsView(
      current,
      { kinds: ['table'], schema: 'public' },
      { limit: 5, cursor: tables.nextCursor ?? '' },
    )
    expect([...tables.items, ...rest.items].map((i) => i.name)).toEqual(
      ['accounts', HOSTILE].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
    )
    // The children of one table (columns, constraints, its index, its policy) name it as the parent.
    const children = listSchemaObjectsView(
      current,
      { schema: 'public', parent: 'accounts' },
      { limit: 50 },
    )
    expect(children.items.length).toBeGreaterThanOrEqual(5)
    expect(children.items.every((i) => i.parent === 'accounts' && i.schema === 'public')).toBe(true)
    expect(new Set(children.items.map((i) => i.kind))).toEqual(
      new Set(['column', 'constraint', 'index', 'policy']),
    )
    // The schema outside the managed scope is not part of the snapshot, so it lists nothing.
    expect(listSchemaObjectsView(current, { schema: 'audit_archive' }, { limit: 5 }).total).toBe(0)
    // The same rule as the search finds the same objects.
    const found = searchSchemaView(current, { q: 'ACCOUNTS' }, { limit: 200 }).items
    const listed = listSchemaObjectsView(current, { q: 'ACCOUNTS' }, { limit: 200 }).items
    expect(listed.map((i) => JSON.stringify(i.key)).sort()).toEqual(
      found.map((i) => JSON.stringify(i.key)).sort(),
    )
  })

  it('details a table from the document with its comment and size read live', async () => {
    const t = await schemaObject(snapshotDeps(), target, 'table', 'public.accounts')
    expect(t.ref).toMatchObject({ kind: 'table', schema: 'public', name: 'accounts' })
    expect(t.columns?.map((c) => [c.name, c.type, c.nullable])).toEqual([
      ['id', 'bigint', false],
      ['email', 'text', false],
      ['owner_id', 'uuid', true],
    ])
    expect(t.constraints).toEqual([
      expect.objectContaining({ type: 'primary_key', name: 'accounts_pkey', validated: true }),
    ])
    expect(t.indexes).toEqual([expect.objectContaining({ name: 'accounts_pkey', unique: true })])
    expect(t.policies).toEqual([
      expect.objectContaining({ name: 'own_rows', command: 'select', roles: ['PUBLIC'] }),
    ])
    expect(t.rowLevelSecurity).toEqual({ enabled: true, forced: true })
    expect(t.comment).toBe('customer accounts')
    expect(t.sizeBytes).toBeGreaterThan(0)
  })

  it('details a function with its definition, and a hostile name by its quoted form', async () => {
    const f = await schemaObject(snapshotDeps(), target, 'function', 'public.helper(integer)')
    expect(f.definition).toContain('CREATE OR REPLACE FUNCTION public.helper(integer)')
    const hostile = await schemaObject(
      snapshotDeps(),
      target,
      'table',
      `public."${HOSTILE.replace(/"/g, '""')}"`,
    )
    expect(hostile.ref.name).toBe(HOSTILE)
    await expect(
      schemaObject(snapshotDeps(), target, 'table', 'public.does_not_exist'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      schemaObject(snapshotDeps(), target, 'table', 'audit_archive.old'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('drift against the registration baseline', () => {
  it('stays clean when only rows change: a row write never changes fp1', async () => {
    await ddl(["INSERT INTO public.accounts VALUES (1, 'a@example.test', NULL)"])
    const r = await runDriftCheck(workerDeps(), target, 'schedule')
    expect(r.check).toMatchObject({
      status: 'clean',
      drifted: 0,
      unmanaged: 1,
      opened: 0,
      currentFingerprint: r.check.baselineFingerprint,
    })
    expect(r.check.matched).toBeGreaterThan(5)
  })

  it('finds out-of-band DDL; disabling row security is critical; a repeat is the same finding, written once (VC-041)', async () => {
    await ddl([
      'ALTER TABLE public.accounts DISABLE ROW LEVEL SECURITY',
      'ALTER TABLE public.accounts ADD COLUMN note text',
    ])
    const first = await runDriftCheck(workerDeps(), target, 'schedule')
    expect(first.check).toMatchObject({ status: 'drifted', drifted: 2, opened: 2, resolved: 0 })
    expect(first.check.currentFingerprint).not.toBe(first.check.baselineFingerprint)
    expect(first.items.map((i) => [i.item.code, i.item.severity])).toEqual([
      ['object_changed', 'critical'],
      ['object_added', 'warning'],
    ])
    const second = await runDriftCheck(workerDeps(), target, 'schedule')
    expect(second.check).toMatchObject({ status: 'drifted', opened: 0, updated: 2 })
    expect(second.items.map((i) => i.findingId)).toEqual(first.items.map((i) => i.findingId))
    const open = await openFindings(h.worker, target.targetId, 'drift')
    expect(open.map((f) => [f.code, f.severity, f.occurrences])).toEqual(
      expect.arrayContaining([
        ['object_changed', 'critical', 1],
        ['object_added', 'warning', 1],
      ]),
    )
    const changed = open.find((f) => f.code === 'object_changed')
    if (changed === undefined) throw new Error('the changed table has no finding')
    expect(findingView(changed)).toMatchObject({
      kind: 'drift',
      state: 'open',
      securityRelevant: true,
      object: 'table public.accounts',
    })
  })

  it('records a failed read as failed and changes no finding', async () => {
    const before = await openFindings(h.worker, target.targetId, 'drift')
    const broken = { ...workerDeps(), connector: new FailingConnector(h) }
    const r = await runDriftCheck(broken, target, 'schedule')
    expect(r.check).toMatchObject({
      status: 'failed',
      errorCode: 'TARGET_UNAVAILABLE',
      currentFingerprint: null,
      opened: 0,
      updated: 0,
      resolved: 0,
    })
    const after = await openFindings(h.worker, target.targetId, 'drift')
    expect(after.map((f) => [f.findingId, f.occurrences])).toEqual(
      before.map((f) => [f.findingId, f.occurrences]),
    )
  })

  it('resolves findings once the schema is back to the baseline, keeping their history', async () => {
    await ddl([
      'ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY',
      'ALTER TABLE public.accounts DROP COLUMN note',
    ])
    const r = await runDriftCheck(workerDeps(), target, 'schedule')
    expect(r.check).toMatchObject({ status: 'clean', resolved: 2, opened: 0 })
    expect(await openFindings(h.worker, target.targetId, 'drift')).toEqual([])
    const all = await listFindings(
      h.serve,
      target.targetId,
      { includeResolved: true, kind: 'drift' },
      {
        limit: 10,
      },
    )
    expect(all.items.map((f) => [f.state, f.resolution])).toEqual([
      ['resolved', 'cleared'],
      ['resolved', 'cleared'],
    ])
  })

  it('schedules checks by tier and does not repeat one that just ran', async () => {
    expect(await dueDriftTargets(h.worker, 50)).not.toContain(target.targetId)
    expect(await dueDriftTargets(h.worker, 50, { prod: 0, nonprod: 0 })).toContain(target.targetId)
  })

  it('records a check that broke as failed, never clean, and moves the target back in the schedule', async () => {
    const before = (await openFindings(h.worker, target.targetId, 'drift')).map((f) => f.findingId)
    const failed = await recordDriftFailure(
      workerDeps(),
      await fresh(target),
      'schedule',
      new Error('the check broke'),
    )
    expect(failed.check).toMatchObject({ status: 'failed', errorCode: 'INTERNAL' })
    expect(await dueDriftTargets(h.worker, 50)).not.toContain(target.targetId)
    // Findings are untouched by a failed check.
    const after = (await openFindings(h.worker, target.targetId, 'drift')).map((f) => f.findingId)
    expect(after).toEqual(before)
  })
})

describe('the history of the drift checks', () => {
  it('lists every check of the target newest first, with who asked, the stored counts and the failures', async () => {
    const page = await listDriftChecks(h.serve, target, { limit: 50 })
    // The checks above, in the order they ran, newest first.
    expect(page.items.map((c) => c.status)).toEqual([
      'failed',
      'clean',
      'failed',
      'drifted',
      'drifted',
      'clean',
    ])
    expect(page.nextCursor).toBeNull()
    expect(page.items.every((c) => c.requestedBy === 'schedule' && c.generation === 1)).toBe(true)
    const [broke, resolved, readFailed, second, first] = page.items
    // A check that broke outside the read knows neither fingerprint; a read that failed still knows its baseline.
    expect(broke).toMatchObject({
      errorCode: 'INTERNAL',
      baselineFingerprint: null,
      currentFingerprint: null,
    })
    expect(readFailed).toMatchObject({ errorCode: 'TARGET_UNAVAILABLE', currentFingerprint: null })
    expect(readFailed?.baselineFingerprint).toMatch(/^fp1:17:[0-9a-f]{64}$/)
    expect(resolved).toMatchObject({ drifted: 0, resolved: 2, opened: 0 })
    expect(second).toMatchObject({ drifted: 2, opened: 0, updated: 2 })
    expect(first).toMatchObject({ drifted: 2, opened: 2, updated: 0 })
    // Times are the stored ones: ordered, and a check ends no earlier than it began.
    const ends = page.items.map((c) => Date.parse(c.finishedAt))
    expect(ends).toEqual([...ends].sort((x, y) => y - x))
    expect(page.items.every((c) => Date.parse(c.finishedAt) >= Date.parse(c.startedAt))).toBe(true)
    // Paging continues after the last row shown, without a repeat or a gap.
    const one = await listDriftChecks(h.serve, target, { limit: 4 })
    expect(one.items).toHaveLength(4)
    const two = await listDriftChecks(h.serve, target, { limit: 4, cursor: one.nextCursor ?? '' })
    expect([...one.items, ...two.items].map((c) => c.checkId)).toEqual(
      page.items.map((c) => c.checkId),
    )
    expect(two.nextCursor).toBeNull()
    // Another target's checks are not part of it, and a target never checked has none.
    const other = await registerTarget('nochecks', 'diag_nochecks')
    expect(await listDriftChecks(h.serve, other, { limit: 5 })).toEqual({
      items: [],
      nextCursor: null,
    })
    await expect(
      listDriftChecks(h.serve, target, { limit: 5, cursor: 'garbage' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  })
})

describe('partitions an application makes itself', () => {
  let t: TargetRecord
  let database = ''
  const check = async () => runDriftCheck(workerDeps(), await fresh(t), 'schedule')
  const ddl = (...statements: string[]) => runAsSuperuser(pg17, database, statements)
  const open = async () => openFindings(h.worker, t.targetId, 'drift')
  const month = (n: number) => `FOR VALUES FROM ('2027-0${n}-01') TO ('2027-0${n + 1}-01')`

  beforeAll(async () => {
    t = await registerTarget('parts', 'diag_parts', [
      'CREATE TABLE public.people (id bigint PRIMARY KEY)',
      `CREATE TABLE public."Events" (id bigint NOT NULL, at date NOT NULL, kind text CHECK (kind <> ''),
         actor bigint REFERENCES public.people, note text DEFAULT 'x', PRIMARY KEY (id, at)) PARTITION BY RANGE (at)`,
      'CREATE INDEX ON public."Events" (lower(kind)) WHERE actor IS NOT NULL',
      'CREATE FUNCTION public.stop() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$',
      `CREATE TRIGGER guard BEFORE UPDATE OF kind ON public."Events" FOR EACH ROW
         WHEN (NEW.kind <> OLD.kind) EXECUTE FUNCTION public.stop()`,
      `CREATE TABLE public.runs (e bigint, a date, FOREIGN KEY (e, a) REFERENCES public."Events" (id, at))`,
      `CREATE TABLE public.events_01 PARTITION OF public."Events" ${month(1)}`,
      `CREATE TABLE public.events_02 PARTITION OF public."Events" ${month(2)}`,
    ])
    database = t.placement?.databaseName ?? ''
    expect((await check()).check.status).toBe('clean')
  })

  it('tells a partition built like its siblings, but calls nothing drifted', async () => {
    await ddl(`CREATE TABLE public.events_03 PARTITION OF public."Events" ${month(3)}`)
    const first = await check()
    expect(first.check).toMatchObject({ status: 'clean', drifted: 0, opened: 1, updated: 0 })
    expect(first.items).toEqual([])
    const [finding, ...more] = await open()
    expect(more).toEqual([])
    expect(finding).toMatchObject({
      code: 'partition_added',
      severity: 'info',
      summary:
        'public.events_03 is a new partition of public."Events", built like public.events_01: no deviation',
    })
    const view = driftCheckView(first).findings
    expect(view).toHaveLength(1)
    expect(view[0]).toMatchObject({ bucket: 'matched', code: 'partition_added', severity: 'info' })
    const second = await check()
    expect(second.check).toMatchObject({ status: 'clean', opened: 0, updated: 1, resolved: 0 })
    expect((await open()).map((f) => f.findingId)).toEqual([finding?.findingId])
  })

  it('makes it a deviation as soon as anything about it differs, and calm again once undone', async () => {
    const cases: readonly (readonly [change: string, undo: string])[] = [
      [
        'ALTER TABLE public.events_03 ADD CHECK (id > 0)',
        'ALTER TABLE public.events_03 DROP CONSTRAINT events_03_id_check',
      ],
      ['CREATE INDEX extra ON public.events_03 (note)', 'DROP INDEX public.extra'],
      [
        "ALTER TABLE public.events_03 ALTER note SET DEFAULT 'y'",
        "ALTER TABLE public.events_03 ALTER note SET DEFAULT 'x'",
      ],
      [
        'ALTER TABLE public.events_03 ALTER note SET NOT NULL',
        'ALTER TABLE public.events_03 ALTER note DROP NOT NULL',
      ],
      [
        'GRANT SELECT ON public.events_03 TO PUBLIC',
        'REVOKE SELECT ON public.events_03 FROM PUBLIC',
      ],
      [
        'GRANT SELECT (note) ON public.events_03 TO PUBLIC',
        'REVOKE SELECT (note) ON public.events_03 FROM PUBLIC',
      ],
      [
        'ALTER TABLE public.events_03 ENABLE ROW LEVEL SECURITY',
        'ALTER TABLE public.events_03 DISABLE ROW LEVEL SECURITY',
      ],
      [
        'CREATE STATISTICS public.ev3 ON id, note FROM public.events_03',
        'DROP STATISTICS public.ev3',
      ],
      ['CREATE POLICY p ON public.events_03 USING (true)', 'DROP POLICY p ON public.events_03'],
      [
        'ALTER TABLE public.events_03 DISABLE TRIGGER guard',
        'ALTER TABLE public.events_03 ENABLE TRIGGER guard',
      ],
      [
        'CREATE TRIGGER own BEFORE INSERT ON public.events_03 FOR EACH ROW EXECUTE FUNCTION public.stop()',
        'DROP TRIGGER own ON public.events_03',
      ],
      [
        'CREATE RULE r AS ON DELETE TO public.events_03 DO INSTEAD NOTHING',
        'DROP RULE r ON public.events_03',
      ],
      [
        'ALTER TABLE public.events_03 SET (fillfactor = 50)',
        'ALTER TABLE public.events_03 RESET (fillfactor)',
      ],
      [
        'ALTER TABLE public.events_03 OWNER TO pg_monitor',
        'ALTER TABLE public.events_03 OWNER TO CURRENT_USER',
      ],
      [
        'ALTER TABLE public."Events" DETACH PARTITION public.events_03',
        `ALTER TABLE public."Events" ATTACH PARTITION public.events_03 ${month(3)}`,
      ],
    ]
    for (const [change, undo] of cases) {
      await ddl(change)
      const r = await check()
      expect(r.check.status, change).toBe('drifted')
      expect(r.partitions, change).toEqual([])
      expect(
        r.items.map((i) => objectLabel(i.item.entry)),
        change,
      ).toContain('table public.events_03')
      await ddl(undo)
      const calm = await check()
      expect(
        calm.items.map((i) => objectLabel(i.item.entry)),
        undo,
      ).toEqual([])
      expect(calm.check.status, undo).toBe('clean')
      expect(
        (await open()).map((f) => f.code),
        undo,
      ).toEqual(['partition_added'])
    }
  }, 120_000)

  it('proves nothing against a parent that was changed, or a default partition', async () => {
    await ddl('ALTER TABLE public."Events" ADD COLUMN later text')
    const changed = await check()
    expect(changed.partitions).toEqual([])
    expect(changed.items.map((i) => objectLabel(i.item.entry))).toContain('table public.events_03')
    await ddl('ALTER TABLE public."Events" DROP COLUMN later')
    expect((await check()).check.status).toBe('clean')
    await ddl('CREATE TABLE public.events_rest PARTITION OF public."Events" DEFAULT')
    const rest = await check()
    expect(rest.check.status).toBe('drifted')
    expect(rest.partitions).toHaveLength(1)
    expect(rest.items.map((i) => objectLabel(i.item.entry))).toContain('table public.events_rest')
    await ddl(
      'ALTER TABLE public."Events" DETACH PARTITION public.events_rest',
      'DROP TABLE public.events_rest',
    )
  })

  it('tells two new partitions, and ends the finding when one is gone', async () => {
    await ddl(`CREATE TABLE public."events 04" PARTITION OF public."Events" ${month(4)}`)
    expect((await check()).partitions).toHaveLength(2)
    await ddl(
      'ALTER TABLE public."Events" DETACH PARTITION public.events_03',
      'DROP TABLE public.events_03',
    )
    const r = await check()
    expect(r.check).toMatchObject({ status: 'clean', drifted: 0, resolved: 1 })
    expect((await open()).map((f) => f.summary)).toEqual([
      'public."events 04" is a new partition of public."Events", built like public.events_01: no deviation',
    ])
  })

  it('is not one of the open findings a target is said to have', async () => {
    expect((await open()).map((f) => f.code)).toEqual(['partition_added'])
    expect(await openFindingCount(h.worker, t.targetId)).toBe(0)
  })

  it('still calls an expected partition that is gone a deviation', async () => {
    await ddl(
      'ALTER TABLE public."Events" DETACH PARTITION public.events_02',
      'DROP TABLE public.events_02',
    )
    const r = await check()
    expect(r.check.status).toBe('drifted')
    expect(r.items.map((i) => objectLabel(i.item.entry))).toContain('table public.events_02')
  })
})

describe('drift finding cap', () => {
  it('keeps an open finding when the cap leaves its replacement out of the check', async () => {
    const capped = await registerTarget('cap', 'diag_cap')
    const database = capped.placement?.databaseName ?? ''
    const deps = { ...workerDeps(), maxFindings: 1 }
    await runAsSuperuser(pg17, database, [
      "CREATE OR REPLACE FUNCTION public.helper(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT $1 + 2'",
    ])
    expect((await runDriftCheck(deps, await fresh(capped), 'schedule')).check.status).toBe(
      'drifted',
    )
    const changed = (await openFindings(h.worker, capped.targetId, 'drift')).filter(
      (f) => f.code === 'object_changed',
    )
    expect(changed).toHaveLength(1)
    // The function now drifts another way (removed), and a new table's entries take the
    // one slot of the cap first: the removal is left out of this check.
    await runAsSuperuser(pg17, database, [
      'DROP FUNCTION public.helper(integer)',
      'CREATE TABLE public.aaa (x integer)',
    ])
    await runDriftCheck(deps, await fresh(capped), 'schedule')
    const open = await openFindings(h.worker, capped.targetId, 'drift')
    expect(open.map((f) => f.findingId)).toContain(changed[0]?.findingId)
    expect(open.some((f) => f.code === 'drift_overflow')).toBe(true)
  })
})

/**
 * ADR-0034 §4: the health sampler compares every active execution-role
 * exception of the target's environment with the role on the target and
 * keeps one finding per declaration that no longer matches.
 */
describe('execution-role exception drift (health sampler)', () => {
  const definer = `exdb_it_diag_definer_${Date.now().toString(36)}`
  let exceptionId = ''

  const exceptionFindings = async () =>
    (await openFindings(h.worker, target.targetId, 'health')).filter(
      (f) => f.code === 'execution_role_exception_drift',
    )

  beforeAll(async () => {
    await runAsSuperuser(pg17, 'postgres', [`CREATE ROLE ${definer} NOLOGIN BYPASSRLS`])
    const declared = await run(h, a, (tx) =>
      planExecutionRoleExceptionDeclare(tx, h.context, a, projectId, target.environmentId, {
        role: definer,
        reason: 'Definer functions of the adopted schema read FORCE tables.',
      }),
    )
    expect(declared.operation.state).toBe('succeeded')
    exceptionId = String((await planContent(h, declared.plan.planId))['exceptionId'])
  })

  afterAll(async () => {
    await runAsSuperuser(pg17, 'postgres', [`DROP ROLE IF EXISTS ${definer}`])
  })

  it('opens nothing while the role matches its declaration', async () => {
    await sampleTarget(healthDeps(), await fresh(target))
    expect(await exceptionFindings()).toEqual([])
  })

  it('keeps one finding per declaration: stale, then exceeded, then cleared', async () => {
    await runAsSuperuser(pg17, 'postgres', [`ALTER ROLE ${definer} NOBYPASSRLS`])
    await sampleTarget(healthDeps(), await fresh(target))
    const [stale, ...more] = await exceptionFindings()
    expect(more).toEqual([])
    expect(stale).toMatchObject({
      severity: 'warning',
      dedupKey: `health:execution_role_exception:${exceptionId}`,
      details: { exceptionId, role: definer, reason: 'bypassrls_lost', securityRelevant: true },
    })

    // Another privileged attribute: the same finding, now critical.
    await runAsSuperuser(pg17, 'postgres', [`ALTER ROLE ${definer} BYPASSRLS CREATEDB`])
    await sampleTarget(healthDeps(), await fresh(target))
    const [exceeded, ...again] = await exceptionFindings()
    expect(again).toEqual([])
    expect(exceeded).toMatchObject({
      findingId: stale?.findingId,
      severity: 'critical',
      occurrences: 2,
      details: { reason: 'privilege_exceeded' },
    })

    await runAsSuperuser(pg17, 'postgres', [`ALTER ROLE ${definer} NOCREATEDB`])
    await sampleTarget(healthDeps(), await fresh(target))
    expect(await exceptionFindings()).toEqual([])
    const resolved = await h.worker.query(
      'test.diag.exception_finding',
      `SELECT state, resolution FROM observation.findings WHERE finding_id = $1`,
      [stale?.findingId ?? ''],
    )
    expect(resolved.rows[0]?.text('resolution')).toBe('cleared')
  })

  it('changes no finding when the roles cannot be read, and clears it once revoked', async () => {
    await runAsSuperuser(pg17, 'postgres', [`ALTER ROLE ${definer} NOBYPASSRLS`])
    await sampleTarget(healthDeps(), await fresh(target))
    const [open] = await exceptionFindings()
    expect(open?.details['reason']).toBe('bypassrls_lost')

    // A sample whose diagnostic session cannot open reads no role: the finding stays.
    await sampleTarget(healthDeps({ connector: new FailingConnector(h) }), await fresh(target))
    expect((await exceptionFindings()).map((f) => f.findingId)).toEqual([open?.findingId])

    const revoked = await run(h, a, (tx) =>
      planExecutionRoleExceptionRevoke(tx, h.context, a, projectId, exceptionId, {
        reason: 'The definer functions moved to a dedicated role.',
      }),
    )
    expect(revoked.operation.state).toBe('succeeded')
    await sampleTarget(healthDeps(), await fresh(target))
    expect(await exceptionFindings()).toEqual([])
  })
})

describe('health sampler', () => {
  let proxy: FaultProxy
  let poolerId = ''

  beforeAll(async () => {
    proxy = await FaultProxy.start(testTargets(), pg17)
  })

  afterAll(async () => {
    await proxy?.stop()
  })

  it('samples a healthy target on every path and records status and history', async () => {
    const o = await withQuietServer(pg17, async () =>
      sampleTarget(healthDeps(), await fresh(target)),
    )
    expect(o?.result.state).toBe('healthy')
    const status = (await readStatuses(h.serve, [target.targetId])).get(target.targetId)
    const view = targetHealthView(await fresh(target), status, nothing)
    expect(view).toMatchObject({
      state: 'healthy',
      source: 'sampled',
      lifecycle: 'active',
      unknownBecause: null,
    })
    expect(view.probes.map((p) => p.probe).sort()).toEqual([
      'activity',
      'extended',
      'identity',
      'settings',
      'simple',
    ])
    // The connections the sample measured, with its time: real numbers from the server, not a threshold.
    expect(view.capacity).toMatchObject({
      source: 'sampled',
      observedAt: status?.observedAt,
      clientBackends: expect.any(Number),
      usableSlots: expect.any(Number),
    })
    expect(view.capacity?.usableSlots).toBeGreaterThan(0)
    expect(view.conditions.some((c) => c.condition.startsWith('connections_'))).toBe(false)
    // What carries the numbers in the stored probes never reaches the public probe shape.
    expect(view.probes.every((p) => !('values' in p))).toBe(true)
    const { rows } = await h.worker.query(
      'test.diag.samples',
      'SELECT count(*)::int AS n FROM observation.health_samples WHERE target_id = $1',
      [target.targetId],
    )
    expect(rows[0]?.int('n')).toBeGreaterThan(0)
  }, 240_000)

  describe('a database with a connection limit of its own', () => {
    const sampleWith = async (
      limit: number,
      held: number,
      samples: number,
      prepare: (connector: Connector) => void = () => {},
    ) => {
      const t = await fresh(target)
      const name = t.placement?.databaseName ?? ''
      const connector = new Connector(h.worker, {
        keyring: h.keyring,
        process: 'worker',
        installationId: h.db.installationId,
        // What the worker has for one cluster.
        budget: new ConnectionBudget(5),
      })
      prepare(connector)
      const others = await Promise.all(
        Array.from({ length: held }, () => superuserClient(pg17, name)),
      )
      await runAsSuperuser(pg17, 'postgres', [`ALTER DATABASE ${name} CONNECTION LIMIT ${limit}`])
      try {
        return await withQuietServer(pg17, () =>
          Promise.all(
            Array.from({ length: samples }, () => sampleTarget(healthDeps({ connector }), t)),
          ),
        )
      } finally {
        await runAsSuperuser(pg17, 'postgres', [`ALTER DATABASE ${name} CONNECTION LIMIT -1`])
        await Promise.all(others.map((c) => c.end()))
      }
    }
    const names = (o: Awaited<ReturnType<typeof sampleTarget>>) =>
      o?.result.conditions.map((c) => c.condition)

    it('names the limit when others leave one connection', async () => {
      const [o] = await sampleWith(4, 3, 1)
      expect(['degraded', 'unreachable']).toContain(o?.result.state)
      expect(o?.result.conditions).toContainEqual(
        expect.objectContaining({
          condition: 'connections_high',
          values: { clientBackends: 3, usableSlots: 4, databaseLimit: true },
        }),
      )
    }, 60_000)

    it('names it also when both sessions took the last place from each other', async () => {
      const refusal = () =>
        Promise.reject(new TargetError('TARGET_UNAVAILABLE', 'too_many_connections'))
      const [o] = await sampleWith(4, 3, 1, (connector) => {
        vi.spyOn(connector, 'forTarget').mockImplementationOnce(refusal)
        vi.spyOn(connector, 'open').mockImplementationOnce(refusal)
      })
      expect(o?.result.state).toBe('unreachable')
      expect(names(o)).toContain('connections_high')
    }, 60_000)

    it('reads as unreachable when others hold every connection', async () => {
      const [o] = await sampleWith(4, 4, 1)
      expect(o?.result.state).toBe('unreachable')
      expect(names(o)).not.toContain('connections_high')
    }, 60_000)

    it('stays healthy when others leave two', async () => {
      const [o] = await sampleWith(4, 2, 1)
      expect([o?.result.state, names(o)]).toEqual(['healthy', []])
    }, 60_000)

    it("never takes ExponetDB's own sessions for a full database, six samples at once", async () => {
      const all = await sampleWith(6, 0, 6)
      expect(all.map((o) => [o?.result.state, names(o)])).toEqual(
        Array.from({ length: 6 }, () => ['healthy', []]),
      )
    }, 60_000)
  })

  it('never shows a target as healthy when a pooler path passes SELECT 1 but hangs parameterized queries', async () => {
    proxy.setMode({ kind: 'pass' })
    const added = await run(h, a, (tx) =>
      planEndpointAdd(tx, h.context, a, clusterId, {
        kind: 'pooler',
        poolerMode: 'transaction',
        host: '127.0.0.1',
        port: proxy.port,
        tlsServerName: testTargets().serverName,
        label: 'pooler',
      }),
    )
    expect(added.operation.state).toBe('succeeded')
    const endpoint = (await planContent(h, added.plan.planId))['endpoint']
    poolerId =
      typeof endpoint === 'object' && endpoint !== null && 'endpointId' in endpoint
        ? String(endpoint.endpointId)
        : ''
    proxy.setMode({ kind: 'hang_extended' })
    try {
      const o = await withQuietServer(pg17, async () =>
        sampleTarget(healthDeps({ probeDeadlineMs: 800 }), await fresh(target)),
      )
      expect(o?.result.state).toBe('unhealthy')
      expect(o?.result.conditions).toEqual([
        expect.objectContaining({ condition: 'extended_protocol_failing', endpointId: poolerId }),
      ])
      const pooler = o?.result.probes.filter((p) => p.endpoint.id === poolerId)
      expect(pooler?.map((p) => [p.probe, p.outcome])).toEqual([
        ['simple', 'ok'],
        ['extended', 'timeout'],
      ])
    } finally {
      proxy.setMode({ kind: 'pass' })
      const retired = await run(h, a, (tx) =>
        planEndpointRetire(tx, h.context, a, clusterId, poolerId),
      )
      expect(retired.operation.state).toBe('succeeded')
    }
  }, 240_000)

  it('never records a health time later than the database clock (a worker clock running ahead)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 60 * 60_000)
    try {
      await sampleTarget(healthDeps(), await fresh(target))
    } finally {
      vi.useRealTimers()
    }
    const status = (await readStatuses(h.serve, [target.targetId])).get(target.targetId)
    expect(Date.parse(status?.observedAt ?? '')).toBeLessThanOrEqual(Date.now() + 5_000)
  })

  it('serves an old status as cached, and a target never sampled as unknown, never as healthy', async () => {
    const status = (await readStatuses(h.serve, [target.targetId])).get(target.targetId)
    if (status === undefined) throw new Error('no status')
    const stale = targetHealthView(target, { ...status, ageMs: 45_000 }, nothing)
    expect(stale).toMatchObject({ source: 'cached', state: status.state })
    const lagging = targetHealthView(target, { ...status, ageMs: 10 * 60_000 }, nothing)
    expect(lagging).toMatchObject({ state: 'unknown', unknownBecause: 'sampler_lagging' })
    expect(targetHealthView(target, undefined, nothing)).toMatchObject({
      state: 'unknown',
      unknownBecause: 'never_sampled',
      source: 'inferred',
    })
  })

  it('never turns an unreadable activity view into zero sessions or a healthy target', async () => {
    const database = target.placement?.databaseName ?? ''
    // pg_stat_activity is readable through its PUBLIC grant; without it every activity read fails.
    await runAsSuperuser(pg17, database, [
      'REVOKE SELECT ON pg_catalog.pg_stat_activity FROM PUBLIC',
    ])
    try {
      await expect(listSessions(snapshotDeps(), await fresh(target))).rejects.toBeInstanceOf(
        TargetError,
      )
      await expect(lockGraph(snapshotDeps(), await fresh(target))).rejects.toBeInstanceOf(
        TargetError,
      )
      const o = await sampleTarget(healthDeps(), await fresh(target))
      expect(o?.result.state).not.toBe('healthy')
      expect(o?.result.conditions.map((c) => c.condition)).toContain('activity_unreadable')
      const activity = o?.result.probes.filter((p) => p.probe === 'activity')
      expect(activity?.every((p) => p.outcome !== 'ok')).toBe(true)
      // Without the activity read there are no connections to report: absent, not 0.
      const status = (await readStatuses(h.serve, [target.targetId])).get(target.targetId)
      expect(status?.capacity).toBeNull()
      expect('capacity' in targetHealthView(await fresh(target), status, nothing)).toBe(false)
    } finally {
      await runAsSuperuser(pg17, database, [
        'GRANT SELECT ON pg_catalog.pg_stat_activity TO PUBLIC',
      ])
    }
    const live = await listSessions(snapshotDeps(), await fresh(target))
    expect(live).toMatchObject({ source: 'live', truncated: false })
    const back = await withQuietServer(pg17, async () =>
      sampleTarget(healthDeps(), await fresh(target)),
    )
    expect(back?.result.state).toBe('healthy')
  }, 240_000)

  it('suspends a target whose marker is gone through the Operations Engine, once, with a critical finding', async () => {
    const other = await registerTarget('qa', 'diag_qa')
    await runAsSuperuser(pg17, other.placement?.databaseName ?? '', [
      'DROP SCHEMA exponetdb CASCADE',
    ])
    const o = await withQuietServer(pg17, async () =>
      sampleTarget(healthDeps(), await fresh(other)),
    )
    expect(o).toMatchObject({ suspensionRequested: true, result: { state: 'suspended' } })
    // A second sample before the worker ran plans nothing new.
    await sampleTarget(healthDeps(), await fresh(other))
    const { rows } = await h.worker.query(
      'test.diag.suspensions',
      `SELECT count(*)::int AS n FROM operations.operations o JOIN operations.plans p ON p.plan_id = o.plan_id
        WHERE p.target_id = $1 AND o.kind = 'target.suspend' AND o.actor_kind = 'system'`,
      [other.targetId],
    )
    expect(rows[0]?.int('n')).toBe(1)
    await drive(h)
    const suspended = await fresh(other)
    expect(suspended).toMatchObject({ state: 'suspended', stateReason: 'identity_mismatch' })
    const findings = await openFindings(h.worker, other.targetId, 'health')
    expect(findings).toEqual([
      expect.objectContaining({ code: 'identity_mismatch', severity: 'critical' }),
    ])
    // Sampling continues for a suspended target and plans nothing more.
    const again = await sampleTarget(healthDeps(), suspended)
    expect(again).toMatchObject({ suspensionRequested: false, result: { state: 'suspended' } })
  }, 240_000)

  it('creates sample partitions ahead and drops expired ones only within retention bounds', async () => {
    const r = await maintainSamplePartitions(h.worker, 14)
    expect(r.created).toBeGreaterThanOrEqual(0)
    await expect(maintainSamplePartitions(h.worker, 1)).rejects.toThrow()
  })
})

describe('stored documents', () => {
  const fake = (n: number) => `fp1:17:${n.toString(16).padStart(64, '0')}`

  it('refuses a document whose bytes do not match its digest', async () => {
    await h.worker.query(
      'test.diag.doc.digest',
      `INSERT INTO observation.schema_documents
         (fingerprint, canonicalizer, pg_major, entries, encoding, document, content_bytes, document_digest)
       VALUES ($1, 'fp1', 17, 0, 'gzip', $2, 2, $3)`,
      [fake(1), gzipSync(Buffer.from('{}')), `sha256:${'0'.repeat(64)}`],
    )
    await expect(loadDocument(h.worker, fake(1))).rejects.toMatchObject({
      name: 'DocumentCorrupt',
      reason: 'digest',
    })
  })

  it('never inflates more than the recorded length (a stored bomb stops at once)', async () => {
    await h.worker.query(
      'test.diag.doc.bomb',
      `INSERT INTO observation.schema_documents
         (fingerprint, canonicalizer, pg_major, entries, encoding, document, content_bytes, document_digest)
       VALUES ($1, 'fp1', 17, 0, 'gzip', $2, 16, $3)`,
      [fake(2), gzipSync(Buffer.alloc(64 * 1024 * 1024)), `sha256:${'0'.repeat(64)}`],
    )
    const started = performance.now()
    const error = await loadDocument(h.worker, fake(2)).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DocumentCorrupt)
    expect(error).toMatchObject({ reason: 'inflate' })
    expect(performance.now() - started).toBeLessThan(2000)
  })

  it('refuses a document that is not stored', async () => {
    await expect(loadDocument(h.worker, fake(3))).rejects.toMatchObject({ reason: 'missing' })
  })

  it('reports an unknown object as not found, never as an empty object', async () => {
    const e = await schemaObject(snapshotDeps(), target, 'policy', 'public.accounts.nope').catch(
      (x: unknown) => x,
    )
    expect(e).toBeInstanceOf(DiagnosticsError)
  })
})

/**
 * A verified migration's schema becomes the target's expected state
 * (drift-detection.md §7). A change made outside the migrations before it
 * must not ride along: the baseline is adopted only when the schema the
 * migration started from was the baseline (TC-006, MIG-02, which adopted
 * a `GRANT ... TO PUBLIC` made by hand and cleared the critical finding).
 */
describe('the expected schema after a verified migration (TC-006, MIG-02)', () => {
  let t: TargetRecord
  let db = ''
  let operationId = ''
  const sh = (statements: readonly string[]) => runAsSuperuser(pg17, db, statements)
  const check = async () => (await runDriftCheck(workerDeps(), t, 'schedule')).check
  const record = (fingerprint: string, preFingerprint?: string) =>
    new MigrationBaselineStore(workerDeps()).record({
      targetId: t.targetId,
      generation: t.generation,
      operationId,
      fingerprint,
      ...(preFingerprint === undefined ? {} : { preFingerprint }),
    })

  beforeAll(async () => {
    const saved = databaseName
    t = await registerTarget('tc006', 'diag_tc006')
    db = databaseName
    databaseName = saved
    const op = await h.worker.query(
      'test.tc006.operation',
      'SELECT operation_id FROM operations.operations ORDER BY created_at LIMIT 1',
      [],
    )
    operationId = op.rows[0]?.text('operation_id') ?? ''
  }, 120_000)

  it('adopts the schema a migration left when it started from the baseline', async () => {
    const start = await check()
    expect(start.status).toBe('clean')
    await sh(['CREATE TABLE public.migrated_a (id int PRIMARY KEY)'])
    const left = await check()
    expect(left.status).toBe('drifted')
    expect(
      await record(left.currentFingerprint as string, start.baselineFingerprint as string),
    ).toBe('recorded')
    expect(await check()).toMatchObject({
      status: 'clean',
      baselineFingerprint: left.currentFingerprint,
    })
  })

  it('keeps the baseline and the open finding when a change was made outside before the migration', async () => {
    const base = (await check()).baselineFingerprint
    await sh(['GRANT ALL ON public.migrated_a TO PUBLIC'])
    const outside = await check()
    expect(outside.status).toBe('drifted')
    // The next migration is planned on the drifted schema: that is the fingerprint it starts from.
    await sh(['CREATE TABLE public.migrated_b (id int)'])
    const left = await check()
    expect(
      await record(left.currentFingerprint as string, outside.currentFingerprint as string),
    ).toBe('drift_open')
    const after = await check()
    expect(after).toMatchObject({ status: 'drifted', baselineFingerprint: base })
    const open = await openFindings(h.worker, t.targetId, 'drift')
    expect(open.some((f) => f.severity === 'critical')).toBe(true)
  })

  it('adopts without a starting fingerprint, as the legacy baseline does for the schema it imports', async () => {
    const left = await check()
    expect(await record(left.currentFingerprint as string)).toBe('recorded')
    expect((await check()).status).toBe('clean')
  })
})

/** A connector whose every session fails to open (a target that does not answer). */
class FailingConnector extends Connector {
  constructor(harnessValue: Harness) {
    super(harnessValue.worker, {
      keyring: harnessValue.keyring,
      process: 'worker',
      installationId: harnessValue.db.installationId,
    })
  }

  override async forTarget(): Promise<never> {
    throw new TargetError('TARGET_UNAVAILABLE', 'connect_refused')
  }

  override async open(): Promise<never> {
    throw new TargetError('TARGET_UNAVAILABLE', 'connect_refused')
  }
}

describe('the ledger watch finding (VC-022)', () => {
  const sighting = {
    counts: { missing: 0, checksumDiffers: 0, unrecorded: 1 },
    details: { missing: [], checksumDiffers: [], unrecorded: ['01M6EJD93DP9GNTHF77YY8VNY6'] },
  }
  const auditCount = async (action: string) =>
    (
      await h.worker.query(
        'test.ledger_watch.audit',
        `SELECT count(*)::int AS n FROM audit.audit_events WHERE action = $1 AND event::jsonb #>> '{subject,targetId}' = $2`,
        [action, target.targetId],
      )
    ).rows[0]?.int('n')

  it('opens one critical finding with an alertable audit event, writes an unchanged sighting once, and clears when the ledger agrees', async () => {
    const open = () => openFindings(h.worker, target.targetId, 'health')
    await recordLedgerWatch(h.worker, h.context.policy.clock, target.targetId, sighting)
    await recordLedgerWatch(h.worker, h.context.policy.clock, target.targetId, sighting)
    const found = (await open()).filter((f) => f.code === 'ledger_divergence')
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ severity: 'critical', occurrences: 1 })
    expect(await auditCount('ledger.divergence.detected')).toBe(1)
    // They agree again: resolved as cleared, once; an agreeing sighting with nothing open says nothing.
    await recordLedgerWatch(h.worker, h.context.policy.clock, target.targetId, null)
    await recordLedgerWatch(h.worker, h.context.policy.clock, target.targetId, null)
    expect((await open()).filter((f) => f.code === 'ledger_divergence')).toHaveLength(0)
    expect(await auditCount('ledger.divergence.cleared')).toBe(1)
  })
})

describe('the ledger comparison findings of E16 and E18 (Wave 10 W10-3)', () => {
  const hot = { migrationId: '01M6EJD93DP9GNTHF77YY8VNY7', name: 'hotfix-col', evidence: 'missing' }
  const newer = {
    migrationId: '01M6EJD93DP9GNTHF77YY8VNY8',
    name: 'second',
    evidence: 'unverified',
  }
  const open = async (code: string) =>
    (await openFindings(h.worker, target.targetId, 'health')).filter((f) => f.code === code)
  const record = (
    code: MigrationFindingCode,
    sighting: Parameters<typeof recordMigrationFinding>[4],
    resolution?: 'cleared' | 'superseded',
  ) =>
    h.worker.transaction('test.migration_finding', (tx) =>
      recordMigrationFinding(
        tx,
        h.context.policy.clock,
        target.targetId,
        code,
        sighting,
        WORKER_AUDIT_PARTY,
        resolution,
      ),
    )
  const audits = async (action: string) =>
    (
      await h.worker.query(
        'test.migration_finding.audit',
        `SELECT event::jsonb AS e FROM audit.audit_events
          WHERE action = $1 AND event::jsonb #>> '{subject,targetId}' = $2 ORDER BY seq`,
        [action, target.targetId],
      )
    ).rows.map((r) => r.json('e') as Record<string, unknown>)

  it.each(['hotfix_without_evidence', 'applied_not_in_source'] as const)(
    '%s: one open finding per target naming the migrations newest first, audited when it opens and when it clears',
    async (code) => {
      await record(code, {
        migrations: [hot, newer],
        details: { sourceNewestId: newer.migrationId },
      })
      await record(code, {
        migrations: [hot, newer],
        details: { sourceNewestId: newer.migrationId },
      })
      const first = await open(code)
      expect(first).toHaveLength(1)
      expect(first[0]).toMatchObject({
        kind: 'health',
        severity: 'warning',
        occurrences: 1,
        details: { count: 2, migrations: [newer, hot], sourceNewestId: newer.migrationId },
      })
      expect(first[0]?.summary).toMatch(/^2 migrations applied/)
      expect(await audits(`ledger.${code}.detected`)).toEqual([
        expect.objectContaining({
          actor: expect.objectContaining({ kind: 'system' }),
          changes: { count: 2 },
          refs: { migrationIds: [newer.migrationId, hot.migrationId] },
        }),
      ])
      // One of them is settled: the same finding says so, and nothing new is audited.
      await record(code, { migrations: [hot] })
      const second = await open(code)
      expect(second.map((f) => f.findingId)).toEqual(first.map((f) => f.findingId))
      expect(second[0]).toMatchObject({ details: { count: 1, migrations: [hot] } })
      await record(code, null)
      await record(code, null)
      expect(await open(code)).toHaveLength(0)
      expect(await audits(`ledger.${code}.cleared`)).toEqual([
        expect.objectContaining({ changes: { findings: 1, resolution: 'cleared' } }),
      ])
      expect(await audits(`ledger.${code}.detected`)).toHaveLength(1)
    },
  )

  it('names at most 64 migrations, the newest, and counts them all', async () => {
    const many = Array.from({ length: 70 }, (_, i) => ({
      migrationId: `01M6EJD93DP9GNTHF77YY8V${String(i).padStart(3, '0')}`,
      name: `m${i}`,
    }))
    await record('applied_not_in_source', { migrations: many })
    const [f] = await open('applied_not_in_source')
    expect(f?.details['count']).toBe(70)
    expect(f?.details['migrations']).toHaveLength(64)
    expect(f?.details['migrations']).toContainEqual(many[69])
    expect(f?.details['migrations']).not.toContainEqual(many[0])
    await record('applied_not_in_source', null)
  })

  it('says when the evidence target itself diverges, and resolves superseded when nothing can be compared', async () => {
    await record('hotfix_without_evidence', { migrations: [hot], cause: 'evidence_divergent' })
    const [f] = await open('hotfix_without_evidence')
    expect(f).toMatchObject({ details: { cause: 'evidence_divergent' } })
    expect(f?.summary).toMatch(/evidence target's own ledger disagrees with its mirror/)
    await record('hotfix_without_evidence', null, 'superseded')
    const resolved = await h.worker.query(
      'test.migration_finding.resolution',
      'SELECT resolution FROM observation.findings WHERE finding_id = $1',
      [f?.findingId],
    )
    expect(resolved.rows[0]?.text('resolution')).toBe('superseded')
  })
})

/**
 * VC-041: every drift check rewrote every open finding (`occurrences + 1` on an indexed column, so
 * no HOT update): 13,968 open findings at the 15 minute cadence were about 1.3 million row updates
 * and their WAL a day. An open finding is written again when what it says changed, or when its last
 * sighting is a day old.
 */
describe('a repeated sighting of an open finding (VC-041)', () => {
  const input = (
    i: number,
    over: Partial<{ summary: string; severity: 'warning' | 'critical' }> = {},
  ) => ({
    targetId: target.targetId,
    kind: 'drift' as const,
    code: 'object_added',
    severity: over.severity ?? ('warning' as const),
    dedupKey: `vc041:table:public.t${i}`,
    summary: over.summary ?? `table public.t${i} was added`,
    details: { name: `t${i}` },
  })
  const rowVersions = async () =>
    new Map(
      (
        await h.worker.query(
          'test.vc041.versions',
          `SELECT dedup_key, xmin::text || '/' || xmax::text AS version, occurrences FROM observation.findings
            WHERE target_id = $1 AND dedup_key LIKE 'vc041:%' AND state = 'open'`,
          [target.targetId],
        )
      ).rows.map((r) => [r.text('dedup_key'), `${r.text('version')}/${r.int('occurrences')}`]),
    )
  const record = (inputs: ReturnType<typeof input>[]) =>
    h.worker.transaction('test.vc041.record', async (tx) => {
      const ids: string[] = []
      for (const i of inputs) ids.push((await recordFinding(tx, i)).findingId)
      return ids
    })

  it('writes 1,000 open findings once, however often they are seen again', async () => {
    const inputs = Array.from({ length: 1000 }, (_, i) => input(i))
    const first = await record(inputs)
    const before = await rowVersions()
    expect(before.size).toBe(1000)
    const second = await record(inputs)
    const third = await record(inputs)
    // The same findings, answered with their ids, and not one row version was written.
    expect(second).toEqual(first)
    expect(third).toEqual(first)
    expect(await rowVersions()).toEqual(before)
  }, 120_000)

  it('writes a finding again when its text or severity changed', async () => {
    const before = await rowVersions()
    await record([
      input(0, { severity: 'critical' }),
      input(1, { summary: 'table public.t1 changed' }),
    ])
    const after = await rowVersions()
    for (const key of ['vc041:table:public.t0', 'vc041:table:public.t1']) {
      expect(after.get(key)).not.toBe(before.get(key))
      expect(after.get(key)?.endsWith('/2')).toBe(true)
    }
    expect(after.get('vc041:table:public.t2')).toBe(before.get('vc041:table:public.t2'))
  })

  it('refreshes a finding last seen more than a day ago, once', async () => {
    await h.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `UPDATE observation.findings SET last_seen_at = clock_timestamp() - interval '2 days'
          WHERE target_id = $1 AND dedup_key = 'vc041:table:public.t5'`,
        [target.targetId],
      )
      await c.query('COMMIT')
    })
    const before = await rowVersions()
    await record([input(5)])
    const refreshed = await rowVersions()
    expect(refreshed.get('vc041:table:public.t5')).not.toBe(before.get('vc041:table:public.t5'))
    await record([input(5)])
    expect(await rowVersions()).toEqual(refreshed)
  })
})

describe('the cluster settings and roles of a target (maturation DBX, UXT-2 F9)', () => {
  it('reads pg_settings live as the observer and never reads a value that can carry a secret', () =>
    // Changes a shared login role on the shared server: hold the role lock (REV-DBX CI race).
    withRolesHeld(pg17, async () => {
      const secret = `jwt-${Date.now().toString(36)}-do-not-show`
      // The target's own database: other tests swap the module's databaseName for a while.
      const db = (await fresh(target)).placement?.databaseName ?? databaseName
      await runAsSuperuser(pg17, 'postgres', [
        `ALTER DATABASE "${db}" SET app.settings_jwt_secret = '${secret}'`,
        // The observer's own per-database setting is the read's, not the cluster's (REV-DBX P3-2).
        `ALTER ROLE exponetdb_observer IN DATABASE "${db}" SET work_mem = '77MB'`,
      ])
      try {
        const list = await listTargetSettings(snapshotDeps(), await fresh(target))
        expect(list).toMatchObject({ targetId: target.targetId, source: 'live', truncated: false })
        expect(Number.isNaN(Date.parse(list.observedAt))).toBe(false)
        const max = list.settings.find((s) => s.name === 'max_connections')
        expect(max).toMatchObject({ withheld: false, context: 'postmaster' })
        expect(Number(max?.value)).toBeGreaterThan(0)
        // pg_settings lists a custom placeholder only in some versions; listed, it is withheld.
        const custom = list.settings.find((s) => s.name === 'app.settings_jwt_secret')
        if (custom !== undefined) {
          expect(custom).toMatchObject({ withheld: true, value: null, resetValue: null })
        }
        for (const s of list.settings.filter((x) => x.name.includes('.'))) {
          expect(s).toMatchObject({ withheld: true, value: null })
        }
        for (const name of [
          'archive_command',
          'primary_conninfo',
          'restore_command',
          'krb_server_keyfile',
        ]) {
          expect(list.settings.find((s) => s.name === name)).toMatchObject({
            withheld: true,
            value: null,
          })
        }
        expect(JSON.stringify(list)).not.toContain(secret)
        expect(list.settings.find((s) => s.name === 'work_mem')).toMatchObject({
          source: 'read_session',
          value: null,
        })
        expect(JSON.stringify(list)).not.toContain('78848')
        // The read's own session settings are never shown as the cluster's (truthful reads).
        expect(list.settings.find((s) => s.name === 'statement_timeout')).toMatchObject({
          source: 'read_session',
          value: null,
          resetValue: null,
        })
      } finally {
        await runAsSuperuser(pg17, 'postgres', [
          `ALTER DATABASE "${db}" RESET app.settings_jwt_secret`,
          `ALTER ROLE exponetdb_observer IN DATABASE "${db}" RESET work_mem`,
        ])
      }
    }))

  it('reads pg_roles with attributes and memberships, never a password or a role setting', async () => {
    const role = `dbx_role_${Date.now().toString(36)}`
    const password = `pw-${Date.now().toString(36)}-do-not-show`
    await runAsSuperuser(pg17, 'postgres', [
      `CREATE ROLE ${role} LOGIN PASSWORD '${password}' CONNECTION LIMIT 7 VALID UNTIL '2099-01-01 00:00:00+00'`,
      `GRANT pg_read_all_stats TO ${role} WITH ADMIN OPTION`,
      `ALTER ROLE ${role} SET app.token = '${password}'`,
    ])
    try {
      const list = await listTargetRoles(snapshotDeps(), await fresh(target))
      expect(list).toMatchObject({ targetId: target.targetId, source: 'live' })
      expect(list.roles.find((r) => r.name === role)).toEqual({
        name: role,
        login: true,
        superuser: false,
        inherit: true,
        createRole: false,
        createDb: false,
        replication: false,
        bypassRls: false,
        connectionLimit: 7,
        validUntil: '2099-01-01T00:00:00.000Z',
        predefined: false,
        memberOf: [{ role: 'pg_read_all_stats', admin: true }],
      })
      expect(list.roles.find((r) => r.name === 'pg_monitor')?.predefined).toBe(true)
      expect(list.roles.find((r) => r.name === 'exponetdb_observer')?.memberOf).toEqual(
        expect.arrayContaining([expect.objectContaining({ role: 'pg_monitor' })]),
      )
      expect(JSON.stringify(list)).not.toContain(password)
      expect(JSON.stringify(list)).not.toContain('SCRAM-SHA-256')
    } finally {
      await runAsSuperuser(pg17, 'postgres', [`DROP ROLE ${role}`])
    }
  })
})
