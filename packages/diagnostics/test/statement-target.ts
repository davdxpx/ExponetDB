import { newId } from '@exponetdb/kernel'
import {
  findTarget,
  planEnvironmentCreate,
  planProductCreate,
  planProjectCreate,
  planTargetRegister,
  type TargetRecord,
} from '@exponetdb/registry'
import type { TestServer } from '@exponetdb/testkit'
import {
  actor,
  type Harness,
  harness,
  planContent,
  readyCluster,
  registerDatabase,
  run,
  targetDatabase,
  verifyCredentials,
} from '../../registry/test/harness.ts'
import { RegistrationSnapshotStore } from '../src/index.ts'

/** A registered target on a real server, and written samples for the times a test cannot wait for. */
const DAY = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

export async function statementTarget(
  controlStore: string,
  server: TestServer,
  database: string,
  statements: readonly string[],
): Promise<{ readonly h: Harness; readonly target: TargetRecord; readonly databaseName: string }> {
  const h = await harness(controlStore, {
    snapshots: (input) =>
      new RegistrationSnapshotStore({
        store: input.worker,
        connector: input.workerConnector,
        installationId: input.installationId,
      }),
  })
  const a = actor()
  const slug = `${database}${Date.now().toString(36)}`
  const product = await run(h, a, (tx) =>
    planProductCreate(tx, h.context, a, { slug, displayName: 'Statements' }),
  )
  const productId = String((await planContent(h, product.plan.planId))['productId'])
  const project = await run(h, a, (tx) =>
    planProjectCreate(tx, h.context, a, { product: slug, slug: 'app', displayName: 'App' }),
  )
  const projectId = String((await planContent(h, project.plan.planId))['projectId'])
  const env = await run(h, a, (tx) =>
    planEnvironmentCreate(tx, h.context, a, productId, {
      slug: 'staging',
      displayName: 'Staging',
      tier: 'nonprod',
    }),
  )
  const environmentId = String((await planContent(h, env.plan.planId))['environmentId'])
  const clusterId = await readyCluster(h, a, server, 'ip', `${database} ${server.major}`)
  await verifyCredentials(h)
  const name = await targetDatabase(server, database, [...statements])
  const databaseId = await registerDatabase(h, a, clusterId, name)
  const r = await run(h, a, (tx) =>
    planTargetRegister(tx, h.context, a, {
      projectId: projectId as never,
      environmentId: environmentId as never,
      databaseId: databaseId as never,
    }),
  )
  const found = await findTarget(
    h.worker,
    String((await planContent(h, r.plan.planId))['targetId']),
  )
  if (found === undefined) throw new Error('target not registered')
  return { h, target: found, databaseName: name }
}

export interface WrittenDelta {
  readonly key: string
  readonly queryId: string
  readonly role: string
  readonly calls: number
  readonly ms: number
  readonly text?: string
  readonly redacted?: boolean
  readonly rows?: number
  readonly blocks?: number
}

/** Writes one successful sample, with the deltas of the given statements. */
export async function writeSample(
  h: Harness,
  target: TargetRecord,
  atMs: number,
  deltas: readonly WrittenDelta[],
  generation = target.generation,
): Promise<void> {
  const sampleId = newId('smp', atMs)
  await h.db.asSuperuser(async (c) => {
    const day = iso(atMs).slice(0, 10)
    const next = iso(Math.floor(atMs / DAY) * DAY + DAY).slice(0, 10)
    await c.query(
      `CREATE TABLE IF NOT EXISTS observation.statement_deltas_d${day.replaceAll('-', '')}
         PARTITION OF observation.statement_deltas
         FOR VALUES FROM ('${day}T00:00:00Z') TO ('${next}T00:00:00Z')`,
    )
    await c.query(
      `INSERT INTO observation.statement_samples
         (sample_id, target_id, generation, outcome, discontinuity, statements, duration_ms, sampled_at)
       VALUES ($1, $2, $3, 'ok', 'none', $4, 1, $5)`,
      [sampleId, target.targetId, generation, deltas.length, iso(atMs)],
    )
    for (const d of deltas) {
      await c.query(
        `INSERT INTO observation.statement_deltas
           (sample_id, target_id, statement_key, sampled_at, from_at, queryid, database_name, role_name,
            normalized_text, text_redacted, calls, total_time_ms, rows, blks_hit, blks_read)
         VALUES ($1, $2, $3, $4, $5, $6, 'app', $7, $10, $11, $8, $9, $12, 2, $13)`,
        [
          sampleId,
          target.targetId,
          d.key,
          iso(atMs),
          iso(atMs - 300_000),
          d.queryId,
          d.role,
          d.calls,
          d.ms,
          d.text ?? 'select $1',
          d.redacted ?? false,
          d.rows ?? 1,
          d.blocks ?? 3,
        ],
      )
    }
  })
}
