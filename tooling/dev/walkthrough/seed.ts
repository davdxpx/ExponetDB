/**
 * Seeds the walkthrough lab (README.md in this directory), idempotently:
 *
 * 1. the first owner, from the lab's setup link (`exponetdb dev owner`),
 *    enrolled over HTTP like the Web App does it: a software passkey, a
 *    password and an authenticator app (TOTP);
 * 2. the registry of the lab's two PostgreSQL servers as managed targets
 *    `demo/app/staging` (nonprod) and `demo/app/production` (prod, evidence
 *    from staging), the way the CLI quickstart does it (15-cli/quickstart.md):
 *    product, environments, project, clusters, the server's bootstrap SQL run
 *    by the lab superuser, SCRAM verifiers, write-only credentials, confirm,
 *    databases, targets; plus one sample migration applied and verified on
 *    staging, then on production through the owner's self-approval;
 * 3. test identities invited by the owner and enrolled the same way:
 *    `admin` (global admin), `developer` (developer on staging only) and
 *    `viewer` (global viewer);
 * 4. the lab's MCP client (`exponetdb dev mcp-client`).
 *
 * Credentials go to `.exdb-walkthrough/identities.json` (0600), facts to
 * `.exdb-walkthrough/stack.json`. Run by up.sh:
 * `bun --conditions=@exponetdb/source tooling/dev/walkthrough/seed.ts`.
 * Development only: synthetic data, `@example.test` addresses, lab hosts.
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { scramSha256Verifier } from '@exponetdb/kernel/hash'
import {
  createPasskey,
  IDENTITIES_FILE,
  type IdentitiesFile,
  type Identity,
  LAB,
  REPO,
  readJson,
  Session,
  STACK_FILE,
  STATE_DIR,
  type StoredPasskey,
  totpAt,
  writePrivateJson,
} from './lib.ts'

const CLI_DIR = join(STATE_DIR, 'cli')
const LAB_DIR = join(CLI_DIR, 'labs', LAB)
const PRODUCT = 'demo'
const PROJECT = 'app'
const DATABASE = 'app'
const ENVIRONMENTS = ['staging', 'production'] as const
type Env = (typeof ENVIRONMENTS)[number]
const DB_ROLES = ['observer', 'migrator', 'reader', 'verifier'] as const
const DEFAULTS = {
  lockTimeout: '5s',
  statementTimeout: '15m',
  role: 'migrator',
  searchPath: ['public'],
}

/** The people of the walkthrough; `owner` is the first owner, the others are invited by it. */
const PEOPLE = [
  { name: 'owner', displayName: 'Olivia Owner', role: 'owner', scope: 'global' },
  { name: 'admin', displayName: 'Adam Admin', role: 'admin', scope: 'global' },
  { name: 'developer', displayName: 'Dana Developer', role: 'developer', scope: 'staging' },
  { name: 'viewer', displayName: 'Victor Viewer', role: 'viewer', scope: 'global' },
] as const

const log = (line: string) => console.error(`seed: ${line}`)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function cli(args: readonly string[], input?: string): string {
  const r = spawnSync(
    'bun',
    ['--conditions=@exponetdb/source', join(REPO, 'apps', 'cli', 'src', 'main.ts'), ...args],
    {
      env: { ...process.env, EXPONETDB_CONFIG_DIR: CLI_DIR, NO_COLOR: '1' },
      encoding: 'utf8',
      ...(input === undefined ? {} : { input }),
    },
  )
  if (r.status !== 0) {
    throw new Error(`exponetdb ${args.join(' ')} failed (${r.status}): ${r.stderr}${r.stdout}`)
  }
  return r.stdout
}

/** psql as the lab database's local superuser (`exponetdb dev sql`), stopping at the first error. */
function labSql(env: Env, sql: string, db = 'postgres'): void {
  cli(['dev', 'sql', env, '--lab', LAB, '--db', db], `\\set ON_ERROR_STOP on\n${sql}\n`)
}

