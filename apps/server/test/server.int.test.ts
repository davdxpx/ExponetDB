import { mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendAuditEvent, createCheckpoint, standingBreaks } from '@exponetdb/audit'
import { registerTasks, taskStates } from '@exponetdb/control-store'
import {
  createTestDatabase,
  type MigratedTestDatabase,
  migratedTestDatabase,
  type TestDatabase,
  testSuperuserUrl,
} from '@exponetdb/control-store/testing'
import { expectOk, parseId, systemClock } from '@exponetdb/kernel'
import { generateKeyringText } from '@exponetdb/secrets'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCommand } from '../src/commands/index.ts'
import type { GatewayConfig, ServeConfig, WorkerConfig } from '../src/config/env.ts'
import { runGateway, runServe, runWorker } from '../src/roles/roles.ts'

/**
 * The program against PostgreSQL 17: migrate from empty, the three roles
 * from one build with their own logins, readiness that tells the truth,
 * refusals of unsafe starts, graceful shutdown and the operator commands.
 */
let db: MigratedTestDatabase
let dir = ''
const keyring = generateKeyringText('k2026a')

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_server')
  dir = await mkdtemp(join(tmpdir(), 'exdb-server-'))
})

afterAll(async () => {
  await db?.drop()
  await rm(dir, { recursive: true, force: true })
})

const common = {
  logLevel: 'warn' as const,
  otlpEndpoint: undefined,
  internalListen: { host: '127.0.0.1', port: 0 },
  shutdownTimeoutMs: 10_000,
  keyringEnv: { EXPONETDB_KEYRING: keyring },
}

const serveConfig = (overrides: Partial<ServeConfig> = {}): ServeConfig => ({
  ...common,
  role: 'serve',
  controlStoreUrl: db.url('exdb_serve'),
  installationId: db.installationId,
  listen: { host: '127.0.0.1', port: 0 },
  publicUrl: 'http://localhost:8080',
  webauthnRpId: undefined,
  trustedProxies: [],
  egressAddresses: [],
  mcpAllowedOrigins: [],
  clientRegistration: 'review',
  ...overrides,
})

interface Running {
  readonly ports: { readonly public?: number; readonly internal: number }
  readonly stop: () => Promise<number>
  readonly logs: string[]
}

async function start(
  run: (hooks: {
    until: Promise<unknown>
    write: (l: string) => void
    onListening: (p: Running['ports']) => void
  }) => Promise<number>,
): Promise<Running> {
  let release: () => void = () => undefined
  const until = new Promise<void>((resolve) => {
    release = resolve
  })
  const logs: string[] = []
  let ports: Running['ports'] | undefined
  let listening: () => void = () => undefined
  const ready = new Promise<void>((resolve) => {
    listening = resolve
  })
  const exit = run({
    until,
    write: (l) => logs.push(l),
    onListening: (p) => {
      ports = p
      listening()
    },
  })
  const first = await Promise.race([
    ready.then(() => 'listening' as const),
    exit.then((code) => code),
  ])
  if (first !== 'listening' || ports === undefined) {
    throw new Error(`role exited with ${String(first)}: ${logs.join('\n')}`)
  }
  return {
    ports,
    logs,
    stop: async () => {
      release()
      return exit
    },
  }
}

