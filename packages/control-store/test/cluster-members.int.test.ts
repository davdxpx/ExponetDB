import { newId } from '@exponetdb/kernel'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type MigratedTestDatabase, migratedTestDatabase } from '../src/testing/index.ts'

/**
 * The members of a cluster (ADR-0043 §1) against PostgreSQL 17: what the
 * database refuses whatever a process sends, also when two transactions meet.
 */
let db: MigratedTestDatabase

beforeAll(async () => {
  db = await migratedTestDatabase('exdb_it_members')
})

afterAll(async () => {
  await db?.drop()
})

const CA = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n'
let made = 0

/** Writes past the guards: the registry's own rules are proven elsewhere. */
async function seed(sql: string, params: unknown[]) {
  await db.asSuperuser(async (c) => {
    await c.query('BEGIN')
    await c.query("SET LOCAL session_replication_role = 'replica'")
    await c.query(sql, params)
    await c.query('COMMIT')
  })
}

async function op(kind: string): Promise<string> {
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

const add = () => op('registry.cluster.member.add')
const remove = () => op('registry.cluster.member.remove')

async function server(): Promise<string> {
  const id = newId('srv', Date.now())
  await seed(
    `INSERT INTO registry.servers (server_id, display_name, provider, state, created_at, created_by_operation_id)
     VALUES ($1, 'host', 'other', 'active', now(), $2)`,
    [id, await op('registry.test')],
  )
  return id
}

async function node(serverId: string, identifiers: readonly string[], state = 'active') {
  const id = newId('nod', Date.now())
  const key = (salt: string) => Buffer.from(`${salt}${id}`.padEnd(40, '0').slice(-32))
  await seed(
    `INSERT INTO nodes.nodes (node_id, server_id, token_id, state, tls_key, node_signing_key, node_encryption_key,
       bound_at, certificate, certificate_expires_at, host, agent_version, protocol_major, capabilities, clusters,
       in_flight, last_hello_at, last_heartbeat_at, enrolled_at, state_changed_at, trusted_job_keys)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now(), decode(repeat('ab', 100), 'hex'), now() + interval '30 days', '{}',
       '1.0.0', 1, '[]', $8::jsonb, '[]', now(), now(), now(), now(), '["k1"]')`,
    [
      id,
      serverId,
      newId('ent', Date.now()),
      state,
      key('t'),
      key('s'),
      key('e'),
      JSON.stringify(
        identifiers.map((systemIdentifier, i) => ({ localName: `17/c${i}`, systemIdentifier })),
      ),
    ],
  )
  return id
}

interface World {
  readonly cluster: string
  readonly primary: string
  readonly standby: string
  readonly standbyNode: string
  readonly identifier: string
}

async function world(options: { mode?: string } = {}): Promise<World> {
  const identifier = String(7_500_000_000_000_000_000n + BigInt(++made))
  const cluster = newId('cls', Date.now())
  const [primary, standby] = [await server(), await server()]
  const o = await op('registry.test')
  await seed(
    `INSERT INTO registry.clusters (cluster_id, server_id, management_mode, display_name, state, system_identifier,
       server_version_num, ca_bundle, created_at, created_by_operation_id, confirmed_at, confirmed_by_operation_id)
     VALUES ($1, $2, $3, 'main', 'active', $4, 170011, $5, now(), $6, now(), $6)`,
    [cluster, primary, options.mode ?? 'agent', identifier, CA, o],
  )
  return {
    cluster,
    primary,
    standby,
    standbyNode: await node(standby, [identifier]),
    identifier,
  }
}

const INSERT = `INSERT INTO registry.cluster_members (added_by_operation_id, cluster_id, server_id, added_at)
                VALUES ($1, $2, $3, '2000-01-01')`
const REMOVE = `UPDATE registry.cluster_members SET removed_at = '2000-01-01', removed_by_operation_id = $2
                 WHERE added_by_operation_id = $1`

/** The SQLSTATE and message of a refusal, or null. */
async function attempt(c: pg.Client, sql: string, params: unknown[] = []) {
  try {
    await c.query(sql, params)
    return null
  } catch (error) {
    const e = error as { code?: string; message: string }
    return `${e.code} ${e.message}`
  }
}

const asWorker = (sql: string, params: unknown[] = []) =>
  db.asRole('exdb_worker', (c) => attempt(c, sql, params))

async function member(w: World): Promise<string> {
  const id = await add()
  expect(await asWorker(INSERT, [id, w.cluster, w.standby])).toBeNull()
  return id
}

const live = (w: World) =>
  db.asSuperuser(async (c) =>
    (
      await c.query(
        'SELECT server_id FROM registry.cluster_members WHERE cluster_id = $1 AND removed_at IS NULL',
        [w.cluster],
      )
    ).rows.map((r) => r.server_id as string),
  )

/** Moves a cluster to another server as a switchover will: only this bundle's guard is asked. */
async function moveServer(c: pg.Client, w: World, to: string) {
  return attempt(c, 'UPDATE registry.clusters SET server_id = $2 WHERE cluster_id = $1', [
    w.cluster,
    to,
  ])
}

/** A session that waits for a lock, seen from outside. */
async function waits(pid: number) {
  await db.asSuperuser(async (c) => {
    for (let i = 0; i < 200; i++) {
      const { rows } = await c.query('SELECT cardinality(pg_blocking_pids($1)) > 0 AS waiting', [
        pid,
      ])
      if (rows[0]?.waiting === true) return
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('the session does not wait')
  })
}

const pidOf = async (c: pg.Client) =>
  (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number

describe('adding a member', () => {
  it('takes one live member per cluster for now, with the time of the database', async () => {
    const w = await world()
    const first = await member(w)
    const other = await server()
    await node(other, [w.identifier])
    for (const s of [w.standby, other]) {
      expect(await asWorker(INSERT, [await add(), w.cluster, s])).toMatch(
        /^EXG07 .*one member for now/,
      )
    }
    const { rows } = await db.asSuperuser((c) =>
      c.query(
        'SELECT added_at > now() - interval $$1 hour$$ AS ok FROM registry.cluster_members WHERE added_by_operation_id = $1',
        [first],
      ),
    )
    expect(rows[0].ok).toBe(true)
  })

  it('refuses the primary, a cluster without an agent, a retired server and a node that does not report it once', async () => {
    const w = await world()
    await node(w.primary, [w.identifier])
    expect(await asWorker(INSERT, [await add(), w.cluster, w.primary])).toMatch(
      /^EXG07 .*its primary/,
    )
    const external = await world({ mode: 'external' })
    expect(await asWorker(INSERT, [await add(), external.cluster, external.standby])).toMatch(
      /^EXG07 only an active cluster/,
    )
    const [none, twice, gone, silent, retired] = [
      await server(),
      await server(),
      await server(),
      await server(),
      await server(),
    ]
    await node(none, ['1'])
    await node(twice, [w.identifier, w.identifier])
    await node(gone, [w.identifier], 'revoked')
    for (const s of [none, twice, gone, silent]) {
      expect(await asWorker(INSERT, [await add(), w.cluster, s])).toMatch(/exactly once$/)
    }
    await node(retired, [w.identifier])
    await seed(
      `UPDATE registry.servers SET state = 'retired', retired_at = now(), retired_by_operation_id = created_by_operation_id
        WHERE server_id = $1`,
      [retired],
    )
    expect(await asWorker(INSERT, [await add(), w.cluster, retired])).toMatch(/^EXG06 /)
    expect(await live(w)).toEqual([])
  })

  it('takes only an operation of its own kind, once, and only from the worker', async () => {
    const w = await world()
    expect(await asWorker(INSERT, [await op('registry.test'), w.cluster, w.standby])).toMatch(
      /^EXG07 .*member.add/,
    )
    expect(
      await db.asRole('exdb_serve', async (c) =>
        attempt(c, INSERT, [await add(), w.cluster, w.standby]),
      ),
    ).toMatch(/^42501 /)
  })
})

describe('the history', () => {
  it('ends a membership once and changes nothing else, and the server can come back', async () => {
    const w = await world()
    const first = await member(w)
    expect(await asWorker(REMOVE, [first, await op('registry.test')])).toMatch(
      /^EXG07 .*member.remove/,
    )
    const removal = await remove()
    expect(await asWorker(REMOVE, [first, removal])).toBeNull()
    expect(await asWorker(REMOVE, [first, await remove()])).toMatch(/^EXG07 .*once$/)
    const second = await member(w)
    expect(second).not.toBe(first)
    // One removal ends one membership.
    expect(await asWorker(REMOVE, [second, removal])).toMatch(/^23505 /)
    await db.asSuperuser(async (c) => {
      for (const sql of [
        `UPDATE registry.cluster_members SET server_id = '${w.primary}'`,
        `UPDATE registry.cluster_members SET added_at = now()`,
        `UPDATE registry.cluster_members SET removed_at = NULL, removed_by_operation_id = NULL`,
        'DELETE FROM registry.cluster_members',
        'TRUNCATE registry.cluster_members',
      ]) {
        expect(await attempt(c, sql), sql).not.toBeNull()
      }
      const { rows } = await c.query(
        'SELECT removed_by_operation_id AS by FROM registry.cluster_members WHERE cluster_id = $1 ORDER BY added_at',
        [w.cluster],
      )
      expect(rows).toEqual([{ by: removal }, { by: null }])
    })
  })

  it('keeps a server and a cluster from being retired while it lasts', async () => {
    const w = await world()
    const id = await member(w)
    const retire = async (table: 'servers' | 'clusters', key: string, value: string) =>
      db.asSuperuser(async (c) =>
        attempt(
          c,
          `UPDATE registry.${table} SET state = 'retired', retired_by_operation_id = $2 WHERE ${key} = $1`,
          [value, await op('registry.test')],
        ),
      )
    await seed(`UPDATE nodes.nodes SET state = 'decommissioned' WHERE server_id = $1`, [w.standby])
    expect(await retire('servers', 'server_id', w.standby)).toMatch(/^EXG06 .*member of a cluster/)
    expect(await retire('clusters', 'cluster_id', w.cluster)).toMatch(/^EXG07 .*with a member/)
    expect(await asWorker(REMOVE, [id, await remove()])).toBeNull()
    expect(await retire('servers', 'server_id', w.standby)).toBeNull()
    expect(await retire('clusters', 'cluster_id', w.cluster)).toBeNull()
  })
})

describe('the primary is never a member', () => {
  // The registry's guard moves a cluster's server only by an adoption so far: it is switched
  // off here to ask this bundle's guard alone, as a switchover will meet it.
  beforeAll(() =>
    db.asSuperuser((c) => c.query('ALTER TABLE registry.clusters DISABLE TRIGGER clusters_guard')),
  )
  afterAll(() =>
    db.asSuperuser((c) => c.query('ALTER TABLE registry.clusters ENABLE TRIGGER clusters_guard')),
  )

  it('refuses to make a member the server of its cluster', async () => {
    const w = await world()
    await member(w)
    expect(await db.asSuperuser((c) => moveServer(c, w, w.standby))).toMatch(
      /^EXG07 .*while it is a member/,
    )
  })

  it('exchanges the two in one transaction: out, over, in', async () => {
    const w = await world()
    const id = await member(w)
    await node(w.primary, [w.identifier])
    const [out, back] = [await remove(), await add()]
    await db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      expect(await attempt(c, REMOVE, [id, out])).toBeNull()
      expect(await moveServer(c, w, w.standby)).toBeNull()
      expect(await attempt(c, INSERT, [back, w.cluster, w.primary])).toBeNull()
      await c.query('COMMIT')
    })
    expect(await live(w)).toEqual([w.primary])
  })

  it('makes the move wait for a member that is being added, and refuses it', async () => {
    const w = await world()
    const id = await add()
    await db.asSuperuser((adder) =>
      db.asSuperuser(async (mover) => {
        await adder.query('BEGIN')
        expect(await attempt(adder, INSERT, [id, w.cluster, w.standby])).toBeNull()
        const pid = await pidOf(mover)
        const moved = moveServer(mover, w, w.standby)
        await waits(pid)
        await adder.query('COMMIT')
        expect(await moved).toMatch(/^EXG07 .*while it is a member/)
      }),
    )
    expect(await live(w)).toEqual([w.standby])
  })

  it('makes the member wait for a move, and refuses it', async () => {
    const w = await world()
    const id = await add()
    await db.asSuperuser((mover) =>
      db.asSuperuser(async (adder) => {
        await mover.query('BEGIN')
        expect(await moveServer(mover, w, w.standby)).toBeNull()
        const pid = await pidOf(adder)
        const added = attempt(adder, INSERT, [id, w.cluster, w.standby])
        await waits(pid)
        await mover.query('COMMIT')
        expect(await added).toMatch(/^EXG07 .*its primary/)
      }),
    )
    expect(await live(w)).toEqual([])
  })

  it('refuses a move under an older snapshot, which could not see a new member', async () => {
    const w = await world()
    await db.asSuperuser(async (mover) => {
      await mover.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      await mover.query('SELECT 1 FROM registry.clusters')
      await member(w)
      expect(await moveServer(mover, w, w.standby)).toMatch(/^EXG07 .*READ COMMITTED/)
      await mover.query('ROLLBACK')
    })
  })

  it('lets only one of two members on two servers in that meet', async () => {
    const w = await world()
    const other = await server()
    await node(other, [w.identifier])
    const [a, b] = [await add(), await add()]
    const both = await Promise.all([
      asWorker(INSERT, [a, w.cluster, w.standby]),
      asWorker(INSERT, [b, w.cluster, other]),
    ])
    expect(both.filter((r) => r === null)).toHaveLength(1)
    expect(both.find((r) => r !== null)).toMatch(/^EXG07 .*one member for now/)
  })
})

describe('a membership that meets the end of what it needs', () => {
  const ended = async (c: pg.Client, w: World, what: 'server' | 'cluster' | 'node') => {
    const by = await op('registry.test')
    return what === 'server'
      ? attempt(
          c,
          `UPDATE registry.servers SET state = 'retired', retired_at = now(), retired_by_operation_id = $2 WHERE server_id = $1`,
          [w.standby, by],
        )
      : what === 'cluster'
        ? attempt(
            c,
            `UPDATE registry.clusters SET state = 'retired', retired_at = now(), retired_by_operation_id = $2 WHERE cluster_id = $1`,
            [w.cluster, by],
          )
        : attempt(c, `UPDATE nodes.nodes SET state = 'revoked' WHERE node_id = $1`, [w.standbyNode])
  }

  it.each(['server', 'cluster', 'node'] as const)(
    'waits for the end of the %s, and is then refused',
    async (what) => {
      const w = await world()
      const id = await add()
      await db.asSuperuser((ender) =>
        db.asSuperuser(async (adder) => {
          await ender.query('BEGIN')
          // Past the ender's own guards: they are proven elsewhere, only the member's side is asked.
          await ender.query("SET LOCAL session_replication_role = 'replica'")
          expect(await ended(ender, w, what)).toBeNull()
          const pid = await pidOf(adder)
          const added = attempt(adder, INSERT, [id, w.cluster, w.standby])
          await waits(pid)
          await ender.query('COMMIT')
          expect(await added).toMatch(/^EXG0[67] /)
        }),
      )
      expect(await live(w)).toEqual([])
    },
  )

  it('makes the retirement of the cluster wait for a member, and refuses it', async () => {
    const w = await world()
    const id = await add()
    await db.asSuperuser((adder) =>
      db.asSuperuser(async (ender) => {
        await adder.query('BEGIN')
        expect(await attempt(adder, INSERT, [id, w.cluster, w.standby])).toBeNull()
        const pid = await pidOf(ender)
        const gone = ended(ender, w, 'cluster')
        await waits(pid)
        await adder.query('COMMIT')
        expect(await gone).toMatch(/^EXG07 .*with a member/)
      }),
    )
  })
})

describe('the tier of a server with a copy', () => {
  it('is that of the cluster from the moment of the membership, and ends with it', async () => {
    const w = await world()
    const held = () =>
      db.asRole('exdb_serve', async (c) => ({
        tier: (
          await c.query('SELECT derived_tier FROM registry.server_tiers WHERE server_id = $1', [
            w.standby,
          ])
        ).rows[0].derived_tier as string | null,
        clusters: (
          await c.query(
            'SELECT cluster_id, held_as FROM registry.server_clusters WHERE server_id = $1',
            [w.standby],
          )
        ).rows,
      }))
    await seed(
      `WITH o AS (SELECT created_by_operation_id AS id FROM registry.clusters WHERE cluster_id = $1),
            d AS (INSERT INTO registry.databases (database_id, cluster_id, name, state, created_at, created_by_operation_id)
                  SELECT $2, $1, 'app', 'registered', now(), id FROM o),
            t AS (INSERT INTO registry.targets (target_id, project_id, environment_id, path, tier, generation, state,
                    created_at, created_by_operation_id, state_changed_at, state_changed_by_operation_id)
                  SELECT $3, $4, $5, $6, 'prod', 1, 'active', now(), id, now(), id FROM o)
       INSERT INTO registry.placements (placement_id, target_id, database_id, generation, reason, valid_from, operation_id)
       SELECT $7, $3, $2, 1, 'initial', now(), id FROM o`,
      [
        w.cluster,
        newId('dbs', Date.now()),
        newId('tgt', Date.now()),
        newId('prj', Date.now()),
        newId('env', Date.now()),
        `p${made}/platform/production`,
        newId('plc', Date.now()),
      ],
    )
    expect(await held()).toEqual({ tier: null, clusters: [] })
    const id = await member(w)
    expect(await held()).toEqual({
      tier: 'prod',
      clusters: [{ cluster_id: w.cluster, held_as: 'member' }],
    })
    expect(await asWorker(REMOVE, [id, await remove()])).toBeNull()
    expect(await held()).toEqual({ tier: null, clusters: [] })
  })
})
