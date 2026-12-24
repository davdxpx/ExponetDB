import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeApi, ok, ulid } from './fake-api.ts'

/**
 * TC-052: a project is named by its path wherever a target, a migration or a health read accept
 * one. `project execution-roles reosa/platform` answered `VALIDATION_FAILED /projectId: Expected
 * the prefix prj_`; the CLI resolves the path with one read of the product's projects.
 */
let api: FakeApi
const PRJ = ulid('prj', 1)

beforeEach(async () => {
  api = new FakeApi()
  await api.open()
  api.on('GET', '/projects', () =>
    ok('listProjects', {
      items: [
        {
          id: PRJ,
          productId: ulid('prd', 2),
          slug: 'platform',
          path: 'reosa/platform',
          displayName: 'Platform',
          evidenceOverride: {},
          managedScope: { includeSchemas: null, excludeSchemas: [] },
          revision: 1,
        },
      ],
      nextCursor: null,
    }),
  )
  api.on(
    'GET',
    `/projects/${PRJ}/execution-roles`,
    ok('getProjectExecutionRoles', {
      projectId: PRJ,
      defaults: { app: 'app_rw' },
      environments: [],
      exceptions: [],
    }),
  )
})

afterEach(() => api.close())

describe('a project path (TC-052)', () => {
  it('resolves product/project to the id with one read of the product’s projects', async () => {
    const r = await api.cli(['project', 'execution-roles', 'reosa/platform', '--output', 'json'])
    expect(r.code, r.stderr).toBe(0)
    expect(JSON.parse(r.stdout).data.projectId).toBe(PRJ)
    const listing = api.requests.find((q) => q.path === '/projects')
    expect(listing?.query.get('product')).toBe('reosa')
  })

  it('still takes the id without any lookup', async () => {
    const r = await api.cli(['project', 'execution-roles', PRJ, '--output', 'json'])
    expect(r.code, r.stderr).toBe(0)
    expect(api.requests.some((q) => q.path === '/projects')).toBe(false)
  })

  it('says which project it did not find', async () => {
    const r = await api.cli(['project', 'execution-roles', 'reosa/nothing'])
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('reosa/nothing')
  })
})

/**
 * TC-065: `migration import scratch-reset-sql --scratch reosa/platform/staging` printed a full in-place
 * reset script for the staging target: it checked only that the tier was nonprod. A script that
 * resets a database is offered for a scratch environment only.
 */
describe('scratch-reset-sql (TC-065)', () => {
  const target = (slug: string) => {
    const n = slug === 'scratch' ? 3 : 4
    return ok('getTarget', {
      id: ulid('tgt', n),
      path: `reosa/platform/${slug}`,
      productId: ulid('prd', 2),
      projectId: PRJ,
      environmentId: ulid('env', n),
      tier: 'nonprod',
      state: 'active',
      generation: 1,
      health: null,
      environment: { slug, tier: 'nonprod' },
      placement: null,
      ledger: null,
      openFindingCount: 0,
      mode: 'managed',
    })
  }

  beforeEach(() => {
    api.on(
      'GET',
      `/projects/${PRJ}`,
      ok('getProject', {
        id: PRJ,
        productId: ulid('prd', 2),
        slug: 'platform',
        path: 'reosa/platform',
        displayName: 'Platform',
        evidenceOverride: {},
        managedScope: { includeSchemas: null, excludeSchemas: [] },
        revision: 1,
      }),
    )
  })

  it('refuses a target whose environment is not a scratch environment, and prints no script', async () => {
    api.on('GET', `/targets/${encodeURIComponent('reosa/platform/staging')}`, target('staging'))
    const r = await api.cli([
      'migration',
      'import',
      'scratch-reset-sql',
      '--scratch',
      'reosa/platform/staging',
    ])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('staging')
    expect(r.stdout).not.toMatch(/DROP|TRUNCATE|CREATE SCHEMA/i)
  })

  it('still offers the script for a scratch environment', async () => {
    api.on('GET', `/targets/${encodeURIComponent('reosa/platform/scratch')}`, target('scratch'))
    const r = await api.cli([
      'migration',
      'import',
      'scratch-reset-sql',
      '--scratch',
      'reosa/platform/scratch',
    ])
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toContain('CREATE SCHEMA')
  })
})

/**
 * The first-database guide (getting-started.md): a target is registered with the names a person
 * knows. The ids are read first, and nothing is planned when a name does not resolve.
 */