// ----- state -----

interface Stack {
  origin: string
  lab: string
  mcp: string
  ids: Record<string, string>
  targets: Record<Env, string>
  sampleMigration?: string
  mcpClientId?: string
  identities: string[]
}

const status = JSON.parse(cli(['dev', 'status', '--lab', LAB, '--json'])).data
if (status.ready !== true) throw new Error(`lab ${LAB} is not ready: run up.sh`)
const origin: string = status.server
const people: IdentitiesFile = readJson<IdentitiesFile>(IDENTITIES_FILE) ?? {
  origin,
  identities: {},
}
const stack: Stack = readJson<Stack>(STACK_FILE) ?? {
  origin,
  lab: LAB,
  mcp: `${origin}/mcp`,
  ids: {},
  targets: {
    staging: `${PRODUCT}/${PROJECT}/staging`,
    production: `${PRODUCT}/${PROJECT}/production`,
  },
  identities: [],
}
const passwordsFile = join(STATE_DIR, 'cluster-passwords.json')
const clusterPasswords = readJson<Record<string, string>>(passwordsFile) ?? {}
const save = () => {
  stack.identities = Object.keys(people.identities)
  writePrivateJson(IDENTITIES_FILE, people)
  writePrivateJson(STACK_FILE, stack)
  writePrivateJson(passwordsFile, clusterPasswords)
}

// ----- enrollment -----

const secret = () => randomBytes(18).toString('base64url')

/** Enrolls a person from a one-time link like the Web App: passkey, password, TOTP. */
async function enroll(
  link: string,
  person: (typeof PEOPLE)[number],
): Promise<{ identity: Identity; session: Session }> {
  const s = new Session(origin)
  const token = new URL(link).hash.replace('#token=', '')
  await s.must('POST', '/auth/enrollment/redeem', { token })
  const options = await s.must('POST', '/auth/enrollment/passkey/options', {})
  const { passkey, credential } = createPasskey(
    options.body.user.id,
    options.body.challenge,
    origin,
  )
  await s.must('POST', '/auth/enrollment/passkey', { credential, label: 'Walkthrough passkey' })
  const password = `Walk-${secret()}`
  await s.must('POST', '/auth/enrollment/password', { password })
  const totp = await s.must('POST', '/auth/enrollment/totp/options', {})
  const step = Math.floor(Date.now() / 30_000)
  await s.must('POST', '/auth/enrollment/totp', { code: totpAt(totp.body.secret, step) })
  writePrivateJson(join(STATE_DIR, `totp-${person.name}.step`), step)
  const done = await s.must('POST', '/auth/enrollment/complete', {})
  return {
    session: s,
    identity: {
      name: person.name,
      email: `${person.name}@example.test`,
      displayName: person.displayName,
      role: person.role,
      scope: person.scope,
      identityId: String(done.body.signedIn.identityId),
      password,
      totpSecret: String(totp.body.secret),
      passkey,
      recoveryCodes: done.body.recoveryCodes ?? [],
    },
  }
}

async function ensureOwner(): Promise<{ s: Session; pk: StoredPasskey }> {
  const known = people.identities['owner']
  if (known !== undefined) {
    const s = new Session(origin)
    await s.signInWithPasskey(known.passkey)
    log('owner: signed in with the stored passkey')
    return { s, pk: known.passkey }
  }
  const owner = PEOPLE[0]
  const args = ['dev', 'owner', '--lab', LAB, '--email', 'owner@example.test']
  try {
    cli([...args, '--display-name', owner.displayName])
  } catch (error) {
    if (!String(error).includes('bootstrap_pending')) throw error
    cli([...args, '--display-name', owner.displayName, '--reissue'])
  }
  const link = readFileSync(join(LAB_DIR, 'secrets', 'owner-setup-link'), 'utf8').trim()
  const { identity, session } = await enroll(link, owner)
  people.identities['owner'] = identity
  save()
  log(`owner: enrolled ${identity.email} (${identity.identityId})`)
  return { s: session, pk: identity.passkey }
}

