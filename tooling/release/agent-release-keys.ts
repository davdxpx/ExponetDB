import { execFileSync } from 'node:child_process'
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Creates the two release keys of the node agent, once (ADR-0042 §2):
 *
 *   bun run agent-release-keys --check
 *   bun run agent-release-keys --offline-key <absolute path of a new file>
 *
 * A person runs it on their own computer with their own `gh` login. The first
 * private key becomes a secret of the GitHub environment `agent-release`, which
 * only the branch `main` can use. The second goes into the file named by the
 * caller, to be kept offline. Only the two public keys enter the repository.
 *
 * No private key is printed, passed as an argument or written anywhere else.
 * An existing key is never replaced: that is a planned key change of the ADR.
 */

export const ENVIRONMENT = 'agent-release'
export const SECRET_NAME = 'AGENT_RELEASE_KEY'
export const PUBLIC_KEYS_FILE = 'agent/node/internal/agentrelease/release-keys.json'
const REPO = 'davdxpx/ExponetDB'
const PROBE = Buffer.from('exponetdb.agent-release-keys/probe')

export class KeySetupError extends Error {}

/** Runs `gh` with arguments and optional standard input, returns its output. */
export type RunGh = (args: readonly string[], input?: string) => string

export interface PublicKeyEntry {
  readonly keyId: string
  readonly use: 'release' | 'offline'
  readonly publicKey: string
}

interface KeyPair {
  readonly seed: string
  readonly publicKey: string
}

function newKeyPair(): KeyPair {
  const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })
  if (jwk.d === undefined || jwk.x === undefined) {
    throw new KeySetupError('the key generator returned no key')
  }
  return { seed: jwk.d, publicKey: jwk.x }
}

function keyId(publicKey: string): string {
  const raw = Buffer.from(publicKey, 'base64url')
  return `sha256:${createHash('sha256').update(raw).digest('hex')}`
}

/** Whether a signature made with the private key verifies with the public key. */
export function keysMatch(seed: string, publicKey: string): boolean {
  try {
    const jwk = { kty: 'OKP', crv: 'Ed25519', x: publicKey }
    const priv = createPrivateKey({ key: { ...jwk, d: seed }, format: 'jwk' })
    // The public key is taken on its own, not derived from the private one.
    const pub = createPublicKey({ key: jwk, format: 'jwk' })
    return verify(null, PROBE, pub, sign(null, PROBE, priv))
  } catch {
    return false
  }
}

function json(text: string, what: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>
    }
  } catch {
    // reported below
  }
  throw new KeySetupError(`unexpected answer from GitHub (${what})`)
}

function list(value: unknown, what: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new KeySetupError(`unexpected answer from GitHub (${what})`)
  }
  return value as Record<string, unknown>[]
}

function environmentExists(gh: RunGh): boolean {
  const answer = json(gh(['api', `repos/${REPO}/environments?per_page=100`]), 'environments')
  const environments = list(answer['environments'], 'environments')
  if (answer['total_count'] !== environments.length) {
    throw new KeySetupError('GitHub did not list every environment')
  }
  return environments.some((e) => String(e['name']).toLowerCase() === ENVIRONMENT)
}

function requireMainOnly(gh: RunGh): void {
  const environment = json(gh(['api', `repos/${REPO}/environments/${ENVIRONMENT}`]), 'environment')
  const policy = environment['deployment_branch_policy'] as Record<string, unknown> | null
  const answer = json(
    gh(['api', `repos/${REPO}/environments/${ENVIRONMENT}/deployment-branch-policies`]),
    'branch policies',
  )
  const policies = list(answer['branch_policies'], 'branch policies')
  const only = policies[0]
  if (
    policy?.['custom_branch_policies'] !== true ||
    answer['total_count'] !== 1 ||
    policies.length !== 1 ||
    only?.['name'] !== 'main' ||
    (only['type'] ?? 'branch') !== 'branch'
  ) {
    throw new KeySetupError(
      `the environment ${ENVIRONMENT} is not limited to the branch main; in Settings, Environments select "Selected branches" with the single branch main`,
    )
  }
}

function secretExists(gh: RunGh): boolean {
  const answer = json(
    gh(['api', `repos/${REPO}/environments/${ENVIRONMENT}/secrets?per_page=100`]),
    'secrets',
  )
  return list(answer['secrets'], 'secrets').some((s) => s['name'] === SECRET_NAME)
}

function ensureEnvironment(gh: RunGh): void {
  if (!environmentExists(gh)) {
    gh(
      ['api', '-X', 'PUT', `repos/${REPO}/environments/${ENVIRONMENT}`, '--input', '-'],
      JSON.stringify({
        deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      }),
    )
    gh(
      [
        'api',
        '-X',
        'POST',
        `repos/${REPO}/environments/${ENVIRONMENT}/deployment-branch-policies`,
        '--input',
        '-',
      ],
      JSON.stringify({ name: 'main', type: 'branch' }),
    )
  }
  requireMainOnly(gh)
}