describe('target register by names', () => {
  const CLS = ulid('cls', 5)
  const DBS = ulid('dbs', 6)
  const ENV = ulid('env', 7)

  beforeEach(() => {
    api.on(
      'GET',
      `/projects/${PRJ}`,
      ok('getProject', {
        id: PRJ,
        productId: ulid('prd', 2),
        slug: 'platform',
        path: 'reosa/platform',
        displayName: 'Platform',
        evidenceOverride: {},
        managedScope: { includeSchemas: null, excludeSchemas: [] },
        revision: 1,
      }),
    )
    api.on(
      'GET',
      `/products/${ulid('prd', 2)}/environments`,
      ok('listProductEnvironments', {
        items: [
          {
            id: ENV,
            productId: ulid('prd', 2),
            slug: 'staging',
            displayName: 'Staging',
            tier: 'nonprod',
            rank: 0,
            evidenceFrom: null,
            revision: 1,
          },
        ],
        nextCursor: null,
      }),
    )
    api.on(
      'GET',
      `/clusters/${CLS}/databases`,
      ok('listClusterDatabases', {
        items: [
          {
            id: DBS,
            clusterId: CLS,
            name: 'app',
            state: 'registered',
            observed: null,
            placement: null,
            createdAt: '2026-10-26T11:00:00.000Z',
          },
        ],
        truncated: false,
      }),
    )
  })

  const register = (...more: string[]) =>
    api.cli([
      'target',
      'register',
      '--project',
      'reosa/platform',
      '--environment',
      'staging',
      ...more,
      '--output',
      'json',
    ])
  const planned = () => api.requests.filter((q) => q.method === 'POST')

  it('plans with the ids the names stand for', async () => {
    await register('--database', 'app', '--cluster', CLS)
    expect(planned()).toHaveLength(1)
    expect(planned()[0]?.body).toMatchObject({
      projectId: PRJ,
      environmentId: ENV,
      databaseId: DBS,
    })
  })

  it('plans nothing for a database the cluster does not have, and says how to register it', async () => {
    const r = await register('--database', 'nothing', '--cluster', CLS)
    expect(r.code).not.toBe(0)
    expect(r.stdout).toContain(`exponetdb cluster database register ${CLS} nothing --apply`)
    expect(planned()).toHaveLength(0)
  })

  it('asks for the cluster of a database given by name', async () => {
    const r = await register('--database', 'app')
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('--cluster')
    expect(planned()).toHaveLength(0)
  })

  it('refuses a database id that is not on the named cluster, and plans nothing', async () => {
    const elsewhere = ulid('dbs', 9)
    const r = await api.cli([
      'target',
      'register',
      '--project',
      'reosa/platform',
      '--environment',
      'staging',
      '--database',
      elsewhere,
      '--cluster',
      CLS,
    ])
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain(`${elsewhere} is no registered database of ${CLS}`)
    expect(api.requests.filter((q) => q.method === 'POST')).toEqual([])
  })

  it('asks for the project when bootstrap-sql names an environment by slug', async () => {
    const r = await api.cli(['cluster', 'bootstrap-sql', CLS, '--environment', 'staging'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('--project')
    expect(api.requests).toEqual([])
  })
})

describe('the roles of one project', () => {
  it('names who holds each, who gave it and whether that person still manages access there', async () => {
    api.on(
      'GET',
      `/projects/${PRJ}/roles`,
      ok('listProjectRoles', {
        items: [
          {
            bindingId: ulid('rlb', 1),
            identity: {
              id: ulid('idn', 1),
              kind: 'human',
              label: 'human #2',
              displayName: 'Grace\u001b[2J',
              state: 'active',
            },
            roleId: 'developer',
            scope: { kind: 'project', projectId: PRJ },
            scopeName: 'shop/platform',
            expiresAt: null,
            givenAbove: false,
            givenBy: {
              identityId: ulid('idn', 2),
              label: 'human #1',
              displayName: null,
              stillManages: false,
            },
            cannotRemove: null,
          },
        ],
        nextCursor: null,
      }),
    )
    const r = await api.cli(['project', 'roles', PRJ])
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/developer +Grace/)
    expect(r.stdout).toContain('human #1')
    expect(r.stdout).toContain('shop/platform')
    expect(r.stdout).not.toContain('\u001b[2J')
  })
})
