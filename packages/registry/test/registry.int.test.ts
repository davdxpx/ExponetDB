import { CONTROL_STORE_ROLES, loadBundleSet } from '@exponetdb/control-store'
import { newId } from '@exponetdb/kernel'
import { readOperation } from '@exponetdb/operations'
import {
  databaseBootstrapStatements,
  stampTarget,
  TargetError,
  TargetSession,
} from '@exponetdb/postgres'
import {
  FaultProxy,
  rotationServer,
  runAsSuperuser,
  serverFor,
  setRolePassword,
  type TestServer,
  testTargets,
  withSuperuser,
} from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  Connector,
  credentialView,
  findTarget,
  getCluster,
  listCredentials,
  listEndpoints,
  listTargets,
  planClusterConfirm,
  planClusterRegister,
  planDatabaseRegister,
  planEndpointAdd,
  planEndpointRetire,
  planEnvironmentCreate,
  planEnvironmentUpdate,
  planProductCreate,
  planProjectCreate,
  planTargetRegister,
  planTargetStateChange,
  type RegistryActor,
  RegistryError,
  registryChains,
  STAGED_FAST_MS,
  STAGED_SLOW_MS,
  stagedCheckDue,
  verifyCredentialLogin,
  verifyNewCredentials,
  verifyPendingCredentials,
} from '../src/index.ts'
import {
  accept,
  actor,
  drive,
  endpointFor,
  ensureRoles,
  type Harness,
  harness,
  operationError,
  password,
  plan,
  planContent,
  readyCluster as readyClusterFor,
  registerDatabase as registerDatabaseFor,
  run,
  submit,
  targetDatabase,
  targets,
  verifyCredentials,
} from './harness.ts'

/**
 * The registry on real PostgreSQL: plans, the Operations Engine and the
 * registry kinds against a migrated Control Store and the TLS test servers.
 * G4 items: target.register is the only data-plane write; it refuses a
 * Control Store, another installation's or target's marker and a cluster
 * whose address now reaches another cluster; it is idempotent and needs
 * approval for production; credentials are write-only and verified over
 * verified TLS.
 */
let h: Harness
let a: RegistryActor
const pg17: TestServer = serverFor(17)
const ids: {
  product: string
  staging: string
  production: string
  project: string
  cluster: string
} = { product: '', staging: '', production: '', project: '', cluster: '' }
const slug = `acme${Date.now().toString(36)}`
const clusters = new Map<16 | 18, string>()

async function refusedWith(promise: Promise<unknown>): Promise<RegistryError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof RegistryError) return error
    throw error
  }
  throw new Error('expected a refusal')
}

const content = (planId: string) => planContent(h, planId)
const readyCluster = (server: TestServer, via: 'ip' | 'localhost' = 'ip') =>
  readyClusterFor(h, a, server, via)
const registerDatabase = (clusterId: string, name: string) =>
  registerDatabaseFor(h, a, clusterId, name)

beforeAll(async () => {
  h = await harness()
  a = actor()
  // ExponetDB's roles on the PostgreSQL 17 server, from the product
  // bootstrap SQL: a fresh server has none (CI starts fresh servers).
  await ensureRoles(pg17)
  const product = await run(h, a, (tx) =>
    planProductCreate(tx, h.context, a, { slug, displayName: 'Acme' }),
  )
  ids.product = (await content(product.plan.planId))['productId'] as string
  const staging = await run(h, a, (tx) =>
    planEnvironmentCreate(tx, h.context, a, ids.product, {
      slug: 'staging',
      displayName: 'Staging',
      tier: 'nonprod',
    }),
  )
  ids.staging = (await content(staging.plan.planId))['environmentId'] as string
  const production = await run(h, a, (tx) =>
    planEnvironmentCreate(tx, h.context, a, ids.product, {
      slug: 'production',
      displayName: 'Production',
      tier: 'prod',
      evidenceFrom: 'staging',
    }),
  )
  ids.production = (await content(production.plan.planId))['environmentId'] as string
  const project = await run(h, a, (tx) =>
    planProjectCreate(tx, h.context, a, {
      product: slug,
      slug: 'platform',
      displayName: 'Platform',
      managedScope: { excludeSchemas: ['audit_archive'] },
    }),
  )
  ids.project = (await content(project.plan.planId))['projectId'] as string
  for (const r of [product, staging, production, project]) {
    expect(r.operation).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
  }
})

afterAll(async () => {
  await h?.close()
})

describe('organization: products, environments, projects', () => {
  it('records each change through its plan and operation, with the operation id on the row', async () => {
    const { rows } = await h.worker.query(
      'test.env.rows',
      `SELECT slug, tier, revision, (created_by_operation_id IS NOT NULL) AS by_op FROM registry.environments
        WHERE product_id = $1 ORDER BY slug`,
      [ids.product],
    )
    expect(
      rows.map((r) => [r.text('slug'), r.text('tier'), r.int('revision'), r.bool('by_op')]),
    ).toEqual([
      ['production', 'prod', 1, true],
      ['staging', 'nonprod', 1, true],
    ])
  })

  it('refuses a duplicate slug and an evidence cycle at planning', async () => {
    expect(
      (
        await refusedWith(
          plan(h, (tx) => planProductCreate(tx, h.context, a, { slug, displayName: 'x' })),
        )
      ).details,
    ).toEqual({ reason: 'slug_taken' })
    expect(
      (
        await refusedWith(
          plan(h, (tx) =>
            planEnvironmentUpdate(tx, h.context, a, ids.product, ids.staging, {
              evidenceFrom: 'production',
            }),
          ),
        )
      ).details,
    ).toEqual({ reason: 'evidence_cycle' })
  })

  it('makes a stale environment plan fail before anything is written', async () => {
    const p1 = await plan(h, (tx) =>
      planEnvironmentUpdate(tx, h.context, a, ids.product, ids.staging, { rank: 3 }),
    )
    const p2 = await plan(h, (tx) =>
      planEnvironmentUpdate(tx, h.context, a, ids.product, ids.staging, { rank: 4 }),
    )
    await accept(h, p1, a)
    await drive(h)
    await expect(accept(h, p2, a)).rejects.toMatchObject({ code: 'PLAN_STALE' })
    const { rows } = await h.worker.query(
      'test.env.rank',
      'SELECT rank, revision FROM registry.environments WHERE environment_id = $1',
      [ids.staging],
    )
    expect([rows[0]?.int('rank'), rows[0]?.int('revision')]).toEqual([3, 2])
  })
})