// ----- plans -----

const TERMINAL = new Set([
  'succeeded',
  'failed',
  'verification_failed',
  'canceled',
  'needs_attention',
  'needs_reconciliation',
])

async function waitOperation(s: Session, id: string, seconds = 180) {
  for (let i = 0; i < seconds; i++) {
    const op = (await s.must('GET', `/api/v1/operations/${id}`)).body
    if (TERMINAL.has(op.state)) return op
    await sleep(1000)
  }
  throw new Error(`operation ${id} did not finish in ${seconds} s`)
}

/** Plans, applies (self-approving where an approval is needed) and waits for the outcome. */
async function planApply(s: Session, pk: StoredPasskey, path: string, body: unknown) {
  await s.reauth(pk)
  const planned = await s.must('POST', path, body, [201])
  await s.reauth(pk)
  const applied = await s.must('POST', `/api/v1/plans/${planned.body.id}/apply`, {}, [202])
  if (applied.body.state === 'awaiting_approval') {
    await s.reauth(pk)
    await s.must('POST', `/api/v1/approvals/${applied.body.id}/approve`, {
      planHash: planned.body.planHash,
      acknowledgeSelfApproval: true,
    })
  }
  const op = await waitOperation(s, applied.body.id)
  if (op.state !== 'succeeded') {
    throw new Error(`${path}: operation ${op.id} ended ${op.state} (${op.errorCode ?? 'no code'})`)
  }
  return op
}

// ----- registry -----

async function ensureRegistry(s: Session, pk: StoredPasskey): Promise<void> {
  const find = async (path: string, match: (item: Record<string, unknown>) => boolean) =>
    ((await s.must('GET', path)).body.items as Record<string, unknown>[]).find(match)

  let product = await find('/api/v1/products', (p) => p['slug'] === PRODUCT)
  if (product === undefined) {
    await planApply(s, pk, '/api/v1/products', { slug: PRODUCT, displayName: 'Demo' })
    product = await find('/api/v1/products', (p) => p['slug'] === PRODUCT)
  }
  stack.ids['product'] = String(product?.['id'])
  for (const env of ENVIRONMENTS) {
    const path = `/api/v1/products/${stack.ids['product']}/environments`
    let e = await find(path, (x) => x['slug'] === env)
    if (e === undefined) {
      await planApply(s, pk, path, {
        slug: env,
        displayName: env === 'staging' ? 'Staging' : 'Production',
        tier: env === 'staging' ? 'nonprod' : 'prod',
        ...(env === 'production' ? { evidenceFrom: 'staging' } : {}),
      })
      e = await find(path, (x) => x['slug'] === env)
    }
    stack.ids[`environment.${env}`] = String(e?.['id'])
  }
  let project = await find(`/api/v1/projects?product=${PRODUCT}`, (p) => p['slug'] === PROJECT)
  if (project === undefined) {
    await planApply(s, pk, '/api/v1/projects', {
      product: PRODUCT,
      slug: PROJECT,
      displayName: 'App',
    })
    project = await find(`/api/v1/projects?product=${PRODUCT}`, (p) => p['slug'] === PROJECT)
    // The execution role alias of the project file's defaults (`migrator`), as `init` writes it.
    await planApply(s, pk, `/api/v1/projects/${project?.['id']}/change-plans`, {
      executionRoles: { migrator: 'app_migrator' },
    })
  }
  stack.ids['project'] = String(project?.['id'])
  save()
  log(`registry: product ${PRODUCT}, environments staging and production, project ${PROJECT}`)

  for (const env of ENVIRONMENTS) {
    const target = await s.call('GET', `/api/v1/targets/${encodeURIComponent(stack.targets[env])}`)
    if (target.status === 200) {
      stack.ids[`target.${env}`] = target.body.id
      continue
    }
    await registerTarget(s, pk, env)
  }
  save()
}

