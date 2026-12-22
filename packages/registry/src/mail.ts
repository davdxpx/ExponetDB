import { connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { resolvePublicAddress, type WebhookNetwork } from './webhook-fetch.ts'

/**
 * The worker's mail client (OD-21, option a): hands one plain text message to an SMTP server, any
 * provider's. TLS is not optional: from the first byte on port 465, by STARTTLS on port 587, with
 * the certificate checked against the host name; without it nothing is sent, neither the password
 * nor the text. The server's address is resolved, checked and pinned like a webhook's.
 */

export interface MailServer {
  readonly smtpHost: string
  readonly smtpPort: 465 | 587
  readonly username: string
  readonly password: string
  readonly from: string
  readonly to: readonly string[]
}

export interface MailMessage {
  /** The same for every attempt, so a receiver can tell a repetition. */
  readonly id: string
  readonly subject: string
  readonly text: string
  readonly atMs: number
}

/** What went wrong, as the closed code a delivery stores; never the server's words. */
export class MailRefused extends Error {
  override readonly name = 'MailRefused'
  readonly code: 'mail_tls' | 'mail_login' | 'mail_login_later' | 'mail_refused' | 'mail_later'
  constructor(code: MailRefused['code']) {
    super(code)
    this.code = code
  }
}

/** What became of a message the server took. */
export interface MailOutcome {
  /** Recipients the server refuses for good; the others get it. */
  readonly refused: number
  /** The places in the list of those it asks to try again later. */
  readonly later: readonly number[]
}

export type MailSender = (server: MailServer, message: MailMessage) => Promise<MailOutcome>

const base64Lines = (text: string) =>
  (
    Buffer.from(text, 'utf8')
      .toString('base64')
      .match(/.{1,76}/g) ?? []
  ).join('\r\n')

/** A header value as RFC 2047 encoded words, so no character of it can end the header. */
function encodedHeader(text: string): string {
  const words: string[] = []
  let word = ''
  for (const char of text) {
    // 39 bytes are 52 characters of base64: with its frame and the name the line stays under 78.
    if (Buffer.byteLength(word + char, 'utf8') > 39) {
      words.push(word)
      word = ''
    }
    word += char
  }
  words.push(word)
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ')
}

const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1)

export function mailSource(server: MailServer, message: MailMessage): string {
  return [
    `From: ExponetDB <${server.from}>`,
    `To: ${server.to.map((a) => `<${a}>`).join(',\r\n ')}`,
    `Subject: ${encodedHeader(message.subject)}`,
    `Date: ${new Date(message.atMs).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${message.id}@${domainOf(server.from)}>`,
    'Auto-Submitted: auto-generated',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(message.text),
    '',
  ].join('\r\n')
}

interface Reply {
  readonly code: number
  readonly lines: readonly string[]
}

/** Reads whole replies of a server, one per command. */
class Conversation {
  #buffer = ''
  #lines: string[] = []
  readonly #replies: Reply[] = []
  #waiting: { resolve: (r: Reply) => void; reject: (e: Error) => void } | undefined
  #failure: Error | undefined
  readonly #socket: Socket
  readonly #onData = (chunk: Buffer) => this.#read(chunk)