describe('external cluster: register, observer credential, confirmation', () => {
  it('registers a pending cluster, verifies the observer over TLS and pins the system identifier', async () => {
    const reg = await run(h, a, (tx) =>
      planClusterRegister(tx, h.context, a, {
        displayName: 'pg17',
        caBundle: targets().caPem,
        endpoints: [endpointFor(pg17)],
      }),
    )
    ids.cluster = (await content(reg.plan.planId))['clusterId'] as string
    expect((await getCluster(h.worker, ids.cluster))?.state).toBe('pending')
    const certificates = (
      reg.plan.body['analysis'] as { caCertificates: { ca: boolean; subject: string }[] }
    ).caCertificates
    expect(certificates.length).toBe(1)
    expect(certificates[0]?.ca).toBe(true)

    // Only the observer can be submitted before confirmation.
    expect((await refusedWith(submit(h, a, ids.cluster, 'migrator'))).details).toEqual({
      reason: 'cluster_not_confirmed',
    })
    expect(
      (await refusedWith(plan(h, (tx) => planClusterConfirm(tx, h.context, a, ids.cluster, {}))))
        .details,
    ).toEqual({ reason: 'observer_credential_missing' })

    const submitted = await submit(h, a, ids.cluster, 'observer')
    expect(submitted.state).toBe('pending')
    expect(await verifyCredentials(h)).toEqual([
      { credentialId: submitted.credentialId, state: 'active' },
    ])

    const expected = await withSuperuser(pg17, 'postgres', async (c) =>
      String(
        (await c.query('SELECT system_identifier::text AS s FROM pg_control_system()')).rows[0]?.s,
      ),
    )
    const wrong = await refusedWith(
      plan(h, (tx) => planClusterConfirm(tx, h.context, a, ids.cluster, { systemIdentifier: '1' })),
    )
    expect(wrong.code).toBe('CLUSTER_IDENTITY_MISMATCH')
    const confirm = await run(h, a, (tx) =>
      planClusterConfirm(tx, h.context, a, ids.cluster, { systemIdentifier: expected }),
    )
    expect(confirm.operation).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    const cluster = await getCluster(h.worker, ids.cluster)
    expect(cluster).toMatchObject({ state: 'active', systemIdentifier: expected })
    expect(cluster?.serverVersionNum).toBeGreaterThanOrEqual(170000)
  })

  it('verifies the migrator and reader, and fails a wrong password without retrying it', async () => {
    await submit(h, a, ids.cluster, 'migrator')
    await submit(h, a, ids.cluster, 'reader')
    const wrong = await submit(h, a, ids.cluster, 'operator', 'not-the-password-0123456789')
    const results = await verifyCredentials(h)
    expect(results).toContainEqual({ credentialId: wrong.credentialId, state: 'failed' })
    const list = await listCredentials(h.worker, ids.cluster)
    const active = list
      .filter((c) => c.state === 'active')
      .map((c) => c.accessRole)
      .sort()
    expect(active).toEqual(['migrator', 'observer', 'reader'])
    expect(list.find((c) => c.credentialId === wrong.credentialId)?.failureCode).toBe(
      'authentication_failed',
    )
  })

  it('still fails a wrong first password at once, with nothing active to keep (UXT-2 F7)', async () => {
    const wrong = await submit(h, a, ids.cluster, 'verifier', 'not-the-password-0123456789')
    expect(await verifyCredentials(h)).toContainEqual({
      credentialId: wrong.credentialId,
      state: 'failed',
    })
  })

  it('fails a role that reaches more than its documented roles through its memberships', async () => {
    // What a login sees when someone granted pg_write_all_data to pg_monitor:
    // the observer's direct memberships are unchanged, its reach is not.
    const credential = (await listCredentials(h.worker, ids.cluster)).find(
      (c) => c.accessRole === 'observer' && c.state === 'active',
    )
    if (credential === undefined) throw new Error('no active observer credential')
    const facts = (reaches: string[]) => {
      const row: Record<string, unknown> = {
        rolname: 'exponetdb_observer',
        rolcanlogin: true,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolbypassrls: false,
        member_of_superuser: false,
      }
      return {
        text: (c: string) => String(row[c]),
        bool: (c: string) => row[c] === true,
        jsonArray: (c: string) => (c === 'memberships' ? ['pg_monitor:i-'] : reaches),
      }
    }
    const connectorWith = (reaches: string[]) =>
      ({
        open: async () => ({
          session: { query: async () => [facts(reaches)], close: async () => undefined },
        }),
      }) as unknown as Connector
    const documented = [
      'pg_monitor',
      'pg_read_all_settings',
      'pg_read_all_stats',
      'pg_stat_scan_tables',
    ]
    expect(await verifyCredentialLogin(connectorWith(documented), h.worker, credential)).toEqual({
      status: 'active',
    })
    expect(
      await verifyCredentialLogin(
        connectorWith([...documented, 'pg_write_all_data']),
        h.worker,
        credential,
      ),
    ).toEqual({ status: 'failed', failureCode: 'role_attributes' })
  })

  it('logs in with a new first password once, however often it looks (operator)', async () => {
    const logins: string[] = []
    let reachable = false
    const deps = {
      store: h.worker,
      clock: { nowMs: () => Date.now() },
      connector: {
        open: (request: Parameters<Connector['open']>[0]) => {
          logins.push(request.purpose)
          if (!reachable) throw new TargetError('TARGET_UNAVAILABLE', 'connect_timeout')
          return h.workerConnector.open(request)
        },
      } as unknown as Connector,
    }
    const look = (tried: Set<string>, more = {}) =>
      verifyNewCredentials({ ...deps, ...more }, tried)
    const wrong = await submit(h, a, ids.cluster, 'operator', 'not-the-password-0123456789')
    const answer = (state: string) => [{ credentialId: wrong.credentialId, state }]
    // Decided by somebody else, or older than a round: not looked at.
    expect(await look(new Set(), { owned: async () => ({ replaces: null }) })).toEqual([])
    expect(await look(new Set(), { roundMs: 0 })).toEqual([])
    expect(logins).toEqual([])
    // The cluster does not answer: one login, then it waits for the round.
    const tried = new Set<string>()
    expect(await look(tried)).toEqual(answer('pending'))
    expect(await look(tried)).toEqual([])
    expect(logins).toHaveLength(1)
    // A refused first password fails for good at its first login.
    reachable = true
    expect(await look(new Set())).toEqual(answer('failed'))
    expect(await look(new Set())).toEqual([])
    expect(await verifyPendingCredentials(deps)).toEqual([])
    expect(logins).toHaveLength(2)
    expect(tried.size).toBe(1)
    await look(tried)
    expect(tried.size).toBe(0)
  })

  it('never shows a secret: the credential view has metadata only', async () => {
    const list = await listCredentials(h.worker, ids.cluster)
    for (const c of list) {
      const view = credentialView(c)
      const text = JSON.stringify(view)
      expect(Object.keys(view)).not.toContain('secretId')
      expect(text).not.toContain(c.secretId)
      expect(text).not.toContain(password('observer'))
    }
  })

  it('supersedes a pending submission and retires the active credential it replaces', async () => {
    const first = await submit(h, a, ids.cluster, 'reader', 'a-first-wrong-password-xyz')
    const second = await submit(h, a, ids.cluster, 'reader')
    await verifyCredentials(h)
    const list = await listCredentials(h.worker, ids.cluster)
    expect(list.find((c) => c.credentialId === first.credentialId)).toMatchObject({
      state: 'failed',
      failureCode: 'superseded',
    })
    const readers = list.filter((c) => c.accessRole === 'reader')
    expect(readers.filter((c) => c.state === 'active').map((c) => c.credentialId)).toEqual([
      second.credentialId,
    ])
    expect(readers.some((c) => c.state === 'retired')).toBe(true)
  })
})