interface CredentialView {
  accessRole: string
  state: string
  failureCode: string | null
  submittedAt: string
}

/** The newest submission per database role (a resubmission retires the one before). */
async function latestCredentials(s: Session, cluster: string) {
  const items = (await s.must('GET', `/api/v1/clusters/${cluster}/credentials`)).body
    .items as CredentialView[]
  const latest = new Map<string, CredentialView>()
  for (const c of items.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))) {
    latest.set(c.accessRole, c)
  }
  return latest
}

async function credentialsActive(s: Session, cluster: string, roles: readonly string[]) {
  for (let i = 0; i < 120; i++) {
    const latest = await latestCredentials(s, cluster)
    if (roles.every((r) => latest.get(r)?.state === 'active')) return
    const failed = roles.map((r) => latest.get(r)).filter((c) => c?.failureCode != null)
    if (failed.length > 0) throw new Error(`credentials refused: ${JSON.stringify(failed)}`)
    await sleep(2000)
  }
  throw new Error(`credentials of ${cluster} did not become active (the worker checks every 30 s)`)
}

async function bootstrapSql(s: Session, cluster: string): Promise<string> {
  const q = new URLSearchParams({ database: DATABASE, project: stack.ids['project'] ?? '' })
  return (await s.must('GET', `/api/v1/clusters/${cluster}/bootstrap-sql?${q}`)).body.script
}

async function registerTarget(s: Session, pk: StoredPasskey, env: Env): Promise<void> {
  const lab = status.targets.find((t: { role: string }) => t.role === env)
  const host: string = lab.host
  log(`${env}: the lab database server ${host}: roles and database ${DATABASE}`)
  labSql(
    env,
    [
      "DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_migrator') THEN CREATE ROLE app_migrator NOLOGIN; END IF; END $$;",
      "DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN CREATE ROLE app_user NOLOGIN; END IF; END $$;",
      `SELECT 'CREATE DATABASE ${DATABASE}' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${DATABASE}') \\gexec`,
    ].join('\n'),
  )
  labSql(env, 'GRANT CREATE, USAGE ON SCHEMA public TO app_migrator;', DATABASE)

  const displayName = `lab ${env}`
  const clusters = (await s.must('GET', '/api/v1/clusters')).body.items as Record<string, string>[]
  let cluster = clusters.find((c) => c['displayName'] === displayName)?.['id']
  if (cluster === undefined) {
    await planApply(s, pk, '/api/v1/clusters', {
      displayName,
      caBundle: readFileSync(join(LAB_DIR, 'tls', `${env}-ca.crt`), 'utf8'),
      endpoints: [{ kind: 'private', host, port: 5432, tlsServerName: host, label: 'direct' }],
    })
    cluster = (
      (await s.must('GET', '/api/v1/clusters')).body.items as Record<string, string>[]
    ).find((c) => c['displayName'] === displayName)?.['id']
  }
  if (cluster === undefined) throw new Error(`cluster ${displayName} was not registered`)
  stack.ids[`cluster.${env}`] = cluster
  save()

  // The server's roles, then passwords chosen here: only SCRAM verifiers reach the database.
  labSql(env, await bootstrapSql(s, cluster))
  const statements = ['GRANT app_migrator TO exponetdb_migrator WITH INHERIT FALSE, SET TRUE;']
  for (const role of DB_ROLES) {
    const key = `${env}/${role}`
    clusterPasswords[key] ??= secret() + secret()
    statements.push(
      `ALTER ROLE exponetdb_${role} PASSWORD '${scramSha256Verifier(clusterPasswords[key] ?? '')}';`,
    )
  }
  save()
  labSql(env, statements.join('\n'))

  const submit = async (role: string) => {
    await s.reauth(pk)
    await s.must(
      'POST',
      `/api/v1/clusters/${cluster}/credentials/${role}`,
      { password: clusterPasswords[`${env}/${role}`] },
      [202],
    )
  }
  const view = async () => (await s.must('GET', `/api/v1/clusters/${cluster}`)).body
  if ((await view()).state !== 'active') {
    await submit('observer')
    log(`${env}: waiting for the worker to verify the observer credential`)
    await credentialsActive(s, cluster, ['observer'])
    await planApply(s, pk, `/api/v1/clusters/${cluster}/confirm`, {})
  }
  // OD-68 (b): agents read rows only on a cluster whose memory limit is declared; the lab's
  // container is disposable, declared as cgroup-limited (as the server's own test worlds do).
  if ((await view()).memoryLimit == null) {
    await planApply(s, pk, `/api/v1/clusters/${cluster}/memory-limit`, { memoryLimit: 'cgroup' })
  }
  const latest = await latestCredentials(s, cluster)
  for (const role of ['migrator', 'reader', 'verifier']) {
    if (latest.get(role)?.state !== 'active') await submit(role)
  }
  log(`${env}: waiting for the worker to verify the migrator, reader and verifier credentials`)
  await credentialsActive(s, cluster, ['observer', 'migrator', 'reader', 'verifier'])

  const dbs = async () =>
    (await s.must('GET', `/api/v1/clusters/${cluster}/databases`)).body.items as {
      id: string
      name: string
    }[]
  if ((await dbs()).find((d) => d.name === DATABASE) === undefined) {
    await planApply(s, pk, `/api/v1/clusters/${cluster}/databases`, { name: DATABASE })
  }
  const database = (await dbs()).find((d) => d.name === DATABASE)?.id
  // The per-database grants of the server's script, now that the database is registered.
  labSql(env, await bootstrapSql(s, cluster))
  await planApply(s, pk, '/api/v1/targets', {
    projectId: stack.ids['project'],
    environmentId: stack.ids[`environment.${env}`],
    databaseId: database,
  })
  const target = await s.must('GET', `/api/v1/targets/${encodeURIComponent(stack.targets[env])}`)
  stack.ids[`target.${env}`] = target.body.id
  save()
  log(`${env}: target ${stack.targets[env]} registered (${target.body.id})`)
}

