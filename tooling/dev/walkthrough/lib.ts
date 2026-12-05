/**
 * Shared helpers of the walkthrough lab (README.md in this directory):
 * where its state lives, the identities file, an HTTP session that behaves
 * like the Web App (cookie jar, CSRF header, exact Origin), a software
 * passkey, TOTP codes, and loading Playwright.
 *
 * Development only. No third-party import, so `login.ts` and the scripts
 * that use it run under Node 24 (type stripping) and Bun alike. Everything
 * here talks to the lab's `http://localhost:<port>` and nothing else.
 */
import {
  createHash,
  createHmac,
  createPrivateKey,
  createSign,
  generateKeyPairSync,
  randomBytes,
} from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO = resolve(HERE, '..', '..', '..')
export const STATE_DIR = process.env['EXDB_WALK_STATE'] ?? join(REPO, '.exdb-walkthrough')
export const LAB = process.env['EXDB_WALK_LAB'] ?? 'walk'
export const IDENTITIES_FILE = join(STATE_DIR, 'identities.json')
export const STACK_FILE = join(STATE_DIR, 'stack.json')

// ----- the identities file -----

/** A passkey in the shape of CDP `WebAuthn.addCredential` (standard base64). */
export interface StoredPasskey {
  readonly credentialId: string
  readonly privateKey: string
  readonly userHandle: string
  readonly rpId: string
}

export interface Identity {
  readonly name: string
  readonly email: string
  readonly displayName: string
  readonly role: string
  readonly scope: string
  readonly identityId: string
  readonly password: string
  readonly totpSecret: string
  readonly passkey: StoredPasskey
  readonly recoveryCodes: readonly string[]
}

export interface IdentitiesFile {
  readonly origin: string
  readonly identities: Record<string, Identity>
}

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

export function writePrivateJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

export function readIdentities(): IdentitiesFile {
  const file = readJson<IdentitiesFile>(IDENTITIES_FILE)
  if (file === undefined) {
    throw new Error(`no ${IDENTITIES_FILE}: run tooling/dev/walkthrough/up.sh first`)
  }
  return file
}

/** One identity by name (`owner`, `admin`, `developer`, `viewer`) or email. */
export function identity(who: string): Identity & { readonly origin: string } {
  const file = readIdentities()
  const found = file.identities[who] ?? Object.values(file.identities).find((i) => i.email === who)
  if (found === undefined) {
    throw new Error(
      `no identity ${who} in ${IDENTITIES_FILE} (known: ${Object.keys(file.identities).join(', ')})`,
    )
  }
  return { ...found, origin: file.origin }
}

// ----- TOTP (RFC 6238: SHA-1, 6 digits, 30 s, as packages/auth/src/credentials/totp.ts) -----

function base32Decode(text: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of text.replace(/[\s=]/g, '').toUpperCase()) {
    const index = alphabet.indexOf(ch)
    if (index < 0) throw new Error('the TOTP secret is not base32')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export function totpAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', base32Decode(secret)).update(counter).digest()
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000
  return String(code).padStart(6, '0')
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * A TOTP code no other caller has used: the server accepts the current step
 * and one either side, but each step only once per factor (replay
 * protection). The last step used per identity is kept in a file under a
 * lock, so parallel agents never present the same code; when the three
 * acceptable steps are used up, this waits for the next one.
 */
export async function nextTotp(who: string, secret: string): Promise<string> {
  const lock = join(STATE_DIR, `totp-${who}.lock`)
  const file = join(STATE_DIR, `totp-${who}.step`)
  for (let i = 0; ; i++) {
    let fd: number | undefined
    try {
      fd = openSync(lock, 'wx', 0o600)
    } catch {
      if (i > 400) rmSync(lock, { force: true })
      await sleep(50)
      continue
    }
    try {
      const now = Math.floor(Date.now() / 30_000)
      const last = Number(readJson<number>(file) ?? 0)
      const step = Math.max(now - 1, last + 1)
      if (step <= now + 1) {
        writeFileSync(file, String(step), { mode: 0o600 })
        return totpAt(secret, step)
      }
    } finally {
      closeSync(fd)
      rmSync(lock, { force: true })
    }
    await sleep(1000)
  }
}

// ----- a software passkey (ES256, `none` attestation, discoverable) -----

type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>

function cborHead(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n])
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n])
  if (n < 0x10000) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff])
  const b = Buffer.alloc(5)
  b[0] = (major << 5) | 26
  b.writeUInt32BE(n, 1)
  return b
}

function cbor(v: Cbor): Buffer {
  if (typeof v === 'number') return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v)
  if (typeof v === 'string')
    return Buffer.concat([cborHead(3, Buffer.byteLength(v)), Buffer.from(v)])
  if (v instanceof Uint8Array) return Buffer.concat([cborHead(2, v.length), Buffer.from(v)])
  const parts = [cborHead(5, v.size)]
  for (const [k, value] of v) parts.push(cbor(k), cbor(value))
  return Buffer.concat(parts)
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest()
const b64u = (data: Uint8Array) => Buffer.from(data).toString('base64url')
// Flags: user present, user verified, backup eligible and backed up (a synced passkey).
const FLAGS = 0x01 | 0x04 | 0x08 | 0x10