describe('credential rotation on a cluster', () => {
  // The reader gets other passwords here: on the server of its own, where no other suite logs in.
  let cluster = ''
  const setOnCluster = (pw: string) => setRolePassword('exponetdb_reader', pw)

  beforeAll(async () => {
    cluster = await readyClusterFor(h, a, rotationServer(), 'ip', 'rotation')
  })

  it('stages a rotation: the new password waits for the cluster change, the old one stays active (UXT-2 F7)', async () => {
    const before = (await listCredentials(h.worker, cluster)).find(
      (c) => c.accessRole === 'reader' && c.state === 'active',
    )
    if (before === undefined) throw new Error('no active reader credential')
    const next = 'rotated-reader-password-0123456789'
    // Handed over first: the login is refused (the cluster still has the old password), so it
    // waits, and the old credential stays the active one.
    const staged = await submit(h, a, cluster, 'reader', next)
    expect(await verifyCredentials(h)).toContainEqual({
      credentialId: staged.credentialId,
      state: 'pending',
    })
    let list = await listCredentials(h.worker, cluster)
    expect(list.find((c) => c.credentialId === before.credentialId)?.state).toBe('active')
    expect(list.find((c) => c.credentialId === staged.credentialId)?.state).toBe('pending')
    // The person changes it on the cluster: the next round switches and retires the old one.
    await setOnCluster(next)
    try {
      expect(await verifyCredentials(h)).toContainEqual({
        credentialId: staged.credentialId,
        state: 'active',
      })
      list = await listCredentials(h.worker, cluster)
      expect(list.find((c) => c.credentialId === before.credentialId)?.state).toBe('retired')
    } finally {
      // Back to the harness's password, the same staged way, for the tests after this one.
      const back = await submit(h, a, cluster, 'reader')
      await setOnCluster(password('reader'))
      expect(await verifyCredentials(h)).toContainEqual({
        credentialId: back.credentialId,
        state: 'active',
      })
    }
  })

  it('tries a staged version at every round for 10 minutes, then about every 5 (REV-DBX P3-1)', () => {
    const round = 30_000
    expect(stagedCheckDue(0, round)).toBe(true)
    expect(stagedCheckDue(STAGED_FAST_MS, round)).toBe(true)
    const later = Array.from({ length: 120 }, (_, i) => STAGED_FAST_MS + (i + 1) * round)
    const due = later.filter((age) => stagedCheckDue(age, round)).length
    // One hour of rounds after the first 10 minutes: one try per 5-minute window.
    expect(due).toBe((120 * round) / STAGED_SLOW_MS)
  })

  it('switches at the next round after a late change, between backoff windows (REV-DBX R2-2)', async () => {
    // 12 minutes after the hand-over: outside the first 10 minutes and 2 minutes into a 5-minute
    // window, so the backoff alone would not try the waiting version in this round.
    const late = { nowMs: () => Date.now() + 12 * 60_000 }
    const round = () =>
      verifyPendingCredentials({ store: h.worker, connector: h.workerConnector, clock: late })
    expect(stagedCheckDue(12 * 60_000 + 5_000, 30_000)).toBe(false)
    const next = 'late-change-reader-password-0123456789'
    const staged = await submit(h, a, cluster, 'reader', next)
    try {
      // The active password still works: the waiting version stays pending, untried.
      expect(await round()).toContainEqual({
        credentialId: staged.credentialId,
        state: 'pending',
      })
      await setOnCluster(next)
      // The active login is refused now: the waiting version is tried at once and activated.
      expect(await round()).toContainEqual({ credentialId: staged.credentialId, state: 'active' })
    } finally {
      const back = await submit(h, a, cluster, 'reader')
      await setOnCluster(password('reader'))
      expect(await verifyCredentials(h)).toContainEqual({
        credentialId: back.credentialId,
        state: 'active',
      })
    }
  })

  it('leaves a waiting version to the round: the look for new passwords adds no login for it', async () => {
    const logins: string[] = []
    const deps = {
      store: h.worker,
      clock: { nowMs: () => Date.now() },
      connector: {
        open: (request: Parameters<Connector['open']>[0]) => {
          logins.push(request.purpose)
          return h.workerConnector.open(request)
        },
      } as unknown as Connector,
    }
    const tried = new Set<string>()
    const staged = await submit(h, a, cluster, 'reader', 'never-set-on-the-cluster-0123456789')
    try {
      expect(await verifyNewCredentials(deps, tried)).toEqual([])
      expect(await verifyNewCredentials(deps, new Set())).toEqual([])
      expect(logins).toEqual([])
      expect(await verifyPendingCredentials(deps)).toEqual([
        { credentialId: staged.credentialId, state: 'pending' },
      ])
      expect(await verifyNewCredentials(deps, tried)).toEqual([])
      expect(logins).toEqual([`credential/${staged.credentialId}`])
    } finally {
      await submit(h, a, cluster, 'reader')
      await verifyCredentials(h)
    }
  })

  it('leaves a recourse when an expired staged version is set on the cluster after all (REV-DBX P2-2)', async () => {
    const round = (maxPendingMs?: number) =>
      verifyPendingCredentials({
        store: h.worker,
        connector: h.workerConnector,
        clock: { nowMs: () => Date.now() },
        ...(maxPendingMs === undefined ? {} : { maxPendingMs }),
      })
    const late = 'late-staged-password-0123456789'
    const expired = await submit(h, a, cluster, 'reader', late)
    // The wait ends without the change: a distinct code, the active version kept.
    expect(await round(0)).toContainEqual({ credentialId: expired.credentialId, state: 'failed' })
    let list = await listCredentials(h.worker, cluster)
    expect(list.find((c) => c.credentialId === expired.credentialId)?.failureCode).toBe(
      'cluster_change_not_seen',
    )
    try {
      // The hazard: the expired version's statement is run anyway; the active password breaks.
      await setOnCluster(late)
      const active = list.find((c) => c.accessRole === 'reader' && c.state === 'active')
      if (active === undefined) throw new Error('no active reader')
      expect(await verifyCredentialLogin(h.workerConnector, h.worker, active)).toEqual({
        status: 'failed',
        failureCode: 'authentication_failed',
      })
      // The recourse: a new staged hand-over waits although the active one is broken, and its
      // statement repairs the role at the next round.
      const fresh = 'recourse-reader-password-0123456789'
      const repair = await submit(h, a, cluster, 'reader', fresh)
      expect(await round()).toContainEqual({
        credentialId: repair.credentialId,
        state: 'pending',
      })
      await setOnCluster(fresh)
      expect(await round()).toContainEqual({ credentialId: repair.credentialId, state: 'active' })
      list = await listCredentials(h.worker, cluster)
      expect(list.find((c) => c.credentialId === active.credentialId)?.state).toBe('retired')
    } finally {
      const back = await submit(h, a, cluster, 'reader')
      await setOnCluster(password('reader'))
      expect(await round()).toContainEqual({ credentialId: back.credentialId, state: 'active' })
    }
  })
})

