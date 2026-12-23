import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { packageFiles, readPackage } from './agent-package.ts'
import { type ReleaseKey, releaseKeys, verifyManifest } from './agent-signature.ts'

/**
 * Puts the signed node agent release into the Control Plane image (ADR-0042
 * §3), as a step of the image build:
 *
 *   bun tooling/release/image-agent-package.ts <new directory>
 *
 * The release is the one `agent/node/VERSION` of this checkout names: the
 * newest release this commit was built after. Its files are public, so no
 * credential is needed. They are checked with the release keys of this checkout
 * and laid out the way the gateway serves them: `manifest.json`,
 * `manifest.json.sig` and `files/<sha256>`.
 *
 * Without a signed package, or without GitHub, the image is built all the same
 * and offers no update: an urgent release of the Control Plane never waits for
 * the agent's. So is it when this checkout no longer lists the key the package
 * was signed with: a commit that removes a stolen key must build. A package that
 * is there but not what was signed stops the build.
 */

const REPOSITORY = 'davdxpx/ExponetDB'
/** A cut publishes its releases first; the agent's package follows some minutes later. */
const FOLLOWS_WITHIN_MS = 30 * 60_000
const WAIT_MS = 15 * 60_000
const POLL_MS = 20_000
const ATTEMPTS = 3

export interface Source {
  readonly downloads: string
  readonly api: string
  readonly fetch: typeof fetch
  readonly sleep: (ms: number) => Promise<unknown>
  readonly now: () => number
  /** How long to wait for a package that may still follow. */
  readonly waitMs: number
}

export const github: Source = {
  downloads: `https://github.com/${REPOSITORY}/releases/download`,
  api: `https://api.github.com/repos/${REPOSITORY}/releases/tags`,
  fetch,
  sleep,
  now: Date.now,
  // CI builds images nobody runs; it never waits for a release.
  waitMs: process.env['EXPONETDB_AGENT_PACKAGE_WAIT'] === 'no' ? 0 : WAIT_MS,
}

/** GitHub cannot be reached or does not answer properly: no statement about the package. */
class Unavailable extends Error {}

/** The content behind an address, `undefined` when there is none (404). */
async function download(source: Source, url: string): Promise<Uint8Array | undefined> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await source.fetch(url, { signal: AbortSignal.timeout(60_000) })
      if (response.status === 404) return undefined
      // No file of a release is a web page: something else answers.
      const page = response.headers.get('content-type')?.startsWith('text/html') === true
      if (page) throw new Error('a web page in place of the file')
      if (response.ok) return new Uint8Array(await response.arrayBuffer())
      throw new Error(`HTTP ${response.status}`)
    } catch (error) {
      if (attempt === ATTEMPTS) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new Unavailable(`${url} cannot be read (${reason})`)
      }
      await source.sleep(attempt * 2000)
    }
  }
}

/**
 * Whether the package of a release may still be on its way: the cut that
 * publishes the release is running, or ended a short time ago. When GitHub does
 * not say (its limit of anonymous requests is shared), nobody waits.
 */
async function mayFollow(source: Source, tag: string): Promise<boolean> {
  try {
    const response = await source.fetch(`${source.api}/${encodeURIComponent(tag)}`, {
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) return response.status === 404
    const { published_at: published } = (await response.json()) as { published_at?: unknown }
    if (typeof published !== 'string') return false
    return source.now() - Date.parse(published) < FOLLOWS_WITHIN_MS
  } catch {
    return false
  }
}

/**
 * Writes the package of release `version` into the new directory `out`.
 * Returns `undefined`, or why this image carries none.
 */
export async function imageAgentPackage(
  source: Source,
  version: string,
  keys: readonly ReleaseKey[],
  out: string,
): Promise<string | undefined> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchPackage(source, version, keys, out)
    } catch (error) {
      if (error instanceof Unavailable) return error.message
      // A file can be damaged on its way: only what is wrong each time is wrong.
      if (attempt === ATTEMPTS) throw error
      console.warn(`The package did not pass its check, downloading it again: ${String(error)}`)
      await source.sleep(attempt * 5000)
    }
  }
}

