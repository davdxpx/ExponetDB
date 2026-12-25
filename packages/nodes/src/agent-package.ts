import { createHash } from 'node:crypto'
import { type FileHandle, open, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { JobPackageRequest, JobPackageResponse } from '@exponetdb/contracts'
import { NODE_PROTOCOL_LIMITS } from '@exponetdb/contracts'
import { isJsonObject, type JsonValue, parseJson } from '@exponetdb/kernel'

/**
 * The signed release of the node agent that this Control Plane offers
 * ([ADR-0042 §3](../../../exponetdb-docs/01-architecture/adr/0042-agent-updates-through-exponetdb.md)),
 * read from a directory of the image: `manifest.json`, `manifest.json.sig` and
 * every file the manifest names under `files/<its sha256>`. The host checks the
 * signature and every digest; here they only decide what is served, so a
 * request can never name anything but a part of this one release.
 */

const MANIFEST_BYTES_MAX = 64 * 1024
const SIGNATURE_BYTES_MAX = 4096
const HEX_DIGEST = /^[0-9a-f]{64}$/

/** What a plan names of the offered release, and what it checks before a host is asked. */
export interface AgentRelease {
  readonly version: string
  /** The commit the release was built from. */
  readonly commit: string
  /** The protocol majors its agent speaks. */
  readonly protocolMajors: readonly number[]
  /** `sha256:<hex>` of the manifest: what an update job names. */
  readonly manifestDigest: string
  readonly download: AgentDownload
}

/**
 * SHA-256 (hex) of the files a new server downloads: the archive of each
 * architecture, the manifest, its signature. An architecture the manifest does
 * not list is `null`: only the line for a new server needs both.
 */
export interface AgentDownload {
  readonly amd64: string | null
  readonly arm64: string | null
  readonly manifest: string
  readonly signature: string
}

export interface AgentPackage extends AgentRelease {
  /** One piece of a part, or `undefined` for anything that is not in this release. */
  read(
    request: Pick<JobPackageRequest, 'part' | 'digest' | 'offset'>,
  ): Promise<JobPackageResponse | undefined>
}

async function openIfPresent(path: string): Promise<FileHandle | undefined> {
  try {
    return await open(path, 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

async function smallFile(path: string, max: number): Promise<Buffer | undefined> {
  const file = await openIfPresent(path)
  if (file === undefined) {
    return undefined
  }
  try {
    if ((await file.stat()).size > max) {
      throw new Error('agent package: a file is larger than allowed')
    }
    return await file.readFile()
  } finally {
    await file.close()
  }
}

/** What a manifest says of its release, and the sizes of the files it names, by digest. */
function contentOf(manifest: JsonValue): Omit<AgentRelease, 'manifestDigest' | 'download'> & {
  readonly sizes: ReadonlyMap<string, number>
  readonly archives: Pick<AgentDownload, 'amd64' | 'arm64'>
} {
  const damaged = () => new Error('agent package: the manifest cannot be read')
  if (!isJsonObject(manifest)) {
    throw damaged()
  }
  const { version, commit, protocolMajors, architectures } = manifest
  if (
    typeof version !== 'string' ||
    typeof commit !== 'string' ||
    !Array.isArray(protocolMajors) ||
    !isJsonObject(architectures ?? null)
  ) {
    throw damaged()
  }
  const sizes = new Map<string, number>()
  const archives = new Map<string, string>()
  for (const [name, archive] of Object.entries(architectures as Record<string, JsonValue>)) {
    const { files, sha256: digest } = isJsonObject(archive) ? archive : {}
    // The host refuses a manifest that lists an archive without its digest, too.
    if (!Array.isArray(files) || typeof digest !== 'string' || !HEX_DIGEST.test(digest)) {
      throw damaged()
    }
    archives.set(name, digest)
    for (const file of files) {
      const { sha256, size } = isJsonObject(file) ? file : {}
      if (
        typeof sha256 !== 'string' ||
        !HEX_DIGEST.test(sha256) ||
        typeof size !== 'number' ||
        !Number.isSafeInteger(size) ||
        size < 0
      ) {
        throw damaged()
      }
      sizes.set(sha256, size)
    }
  }
  if (archives.size === 0) {
    throw damaged()
  }
  return {
    version,
    commit,
    archives: { amd64: archives.get('amd64') ?? null, arm64: archives.get('arm64') ?? null },
    protocolMajors: protocolMajors.filter((m): m is number => typeof m === 'number'),
    sizes,
  }
}

function piece(bytes: Buffer, offset: number): JobPackageResponse | undefined {
  if (offset > bytes.length) {
    return undefined
  }
  const end = offset + NODE_PROTOCOL_LIMITS.packagePieceBytes
  return { size: bytes.length, data: bytes.subarray(offset, end).toString('base64url') }
}

/**
 * The release in `directory`; `undefined` when there is none. A release that
 * is there but cannot be read is an error, never "none".
 */
export async function loadAgentPackage(directory: string): Promise<AgentPackage | undefined> {
  const manifest = await smallFile(join(directory, 'manifest.json'), MANIFEST_BYTES_MAX)
  if (manifest === undefined) {
    return undefined
  }
  const signature = await smallFile(join(directory, 'manifest.json.sig'), SIGNATURE_BYTES_MAX)
  if (signature === undefined) {
    throw new Error('agent package: the signature is missing')
  }
  const parsed = parseJson(manifest.toString('utf8'))
  if (!parsed.ok) {
    throw new Error('agent package: the manifest is not JSON')
  }
  const { sizes, archives, ...release } = contentOf(parsed.value)
  for (const [hex, size] of sizes) {
    const found = await stat(join(directory, 'files', hex)).catch(() => undefined)
    if (found?.isFile() !== true || found.size !== size) {
      throw new Error(`agent package: the file ${hex} is missing or has another size`)
    }
  }
  const hexOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  const manifestDigest = `sha256:${hexOf(manifest)}`
  return {
    ...release,
    manifestDigest,
    download: { ...archives, manifest: hexOf(manifest), signature: hexOf(signature) },
    async read({ part, digest, offset }) {
      if (part !== 'file') {
        return digest === manifestDigest
          ? piece(part === 'manifest' ? manifest : signature, offset)
          : undefined
      }
      const hex = digest.slice('sha256:'.length)
      const size = sizes.get(hex)
      if (size === undefined || offset > size) {
        return undefined
      }
      const file = await openIfPresent(join(directory, 'files', hex))
      if (file === undefined) {
        throw new Error('agent package: a file of the manifest is missing')
      }
      try {
        const want = Math.min(NODE_PROTOCOL_LIMITS.packagePieceBytes, size - offset)
        const buffer = Buffer.alloc(want)
        let read = 0
        while (read < want) {
          const { bytesRead } = await file.read(buffer, read, want - read, offset + read)
          if (bytesRead === 0) {
            throw new Error('agent package: a file is shorter than the manifest says')
          }
          read += bytesRead
        }
        return { size, data: buffer.toString('base64url') }
      } finally {
        await file.close()
      }
    },
  }
}