async function get(
  port: number | undefined,
  path: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port ?? 0}${path}`)
  return { status: res.status, body: JSON.parse(await res.text()) }
}

async function eventually<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (ok(v) || Date.now() > deadline) {
      return v
    }
    await new Promise((r) => setTimeout(r, 200))
  }
}

function io(env: Record<string, string>) {
  const out: string[] = []
  const err: string[] = []
  return {
    io: { env, stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) },
    out,
    err,
  }
}

describe('the three roles from one build', () => {
  it('serve: probes only; ready once the schema, installation, login and keyring check out', async () => {
    const serve = await start((hooks) => runServe(serveConfig(), hooks))
    const live = await get(serve.ports.public, '/healthz/live')
    expect(live).toMatchObject({ status: 200, body: { status: 'up' } })
    const ready = await eventually(
      () => get(serve.ports.public, '/healthz/ready'),
      (r) => r.status === 200,
    )
    // No worker runs yet: degraded (still serving), never "ready" by default.
    expect(ready).toMatchObject({ status: 200, body: { status: 'degraded' } })
    expect(Object.keys(ready.body).sort()).toEqual(['requestId', 'status'])
    const detail = await get(serve.ports.internal, '/healthz/detail')
    expect(detail.body['version']).toEqual(expect.any(String))
    expect(detail.body['checks']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'schema', status: 'pass' }),
        expect.objectContaining({ name: 'installation', status: 'pass' }),
        expect.objectContaining({ name: 'role_credential', status: 'pass' }),
        expect.objectContaining({ name: 'keyring', status: 'pass' }),
        expect.objectContaining({ name: 'audit_partitions', status: 'pass' }),
        expect.objectContaining({ name: 'clock_skew', status: 'pass' }),
        expect.objectContaining({ name: 'control_store_transport', status: 'pass' }),
        expect.objectContaining({ name: 'workers', status: 'warn', reason: 'no_live_worker' }),
      ]),
    )
    // A path nobody serves answers NOT_FOUND; a served route (Wave 4, 5 and 9 alike, and since
    // TC-007 the ledger reconciliation plan, the last contracted route that was not) wants a credential.
    const post = (path: string) =>
      fetch(`http://127.0.0.1:${serve.ports.public}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    const unserved = await post('/api/v1/targets/tgt_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z/ledger/not-a-route')
    expect(unserved.status).toBe(404)
    expect(JSON.parse(await unserved.text())).toMatchObject({ code: 'NOT_FOUND' })
    const reconcile = await post(
      '/api/v1/targets/tgt_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z/ledger/reconcile-plans',
    )
    // Served: a mutation without a session fails the CSRF check before anything else (never 404).
    expect(reconcile.status).toBe(403)
    expect(JSON.parse(await reconcile.text())).toMatchObject({ code: 'CSRF_FAILED' })
    const backups = await get(
      serve.ports.public,
      '/api/v1/clusters/cls_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z/backups',
    )
    expect(backups).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } })
    const nodes = await get(serve.ports.public, '/api/v1/nodes')
    expect(nodes).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } })
    const api = await get(serve.ports.public, '/api/v1/targets')
    expect(api).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } })
    expect(await serve.stop()).toBe(0)
    const { rows } = await db
      .store('exdb_serve')
      .query(
        'test.heartbeats',
        `SELECT stopped_at IS NOT NULL AS stopped FROM control.process_heartbeats WHERE role = 'serve'`,
      )
    expect(rows.every((r) => r.bool('stopped'))).toBe(true)
  })

  it('serve: starts on an unverified Control Store connection, warns once and reports it (SEC-07)', async () => {
    // What the configuration reads from a plaintext URL to another host without
    // EXPONETDB_CONTROL_STORE_TLS (the URL here stays the test's loopback one).
    const serve = await start((hooks) =>
      runServe(serveConfig({ controlStoreTransport: 'plaintext', logLevel: 'info' }), hooks),
    )
    const ready = await eventually(
      () => get(serve.ports.public, '/healthz/ready'),
      (r) => r.status === 200,
    )
    expect(ready).toMatchObject({ status: 200, body: { status: 'degraded' } })
    const detail = await get(serve.ports.internal, '/healthz/detail')
    expect(detail.body['checks']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'control_store_transport',
          severity: 'degrading',
          status: 'warn',
          reason: 'control_store_plaintext',
        }),
      ]),
    )
    const warnings = serve.logs.filter((l) => l.includes('startup.control_store_transport'))
    expect(warnings).toHaveLength(1)
    expect(JSON.parse(warnings[0] ?? '{}')).toMatchObject({
      level: 'warn',
      reason: 'control_store_plaintext',
    })
    // Never the URL or its credentials.
    expect(serve.logs.join('\n')).not.toContain(db.url('exdb_serve'))
    expect(await serve.stop()).toBe(0)

    // Acknowledged plaintext: no warning, no finding.
    const quiet = await start((hooks) =>
      runServe(serveConfig({ controlStoreTransport: 'acknowledged', logLevel: 'info' }), hooks),
    )
    await eventually(
      () => get(quiet.ports.public, '/healthz/ready'),
      (r) => r.status === 200,
    )
    const quietDetail = await get(quiet.ports.internal, '/healthz/detail')
    expect(quietDetail.body['checks']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'control_store_transport', status: 'pass' }),
      ]),
    )
    expect(quiet.logs.some((l) => l.includes('startup.control_store_transport'))).toBe(false)
    expect(await quiet.stop()).toBe(0)
  })

  it('worker: runs the maintenance tasks, exports checkpoints, and becomes ready', async () => {
    const exportDir = join(dir, 'checkpoints')
    const config: WorkerConfig = {
      ...common,
      role: 'worker',
      controlStoreUrl: db.url('exdb_worker'),
      installationId: db.installationId,
      auditExport: { kind: 'file', directory: exportDir },
    }
    // Something to anchor: an audited event before the worker's first checkpoint.
    await db.store('exdb_worker').transaction('test.audit', (tx) =>
      appendAuditEvent(
        tx,
        {
          action: 'test.recorded',
          phase: 'completed',
          actor: { kind: 'system', identityId: null, label: 'system:worker' },
        },
        { clock: systemClock },
      ),
    )
    const worker = await start((hooks) => runWorker(config, hooks))
    const tasks = await eventually(
      async () =>
        (
          await db
            .store('exdb_worker')
            .query(
              'test.tasks',
              `SELECT task, last_outcome FROM control.maintenance_tasks ORDER BY task`,
            )
        ).rows.map((r) => [r.text('task'), r.textOrNull('last_outcome')]),
      (rows) => rows.length >= 9 && rows.every(([, outcome]) => outcome !== null),
    )
    expect(Object.fromEntries(tasks)).toMatchObject({
      'audit.partitions': 'succeeded',
      'audit.checkpoint': 'succeeded',
      'audit.verify_full': expect.stringMatching(/succeeded/),
      'plans.expire': 'succeeded',
      'access.bindings_expire': 'succeeded',
      'secrets.rewrap': 'succeeded',
    })
    const files = await readdir(join(exportDir, db.installationId, 'audit-checkpoints'))
    expect(files.length).toBeGreaterThan(0)
    const ready = await eventually(
      () => get(worker.ports.internal, '/healthz/ready'),
      (r) => r.body['status'] === 'ready',
    )
    expect(ready).toMatchObject({ status: 200, body: { status: 'ready' } })
    const metrics = await (await fetch(`http://127.0.0.1:${worker.ports.internal}/metrics`)).text()
    expect(metrics).toContain('exdb_maintenance_task_runs_total')
    expect(metrics).toContain('exdb_control_store_query_duration_seconds')
    expect(metrics).toContain('exdb_audit_chain_verified')

    // With a worker alive, serve becomes fully ready.
    const serve = await start((hooks) => runServe(serveConfig(), hooks))
    expect(
      await eventually(
        () => get(serve.ports.public, '/healthz/ready'),
        (r) => r.body['status'] === 'ready',
      ),
    ).toMatchObject({ body: { status: 'ready' } })

    // The container health probe asks the internal listener.
    const probe = io({ EXPONETDB_INTERNAL_LISTEN: `127.0.0.1:${worker.ports.internal}` })
    expect(await runCommand(['healthcheck'], probe.io)).toBe(0)
    expect(await serve.stop()).toBe(0)
    expect(await worker.stop()).toBe(0)
  })

  it('gateway without EXPONETDB_GATEWAY_LISTEN: heartbeat and readiness, no agent listener', async () => {
    const config: GatewayConfig = {
      ...common,
      role: 'gateway',
      controlStoreUrl: db.url('exdb_gateway'),
      installationId: db.installationId,
      agentListen: undefined,
    }
    const gateway = await start((hooks) => runGateway(config, hooks))
    expect(gateway.ports.public).toBeUndefined()
    expect(
      await eventually(
        () => get(gateway.ports.internal, '/healthz/ready'),
        (r) => r.status === 200,
      ),
    ).toMatchObject({ status: 200 })
    const detail = await get(gateway.ports.internal, '/healthz/detail')
    expect(JSON.stringify(detail.body)).not.toMatch(/mtls|ca_ready/i)
    await expect(
      fetch('http://127.0.0.1:7443/', { signal: AbortSignal.timeout(500) }),
    ).rejects.toThrow()
    expect(await gateway.stop()).toBe(0)
  })
})