  constructor(socket: Socket) {
    this.#socket = socket
    socket.on('data', this.#onData)
    socket.on('error', (error) => this.fail(error))
    socket.on('close', () => this.fail(new Error('the connection ended')))
  }

  fail(error: Error): void {
    this.#failure ??= error
    this.#waiting?.reject(this.#failure)
    this.#waiting = undefined
  }

  /** Hands the socket on to TLS. Bytes that came before it would be read as if they were protected. */
  release(): Socket {
    this.#socket.off('data', this.#onData)
    if (this.#buffer !== '' || this.#lines.length > 0 || this.#replies.length > 0) {
      throw new MailRefused('mail_tls')
    }
    return this.#socket
  }

  #read(chunk: Buffer): void {
    this.#buffer += chunk.toString('latin1')
    if (this.#buffer.length > 65_536) {
      this.fail(new MailRefused('mail_refused'))
      return
    }
    for (;;) {
      const end = this.#buffer.indexOf('\n')
      if (end < 0) return
      const line = this.#buffer.slice(0, end).replace(/\r$/, '')
      this.#buffer = this.#buffer.slice(end + 1)
      const m = /^([2-5]\d\d)([ -]?)(.*)$/.exec(line)
      if (m === null || this.#lines.length > 100) {
        this.fail(new MailRefused('mail_refused'))
        return
      }
      this.#lines.push(m[3] ?? '')
      if (m[2] === '-') continue
      const reply = { code: Number(m[1]), lines: this.#lines }
      this.#lines = []
      const waiting = this.#waiting
      this.#waiting = undefined
      if (waiting === undefined) this.#replies.push(reply)
      else waiting.resolve(reply)
    }
  }

  reply(): Promise<Reply> {
    const ready = this.#replies.shift()
    if (ready !== undefined) return Promise.resolve(ready)
    if (this.#failure !== undefined) return Promise.reject(this.#failure)
    return new Promise((resolve, reject) => {
      this.#waiting = { resolve, reject }
    })
  }

  /** Sends a command and answers its reply; anything but `expected` ends the attempt. */
  async command(
    line: string,
    expected: number,
    refusal: 'mail_login' | 'mail_refused' | 'mail_tls',
  ) {
    this.#socket.write(`${line}\r\n`)
    return this.expect(expected, refusal)
  }

  async expect(expected: number, refusal: 'mail_login' | 'mail_refused' | 'mail_tls') {
    const reply = await this.reply()
    if (Math.floor(reply.code / 100) !== expected) {
      if (Math.floor(reply.code / 100) !== 4) throw new MailRefused(refusal)
      throw new MailRefused(refusal === 'mail_login' ? 'mail_login_later' : 'mail_later')
    }
    return reply
  }
}

async function converse(
  server: MailServer,
  message: MailMessage,
  network: WebhookNetwork | undefined,
  signal: AbortSignal,
): Promise<MailOutcome> {
  const pinned = await resolvePublicAddress(server.smtpHost, network)
  signal.throwIfAborted()
  const open: Socket[] = []
  const secured = (socket?: Socket) => {
    const tls = tlsConnect({
      ...(socket === undefined
        ? { host: pinned.address, family: pinned.family, port: pinned.port ?? server.smtpPort }
        : { socket }),
      servername: server.smtpHost,
      minVersion: 'TLSv1.2',
      ...(network?.ca === undefined ? {} : { ca: network.ca }),
    })
    open.push(tls)
    return tls
  }
  const close = () => {
    for (const socket of open) socket.destroy()
  }
  signal.addEventListener('abort', close, { once: true })
  try {
    const hello = `EHLO ${domainOf(server.from)}`
    let talk: Conversation
    if (server.smtpPort === 465) {
      talk = new Conversation(secured())
      await talk.expect(2, 'mail_refused')
    } else {
      const plain = netConnect({
        host: pinned.address,
        family: pinned.family,
        port: pinned.port ?? server.smtpPort,
      })
      open.push(plain)
      const before = new Conversation(plain)
      await before.expect(2, 'mail_refused')
      await before.command(hello, 2, 'mail_refused')
      await before.command('STARTTLS', 2, 'mail_tls')
      talk = new Conversation(secured(before.release()))
    }
    const features = (await talk.command(hello, 2, 'mail_refused')).lines.map((l) =>
      l.toUpperCase(),
    )
    const login = features.find((l) => l.startsWith('AUTH '))?.split(' ') ?? []
    const encoded = (text: string) => Buffer.from(text, 'utf8').toString('base64')
    if (login.includes('PLAIN')) {
      await talk.command(
        `AUTH PLAIN ${encoded(`\0${server.username}\0${server.password}`)}`,
        2,
        'mail_login',
      )
    } else if (login.includes('LOGIN')) {
      await talk.command('AUTH LOGIN', 3, 'mail_login')
      await talk.command(encoded(server.username), 3, 'mail_login')
      await talk.command(encoded(server.password), 2, 'mail_login')
    } else {
      throw new MailRefused('mail_login')
    }
    await talk.command(`MAIL FROM:<${server.from}>`, 2, 'mail_refused')
    // A deleted mailbox must not keep the message from the others.
    let refused = 0
    const later: number[] = []
    for (const [place, to] of server.to.entries()) {
      try {
        await talk.command(`RCPT TO:<${to}>`, 2, 'mail_refused')
      } catch (error) {
        if (!(error instanceof MailRefused)) throw error
        if (error.code === 'mail_later') later.push(place)
        else refused++
      }
    }
    if (refused + later.length === server.to.length) {
      throw new MailRefused(later.length > 0 ? 'mail_later' : 'mail_refused')
    }
    await talk.command('DATA', 3, 'mail_refused')
    // The body is base64 and the headers are ours, so no line starts with a dot.
    await talk.command(`${mailSource(server, message)}.`, 2, 'mail_refused')
    return { refused, later }
  } finally {
    signal.removeEventListener('abort', close)
    close()
  }
}

/** A sender with a limit for the whole conversation; tests substitute the resolver and the port. */
export function createMailSender(network?: WebhookNetwork): MailSender {
  return async (server, message) => {
    const signal = AbortSignal.timeout(network?.timeoutMs ?? 15_000)
    try {
      return await Promise.race([
        converse(server, message, network, signal),
        new Promise<never>((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true }),
        ),
      ])
    } catch (error) {
      if (signal.aborted) throw signal.reason
      const code = (error as { code?: unknown }).code
      if (
        typeof code === 'string' &&
        (code.startsWith('ERR_TLS') ||
          code.startsWith('ERR_SSL') ||
          code === 'EPROTO' ||
          /CERT|SIGNATURE|ISSUER/.test(code))
      ) {
        throw new MailRefused('mail_tls')
      }
      throw error
    }
  }
}

/** The production mail client. */
export const sendMail = createMailSender()