describe('target.register (the only data-plane write)', () => {
  it('registers a nonprod target: marker, empty ledger, read-back, snapshot, active', async () => {
    const name = await targetDatabase(pg17, 'reg')
    const dbId = await registerDatabase(ids.cluster, name)
    const r = await run(h, a, (tx) =>
      planTargetRegister(tx, h.context, a, {
        projectId: ids.project as never,
        environmentId: ids.staging as never,
        databaseId: dbId as never,
      }),
    )
    expect(r.operation).toMatchObject({
      state: 'succeeded',
      applyOutcome: 'applied',
      verificationOutcome: 'passed',
    })
    expect(r.plan.decision).toBe('allow')
    const target = await findTarget(h.worker, `${slug}/platform/staging`)
    expect(target).toMatchObject({ state: 'active', generation: 1, tier: 'nonprod' })
    expect(h.snapshots.taken.get(r.operation.operationId)?.targetId).toBe(target?.targetId)
    // The database carries exactly one marker naming this installation, target and generation.
    const markers = await withSuperuser(pg17, name, (c) =>
      c.query(
        'SELECT installation_id, target_id, target_path, tier, generation FROM exponetdb.target_identity',
      ),
    )
    expect(markers.rows).toEqual([
      {
        installation_id: h.db.installationId,
        target_id: target?.targetId,
        target_path: `${slug}/platform/staging`,
        tier: 'nonprod',
        generation: 1,
      },
    ])

    // Applying the same plan again is the same operation, not a second registration.
    const again = await accept(h, r.plan, a)
    expect(again.operationId).toBe(r.operation.operationId)
    await drive(h)
    const count = await withSuperuser(pg17, name, (c) =>
      c.query('SELECT count(*)::int AS n FROM exponetdb.target_identity'),
    )
    expect(count.rows[0]?.n).toBe(1)
  })

  it('refuses a second target at the same path and makes a racing plan stale', async () => {
    const name = await targetDatabase(pg17, 'race')
    const dbId = await registerDatabase(ids.cluster, name)
    const taken = await refusedWith(
      plan(h, (tx) =>
        planTargetRegister(tx, h.context, a, {
          projectId: ids.project as never,
          environmentId: ids.staging as never,
          databaseId: dbId as never,
        }),
      ),
    )
    expect(taken.details).toEqual({ reason: 'path_taken' })

    // Two plans for the same new path: the second one is stale once the first ran.
    const projectB = await run(h, a, (tx) =>
      planProjectCreate(tx, h.context, a, {
        product: slug,
        slug: 'billing',
        displayName: 'Billing',
      }),
    )
    const project = (await content(projectB.plan.planId))['projectId'] as string
    const other = await targetDatabase(pg17, 'race2')
    const otherId = await registerDatabase(ids.cluster, other)
    const p1 = await plan(h, (tx) =>
      planTargetRegister(tx, h.context, a, {
        projectId: project as never,
        environmentId: ids.staging as never,
        databaseId: dbId as never,
      }),
    )
    const p2 = await plan(h, (tx) =>
      planTargetRegister(tx, h.context, a, {
        projectId: project as never,
        environmentId: ids.staging as never,
        databaseId: otherId as never,
      }),
    )
    await accept(h, p1, a)
    await drive(h)
    await expect(accept(h, p2, a)).rejects.toMatchObject({ code: 'PLAN_STALE' })
    const untouched = await withSuperuser(pg17, other, (c) =>
      c.query(`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'exponetdb') AS present`),
    )
    expect(untouched.rows[0]?.present).toBe(false)
  })

  it('leaves a target registered when registration stops after the stamp, and resumes it', async () => {
    const env = await run(h, a, (tx) =>
      planEnvironmentCreate(tx, h.context, a, ids.product, {
        slug: 'resume',
        displayName: 'Resume',
        tier: 'nonprod',
      }),
    )
    const environmentId = (await content(env.plan.planId))['environmentId'] as string
    const name = await targetDatabase(pg17, 'resume')
    const dbId = await registerDatabase(ids.cluster, name)
    const input = {
      projectId: ids.project as never,
      environmentId: environmentId as never,
      databaseId: dbId as never,
    }
    h.snapshots.fail = true
    let first: Awaited<ReturnType<typeof run>>
    try {
      first = await run(h, a, (tx) => planTargetRegister(tx, h.context, a, input))
    } finally {
      h.snapshots.fail = false
    }
    // Applied (the marker is written) but not verified: the target stays registered.
    expect(first.operation).toMatchObject({
      state: 'verification_failed',
      applyOutcome: 'applied',
    })
    const path = `${slug}/platform/resume`
    const registered = await findTarget(h.worker, path)
    expect(registered?.state).toBe('registered')
    const { rows } = await h.worker.query(
      'test.events.snapshot_failed',
      `SELECT 1 FROM operations.operation_events WHERE operation_id = $1 AND detail->>'step' = 'registration_snapshot_failed'`,
      [first.operation.operationId],
    )
    expect(rows.length).toBe(1)
    // Planning again resumes the same target and placement; the stamp is a no-op.
    const second = await run(h, a, (tx) => planTargetRegister(tx, h.context, a, input))
    expect((await content(second.plan.planId))['targetId']).toBe(registered?.targetId)
    expect(second.operation).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    expect((await findTarget(h.worker, path))?.state).toBe('active')
    const markers = await withSuperuser(pg17, name, (c) =>
      c.query('SELECT count(*)::int AS n FROM exponetdb.target_identity'),
    )
    expect(markers.rows[0]?.n).toBe(1)
  })

  it('refuses a database without the ledger owner grant, at planning and at apply, recording nothing (UXT-2 round 2 F-N1)', async () => {
    const env = await run(h, a, (tx) =>
      planEnvironmentCreate(tx, h.context, a, ids.product, {
        slug: 'nogrant',
        displayName: 'No grant',
        tier: 'nonprod',
      }),
    )
    const environmentId = (await content(env.plan.planId))['environmentId'] as string
    // The walkthrough: the database is registered, the bootstrap SQL is not run again for it.
    const name = await targetDatabase(pg17, 'nogrant')
    await runAsSuperuser(pg17, name, [
      `REVOKE CREATE ON DATABASE "${name}" FROM exponetdb_ledger_owner`,
    ])
    const dbId = await registerDatabase(ids.cluster, name)
    const input = {
      projectId: ids.project as never,
      environmentId: environmentId as never,
      databaseId: dbId as never,
    }
    const refused = await refusedWith(plan(h, (tx) => planTargetRegister(tx, h.context, a, input)))
    expect(refused.code).toBe('TARGET_REGISTRATION_REFUSED')
    expect(refused.details).toEqual({ reason: 'ledger_owner_cannot_create' })
    // Revoked between plan and apply: refused by the target before anything is recorded.
    await runAsSuperuser(pg17, name, [
      `GRANT CREATE ON DATABASE "${name}" TO exponetdb_ledger_owner`,
    ])
    const p = await plan(h, (tx) => planTargetRegister(tx, h.context, a, input))
    await runAsSuperuser(pg17, name, [
      `REVOKE CREATE ON DATABASE "${name}" FROM exponetdb_ledger_owner`,
    ])
    const accepted = await accept(h, p, a)
    await drive(h)
    expect(await readOperation(h.worker, accepted.operationId)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    expect(await operationError(h, accepted.operationId)).toEqual({
      code: 'TARGET_REGISTRATION_REFUSED',
      reason: 'ledger_owner_cannot_create',
    })
    const path = `${slug}/platform/nogrant`
    expect(await findTarget(h.worker, path)).toBeUndefined()
    // The fix the remediation names: run the bootstrap SQL again, plan again.
    await runAsSuperuser(pg17, name, databaseBootstrapStatements(name))
    const done = await run(h, a, (tx) => planTargetRegister(tx, h.context, a, input))
    expect(done.operation).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    expect((await findTarget(h.worker, path))?.state).toBe('active')
  })

  it('fails a stamp that breaks before COMMIT with its cause, not unknown, and resumes the registered target (UXT-2 round 2 F-N1)', async () => {
    const env = await run(h, a, (tx) =>
      planEnvironmentCreate(tx, h.context, a, ids.product, {
        slug: 'stampfail',
        displayName: 'Stamp fail',
        tier: 'nonprod',
      }),
    )
    const environmentId = (await content(env.plan.planId))['environmentId'] as string
    const name = await targetDatabase(pg17, 'stampfail')
    const dbId = await registerDatabase(ids.cluster, name)
    const input = {
      projectId: ids.project as never,
      environmentId: environmentId as never,
      databaseId: dbId as never,
    }
    // Any error inside the stamp transaction: an event trigger refuses CREATE SCHEMA.
    await runAsSuperuser(pg17, name, [
      `CREATE FUNCTION public.refuse_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by test'; END $$`,
      'CREATE EVENT TRIGGER refuse_ddl ON ddl_command_start EXECUTE FUNCTION public.refuse_ddl()',
    ])
    const first = await run(h, a, (tx) => planTargetRegister(tx, h.context, a, input))
    expect(first.operation).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    expect(await operationError(h, first.operation.operationId)).toEqual({
      code: 'TARGET_REGISTRATION_REFUSED',
      reason: 'stamp_failed',
    })
    // Rolled back: no schema, no marker; the target is registered, not active.
    const schema = await withSuperuser(pg17, name, (c) =>
      c.query(`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'exponetdb') AS present`),
    )
    expect(schema.rows[0]?.present).toBe(false)
    const path = `${slug}/platform/stampfail`
    const registered = await findTarget(h.worker, path)
    expect(registered?.state).toBe('registered')
    // The cause removed, planning the same database again resumes the same target.
    await runAsSuperuser(pg17, name, [
      'DROP EVENT TRIGGER refuse_ddl',
      'DROP FUNCTION public.refuse_ddl()',
    ])
    const second = await run(h, a, (tx) => planTargetRegister(tx, h.context, a, input))
    expect((await content(second.plan.planId))['targetId']).toBe(registered?.targetId)
    expect(second.operation).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    expect((await findTarget(h.worker, path))?.state).toBe('active')
  })

  it('keeps stamp_failed when the connection drops before COMMIT (REV-DBX R3-2)', async () => {
    const env = await run(h, a, (tx) =>
      planEnvironmentCreate(tx, h.context, a, ids.product, {
        slug: 'dropped',
        displayName: 'Dropped',
        tier: 'nonprod',
      }),
    )
    const environmentId = (await content(env.plan.planId))['environmentId'] as string
    const name = await targetDatabase(pg17, 'dropped')
    const dbId = await registerDatabase(ids.cluster, name)
    const input = {
      projectId: ids.project as never,
      environmentId: environmentId as never,
      databaseId: dbId as never,
    }
    // The stamp's own session is terminated inside the transaction: the socket drops before COMMIT,
    // so the rollback and the advisory-lock release after it cannot reach the server either.
    await runAsSuperuser(pg17, name, [
      `CREATE FUNCTION public.drop_session() RETURNS event_trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); END $$`,
      'CREATE EVENT TRIGGER drop_session ON ddl_command_start EXECUTE FUNCTION public.drop_session()',
    ])
    const first = await run(h, a, (tx) => planTargetRegister(tx, h.context, a, input))
    expect(first.operation).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    expect(await operationError(h, first.operation.operationId)).toEqual({
      code: 'TARGET_REGISTRATION_REFUSED',
      reason: 'stamp_failed',
    })
    const path = `${slug}/platform/dropped`
    expect((await findTarget(h.worker, path))?.state).toBe('registered')
    await runAsSuperuser(pg17, name, [
      'DROP EVENT TRIGGER drop_session',
      'DROP FUNCTION public.drop_session()',
    ])
    const second = await run(h, a, (tx) => planTargetRegister(tx, h.context, a, input))
    expect(second.operation).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    expect((await findTarget(h.worker, path))?.state).toBe('active')
  })

  it('requires approval and re-authentication for a production target', async () => {
    const name = await targetDatabase(pg17, 'prod')
    const dbId = await registerDatabase(ids.cluster, name)
    const p = await plan(h, (tx) =>
      planTargetRegister(tx, h.context, a, {
        projectId: ids.project as never,
        environmentId: ids.production as never,
        databaseId: dbId as never,
      }),
    )
    expect(p.decision).toBe('require')
    const requirements = (p.body['policy'] as { requirements: { kind: string }[] }).requirements
    expect(requirements.map((r) => r.kind).sort()).toEqual(['approval', 'reauth'])
    const analysis = p.body['analysis'] as { production: boolean; writes: string[] }
    expect(analysis.production).toBe(true)
    expect(analysis.writes.join(' ')).toContain('target_identity')
    const operation = await accept(h, p, a)
    expect(operation.state).toBe('awaiting_approval')
    await drive(h)
    // Nothing ran: no marker, no target row beyond the plan.
    expect((await readOperation(h.worker, operation.operationId))?.state).toBe('awaiting_approval')
    const schema = await withSuperuser(pg17, name, (c) =>
      c.query(`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'exponetdb') AS present`),
    )
    expect(schema.rows[0]?.present).toBe(false)
  })

  it('refuses a database marked by another installation or by another target, changing nothing', async () => {
    const env = await run(h, a, (tx) =>
      planEnvironmentCreate(tx, h.context, a, ids.product, {
        slug: 'qa',
        displayName: 'QA',
        tier: 'nonprod',
      }),
    )
    const qa = (await content(env.plan.planId))['environmentId'] as string
    for (const [installation, target, reason] of [
      ['ins_01M4A000000000000000000099', 'tgt_01M4A000000000000000000098', 'foreign_installation'],
      [h.db.installationId, 'tgt_01M4A000000000000000000097', 'other_target'],
    ] as const) {
      const name = await targetDatabase(pg17, reason.slice(0, 8))
      const session = await TargetSession.open(
        {
          endpoint: {
            host: pg17.host,
            port: pg17.port,
            tlsServerName: targets().serverName,
            caPem: targets().caPem,
          },
          database: name,
          role: 'migrator',
          user: 'exponetdb_migrator',
          password: password('migrator'),
          applicationName: 'exponetdb/test',
        },
        {},
      )
      try {
        await stampTarget(
          session,
          {
            installationId: installation,
            targetId: target,
            targetPath: 'other/app/qa',
            tier: 'nonprod',
            generation: 1,
            operationId: 'op_01M4A000000000000000000096',
            projectId: 'prj_01M4A000000000000000000095',
            databaseOid: session.facts.databaseOid,
          },
          session.facts.systemIdentifier,
        )
      } finally {
        await session.close()
      }
      const dbId = await registerDatabase(ids.cluster, name)
      const refused = await refusedWith(
        plan(h, (tx) =>
          planTargetRegister(tx, h.context, a, {
            projectId: ids.project as never,
            environmentId: qa as never,
            databaseId: dbId as never,
          }),
        ),
      )
      expect(refused.code).toBe('TARGET_REGISTRATION_REFUSED')
      expect(refused.details).toEqual({ reason })
      const marker = await withSuperuser(pg17, name, (c) =>
        c.query('SELECT target_id FROM exponetdb.target_identity'),
      )
      expect(marker.rows).toEqual([{ target_id: target }])
    }
  })

  it('refuses a real Control Store, even under another database name', async () => {
    const name = await targetDatabase(pg17, 'cscopy')
    // A Control Store schema built by the shipped bundles themselves (the
    // roles exist without login on the test server); the name is arbitrary.
    await runAsSuperuser(pg17, 'postgres', [
      ...CONTROL_STORE_ROLES.map(
        (r) =>
          `DO $x$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${r}') THEN CREATE ROLE ${r} NOLOGIN; END IF; END $x$`,
      ),
      `GRANT CREATE ON DATABASE "${name}" TO exdb_migrate`,
    ])
    const set = await loadBundleSet()
    await withSuperuser(pg17, name, async (c) => {
      for (const bundle of set.bundles) {
        await c.query('BEGIN')
        await c.query('SET LOCAL ROLE exdb_migrate')
        await c.query(bundle.upSql)
        await c.query('COMMIT')
      }
    })
    const dbId = await registerDatabase(ids.cluster, name)
    const env = await run(h, a, (tx) =>
      planEnvironmentCreate(tx, h.context, a, ids.product, {
        slug: 'cs',
        displayName: 'CS',
        tier: 'nonprod',
      }),
    )
    const cs = (await content(env.plan.planId))['environmentId'] as string
    const refused = await refusedWith(
      plan(h, (tx) =>
        planTargetRegister(tx, h.context, a, {
          projectId: ids.project as never,
          environmentId: cs as never,
          databaseId: dbId as never,
        }),
      ),
    )
    expect(refused.code).toBe('TARGET_REGISTRATION_REFUSED')
    expect(refused.details).toEqual({ reason: 'control_store' })
    const schema = await withSuperuser(pg17, name, (c) =>
      c.query(`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'exponetdb') AS present`),
    )
    expect(schema.rows[0]?.present).toBe(false)
  })

  it('hands out a write-capable session only after the marker proves the target (C-27)', async () => {
    const target = await findTarget(h.worker, `${slug}/platform/staging`)
    if (target === undefined) throw new Error('target')
    await submit(h, a, ids.cluster, 'operator')
    await verifyCredentials(h)
    for (const role of ['migrator', 'operator'] as const) {
      const ok = await h.workerConnector.forTarget(target, role, 'test/marker')
      await ok.session.close()
      // The registry's record says another generation, target or installation: the
      // database's marker does not prove it.
      for (const wrong of [
        { ...target, generation: target.generation + 1 },
        { ...target, targetId: 'tgt_01M4A000000000000000000091' },
      ]) {
        await expect(h.workerConnector.forTarget(wrong, role, 'test/marker')).rejects.toMatchObject(
          {
            code: 'TARGET_IDENTITY_MISMATCH',
            reason: 'marker_mismatch',
          },
        )
      }
      const foreign = new Connector(h.worker, {
        keyring: h.keyring,
        process: 'worker',
        installationId: 'ins_01M4A000000000000000000090',
      })
      await expect(foreign.forTarget(target, role, 'test/marker')).rejects.toMatchObject({
        code: 'TARGET_IDENTITY_MISMATCH',
        reason: 'marker_mismatch',
      })
    }
    const stale = { ...target, generation: target.generation + 1 }
    // Reads do not write; the observer's session is not a write path.
    const read = await h.workerConnector.forTarget(stale, 'observer', 'test/marker')
    await read.session.close()
  })

  it('opens an unpinned session only for the observer of an unconfirmed cluster', async () => {
    for (const role of ['observer', 'migrator'] as const) {
      await expect(
        h.workerConnector.open({
          clusterId: ids.cluster,
          database: 'postgres',
          role,
          purpose: 'test/unpinned',
          identity: 'unpinned',
        }),
      ).rejects.toMatchObject({ code: 'INTERNAL' })
    }
  })

  it('refuses a database re-created under the same name after planning, writing nothing anywhere', async () => {
    const env = await run(h, a, (tx) =>
      planEnvironmentCreate(tx, h.context, a, ids.product, {
        slug: 'recreated',
        displayName: 'Recreated',
        tier: 'nonprod',
      }),
    )
    const environmentId = (await content(env.plan.planId))['environmentId'] as string
    const name = await targetDatabase(pg17, 'recreated')
    const dbId = await registerDatabase(ids.cluster, name)
    const p = await plan(h, (tx) =>
      planTargetRegister(tx, h.context, a, {
        projectId: ids.project as never,
        environmentId: environmentId as never,
        databaseId: dbId as never,
      }),
    )
    // Between plan and apply the database is dropped and created again (a restore, another tool).
    await runAsSuperuser(pg17, 'postgres', [
      `DROP DATABASE "${name}" WITH (FORCE)`,
      `CREATE DATABASE "${name}"`,
    ])
    await runAsSuperuser(pg17, name, databaseBootstrapStatements(name))
    const operation = await accept(h, p, a)
    await drive(h)
    const done = await readOperation(h.worker, operation.operationId)
    expect(done).toMatchObject({ state: 'failed', applyOutcome: 'not_applied' })
    expect(await operationError(h, operation.operationId)).toEqual({
      code: 'TARGET_REGISTRATION_REFUSED',
      reason: 'database_mismatch',
    })
    // Nothing in the Control Store and nothing in the database.
    expect(await findTarget(h.worker, `${slug}/platform/recreated`)).toBeUndefined()
    const schema = await withSuperuser(pg17, name, (c) =>
      c.query(`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'exponetdb') AS present`),
    )
    expect(schema.rows[0]?.present).toBe(false)
  })

  it('suspends, resumes after checking the marker, decommissions, and never reuses the path', async () => {
    const path = `${slug}/platform/staging`
    const target = await findTarget(h.worker, path)
    if (target === undefined) throw new Error('target')
    const suspend = await run(h, a, (tx) =>
      planTargetStateChange(tx, h.context, a, 'target.suspend', path, { reason: 'maintenance' }),
    )
    expect(suspend.operation.state).toBe('succeeded')
    const suspended = await findTarget(h.worker, target.targetId)
    expect(suspended?.state).toBe('suspended')
    if (suspended === undefined) throw new Error('target')
    // Writes stop while suspended: no write-capable session, even with a valid marker.
    for (const role of ['migrator', 'operator'] as const) {
      await expect(
        h.workerConnector.forTarget(suspended, role, 'test/suspended'),
      ).rejects.toMatchObject({ code: 'TARGET_SUSPENDED', details: { reason: 'maintenance' } })
    }
    const observer = await h.workerConnector.forTarget(suspended, 'observer', 'test/suspended')
    await observer.session.close()
    const resume = await run(h, a, (tx) =>
      planTargetStateChange(tx, h.context, a, 'target.resume', target.targetId, { reason: 'done' }),
    )
    expect(resume.operation.state).toBe('succeeded')
    const decommission = await plan(h, (tx) =>
      planTargetStateChange(tx, h.context, a, 'target.decommission', path, { reason: 'retired' }),
    )
    expect(decommission.actionClass).toBe('critical')
    await accept(h, decommission, a)
    await drive(h)
    const after = await findTarget(h.worker, target.targetId)
    expect(after?.state).toBe('decommissioned')
    expect(after?.placement).toBeNull()
    expect(await findTarget(h.worker, path)).toBeUndefined()
    // The database is not changed by decommissioning: its marker stays.
    const name = target.placement?.databaseName ?? ''
    const marker = await withSuperuser(pg17, name, (c) =>
      c.query('SELECT target_id FROM exponetdb.target_identity'),
    )
    expect(marker.rows).toEqual([{ target_id: target.targetId }])
    const fresh = await targetDatabase(pg17, 'reuse')
    const dbId = await registerDatabase(ids.cluster, fresh)
    const reused = await refusedWith(
      plan(h, (tx) =>
        planTargetRegister(tx, h.context, a, {
          projectId: ids.project as never,
          environmentId: ids.staging as never,
          databaseId: dbId as never,
        }),
      ),
    )
    expect(reused.details).toEqual({ reason: 'path_taken' })
  })
})

describe('registration on every supported major', () => {
  it.each([16, 18] as const)('registers a target on PostgreSQL %i', async (major) => {
    const server = serverFor(major)
    const clusterId = await readyCluster(server, 'localhost')
    clusters.set(major, clusterId)
    const env = await run(h, a, (tx) =>
      planEnvironmentCreate(tx, h.context, a, ids.product, {
        slug: `pg${major}`,
        displayName: `PG ${major}`,
        tier: 'nonprod',
      }),
    )
    const environmentId = (await content(env.plan.planId))['environmentId'] as string
    const name = await targetDatabase(server, `m${major}`)
    const dbId = await registerDatabase(clusterId, name)
    const r = await run(h, a, (tx) =>
      planTargetRegister(tx, h.context, a, {
        projectId: ids.project as never,
        environmentId: environmentId as never,
        databaseId: dbId as never,
      }),
    )
    expect(r.operation).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    const marker = await withSuperuser(server, name, (c) =>
      c.query('SELECT target_path, generation FROM exponetdb.target_identity'),
    )
    expect(marker.rows).toEqual([{ target_path: `${slug}/platform/pg${major}`, generation: 1 }])
  })
})

describe('cluster identity', () => {
  it('refuses to plan an endpoint of another instance and names both system identifiers (VC-074)', async () => {
    const pg16 = serverFor(16)
    const clusterId = clusters.get(16)
    if (clusterId === undefined) throw new Error('the PostgreSQL 16 cluster')
    const id = (server: TestServer) =>
      withSuperuser(server, 'postgres', async (c) =>
        String(
          (await c.query('SELECT system_identifier::text AS s FROM pg_control_system()')).rows[0]
            ?.s,
        ),
      )
    const before = (await listEndpoints(h.worker, clusterId, 'active')).length
    const refused = await run(h, a, (tx) =>
      planEndpointAdd(tx, h.context, a, clusterId, endpointFor(pg17, 'localhost')),
    ).catch((error: unknown) => error)
    expect(refused).toMatchObject({
      code: 'CLUSTER_IDENTITY_MISMATCH',
      details: { pinned: await id(pg16), observed: await id(pg17) },
    })
    expect((await listEndpoints(h.worker, clusterId, 'active')).length).toBe(before)
    // The same instance through another address (a proxy to it) plans, and the plan shows what was seen.
    const proxy = await FaultProxy.start(testTargets(), pg16)
    try {
      const same = await h.serve.transaction('test.registry.endpoint.same', (tx) =>
        planEndpointAdd(tx, h.context, a, clusterId, {
          kind: 'private',
          host: '127.0.0.1',
          port: proxy.port,
          tlsServerName: testTargets().serverName,
          label: 'pg16-proxy',
        }),
      )
      expect(same.body['analysis']).toMatchObject({ probe: 'matches', observed: await id(pg16) })
    } finally {
      await proxy.stop()
    }
  })

  it('refuses a cluster whose address now reaches another cluster (no auto-pin)', async () => {
    // The PostgreSQL 16 cluster (with a live target) gets a second endpoint
    // that is really an address of the PostgreSQL 17 server, then its own
    // endpoint is retired: the registry still pins PostgreSQL 16.
    const pg16 = serverFor(16)
    const clusterId = clusters.get(16)
    if (clusterId === undefined) throw new Error('the PostgreSQL 16 cluster')
    // Planning such an endpoint is refused now (VC-074, below); the registry state is made as it
    // would be after the address was re-pointed at the other server.
    await h.db.asSuperuser((c) =>
      c.query(
        `INSERT INTO registry.endpoints (endpoint_id, cluster_id, kind, host, port, tls_server_name, label,
                                         state, created_by_operation_id)
         SELECT $1, cluster_id, 'private', 'localhost', $3, 'localhost', 'pg17-local', 'active',
                created_by_operation_id
           FROM registry.endpoints WHERE cluster_id = $2 LIMIT 1`,
        [newId('end', Date.now()), clusterId, pg17.port],
      ),
    )
    const first = (await listEndpoints(h.worker, clusterId, 'active')).find(
      (e) => e.port === pg16.port,
    )
    const retire = await run(h, a, (tx) =>
      planEndpointRetire(tx, h.context, a, clusterId, first?.endpointId ?? ''),
    )
    expect(retire.operation.state).toBe('succeeded')
    const name = await targetDatabase(pg17, 'moved')
    const refused = await refusedWith(
      plan(h, (tx) => planDatabaseRegister(tx, h.context, a, clusterId, { name })),
    ).catch((error: unknown) => error)
    expect(refused).toMatchObject({ code: 'CLUSTER_IDENTITY_MISMATCH' })
    // The pinned identifier did not move.
    const cluster = await getCluster(h.worker, clusterId)
    const pinned16 = await withSuperuser(pg16, 'postgres', async (c) =>
      String(
        (await c.query('SELECT system_identifier::text AS s FROM pg_control_system()')).rows[0]?.s,
      ),
    )
    expect(cluster?.systemIdentifier).toBe(pinned16)
  })

  it('fails credential verification against an unknown CA and a server without TLS', async () => {
    const badCa = await run(h, a, (tx) =>
      planClusterRegister(tx, h.context, a, {
        displayName: 'wrong ca',
        caBundle: targets().otherCaPem,
        endpoints: [endpointFor(serverFor(18), 'ip')],
      }),
    )
    const plain = await run(h, a, (tx) =>
      planClusterRegister(tx, h.context, a, {
        displayName: 'plaintext',
        caBundle: targets().caPem,
        endpoints: [
          {
            kind: 'private',
            host: '127.0.0.1',
            port: targets().plaintext.port,
            tlsServerName: targets().serverName,
            label: 'plain',
          },
        ],
      }),
    )
    const results: Record<string, string | null> = {}
    for (const r of [badCa, plain]) {
      const clusterId = (await content(r.plan.planId))['clusterId'] as string
      const c = await submit(h, a, clusterId, 'observer')
      await verifyCredentials(h)
      results[clusterId] =
        (await listCredentials(h.worker, clusterId)).find((x) => x.credentialId === c.credentialId)
          ?.failureCode ?? null
    }
    expect(Object.values(results)).toEqual(['tls_failed', 'tls_failed'])
  })
})

describe('registry reads and subject chains', () => {
  it('lists only visible targets and leaks nothing through the cursor', async () => {
    const all = await listTargets(
      h.worker,
      { all: true, productIds: [], projectIds: [], environmentIds: [], targetIds: [] },
      {},
      { limit: 50 },
    )
    expect(all.items.length).toBeGreaterThanOrEqual(2)
    const one = all.items[0]
    if (one === undefined) throw new Error('no target')
    const restricted = await listTargets(
      h.worker,
      { all: false, productIds: [], projectIds: [], environmentIds: [], targetIds: [one.targetId] },
      {},
      { limit: 1 },
    )
    expect(restricted.items.map((t) => t.targetId)).toEqual([one.targetId])
    expect(restricted.nextCursor).toBeNull()
    const delegated = await listTargets(
      h.worker,
      {
        all: true,
        productIds: [],
        projectIds: [],
        environmentIds: [],
        targetIds: [],
        onlyTiers: ['prod'],
      },
      { tier: 'nonprod' },
      { limit: 50 },
    )
    expect(delegated.items).toEqual([])
  })

  it('resolves subject chains from the registry, never from a request', async () => {
    const chains = registryChains(h.worker)
    const target = (
      await listTargets(
        h.worker,
        { all: true, productIds: [], projectIds: [], environmentIds: [], targetIds: [] },
        {},
        { limit: 1 },
      )
    ).items[0]
    if (target === undefined) throw new Error('no target')
    expect(await chains.target(target.targetId)).toEqual({
      productId: ids.product,
      projectId: target.projectId,
      environmentId: target.environmentId,
      targetId: target.targetId,
      tier: target.tier,
    })
    expect(await chains.target('tgt_01M4A000000000000000000000')).toBeUndefined()
    expect(await chains.targetPath(`${slug}/platform/production`)).toEqual({
      productId: ids.product,
      projectId: ids.project,
      environmentId: ids.production,
      tier: 'prod',
    })
    // A cluster also carries its declared tier (OD-22), undeclared here.
    expect(await chains.cluster(ids.cluster)).toEqual({
      tier: 'nonprod',
      cluster: { declaredTier: null },
    })
    expect(await chains.environment(ids.production)).toEqual({
      productId: ids.product,
      environmentId: ids.production,
      tier: 'prod',
    })
  })
})

describe('a cluster that hosts the Control Store is never managed (D11)', () => {
  // An installation of its own, so the pretended Control Store identity cannot
  // touch the clusters of the suites above.
  let d: Harness
  const pg18 = serverFor(18)
  let sysid18 = ''

  beforeAll(async () => {
    d = await harness('exdb_it_registry_d11')
    sysid18 = await withSuperuser(pg18, 'postgres', async (c) =>
      String(
        (await c.query('SELECT system_identifier::text AS s FROM pg_control_system()')).rows[0]?.s,
      ),
    )
  })

  afterAll(async () => {
    d?.pretendControlStoreOn(undefined)
    await d?.close()
  })

  it('refuses the confirmation at planning and again at execution, and a target on it at planning and execution', async () => {
    await ensureRoles(pg18)
    const reg = await run(d, a, (tx) =>
      planClusterRegister(tx, d.context, a, {
        displayName: 'pg18 hosting the Control Store',
        caBundle: targets().caPem,
        endpoints: [endpointFor(pg18)],
      }),
    )
    expect(reg.operation.state).toBe('succeeded')
    const clusterId = String((await planContent(d, reg.plan.planId))['clusterId'])
    await submit(d, a, clusterId, 'observer')
    await verifyCredentials(d)

    // Planning: the observed cluster is the Control Store's.
    d.pretendControlStoreOn(sysid18)
    const atPlanning = await refusedWith(
      plan(d, (tx) => planClusterConfirm(tx, d.context, a, clusterId, {})),
    )
    expect([atPlanning.code, atPlanning.details]).toEqual([
      'TARGET_REGISTRATION_REFUSED',
      { reason: 'cluster_hosts_control_store' },
    ])

    // Execution: planned before, executed after the cluster became the Control Store's.
    d.pretendControlStoreOn(undefined)
    const confirm = await plan(d, (tx) => planClusterConfirm(tx, d.context, a, clusterId, {}))
    d.pretendControlStoreOn(sysid18)
    const refusedConfirm = await accept(d, confirm, a)
    await drive(d)
    expect(await readOperation(d.worker, refusedConfirm.operationId)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    expect(await operationError(d, refusedConfirm.operationId)).toEqual({
      code: 'TARGET_REGISTRATION_REFUSED',
      reason: 'cluster_hosts_control_store',
    })
    expect((await getCluster(d.worker, clusterId))?.state).toBe('pending')

    // A confirmed cluster: a target on it is refused at planning and at execution.
    d.pretendControlStoreOn(undefined)
    const confirmed = await run(d, a, (tx) => planClusterConfirm(tx, d.context, a, clusterId, {}))
    expect(confirmed.operation.state).toBe('succeeded')
    await submit(d, a, clusterId, 'migrator')
    await verifyCredentials(d)
    const product = await run(d, a, (tx) =>
      planProductCreate(tx, d.context, a, { slug: `${slug}d11`, displayName: 'D11' }),
    )
    const productId = (await planContent(d, product.plan.planId))['productId'] as string
    const env = await run(d, a, (tx) =>
      planEnvironmentCreate(tx, d.context, a, productId, {
        slug: 'staging',
        displayName: 'Staging',
        tier: 'nonprod',
      }),
    )
    const environmentId = (await planContent(d, env.plan.planId))['environmentId'] as string
    const project = await run(d, a, (tx) =>
      planProjectCreate(tx, d.context, a, {
        product: `${slug}d11`,
        slug: 'app',
        displayName: 'App',
      }),
    )
    const projectId = (await planContent(d, project.plan.planId))['projectId'] as string
    const name = await targetDatabase(pg18, 'd11')
    const dbId = await registerDatabaseFor(d, a, clusterId, name)
    const request = {
      projectId: projectId as never,
      environmentId: environmentId as never,
      databaseId: dbId as never,
    }
    d.pretendControlStoreOn(sysid18)
    const targetAtPlanning = await refusedWith(
      plan(d, (tx) => planTargetRegister(tx, d.context, a, request)),
    )
    expect(targetAtPlanning.details).toEqual({ reason: 'cluster_hosts_control_store' })
    d.pretendControlStoreOn(undefined)
    const register = await plan(d, (tx) => planTargetRegister(tx, d.context, a, request))
    d.pretendControlStoreOn(sysid18)
    const refusedRegister = await accept(d, register, a)
    await drive(d)
    expect(await readOperation(d.worker, refusedRegister.operationId)).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    expect(await operationError(d, refusedRegister.operationId)).toEqual({
      code: 'TARGET_REGISTRATION_REFUSED',
      reason: 'cluster_hosts_control_store',
    })
    d.pretendControlStoreOn(undefined)
    // Nothing was written to the database.
    const schema = await withSuperuser(pg18, name, (c) =>
      c.query(`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'exponetdb') AS present`),
    )
    expect(schema.rows[0]?.present).toBe(false)
  })
})