describe('unsafe starts are refused (exit 3), unsafe states are not ready', () => {
  it('refuses another installation, another login and a newer schema', async () => {
    const write = () => undefined
    const other = expectOk(parseId('ins', 'ins_01JB2Z6G8M4Q7R9T1V3W5X7Y9Z'), 'other installation')
    expect(await runServe(serveConfig({ installationId: other }), { write })).toBe(3)
    expect(await runServe(serveConfig({ controlStoreUrl: db.url('exdb_worker') }), { write })).toBe(
      3,
    )
    // A superuser URL is refused even when it points at the right database.
    const superuser = new URL(testSuperuserUrl())
    superuser.pathname = new URL(db.url('exdb_serve')).pathname
    expect(await runServe(serveConfig({ controlStoreUrl: superuser.toString() }), { write })).toBe(
      3,
    )
    expect(
      await runServe(
        serveConfig({
          keyringEnv: { EXPONETDB_KEYRING: '{"format":"exponetdb.keyring/v1","keys":[]}' },
        }),
        { write },
      ),
    ).toBe(3)
    await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query("SET LOCAL session_replication_role = 'replica'")
      await c.query(
        `INSERT INTO control.schema_migrations (migration_id, name, checksum, verify_digest, rollback_digest, bundle_digest, dependencies, apply_duration_ms, engine_version, pg_version_num)
         SELECT '7ZZZZZZZZZZZZZZZZZZZZZZZZZ', 'from-the-future', checksum, verify_digest, rollback_digest, bundle_digest, '{}', 1, '9.9.9', pg_version_num
           FROM control.schema_migrations LIMIT 1`,
      )
      await c.query('COMMIT')
    })
    try {
      expect(await runServe(serveConfig(), { write })).toBe(3)
    } finally {
      await db.asSuperuser(async (c) => {
        await c.query('BEGIN')
        await c.query("SET LOCAL session_replication_role = 'replica'")
        await c.query(
          `DELETE FROM control.schema_migrations WHERE migration_id = '7ZZZZZZZZZZZZZZZZZZZZZZZZZ'`,
        )
        await c.query('COMMIT')
      })
    }
  })

  it('an unmigrated Control Store keeps the process running and not ready', async () => {
    const empty: TestDatabase = await createTestDatabase('exdb_it_server_empty')
    try {
      const serve = await start((hooks) =>
        runServe(serveConfig({ controlStoreUrl: empty.url('exdb_serve') }), hooks),
      )
      const ready = await get(serve.ports.public, '/healthz/ready')
      expect(ready).toMatchObject({ status: 503, body: { status: 'not_ready' } })
      expect(await serve.stop()).toBe(0)
    } finally {
      await empty.drop()
    }
  })
})