async function fetchPackage(
  source: Source,
  version: string,
  keys: readonly ReleaseKey[],
  out: string,
): Promise<string | undefined> {
  const tag = `node-agent@${version}`
  if (keys.length === 0) return 'this checkout has no release key'
  const names = packageFiles(version, { manifest: true, signature: true })
  const get = (name: string) =>
    download(source, `${source.downloads}/${encodeURIComponent(tag)}/${name}`)
  // The checksums are attached last: with them the release has everything it will have.
  const sums = names[names.length - 1] ?? ''
  const end = source.now() + source.waitMs
  let last = await get(sums)
  while (last === undefined) {
    if (source.now() >= end || !(await mayFollow(source, tag))) return `${tag} has no package`
    console.log(`Waiting for the package of ${tag}.`)
    await source.sleep(POLL_MS)
    last = await get(sums)
  }
  const work = mkdtempSync(join(tmpdir(), 'exdb-image-agent-'))
  try {
    const release = join(work, 'release')
    mkdirSync(release)
    writeFileSync(join(release, sums), last)
    for (const name of names.slice(0, -1).reverse()) {
      const content = await get(name)
      // Releases from before the first key have no signature, older ones no manifest.
      if (content === undefined && /\.manifest\.json(\.sig)?$/.test(name)) {
        return `${tag} is not signed`
      }
      if (content === undefined) return `${tag} lacks ${name}`
      if (name.endsWith('.sig') && !signedWith(content, keys)) {
        return `${tag} is signed with a key this checkout does not list`
      }
      writeFileSync(join(release, name), content)
    }
    const files = readPackage(release, version, true)
    const [amd64 = '', arm64 = '', , manifestName = '', signatureName = ''] = names
    const manifest = files.get(manifestName) ?? new Uint8Array()
    const signature = files.get(signatureName) ?? new Uint8Array()
    verifyManifest(manifest, Buffer.from(signature).toString('utf8'), keys)
    // Only now is anything unpacked: these are the archives the signature covers.
    for (const archive of [amd64, arm64]) {
      execFileSync('tar', ['-xzf', join(release, archive), '-C', work, '--no-same-owner'])
    }
    layOut(manifest, signature, work, out)
    return undefined
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** Whether a signature file names one of these keys. An unreadable one is for `verifyManifest` to refuse. */
function signedWith(signature: Uint8Array, keys: readonly ReleaseKey[]): boolean {
  try {
    const { keyId } = JSON.parse(Buffer.from(signature).toString('utf8')) as { keyId?: unknown }
    return typeof keyId !== 'string' || keys.some((key) => key.keyId === keyId)
  } catch {
    return true
  }
}

interface Named {
  readonly architectures: Readonly<
    Record<
      string,
      {
        readonly name: string
        readonly files: readonly { path: string; sha256: string; size: number }[]
      }
    >
  >
}

/** Every file the manifest names, under its digest; each is checked against it. */
function layOut(manifest: Uint8Array, signature: Uint8Array, unpacked: string, out: string): void {
  const { architectures } = JSON.parse(Buffer.from(manifest).toString('utf8')) as Named
  const contents = new Map<string, Uint8Array>()
  for (const { name, files } of Object.values(architectures)) {
    for (const file of files) {
      const path = join(unpacked, name.replace(/\.tar\.gz$/, ''), file.path)
      const content = lstatSync(path).isFile() ? readFileSync(path) : undefined
      if (
        content?.length !== file.size ||
        createHash('sha256').update(content).digest('hex') !== file.sha256
      ) {
        throw new Error(`${file.path} in ${name} is not the file the manifest names`)
      }
      contents.set(file.sha256, content)
    }
  }
  mkdirSync(out)
  mkdirSync(join(out, 'files'))
  for (const [digest, content] of contents) writeFileSync(join(out, 'files', digest), content)
  writeFileSync(join(out, 'manifest.json.sig'), signature)
  writeFileSync(join(out, 'manifest.json'), manifest)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2]
  if (out === undefined) {
    console.error('usage: image-agent-package.ts <new directory>')
    process.exit(2)
  }
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const version = readFileSync(join(root, 'agent/node/VERSION'), 'utf8').trim()
  try {
    const none = await imageAgentPackage(github, version, releaseKeys(root), resolve(out))
    if (none === undefined) {
      console.log(`The image carries node-agent@${version}.`)
    } else {
      console.warn(
        `WARNING: this image carries no node agent release and offers no agent update: ${none}.`,
      )
    }
  } catch (error) {
    console.error(
      [
        `ERROR: the package of node-agent@${version} did not pass its check: ${error instanceof Error ? error.message : String(error)}`,
        `It was downloaded and checked ${ATTEMPTS} times, so this image is not built.`,
        `Do not go around this check. Compare the files of the release node-agent@${version} on GitHub with its release run;`,
        'if they were changed or are damaged, delete its .manifest.json.sig there: the image then builds without an agent update.',
      ].join('\n'),
    )
    process.exit(1)
  }
}