function isInside(folder: string, path: string): boolean {
  const inside = relative(folder, path)
  return !isAbsolute(inside) && inside.split(/[\\/]/)[0] !== '..'
}

/** The real path the new file will have; refuses a place that is not safe for it. */
export function offlineTarget(path: string, root: string): string {
  if (!isAbsolute(path)) {
    throw new KeySetupError('--offline-key needs an absolute path')
  }
  if (!existsSync(dirname(path))) {
    throw new KeySetupError('the folder for the offline key does not exist')
  }
  const target = join(realpathSync(dirname(path)), basename(path))
  for (let dir = dirname(target); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) {
      throw new KeySetupError('the offline key must not be inside a git repository')
    }
    if (dir === dirname(dir)) {
      break
    }
  }
  for (const name of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) {
    const synced = process.env[name]
    if (synced !== undefined && existsSync(synced) && isInside(realpathSync(synced), target)) {
      throw new KeySetupError('the offline key must not be in a folder that OneDrive uploads')
    }
  }
  if (isInside(realpathSync(root), target)) {
    throw new KeySetupError('the offline key must not be inside the repository')
  }
  if (existsSync(target)) {
    throw new KeySetupError('the file for the offline key exists already; name a new one')
  }
  return target
}

/** Creates the file; `created` hears of it at once, and never of a file that was there before. */
function writeNew(path: string, content: string, mode: number, created: string[]): void {
  const fd = openSync(path, 'wx', mode)
  created.push(path)
  try {
    writeFileSync(fd, content)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export interface SetupOptions {
  readonly root: string
  readonly gh: RunGh
}

const START_AGAIN = `gh secret delete ${SECRET_NAME} --env ${ENVIRONMENT} --repo ${REPO}`
const RESTORE_PUBLIC = `git restore --source=origin/main --staged --worktree -- ${PUBLIC_KEYS_FILE}`

/** Whether the file of public keys lists a key; one that cannot be read counts as a key. */
function hasPublicKeys(path: string): boolean {
  if (!existsSync(path)) return false
  try {
    const keys = json(readFileSync(path, 'utf8'), 'public keys')['keys']
    return !Array.isArray(keys) || keys.length > 0
  } catch {
    return true
  }
}

/** Reads only: whether the keys can be created now. */
export function checkSetup({ root, gh }: SetupOptions): void {
  const hasPublic = hasPublicKeys(join(root, PUBLIC_KEYS_FILE))
  const hasEnvironment = environmentExists(gh)
  const hasSecret = hasEnvironment && secretExists(gh)
  if (hasPublic && hasSecret) {
    throw new KeySetupError('the keys were created before; nothing was changed')
  }
  if (hasPublic) {
    throw new KeySetupError(
      `an earlier run did not finish: ${PUBLIC_KEYS_FILE} lists keys, but GitHub has no secret ${SECRET_NAME}. Unless these keys are on main already, run: ${RESTORE_PUBLIC}, delete the offline key file of that run and start again`,
    )
  }
  if (hasSecret) {
    throw new KeySetupError(
      `the secret ${SECRET_NAME} exists, but ${PUBLIC_KEYS_FILE} lists no key. Update this checkout first. If main lists none either, start again after: ${START_AGAIN}`,
    )
  }
  if (hasEnvironment) {
    requireMainOnly(gh)
  }
}

/** Whether both files hold what this run created, read back from the disk. */
function filesHold(
  offlinePath: string,
  publicPath: string,
  keys: readonly PublicKeyEntry[],
): boolean {
  try {
    const seed = json(readFileSync(offlinePath, 'utf8'), 'offline key file')['privateKey']
    const stored = json(readFileSync(publicPath, 'utf8'), 'public keys')['keys']
    const second = keys.find((k) => k.use === 'offline')
    return (
      second !== undefined &&
      keysMatch(String(seed), second.publicKey) &&
      JSON.stringify(stored) === JSON.stringify(keys)
    )
  } catch {
    return false
  }
}

/** Creates both keys. On a failure it removes the files it wrote, unless GitHub may hold the key. */
export function createKeys(options: SetupOptions & { offlineKey: string }): PublicKeyEntry[] {
  const { root, gh } = options
  const offlinePath = offlineTarget(options.offlineKey, root)
  checkSetup(options)
  ensureEnvironment(gh)

  const release = newKeyPair()
  const offline = newKeyPair()
  const keys: PublicKeyEntry[] = [
    { keyId: keyId(release.publicKey), use: 'release', publicKey: release.publicKey },
    { keyId: keyId(offline.publicKey), use: 'offline', publicKey: offline.publicKey },
  ]
  const publicPath = join(root, PUBLIC_KEYS_FILE)
  // The empty list the repository starts with; a failure puts it back.
  const empty = existsSync(publicPath) ? readFileSync(publicPath) : undefined
  const written: string[] = []
  const undo = (): string => {
    const left: string[] = []
    let restore = ''
    for (const path of written) {
      try {
        rmSync(path, { force: true })
      } catch {
        left.push(path)
      }
    }
    if (empty !== undefined && !existsSync(publicPath)) {
      try {
        writeFileSync(publicPath, empty)
      } catch {
        restore = `; put back the public keys file: ${RESTORE_PUBLIC}`
      }
    }
    return `${left.length === 0 ? '' : `; delete by hand: ${left.join(', ')}`}${restore}`
  }
  const failed = (error: unknown): KeySetupError =>
    new KeySetupError(`${error instanceof Error ? error.message : 'failed'}${undo()}`)

  try {
    writeNew(
      offlinePath,
      `${JSON.stringify(
        {
          schema: 'exponetdb.agent-release-private-key/v1',
          note: 'Second release key of the ExponetDB node agent. Secret. Keep it offline, never in a repository, chat or mail.',
          signs: 'exponetdb.agent-release/v1 (ADR-0042)',
          algorithm: 'Ed25519',
          encoding: 'base64url without padding; the private key is the 32-byte seed of RFC 8032',
          keyId: keyId(offline.publicKey),
          publicKey: offline.publicKey,
          privateKey: offline.seed,
        },
        null,
        2,
      )}\n`,
      0o600,
      written,
    )
    mkdirSync(dirname(publicPath), { recursive: true })
    if (hasPublicKeys(publicPath)) {
      throw new KeySetupError(`${PUBLIC_KEYS_FILE} was changed meanwhile`)
    }
    rmSync(publicPath, { force: true })
    writeNew(
      publicPath,
      `${JSON.stringify({ schema: 'exponetdb.agent-release-keys/v1', keys }, null, 2)}\n`,
      0o644,
      written,
    )
    if (!keysMatch(release.seed, release.publicKey) || !filesHold(offlinePath, publicPath, keys)) {
      throw new KeySetupError('a new key failed its check')
    }
  } catch (error) {
    throw failed(error)
  }

  // From here on GitHub may hold the key even when the call reports a failure.
  let accepted = false
  let listed: boolean | undefined
  let reason: unknown
  try {
    gh(['secret', 'set', SECRET_NAME, '--env', ENVIRONMENT, '--repo', REPO], release.seed)
    accepted = true
  } catch (error) {
    reason = error
  }
  try {
    listed = secretExists(gh)
  } catch {
    // Unknown: the files are kept.
  }
  if (!accepted && listed === false) {
    throw failed(reason)
  }
  if (!accepted || listed !== true) {
    throw new KeySetupError(
      `it is not certain that GitHub stored the key. Both files are kept. To start again, delete the offline key file, run: ${RESTORE_PUBLIC}, then (an answer "not found" is fine): ${START_AGAIN}`,
    )
  }
  if (!filesHold(offlinePath, publicPath, keys)) {
    throw new KeySetupError(
      `GitHub has the first key, but a key file is gone or changed. Do not use these keys. Delete the offline key file and run: ${RESTORE_PUBLIC}, then: ${START_AGAIN}`,
    )
  }
  return keys
}

/** `gh` of this computer. Its error output is shown; the input never is. */
export const runGh: RunGh = (args, input) => {
  try {
    return execFileSync('gh', [...args], {
      encoding: 'utf8',
      ...(input === undefined ? {} : { input }),
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    })
  } catch (error) {
    // The original error is dropped: it can carry the input of the call.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new KeySetupError(
        'the program gh was not found; install the GitHub CLI and open a new terminal',
      )
    }
    throw new KeySetupError(`gh ${args.slice(0, 2).join(' ')} failed (see its message above)`)
  }
}

const USAGE =
  'usage: bun run agent-release-keys --check | --offline-key <absolute path of a new file>'

function main(argv: readonly string[]): void {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  if (argv.length === 1 && argv[0] === '--check') {
    checkSetup({ root, gh: runGh })
    console.log('Ready: no release key exists yet. Nothing was changed.')
    return
  }
  const [flag, offlineKey] = argv
  if (argv.length !== 2 || flag !== '--offline-key' || offlineKey === undefined) {
    throw new KeySetupError(USAGE)
  }
  const keys = createKeys({ root, gh: runGh, offlineKey })
  console.log('Both keys are created.')
  for (const key of keys) {
    console.log(`  ${key.use}: ${key.keyId}`)
  }
  console.log(`First key: secret ${SECRET_NAME}, usable only by the branch main.`)
  console.log(`Second key: ${offlineKey}`)
  console.log('Keep it offline (USB stick, password manager). A copy on this computer must go for')
  console.log('good, not to the recycle bin; other users of this computer may be able to read it.')
  console.log(`To commit: ${PUBLIC_KEYS_FILE} (public keys only).`)
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'failed')
    process.exitCode = 1
  }
}
