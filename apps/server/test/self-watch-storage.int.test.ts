import { type MigratedTestDatabase, migratedTestDatabase } from '@exponetdb/control-store/testing'
import { newId } from '@exponetdb/kernel'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { readWatchFacts } from '../src/composition/self-watch.ts'
import { placeTarget, registryWorld, storeOf, TEST_CA } from './support/node-world.ts'

/** Which clusters count as holding production data without a backup storage (self-observability.md §8). */
let db: MigratedTestDatabase
beforeAll(async () => {
  db = await migratedTestDatabase()
}, 60_000)
afterAll(() => db.drop())

const worker = () => storeOf(db, 'exdb_worker')

async function unprotected() {
  const facts = await readWatchFacts(worker(), {
    watchingSinceMs: 0,
    processNowMs: () => Date.now(),
    tasks: [],
  })
  return facts.unprotected
}

async function operation(kind: string): Promise<string> {
  const id = newId('op', Date.now())
  await db.asSuperuser((c) =>
    c.query(
      `INSERT INTO operations.operations (operation_id, kind, kind_version, state, apply_outcome, verification_outcome,
                                          actor_kind, client_kind)
       VALUES ($1, $2, 1, 'queued', 'not_started', 'pending', 'system', 'system')`,
      [id, kind],
    ),
  )
  return id
}

it('a cluster with an active production database, until a storage is registered', async () => {
  const world = await registryWorld(db)
  const move = async (targetId: string, state: string) =>
    worker().query(
      'test.state',
      'UPDATE registry.targets SET state = $2, state_changed_by_operation_id = $3 WHERE target_id = $1',
      [targetId, state, await operation('registry.test')],
    )
  // A test database needs none, and one that is only being registered not yet.
  await move(await placeTarget(db, world, 'nonprod'), 'active')
  const before = Date.now()
  const targetId = await placeTarget(db, world, 'prod')
  expect(await unprotected()).toEqual([])

  await move(targetId, 'active')
  const [found, ...more] = await unprotected()
  expect(more).toEqual([])
  expect(found).toMatchObject({ clusterId: world.clusterId, name: 'main', agent: true })
  expect(found?.sinceMs).toBeGreaterThanOrEqual(before - 1000)
  // Suspended, it still holds its data, and the time goes on.
  await move(targetId, 'suspended')
  expect(await unprotected()).toEqual([found])

  await worker().query(
    'test.repository',
    `INSERT INTO backups.repositories (repository_id, cluster_id, layer, engine, provider, endpoint_host, region, bucket,
       prefix, stanza, repo_index, priority, purpose, ownership, secret_source, lock_mode, lock_capability, cipher,
       state, revision, created_by_operation_id)
     VALUES ($1, $2, 'l1_physical', 'pgbackrest', 's3_compatible', 'objects.example.test', 'eu-central', 'backups-test',
       'main/', 'main', 1, 1, 'primary', 'adopted_observed', 'host_config', 'unknown', 'unknown', 'unknown',
       'observing', 1, $3)`,
    [newId('bkr', Date.now()), world.clusterId, await operation('backup.repository.adopt')],
  )
  expect(await unprotected()).toEqual([])
})

it('also a cluster without the server agent', async () => {
  const world = await registryWorld(db)
  const own = { ...world, clusterId: newId('cls', Date.now()) }
  const o = await operation('registry.test')
  await db.asSuperuser(async (c) => {
    await c.query(
      `INSERT INTO registry.clusters (cluster_id, management_mode, display_name, state, ca_bundle, created_by_operation_id)
       VALUES ($1, 'external', 'own', 'pending', $2, $3)`,
      [own.clusterId, TEST_CA, o],
    )
    await c.query(
      `UPDATE registry.clusters SET state = 'active', system_identifier = '7600000000000000001', server_version_num = 170000,
              confirmed_by_operation_id = $2 WHERE cluster_id = $1`,
      [own.clusterId, o],
    )
  })
  const targetId = await placeTarget(db, own, 'prod')
  await worker().query(
    'test.state',
    'UPDATE registry.targets SET state = $2, state_changed_by_operation_id = $3 WHERE target_id = $1',
    [targetId, 'active', o],
  )
  expect(await unprotected()).toMatchObject([{ clusterId: own.clusterId, agent: false }])
})