describe('checkpoint copies outside the database (audit.md §4.5)', () => {
  it('a rewritten chain stays reported, in the task, the readiness and the command', async () => {
    const other = await migratedTestDatabase('exdb_it_server_copies')
    const directory = join(dir, 'copies')
    try {
      const store = other.store('exdb_worker')
      for (let i = 0; i < 3; i++) {
        await store.transaction('test.audit', (tx) =>
          appendAuditEvent(
            tx,
            {
              action: 'test.recorded',
              phase: 'completed',
              actor: { kind: 'system', identityId: null, label: 'system:worker' },
              reason: 'noted',
            },
            { clock: systemClock },
          ),
        )
      }
      const config: WorkerConfig = {
        ...common,
        role: 'worker',
        controlStoreUrl: other.url('exdb_worker'),
        installationId: other.installationId,
        auditExport: { kind: 'file', directory },
      }
      const env = {
        EXPONETDB_ROLE: 'worker',
        EXPONETDB_CONTROL_STORE_URL: other.url('exdb_worker'),
        EXPONETDB_INSTALLATION_ID: other.installationId,
        EXPONETDB_KEYRING: keyring,
        EXPONETDB_AUDIT_EXPORT_DIR: directory,
        EXPONETDB_LOG_LEVEL: 'warn',
      }
      const checks = async () =>
        Object.fromEntries(
          (
            await store.query(
              'test.checks',
              `SELECT task, last_outcome || ':' || coalesce(last_reason, '') AS result
                 FROM control.maintenance_tasks WHERE task LIKE 'audit.verify%'
                  AND last_finished_at IS NOT NULL AND next_run_at > clock_timestamp()`,
            )
          ).rows.map((r) => [r.text('task'), r.text('result')]),
        )
      /** Makes the named tasks due and waits for their results. */
      const runWith = async (due: string, look: (worker: Running) => Promise<void>) => {
        await other.asSuperuser((c) =>
          c.query(
            'UPDATE control.maintenance_tasks SET next_run_at = clock_timestamp() WHERE task = $1',
            [due],
          ),
        )
        const worker = await start((hooks) => runWorker(config, hooks))
        await eventually(checks, (r) => Object.keys(r).length === 2)
        await look(worker)
        expect(await worker.stop()).toBe(0)
      }
      const unverified = async (worker: Running) => {
        const audit = await eventually(
          async () => {
            const detail = await get(worker.ports.internal, '/healthz/detail')
            const list = detail.body['checks'] as { name: string; status: string }[]
            return list.find((c) => c.name === 'audit_chain')
          },
          (c) => c?.status === 'warn',
        )
        expect(audit).toMatchObject({ reason: 'audit_chain_unverified' })
      }
      const standing = async () =>
        (await standingBreaks(store)).map((b) => `${b.scope}:${b.foundBy}:${b.reason}:${b.seq}`)
      await runWith('none', async () => {
        await eventually(
          () => readdir(join(directory, other.installationId, 'audit-checkpoints')),
          (files) => files.length > 0,
        )
        expect(await checks()).toEqual({
          'audit.verify_full': 'succeeded:',
          'audit.verify_incremental': 'succeeded:',
        })
      })
      const [copyFile] = await readdir(join(directory, other.installationId, 'audit-checkpoints'))
      const exported = Number.parseInt(copyFile ?? '', 10)
      const good = io(env)
      expect(await runCommand(['audit', 'verify-copies'], good.io)).toBe(0)
      expect(JSON.parse(good.out.join(''))).toMatchObject({ ok: true, copies: 1, compared: 1 })

      const rewrite = (from: string, to: string) =>
        other.asSuperuser((c) =>
          c.query(`BEGIN;
            SET LOCAL session_replication_role = 'replica';
            DO $rewrite$
            DECLARE r record; prev text;
            BEGIN
              FOR r IN SELECT * FROM audit.audit_events ORDER BY seq LOOP
                prev := coalesce(prev, r.prev_hash);
                UPDATE audit.audit_events
                   SET prev_hash = prev, event = replace(r.event, '"${from}"', '"${to}"'),
                       hash = audit.ac1(prev, replace(r.event, '"${from}"', '"${to}"'))
                 WHERE seq = r.seq RETURNING hash INTO prev;
                UPDATE audit.audit_chain_checkpoints SET hash = prev WHERE seq = r.seq;
              END LOOP;
            END $rewrite$;
            COMMIT`),
        )
      await rewrite('noted', 'altered')
      const plain = io({
        EXPONETDB_CONTROL_STORE_URL: other.url('exdb_serve'),
        EXPONETDB_LOG_LEVEL: 'warn',
      })
      expect(await runCommand(['audit', 'verify'], plain.io)).toBe(0)
      await runWith('audit.verify_full', async (worker) => {
        expect(await checks()).toMatchObject({ 'audit.verify_full': 'failed:checkpoint_mismatch' })
        expect(worker.logs.join('\n')).toContain('audit.checkpoint_copies_differ')
        await unverified(worker)
      })
      expect(await standing()).toEqual([`copies:full:checkpoint_mismatch:${exported}`])
      // The hourly check that passes, and the new process, hide nothing.
      await runWith('audit.verify_incremental', unverified)
      expect(await standing()).toContain(`copies:full:checkpoint_mismatch:${exported}`)
      const bad = io(env)
      expect(await runCommand(['audit', 'verify-copies'], bad.io)).toBe(1)
      expect(JSON.parse(bad.out.join(''))).toMatchObject({
        ok: false,
        reason: 'checkpoint_mismatch',
        detail: 'hash_differs',
      })

      // Copies that cannot be read are never a passed check.
      await rename(directory, `${directory}-away`)
      await runWith('audit.verify_full', async () => {
        expect(await checks()).toMatchObject({
          'audit.verify_full': 'failed:checkpoint_copies_unreadable',
        })
        // The check that could not finish stands beside the break, not in its place.
        expect(await standing()).toContain(`copies:full:checkpoint_mismatch:${exported}`)
      })
      expect(await runCommand(['audit', 'verify-copies'], io(env).io)).toBe(2)
      const { EXPONETDB_AUDIT_EXPORT_DIR: _d, ...unconfigured } = env
      expect(await runCommand(['audit', 'verify-copies'], io(unconfigured).io)).toBe(2)

      // The copy that shows the break is gone. The one exported in its place was written from the
      // altered log: it matches and proves nothing.
      await rename(`${directory}-away`, directory)
      const folder = join(directory, other.installationId, 'audit-checkpoints')
      await rename(join(folder, copyFile ?? ''), join(dir, 'kept-copy'))
      await other.asSuperuser((c) =>
        c.query(
          "BEGIN; SET LOCAL session_replication_role = 'replica'; DELETE FROM audit.checkpoint_exports; COMMIT",
        ),
      )
      await runWith('audit.verify_full', async (worker) => {
        expect(await checks()).toMatchObject({ 'audit.verify_full': 'succeeded:' })
        await unverified(worker)
        expect(worker.logs.join('\n')).toContain('audit.break_stands')
        const metrics = await (
          await fetch(`http://127.0.0.1:${worker.ports.internal}/metrics`)
        ).text()
        expect(metrics).toMatch(/exdb_audit_chain_verified\{[^}]*scope="full"[^}]*\} 0\n/)
      })
      expect(await standing()).toContain(`copies:full:checkpoint_mismatch:${exported}`)

      // The log and its copy are as they were: the full check settles it, the hourly one does not.
      await rewrite('altered', 'noted')
      await other.asSuperuser((c) =>
        c.query(
          `BEGIN; SET LOCAL session_replication_role = 'replica';
            INSERT INTO audit.checkpoint_exports (checkpoint_seq, sink, location, exported_at)
            VALUES (${exported}, 'file', 'x', clock_timestamp() - interval '1 day')
            ON CONFLICT (checkpoint_seq, sink) DO UPDATE SET exported_at = excluded.exported_at;
            COMMIT`,
        ),
      )
      for (const file of await readdir(folder)) await rm(join(folder, file))
      await rename(join(dir, 'kept-copy'), join(folder, copyFile ?? ''))
      await runWith('audit.verify_incremental', unverified)
      expect(await standing()).toContain(`copies:full:checkpoint_mismatch:${exported}`)
      await runWith('audit.verify_full', async () => {
        expect(await checks()).toMatchObject({ 'audit.verify_full': 'succeeded:' })
        expect(await standing()).toEqual([])
      })

      // Two copies that differ are named each; a gap the operator accepted settles them.
      await store.transaction('test.audit', (tx) =>
        appendAuditEvent(
          tx,
          {
            action: 'test.recorded',
            phase: 'completed',
            actor: { kind: 'system', identityId: null, label: 'system:worker' },
            reason: 'noted',
          },
          { clock: systemClock },
        ),
      )
      const second = (await createCheckpoint(store, 'manual'))?.seq ?? 0
      await runWith('audit.export', async () => {
        await eventually(
          () => readdir(folder),
          (names) => names.length >= 2,
        )
      })
      await rewrite('noted', 'altered')
      await runWith('audit.verify_full', async () => {
        expect(await standing()).toEqual(
          expect.arrayContaining([
            `copies:full:checkpoint_mismatch:${exported}`,
            `copies:full:checkpoint_mismatch:${second}`,
          ]),
        )
      })
      const accepting = await start((hooks) => {
        const auditAcceptedGaps = [{ first: 1, last: second }]
        return runWorker({ ...config, auditAcceptedGaps }, hooks)
      })
      await other.asSuperuser((c) =>
        c.query(
          "UPDATE control.maintenance_tasks SET next_run_at = clock_timestamp() WHERE task = 'audit.verify_full'",
        ),
      )
      await eventually(standing, (r) => r.length === 0)
      expect(await accepting.stop()).toBe(0)
    } finally {
      await other.drop()
    }
  })
})