/**
 * The signature counter of an assertion: deciseconds since 2026-01-01. A
 * passkey here is shared by every agent signing in as the same person (the
 * server rejects a counter that does not grow), so a time-based counter keeps
 * them apart without coordination; Chrome's virtual authenticator starts at
 * the same value and counts up from it (`login.ts`).
 */
let lastCounter = 0
export function timeCounter(): number {
  // Strictly growing within a process too: two assertions in the same 100 ms would tie.
  lastCounter = Math.max(Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / 100), lastCounter + 1)
  return lastCounter
}

/** Registers a new passkey for `userId` (base64url, from the enrollment options). */
export function createPasskey(
  userId: string,
  challenge: string,
  origin: string,
): { passkey: StoredPasskey; credential: unknown } {
  const rpId = new URL(origin).hostname
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = publicKey.export({ format: 'jwk' })
  const id = randomBytes(32)
  const cose = new Map<Cbor, Cbor>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, Buffer.from(String(jwk.x), 'base64url')],
    [-3, Buffer.from(String(jwk.y), 'base64url')],
  ])
  const authData = Buffer.concat([
    sha256(rpId),
    Buffer.from([FLAGS | 0x40]),
    Buffer.alloc(4),
    Buffer.alloc(16),
    Buffer.from([0, id.length]),
    id,
    cbor(cose),
  ])
  const attestation = cbor(
    new Map<Cbor, Cbor>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ]),
  )
  const clientData = JSON.stringify({
    type: 'webauthn.create',
    challenge,
    origin,
    crossOrigin: false,
  })
  return {
    passkey: {
      credentialId: id.toString('base64'),
      privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
      userHandle: Buffer.from(userId, 'base64url').toString('base64'),
      rpId,
    },
    credential: {
      id: b64u(id),
      rawId: b64u(id),
      type: 'public-key',
      response: {
        clientDataJSON: b64u(Buffer.from(clientData)),
        attestationObject: b64u(attestation),
        transports: ['internal', 'hybrid'],
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    },
  }
}

