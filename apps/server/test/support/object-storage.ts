import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { run } from './host-world.ts'

/**
 * An object storage that fails on purpose. It speaks the part of S3 that pgBackRest uses, like the
 * stand-in of the node's own drills (agent/node/internal/helper/storage_drill_test.go).
 */
export type StorageFault =
  /** Every connection ends without an answer. */
  | 'away'
  /** Nothing new can be stored. */
  | 'full'
  /** The access keys count for nothing any more. */
  | 'denied'

interface Stored {
  readonly data: Buffer
  readonly changed: Date
}

export class ObjectStorage {
  readonly bucket = 'drill'
  /** What the storage holds. */
  objects = new Map<string, Stored>()
  fault: StorageFault | undefined
  /** How long every answer takes. */
  delayMs = 0
  /** Files of backups that arrived, and ones that were refused for lack of space. */
  received = 0
  refused = 0
  /** Takes the storage away once this many files of a backup arrived. */
  awayAfter: number | undefined
  readonly #uploads = new Map<string, Map<number, Buffer>>()
  readonly #server: Server
  readonly caFile: string

  private constructor(server: Server, caFile: string) {
    this.#server = server
    this.caFile = caFile
    server.on(
      'request',
      (req, res) => void this.#answer(req, res).catch(() => req.socket.destroy()),
    )
  }

  static async start(dir: string): Promise<ObjectStorage> {
    const key = join(dir, 'storage.key')
    const cert = join(dir, 'storage.crt')
    await run('openssl', [
      ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'],
      ...['-days', '2', '-subj', '/CN=storage', '-addext', 'subjectAltName=IP:127.0.0.1'],
      ...['-keyout', key, '-out', cert],
    ])
    const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return new ObjectStorage(server, cert)
  }

  get port(): number {
    return (this.#server.address() as AddressInfo).port
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections()
    await new Promise((resolve) => this.#server.close(resolve))
  }

  /** The backups whose manifest lies here: what a restore could use. */
  held(): string[] {
    return [...this.objects.keys()]
      .flatMap((key) => /^repo\/backup\/[^/]+\/([^/]+)\/backup\.manifest$/.exec(key)?.[1] ?? [])
      .sort()
  }

  async #answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs))
    // The request is read to its end by now, so only its connection can be cut.
    if (this.fault === 'away') return void req.socket.destroy()
    const url = new URL(req.url ?? '/', 'https://storage')
    const q = url.searchParams
    const key = decodeURIComponent(url.pathname).replace(`/${this.bucket}`, '').replace(/^\//, '')
    const refuse = (status: number, code: string) =>
      void res.writeHead(status).end(`<Error><Code>${code}</Code></Error>`)
    if (this.fault === 'denied') return refuse(403, 'AccessDenied')
    if (this.fault === 'full' && (req.method === 'PUT' || q.has('uploads'))) {
      if (key.startsWith('repo/backup/')) this.refused++
      return refuse(403, 'QuotaExceeded')
    }
    const body = Buffer.concat(chunks)
    const id = q.get('uploadId') ?? ''
    const parts = this.#uploads.get(id)
    if (req.method === 'GET' && key === '') return void res.end(this.#list(q))
    if (req.method === 'POST' && q.has('delete')) {
      for (const [, name = ''] of body.toString().matchAll(/<Key>([^<]*)<\/Key>/g)) {
        this.objects.delete(name)
      }
      return void res.end('<DeleteResult></DeleteResult>')
    }
    if (req.method === 'POST' && q.has('uploads')) {
      const upload = String(this.#uploads.size + 1)
      this.#uploads.set(upload, new Map())
      return void res.end(
        `<InitiateMultipartUploadResult><UploadId>${upload}</UploadId></InitiateMultipartUploadResult>`,
      )
    }
    if (parts !== undefined && req.method === 'PUT') {
      const part = Number(q.get('partNumber'))
      parts.set(part, body)
      return void res.setHeader('ETag', `"${part}"`).end()
    }
    const store = (data: Buffer): boolean => {
      if (key.startsWith('repo/backup/')) {
        this.received++
        if (this.awayAfter !== undefined && this.received >= this.awayAfter) {
          this.awayAfter = undefined
          this.fault = 'away'
          req.socket.destroy()
          return false
        }
      }
      this.objects.set(key, { data, changed: new Date() })
      res.setHeader('ETag', `"${createHash('md5').update(data).digest('hex')}"`)
      return true
    }
    if (parts !== undefined && req.method === 'POST') {
      const whole = [...parts].sort(([a], [b]) => a - b).map(([, data]) => data)
      if (store(Buffer.concat(whole))) {
        res.end('<CompleteMultipartUploadResult><ETag>"x"</ETag></CompleteMultipartUploadResult>')
      }
      return
    }
    if (req.method === 'PUT') {
      if (store(body)) res.end()
      return
    }
    if (req.method === 'DELETE') {
      this.objects.delete(key)
      return void res.writeHead(204).end()
    }
    const found = this.objects.get(key)
    if (found === undefined) return refuse(404, 'NoSuchKey')
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    const from = Number(range?.[1] ?? 0)
    const to = range?.[2] ? Number(range[2]) + 1 : found.data.length
    const data = found.data.subarray(from, to)
    res.writeHead(range === null ? 200 : 206, {
      'Content-Length': data.length,
      'Last-Modified': found.changed.toUTCString(),
    })
    res.end(req.method === 'HEAD' ? undefined : data)
  }

  #list(q: URLSearchParams): string {
    const prefix = q.get('prefix') ?? ''
    const folders = new Set<string>()
    const files: string[] = []
    for (const [key, stored] of [...this.objects].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (!key.startsWith(prefix)) continue
      const slash = key.indexOf('/', prefix.length)
      if (q.has('delimiter') && slash >= 0) folders.add(key.slice(0, slash + 1))
      else {
        files.push(
          `<Contents><Key>${key}</Key><LastModified>${stored.changed.toISOString()}</LastModified>` +
            `<Size>${stored.data.length}</Size></Contents>`,
        )
      }
    }
    const common = [...folders].map((f) => `<CommonPrefixes><Prefix>${f}</Prefix></CommonPrefixes>`)
    return `<ListBucketResult><IsTruncated>false</IsTruncated>${files.join('')}${common.join('')}</ListBucketResult>`
  }
}