// ----- a sample migration, staging first, then production -----

function ulid(): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
  let time = Date.now()
  let head = ''
  for (let i = 0; i < 10; i++) {
    head = alphabet[time % 32] + head
    time = Math.floor(time / 32)
  }
  let tail = ''
  for (const b of randomBytes(16)) tail += alphabet[b % 32]
  return head + tail
}

async function ensureSampleMigration(s: Session, pk: StoredPasskey): Promise<void> {
  if (stack.sampleMigration === undefined) {
    stack.sampleMigration = ulid()
    save()
  }
  const id = stack.sampleMigration
  const name = 'customers-and-orders'
  const bundle = {
    directory: `${id}_${name}`,
    files: {
      'migration.yaml': [
        'schema: exponetdb.migration/v1',
        `id: ${id}`,
        `name: ${name}`,
        'description: "Customers and their orders: the walkthrough sample schema."',
        'dependsOn: []',
        'execution:',
        '  transactional: true',
        'compatibility:',
        '  declared: additive',
        'verification:',
        '  expectations: auto',
        '  runtimeChecks: verify.sql',
        '',
      ].join('\n'),
      'up.sql': [
        'CREATE TABLE public.customers (',
        '  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,',
        '  email text NOT NULL UNIQUE,',
        '  display_name text NOT NULL,',
        '  created_at timestamptz NOT NULL DEFAULT now()',
        ');',
        'CREATE TABLE public.orders (',
        '  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,',
        '  customer_id bigint NOT NULL REFERENCES public.customers (id),',
        '  total_cents integer NOT NULL CHECK (total_cents >= 0),',
        "  status text NOT NULL DEFAULT 'open',",
        '  created_at timestamptz NOT NULL DEFAULT now()',
        ');',
        'CREATE INDEX orders_customer_id_idx ON public.orders (customer_id);',
        'GRANT SELECT, INSERT, UPDATE ON public.customers, public.orders TO app_user;',
        '',
      ].join('\n'),
      'verify.sql':
        '-- check: both tables are readable\nSELECT count(*) >= 0 AS ok FROM public.customers;\n',
    },
  }
  for (const env of ENVIRONMENTS) {
    const target = encodeURIComponent(stack.targets[env])
    const existing = await s.call('GET', `/api/v1/targets/${target}/migrations/${id}`)
    if (existing.status === 200 && existing.body.state === 'applied') continue
    const op = await planApply(s, pk, `/api/v1/targets/${target}/migrations/plans`, {
      bundles: [bundle],
      defaults: DEFAULTS,
    })
    // Applied is not verified: the operation reports both outcomes separately.
    if (op.verificationOutcome !== 'passed') {
      throw new Error(`${env}: the sample migration's verification is ${op.verificationOutcome}`)
    }
    // Synthetic rows for the data views (DML, not a schema change).
    labSql(
      env,
      [
        'INSERT INTO public.customers (email, display_name) VALUES',
        "  ('ada@example.test', 'Ada Example'), ('bo@example.test', 'Bo Example'),",
        "  ('cy@example.test', 'Cy Example') ON CONFLICT (email) DO NOTHING;",
        'INSERT INTO public.orders (customer_id, total_cents, status)',
        "  SELECT c.id, 1000 + c.id * 250, 'open' FROM public.customers c",
        '  WHERE NOT EXISTS (SELECT FROM public.orders);',
      ].join('\n'),
      DATABASE,
    )
    log(`${env}: sample migration ${id}_${name} applied and verified`)
  }
}