describe('a break in the audit chain (audit.md §4.5)', () => {
  it('stays when the next check fails to finish or starts behind it, until a full check passes', async () => {
    const other = await migratedTestDatabase('exdb_it_server_break')
    try {
      const store = other.store('exdb_worker')
      const append = () =>
        store.transaction('test.audit', (tx) =>
          appendAuditEvent(
            tx,
            {
              action: 'test.recorded',
              phase: 'completed',
              actor: { kind: 'system', identityId: null, label: 'system:worker' },
              reason: 'noted',
            },
            { clock: systemClock },
          ),
        )
      await append()
      await append()
      const alter = (from: string, to: string) =>
        other.asSuperuser((c) =>
          c.query(`BEGIN;
            SET LOCAL session_replication_role = 'replica';
            UPDATE audit.audit_events SET event = replace(event, '"${from}"', '"${to}"')
             WHERE seq = (SELECT min(seq) FROM audit.audit_events WHERE event LIKE '%"${from}"%');
            COMMIT`),
        )
      const due = (...tasks: string[]) =>
        other.asSuperuser((c) =>
          c.query(
            `UPDATE control.maintenance_tasks SET next_run_at = clock_timestamp()
              WHERE task = ANY ($1::text[])`,
            [tasks],
          ),
        )
      const checks = async () =>
        Object.fromEntries(
          (await taskStates(store))
            .filter((t) => t.task.startsWith('audit.verify') && t.nextRunAt.getTime() > Date.now())
            .map((t) => [t.task, `${t.lastOutcome}:${t.lastReason ?? ''}`]),
        )
      const standing = async () =>
        (await standingBreaks(store)).map((b) => `${b.scope}:${b.foundBy}:${b.reason}`).sort()
      const run = async (look: (worker: Running) => Promise<void>) => {
        const worker = await start((hooks) =>
          runWorker(
            {
              ...common,
              role: 'worker',
              controlStoreUrl: other.url('exdb_worker'),
              installationId: other.installationId,
              auditExport: { kind: 'none' },
            },
            hooks,
          ),
        )
        await look(worker)
        expect(await worker.stop()).toBe(0)
      }
      const audit = async (worker: Running) => {
        const detail = await get(worker.ports.internal, '/healthz/detail')
        const list = detail.body['checks'] as { name: string; status: string }[]
        return list.find((c) => c.name === 'audit_chain')?.status
      }

      await alter('noted', 'changed')
      // The hourly check finds it (no checkpoint yet) and calls the full one.
      await registerTasks(store, ['audit.verify_incremental', 'audit.verify_full'])
      await other.asSuperuser((c) =>
        c.query(
          `UPDATE control.maintenance_tasks SET next_run_at = clock_timestamp() + interval '1 day'
            WHERE task = 'audit.verify_full'`,
        ),
      )
      await run(async () => {
        await eventually(standing, (r) => r.length === 2)
      })
      expect(await standing()).toEqual([
        'chain:full:hash_mismatch',
        'chain:incremental:hash_mismatch',
      ])

      // The next full check cannot read the log and fails to finish.
      await other.asSuperuser((c) =>
        c.query('REVOKE SELECT ON audit.audit_events FROM exdb_worker'),
      )
      await due('audit.verify_full')
      await run(async () => {
        await eventually(checks, (r) => r['audit.verify_full'] === 'failed:task_failed')
      })
      await other.asSuperuser((c) => c.query('GRANT SELECT ON audit.audit_events TO exdb_worker'))
      expect(await standing()).toHaveLength(2)

      // A checkpoint behind the break: the hourly check passes from there. With no failed outcome
      // left, only the break that stands is there to tell.
      await createCheckpoint(store, 'manual')
      await other.asSuperuser((c) =>
        c.query(
          `UPDATE control.maintenance_tasks SET last_outcome = 'succeeded', last_reason = NULL,
                  next_run_at = clock_timestamp() + interval '1 day'
            WHERE task = 'audit.verify_full'`,
        ),
      )
      await due('audit.verify_incremental')
      await run(async (worker) => {
        await eventually(
          checks,
          (r) => r['audit.verify_incremental'] === 'succeeded:' && 'audit.verify_full' in r,
        )
        expect(
          await eventually(
            () => audit(worker),
            (s) => s === 'warn',
          ),
        ).toBe('warn')
      })
      expect(await standing()).toHaveLength(2)

      // Whole again: the full check settles it.
      await alter('changed', 'noted')
      await due('audit.verify_full')
      await run(async (worker) => {
        await eventually(checks, (r) => r['audit.verify_full'] === 'succeeded:')
        expect(await standing()).toEqual([])
        expect(
          await eventually(
            () => audit(worker),
            (s) => s === 'pass',
          ),
        ).toBe('pass')
      })

      // An older checkpoint that is not its event's hash: only the full check reads it.
      await append()
      await createCheckpoint(store, 'manual')
      const checkpoint = (change: string) =>
        other.asSuperuser((c) =>
          c.query(`BEGIN; SET LOCAL session_replication_role = 'replica';
            UPDATE audit.audit_chain_checkpoints SET hash = ${change}
             WHERE seq = (SELECT min(seq) FROM audit.audit_chain_checkpoints); COMMIT`),
        )
      await checkpoint("'sha256:ac1:' || repeat('0', 64)")
      await due('audit.verify_full')
      await run(async () => {
        await eventually(checks, (r) => r['audit.verify_full'] === 'failed:checkpoint_mismatch')
      })
      expect(await standing()).toEqual(['chain:full:checkpoint_mismatch'])
      const verify = io({
        EXPONETDB_CONTROL_STORE_URL: other.url('exdb_serve'),
        EXPONETDB_LOG_LEVEL: 'warn',
      })
      expect(await runCommand(['audit', 'verify'], verify.io)).toBe(1)
      expect(JSON.parse(verify.out.join(''))).toMatchObject({ reason: 'checkpoint_mismatch' })

      // Repaired. The hourly check passes and calls the full one, which has not run since.
      await checkpoint(
        '(SELECT e.hash FROM audit.audit_events e WHERE e.seq = audit_chain_checkpoints.seq)',
      )
      await other.asSuperuser((c) =>
        c.query(
          `UPDATE control.maintenance_tasks SET next_run_at = clock_timestamp() + interval '1 day',
                  last_started_at = last_started_at - interval '1 day'
            WHERE task = 'audit.verify_full'`,
        ),
      )
      await due('audit.verify_incremental')
      await run(async (worker) => {
        await eventually(standing, (r) => r.length === 0)
        await eventually(
          () => audit(worker),
          (s) => s === 'pass',
        )
      })
      expect(await standing()).toEqual([])
    } finally {
      await other.drop()
    }
  })
})