/** A WebAuthn assertion of a stored passkey for a challenge (sign-in or re-authentication). */
export function assertPasskey(passkey: StoredPasskey, challenge: string, origin: string): unknown {
  const counter = Buffer.alloc(4)
  counter.writeUInt32BE(timeCounter())
  const authData = Buffer.concat([sha256(passkey.rpId), Buffer.from([FLAGS]), counter])
  const clientData = Buffer.from(
    JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }),
  )
  const key = createPrivateKey({
    key: Buffer.from(passkey.privateKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  const signature = createSign('SHA256')
    .update(Buffer.concat([authData, sha256(clientData)]))
    .sign(key)
  const id = b64u(Buffer.from(passkey.credentialId, 'base64'))
  return {
    id,
    rawId: id,
    type: 'public-key',
    response: {
      clientDataJSON: b64u(clientData),
      authenticatorData: b64u(authData),
      signature: b64u(signature),
      userHandle: b64u(Buffer.from(passkey.userHandle, 'base64')),
    },
    clientExtensionResults: {},
    authenticatorAttachment: 'platform',
  }
}

// ----- an HTTP session like the Web App's -----

export interface Reply {
  readonly status: number
  // biome-ignore lint/suspicious/noExplicitAny: a parsed JSON body, read by each caller.
  readonly body: any
  readonly text: string
  readonly headers: Headers
}

/**
 * A browser-like session over HTTP: keeps the `__Host-` cookies, sends the
 * exact Origin and the CSRF header on every mutation (sessions.ts), and a
 * fixed desktop user agent (a session is bound to a coarse device label).
 */
export class Session {
  readonly origin: string
  readonly jar = new Map<string, string>()
  constructor(origin: string) {
    this.origin = origin
  }

  async call(method: string, path: string, body?: unknown): Promise<Reply> {
    const headers: Record<string, string> = {
      'user-agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
      accept: 'application/json',
    }
    if (this.jar.size > 0) headers['cookie'] = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ')
    if (method !== 'GET') {
      headers['origin'] = this.origin
      const csrf = this.jar.get('__Host-exdb_csrf')
      if (csrf !== undefined) headers['x-csrf-token'] = csrf
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await fetch(`${this.origin}${path}`, {
      method,
      headers,
      redirect: 'manual',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(';')[0] ?? ''
      const at = pair.indexOf('=')
      const name = pair.slice(0, at)
      if (/max-age=0/i.test(line) || pair.slice(at + 1) === '') this.jar.delete(name)
      else this.jar.set(name, pair.slice(at + 1))
    }
    const text = await response.text()
    let parsed: unknown
    try {
      parsed = text.length === 0 ? undefined : JSON.parse(text)
    } catch {
      parsed = undefined
    }
    return { status: response.status, body: parsed, text, headers: response.headers }
  }

  /** Like `call`, but throws unless the status is one of `ok`. */
  async must(method: string, path: string, body?: unknown, ok: number[] = [200, 201, 202]) {
    const r = await this.call(method, path, body)
    if (!ok.includes(r.status)) {
      throw new Error(`${method} ${path}: HTTP ${r.status} ${r.text.slice(0, 600)}`)
    }
    return r
  }

  /** Signs in with the stored passkey (no TOTP step is used up). */
  async signInWithPasskey(passkey: StoredPasskey): Promise<void> {
    await this.#ceremony('/auth/login/passkey', passkey)
  }

  /** A fresh proof of presence for sensitive actions (re-authentication with the passkey). */
  async reauth(passkey: StoredPasskey): Promise<void> {
    await this.#ceremony('/auth/reauth/passkey', passkey)
  }

  /**
   * One passkey ceremony, tried once more after a refused assertion: another
   * process signing in as the same person can have used the same counter in
   * the same 100 ms (`timeCounter`), which the server refuses as not growing.
   */
  async #ceremony(path: string, passkey: StoredPasskey): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const options = await this.must('POST', `${path}/options`, {})
      const r = await this.call('POST', path, {
        credential: assertPasskey(passkey, options.body.challenge, this.origin),
      })
      if (r.status === 200) return
      if (attempt >= 2 || r.body?.code !== 'AUTH_CHALLENGE_INVALID') {
        throw new Error(`POST ${path}: HTTP ${r.status} ${r.text.slice(0, 600)}`)
      }
      await sleep(250)
    }
  }
}

/** A signed-in HTTP session of a walkthrough identity (passkey sign-in). */
export async function sessionOf(who: string): Promise<Session> {
  const id = identity(who)
  const session = new Session(id.origin)
  await session.signInWithPasskey(id.passkey)
  return session
}

// ----- Playwright -----

/** The parts of Playwright these helpers use (structural, so no type dependency on it). */
export interface CdpLike {
  send(method: string, params?: object): Promise<unknown>
}
export interface LocatorLike {
  waitFor(options?: object): Promise<void>
  count(): Promise<number>
}
export interface PageLike {
  goto(url: string, options?: object): Promise<unknown>
  url(): string
  fill(selector: string, value: string): Promise<void>
  click(selector: string, options?: object): Promise<void>
  waitForSelector(selector: string, options?: object): Promise<unknown>
  waitForURL(url: string | RegExp | ((url: URL) => boolean), options?: object): Promise<void>
  waitForLoadState(
    state?: 'load' | 'domcontentloaded' | 'networkidle',
    options?: object,
  ): Promise<void>
  locator(selector: string): LocatorLike
  screenshot(options?: { path?: string; fullPage?: boolean }): Promise<Buffer>
  context(): ContextLike
}
export interface ContextLike {
  newCDPSession(page: PageLike): Promise<CdpLike>
  newPage(): Promise<PageLike>
  close(): Promise<void>
}
export interface BrowserLike {
  newContext(options?: object): Promise<ContextLike>
  close(): Promise<void>
}
export interface PlaywrightLike {
  readonly chromium: {
    launch(options?: object): Promise<BrowserLike>
    executablePath(): string
  }
}

/** Chromium binaries tried when the loaded Playwright's own build is not installed. */
const CHROMIUM_FALLBACKS = ['/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium_headless_shell']

/**
 * Loads Playwright: `EXDB_PLAYWRIGHT` (a package directory) if set, else the
 * `playwright` package wherever Node resolves it, else the repository's pinned
 * `playwright-core` (apps/server devDependency, installed by `bun install`).
 *
 * The browser: `EXDB_CHROMIUM` (a Chrome or Chromium binary) if set, else the
 * Chromium build that belongs to the loaded Playwright if it is installed
 * (`playwright-core/cli.js install chromium`), else the cloud container's
 * preinstalled Chromium under /opt/pw-browsers. A newer Chromium speaks the
 * CDP subset these helpers use (pages, screenshots, virtual WebAuthn).
 */
export function loadPlaywright(): PlaywrightLike {
  const require = createRequire(import.meta.url)
  const candidates = [
    process.env['EXDB_PLAYWRIGHT'],
    'playwright',
    join(REPO, 'apps', 'server', 'node_modules', 'playwright-core'),
  ]
  let loaded: PlaywrightLike | undefined
  for (const c of candidates) {
    if (c === undefined) continue
    try {
      loaded = require(c) as PlaywrightLike
      break
    } catch {
      // the next candidate
    }
  }
  if (loaded === undefined) {
    throw new Error(
      'Playwright not found: run `bun install` (pins playwright-core) or set EXDB_PLAYWRIGHT',
    )
  }
  const pw = loaded
  const own = (() => {
    try {
      return pw.chromium.executablePath()
    } catch {
      return ''
    }
  })()
  const binary =
    process.env['EXDB_CHROMIUM'] ??
    (own !== '' && existsSync(own) ? undefined : CHROMIUM_FALLBACKS.find((f) => existsSync(f)))
  if (binary === undefined) return pw
  return {
    chromium: {
      executablePath: () => binary,
      launch: (options: object = {}) => pw.chromium.launch({ executablePath: binary, ...options }),
    },
  }
}