// ----- test identities -----

async function ensurePeople(s: Session, pk: StoredPasskey): Promise<void> {
  for (const person of PEOPLE.slice(1)) {
    let known = people.identities[person.name]
    if (known === undefined) {
      const email = `${person.name}@example.test`
      await s.reauth(pk)
      let invited = await s.call('POST', '/api/v1/identities', {
        email,
        displayName: person.displayName,
      })
      if (invited.status === 409) {
        const all = (await s.must('GET', '/api/v1/identities?limit=200')).body.items as {
          id: string
          email: string
        }[]
        const id = all.find((i) => i.email === email)?.id
        await s.reauth(pk)
        invited = await s.must('POST', `/api/v1/identities/${id}/invitation`, {})
      } else if (invited.status !== 201) {
        throw new Error(`inviting ${email}: HTTP ${invited.status} ${invited.text}`)
      }
      known = (await enroll(invited.body.invitation.link, person)).identity
      people.identities[person.name] = known
      save()
      log(`${person.name}: enrolled ${known.email} (${known.identityId})`)
    }
    const bindings = (await s.must('GET', `/api/v1/role-bindings?identity=${known.identityId}`))
      .body.items as { roleId: string; state: string }[]
    if (!bindings.some((b) => b.roleId === person.role && b.state === 'active')) {
      await planApply(s, pk, '/api/v1/role-bindings', {
        identityId: known.identityId,
        roleId: person.role,
        scope:
          person.scope === 'global'
            ? { kind: 'global' }
            : { kind: 'environment', environmentId: stack.ids[`environment.${person.scope}`] },
      })
      log(`${person.name}: ${person.role} on ${person.scope}`)
    }
  }
}

// ----- run -----

const { s, pk } = await ensureOwner()
await ensureRegistry(s, pk)
await ensureSampleMigration(s, pk)
await ensurePeople(s, pk)
if (stack.mcpClientId === undefined) {
  stack.mcpClientId = JSON.parse(cli(['dev', 'mcp-client', '--lab', LAB, '--json'])).data.clientId
}
save()
log(`done: ${Object.keys(people.identities).join(', ')} in ${IDENTITIES_FILE}`)
