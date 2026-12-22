import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  sign,
  verify,
} from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PUBLIC_KEYS_FILE } from './agent-release-keys.ts'

/**
 * The signature `ar1` over a node agent release manifest (protocol.md §7.7).
 * The agent checks the same with `agent/node/internal/agentrelease`; both are
 * held to `tooling/golden/agent-release.json`.
 */

const MANIFEST_SCHEMA = 'exponetdb.agent-release/v1'
const SIGNATURE_SCHEMA = 'exponetdb.agent-release-signature/v1'
const KEYS_SCHEMA = 'exponetdb.agent-release-keys/v1'
/** protocol.md §7.7; the agent reads no larger one. */
const MAX_MANIFEST_BYTES = 64 * 1024
/** DER of an Ed25519 private key in PKCS #8 (RFC 8410) up to its 32-byte seed. */
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

export interface ReleaseKey {
  readonly keyId: string
  readonly publicKey: string
}

type Members = Record<string, unknown>

function members(value: unknown, what: string, names: readonly string[]): Members {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${what} is not an object`)
  }
  if (Object.keys(value).sort().join() !== [...names].sort().join()) {
    throw new Error(`${what} has other members than ${names.join(', ')}`)
  }
  return value as Members
}

/** The bytes of unpadded base64url, or `undefined` for any other spelling or length. */
function bytesOf(text: unknown, length: number): Buffer | undefined {
  if (typeof text !== 'string') return undefined
  const raw = Buffer.from(text, 'base64url')
  return raw.length === length && raw.toString('base64url') === text ? raw : undefined
}

const fingerprint = (raw: Uint8Array) => `sha256:${createHash('sha256').update(raw).digest('hex')}`

/** The public release keys of this checkout; none before the owner created them. */
export function releaseKeys(root: string): readonly ReleaseKey[] {
  const path = join(root, PUBLIC_KEYS_FILE)
  if (!existsSync(path)) return []
  const file = members(JSON.parse(readFileSync(path, 'utf8')), PUBLIC_KEYS_FILE, ['keys', 'schema'])
  if (file['schema'] !== KEYS_SCHEMA || !Array.isArray(file['keys'])) {
    throw new Error(`${PUBLIC_KEYS_FILE} is not a list of release keys`)
  }
  return file['keys'].map((item: unknown) => {
    const key = members(item, 'a release key', ['keyId', 'publicKey', 'use'])
    const raw = bytesOf(key['publicKey'], 32)
    if (raw === undefined || fingerprint(raw) !== key['keyId']) {
      throw new Error(`${PUBLIC_KEYS_FILE} holds a damaged key`)
    }
    return { keyId: fingerprint(raw), publicKey: raw.toString('base64url') }
  })
}

const signingInput = (manifest: Uint8Array) =>
  Buffer.concat([Buffer.from(`${MANIFEST_SCHEMA}\n`), manifest])

function privateKey(seed: string): KeyObject {
  const raw = bytesOf(seed, 32)
  // Never the value, not even its length.
  if (raw === undefined) throw new Error('the release key is not a 32-byte seed in base64url')
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, raw]),
    format: 'der',
    type: 'pkcs8',
  })
}

/** Signs the exact bytes of a manifest; returns the content of the signature file. */
export function signManifest(manifest: Uint8Array, seed: string): string {
  const key = privateKey(seed)
  const raw = bytesOf(createPublicKey(key).export({ format: 'jwk' }).x, 32)
  if (raw === undefined) throw new Error('the release key has no public key')
  const signature = sign(null, signingInput(manifest), key).toString('base64url')
  return `${JSON.stringify({ keyId: fingerprint(raw), schema: SIGNATURE_SCHEMA, signature })}\n`
}

/** Checks a signature file with the key it names; returns the key's id or throws. */
export function verifyManifest(
  manifest: Uint8Array,
  signatureFile: string,
  keys: readonly ReleaseKey[],
): string {
  const file = members(JSON.parse(signatureFile), 'the signature', ['keyId', 'schema', 'signature'])
  if (file['schema'] !== SIGNATURE_SCHEMA) throw new Error('the signature has another schema')
  const key = keys.find((k) => k.keyId === file['keyId'])
  if (key === undefined) throw new Error('the signature names a key that is not a release key')
  const signature = bytesOf(file['signature'], 64)
  const publicKey = createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: key.publicKey },
    format: 'jwk',
  })
  if (signature === undefined || !verify(null, signingInput(manifest), publicKey, signature)) {
    throw new Error('the signature does not match the manifest')
  }
  return key.keyId
}

/** JSON with sorted members; for this manifest (ASCII names, integers) equal to RFC 8785. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Checks that a manifest describes this release and exactly these archives.
 * The agent checks its full form before it uses one.
 */
export function checkManifest(
  manifest: Uint8Array,
  version: string,
  archives: ReadonlyMap<string, Uint8Array>,
  commit?: string,
): void {
  if (manifest.length > MAX_MANIFEST_BYTES) throw new Error('the manifest is too large')
  const text = Buffer.from(manifest).toString('utf8')
  const value = JSON.parse(text) as Members
  if (canonical(value) !== text) throw new Error('the manifest is not in canonical form')
  if (value['schema'] !== MANIFEST_SCHEMA) throw new Error('the manifest has another schema')
  if (value['version'] !== version) throw new Error(`the manifest is not for version ${version}`)
  if (commit !== undefined && value['commit'] !== commit) {
    throw new Error(`the manifest is not for commit ${commit}`)
  }
  const named = Object.entries(value['architectures'] as Record<string, Members>).map(
    ([arch, a]) => {
      if (a['name'] !== `exponetdb-node-${version}-linux-${arch}.tar.gz`) {
        throw new Error(`the manifest names another archive for ${arch}`)
      }
      return `${a['name']} ${a['size']} ${a['sha256']}`
    },
  )
  const present = [...archives].map(
    ([name, c]) => `${name} ${c.length} ${createHash('sha256').update(c).digest('hex')}`,
  )
  if (named.sort().join('\n') !== present.sort().join('\n')) {
    throw new Error('the manifest does not match the archives')
  }
}