describe('a missing audit partition (VC-042)', () => {
  it('turns the role degraded with the reason, while reads and probes go on', async () => {
    const other = await migratedTestDatabase('exdb_it_server_auditpart')
    try {
      const month = new Date()
      const partition = `audit_events_y${month.getUTCFullYear()}m${String(month.getUTCMonth() + 1).padStart(2, '0')}`
      await other.asSuperuser((c) =>
        c.query(`ALTER TABLE audit.audit_events DETACH PARTITION audit.${partition}`),
      )
      const serve = await start((hooks) =>
        runServe(
          serveConfig({
            controlStoreUrl: other.url('exdb_serve'),
            installationId: other.installationId,
          }),
          hooks,
        ),
      )
      const detail = await eventually(
        () => get(serve.ports.internal, '/healthz/detail'),
        (r) =>
          (r.body['checks'] as { name: string; status: string }[] | undefined)?.some(
            (c) => c.name === 'audit_partitions' && c.status !== 'pass',
          ) ?? false,
      )
      expect(detail.body['checks']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'audit_partitions',
            status: 'fail',
            reason: 'audit_partition_missing',
          }),
        ]),
      )
      expect((await get(serve.ports.public, '/healthz/live')).status).toBe(200)
      expect(await serve.stop()).toBe(0)
    } finally {
      await other.drop()
    }
  })
})

describe('operator commands', () => {
  it('migrate from empty, then a second run is a no-op', async () => {
    const empty = await createTestDatabase('exdb_it_server_migrate')
    try {
      const first = io({
        EXPONETDB_CONTROL_STORE_URL: empty.url('exdb_migrate'),
        EXPONETDB_LOG_LEVEL: 'warn',
      })
      expect(await runCommand(['control-store', 'migrate'], first.io)).toBe(0)
      const report = JSON.parse(first.out.join(''))
      expect(report.applied.length).toBeGreaterThanOrEqual(6)
      expect(report.state.status).toBe('current')
      const second = io({
        EXPONETDB_CONTROL_STORE_URL: empty.url('exdb_migrate'),
        EXPONETDB_LOG_LEVEL: 'warn',
      })
      expect(await runCommand(['control-store', 'migrate'], second.io)).toBe(0)
      expect(JSON.parse(second.out.join(''))).toMatchObject({
        applied: [],
        verifications: [],
        installationId: report.installationId,
      })
      // VC-065: the migration is audited, naming what it applied; a run that applies nothing
      // writes no event (the chain is permanent).
      const audited = await empty.asSuperuser((c) =>
        c.query(
          `SELECT event::jsonb AS e FROM audit.audit_events WHERE action = 'control_store.migrated' ORDER BY seq`,
        ),
      )
      expect(audited.rows).toHaveLength(1)
      expect(audited.rows[0]?.e).toMatchObject({
        actor: { kind: 'system' },
        changes: { applied: report.applied.length, engineVersion: expect.any(String) },
      })
      // The preflight of an upgrade (control-store status of the new build): nothing pending here.
      const preflight = io({ EXPONETDB_CONTROL_STORE_URL: empty.url('exdb_gateway') })
      expect(await runCommand(['control-store', 'status'], preflight.io)).toBe(0)
      expect(JSON.parse(preflight.out.join(''))).toMatchObject({ status: 'current', pending: [] })
      // A store a newer build migrated: the status names the unknown bundles and the remedy.
      await empty.asSuperuser((c) =>
        c.query(
          `INSERT INTO control.schema_migrations (migration_id, name, checksum, verify_digest, rollback_digest,
             bundle_digest, dependencies, apply_duration_ms, engine_version, pg_version_num)
           VALUES ('7ZZZZZZZZZZZZZZZZZZZZZZZZZ', 'from-a-newer-build', $1, $1, $1, $1, '{}', 1, 'newer', 170000)`,
          [`sha256:c1:${'0'.repeat(64)}`],
        ),
      )
      const newer = io({ EXPONETDB_CONTROL_STORE_URL: empty.url('exdb_gateway') })
      expect(await runCommand(['control-store', 'status'], newer.io)).toBe(1)
      expect(JSON.parse(newer.out.join(''))).toMatchObject({
        status: 'newer',
        unknown: ['7ZZZZZZZZZZZZZZZZZZZZZZZZZ'],
        remedy: 'deploy_the_newer_image_or_restore_the_pre_upgrade_dump',
      })
      const wrong = io({ EXPONETDB_CONTROL_STORE_URL: empty.url('exdb_serve') })
      expect(await runCommand(['control-store', 'migrate'], wrong.io)).toBe(1)
      expect(wrong.err.join('')).toContain('migrate_wrong_role')
      expect(wrong.err.join('')).not.toContain(new URL(empty.url('exdb_serve')).password)
      const superuser = new URL(testSuperuserUrl())
      superuser.pathname = new URL(empty.url('exdb_migrate')).pathname
      const privileged = io({ EXPONETDB_CONTROL_STORE_URL: superuser.toString() })
      expect(await runCommand(['control-store', 'migrate'], privileged.io)).toBe(1)
      expect(privileged.err.join('')).toContain('migrate_wrong_role')
      expect(privileged.err.join('')).not.toContain(superuser.password)
    } finally {
      await empty.drop()
    }
  })

  it('audit verify is read-only and passes; prune needs the maintenance login and keeps everything by default', async () => {
    const verify = io({
      EXPONETDB_CONTROL_STORE_URL: db.url('exdb_serve'),
      EXPONETDB_LOG_LEVEL: 'warn',
    })
    expect(await runCommand(['audit', 'verify'], verify.io)).toBe(0)
    expect(JSON.parse(verify.out.join(''))).toMatchObject({ ok: true })
    const prune = io({
      EXPONETDB_CONTROL_STORE_URL: db.url('exdb_audit_maint'),
      EXPONETDB_LOG_LEVEL: 'warn',
    })
    expect(await runCommand(['audit', 'prune'], prune.io)).toBe(0)
    expect(JSON.parse(prune.out.join(''))).toEqual({
      retention: { kind: 'permanent' },
      pruned: [],
      remaining: 0,
    })
    const wrong = io({ EXPONETDB_CONTROL_STORE_URL: db.url('exdb_worker') })
    expect(await runCommand(['audit', 'prune'], wrong.io)).toBe(2)
    expect(await runCommand(['audit', 'verify', '--fix'], verify.io)).toBe(2)
  })

  it('status, keyring status and version', async () => {
    const status = io({ EXPONETDB_CONTROL_STORE_URL: db.url('exdb_gateway') })
    expect(await runCommand(['control-store', 'status'], status.io)).toBe(0)
    expect(JSON.parse(status.out.join(''))).toMatchObject({
      status: 'current',
      installationId: db.installationId,
    })
    const keys = io({
      EXPONETDB_CONTROL_STORE_URL: db.url('exdb_worker'),
      EXPONETDB_KEYRING: keyring,
    })
    expect(await runCommand(['keyring', 'status'], keys.io)).toBe(0)
    const report = JSON.parse(keys.out.join(''))
    expect(report).toMatchObject({ activeKeyId: 'k2026a', missing: [], mismatched: [] })
    expect(keys.out.join('')).not.toContain(JSON.parse(keyring).keys[0].key)
    const version = io({})
    expect(await runCommand(['version'], version.io)).toBe(0)
    expect(JSON.parse(version.out.join(''))).toMatchObject({
      version: expect.any(String),
      commit: expect.any(String),
    })
  })

  it('keyring rotate-mcp-key: the serve login only, prints the purpose and version, never a key', async () => {
    const rotate = (login: Parameters<typeof db.url>[0], purpose: string) => {
      const r = io({ EXPONETDB_CONTROL_STORE_URL: db.url(login), EXPONETDB_KEYRING: keyring })
      return { r, run: () => runCommand(['keyring', 'rotate-mcp-key', '--purpose', purpose], r.io) }
    }
    const worker = rotate('exdb_worker', 'mcp.request_state_key')
    expect(await worker.run()).toBe(2)
    expect(worker.r.err.join('')).toContain('serve_login_required')
    const wrong = rotate('exdb_serve', 'audit.pseudonym_key')
    expect(await wrong.run()).toBe(2)
    for (const expected of [1, 2]) {
      // The first call creates the key (version 1), the second rotates it.
      const serve = rotate('exdb_serve', 'mcp.request_state_key')
      expect(await serve.run()).toBe(0)
      expect(JSON.parse(serve.r.out.join(''))).toEqual({
        purpose: 'mcp.request_state_key',
        version: expected,
      })
    }
    const versions = await db.asSuperuser((c) =>
      c.query(
        `SELECT max(version)::int AS v FROM secrets.secret_versions WHERE purpose = 'mcp.request_state_key'`,
      ),
    )
    expect(versions.rows[0]?.v).toBe(2)
  })

  it('bootstrap-sql and keyring generate write secrets only to new 0600 files', async () => {
    const credentials = join(dir, 'credentials.env')
    const script = join(dir, 'bootstrap.sql')
    const run = io({})
    expect(
      await runCommand(
        ['control-store', 'bootstrap-sql', '--credentials-file', credentials, '--output', script],
        run.io,
      ),
    ).toBe(0)
    expect(run.out.join('')).toBe('')
    expect((await stat(credentials)).mode & 0o777).toBe(0o600)
    const sql = await readFile(script, 'utf8')
    const passwords = (await readFile(credentials, 'utf8'))
      .split('\n')
      .filter((l) => l.startsWith('exdb_'))
      .map((l) => l.split('=')[1] ?? '')
    expect(passwords).toHaveLength(5)
    for (const p of passwords) {
      expect(p.length).toBeGreaterThan(20)
      expect(sql).not.toContain(p)
    }
    expect(sql).toContain('SCRAM-SHA-256$4096:')
    expect(
      await runCommand(
        ['control-store', 'bootstrap-sql', '--credentials-file', credentials],
        io({}).io,
      ),
    ).toBe(1)
    const keyFile = join(dir, 'keyring.json')
    expect(
      await runCommand(
        ['keyring', 'generate', '--key-id', 'k2026b', '--output', keyFile],
        io({}).io,
      ),
    ).toBe(0)
    expect((await stat(keyFile)).mode & 0o777).toBe(0o600)
    expect(
      await runCommand(
        ['keyring', 'generate', '--key-id', 'k2026b', '--output', keyFile],
        io({}).io,
      ),
    ).toBe(1)
  })

  it('bootstrap owner and auth recover-owner: links on standard output only, refusals exit 2', async () => {
    const env = {
      EXPONETDB_CONTROL_STORE_URL: db.url('exdb_serve'),
      EXPONETDB_PUBLIC_URL: 'https://db.example.test',
    }
    const first = io(env)
    expect(
      await runCommand(['bootstrap', 'owner', '--email', 'first@example.test'], first.io),
    ).toBe(0)
    const issued: { identityId: string; setupLink: string; reissued: boolean } = JSON.parse(
      first.out.join(''),
    )
    expect(issued.setupLink).toMatch(
      /^https:\/\/db\.example\.test\/setup#token=exsu_[A-Za-z0-9_-]{43}$/,
    )
    expect(issued.reissued).toBe(false)
    const token = issued.setupLink.split('#token=')[1] ?? ''
    expect(first.err.join('')).not.toContain(token)

    const again = io(env)
    expect(
      await runCommand(['bootstrap', 'owner', '--email', 'first@example.test'], again.io),
    ).toBe(2)
    expect(again.err.join('')).toContain('refused (bootstrap_pending)')

    const reissue = io(env)
    expect(
      await runCommand(
        ['bootstrap', 'owner', '--email', 'corrected@example.test', '--reissue'],
        reissue.io,
      ),
    ).toBe(0)
    const second: { identityId: string; setupLink: string; reissued: boolean } = JSON.parse(
      reissue.out.join(''),
    )
    expect(second).toMatchObject({ identityId: issued.identityId, reissued: true })
    expect(second.setupLink).not.toBe(issued.setupLink)

    const short = join(dir, 'short-reason.txt')
    await writeFile(short, 'too short')
    const tooShort = io(env)
    expect(
      await runCommand(
        ['auth', 'recover-owner', '--email', 'corrected@example.test', '--reason-file', short],
        tooShort.io,
      ),
    ).toBe(2)
    expect(tooShort.err.join('')).toContain('refused (recovery_reason_invalid)')
    // A pending first owner is not an active owner: nothing to recover.
    const reason = join(dir, 'reason.txt')
    await writeFile(reason, 'Lost every passkey and the authenticator app while travelling.')
    const pending = io(env)
    expect(
      await runCommand(
        ['auth', 'recover-owner', '--email', 'corrected@example.test', '--reason-file', reason],
        pending.io,
      ),
    ).toBe(2)
    expect(pending.err.join('')).toContain('refused (recovery_no_owner)')

    // Only the serve login may run them.
    const worker = io({ ...env, EXPONETDB_CONTROL_STORE_URL: db.url('exdb_worker') })
    expect(
      await runCommand(
        ['bootstrap', 'owner', '--email', 'corrected@example.test', '--reissue'],
        worker.io,
      ),
    ).not.toBe(0)
    expect(worker.out.join('')).toBe('')
  })

  it('unknown commands and flags are usage errors', async () => {
    for (const argv of [
      ['nonsense'],
      ['serve', 'extra'],
      ['keyring', 'generate', '--force', 'x'],
      ['control-store', 'migrate', '--rewrite', 'x'],
    ]) {
      const r = io({})
      expect(await runCommand(argv, r.io), argv.join(' ')).toBe(2)
    }
  })
})
