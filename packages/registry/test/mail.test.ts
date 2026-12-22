import { type AddressInfo, createServer, type Server, type Socket } from 'node:net'
import { TLSSocket } from 'node:tls'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createMailSender, type MailServer, mailSource } from '../src/mail.ts'
import { mailWords } from '../src/mail-words.ts'
import { certificates } from './support/tls.ts'

/**
 * The mail client against a small SMTP server of this test on 127.0.0.1. The name resolves to a
 * public address, so the address policy passes as in production, and the connection to it is sent
 * to the listener. TLS verification stays on, against a CA made at test time.
 */
const NAME = 'smtp.mail.test'
const PUBLIC_ADDRESS = '192.175.48.1'
const LOGIN = ['mail', 'password'].join('-')

let certs: ReturnType<typeof certificates>
let server: Server
let port = 0
/** What the server does otherwise: a reply per command verb, or a missing answer. */
let answers: Record<string, string | null> = {}
let implicitTls = true
let login = 'PLAIN LOGIN'
let seen: { command: string; secure: boolean }[] = []
let mail = ''
const sockets = new Set<Socket>()

function talk(socket: Socket, secure: boolean) {
  let buffer = ''
  let inData = false
  const say = (text: string) => socket.write(`${text}\r\n`)
  const onData = (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    for (;;) {
      const end = inData ? buffer.indexOf('\r\n.\r\n') : buffer.indexOf('\r\n')
      if (end < 0) return
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + (inData ? 5 : 2))
      if (inData) {
        inData = false
        mail = line
        say(answers['BODY'] ?? '250 taken')
        continue
      }
      seen.push({ command: line, secure })
      const verb = line.split(/[ :]/)[0]?.toUpperCase() ?? ''
      const other = answers[line] ?? answers[verb]
      if (other === null) continue
      if (other !== undefined) {
        say(other)
        if (verb !== 'STARTTLS') continue
      }
      if (verb === 'EHLO') say(`250-${NAME}\r\n250-AUTH ${login}\r\n250 8BITMIME`)
      else if (verb === 'STARTTLS') {
        if (other !== undefined && !other.startsWith('220')) continue
        if (other === undefined) say('220 go ahead')
        socket.off('data', onData)
        secured(socket)
        return
      } else if (verb === 'DATA') {
        inData = true
        say('354 go on')
      } else if (verb === 'AUTH') say(line === 'AUTH LOGIN' ? '334 VXNlcm5hbWU6' : '235 welcome')
      else if (verb === 'MAIL' || verb === 'RCPT') say('250 fine')
      // The two lines of AUTH LOGIN are bare base64.
      else say(line === Buffer.from(LOGIN).toString('base64') ? '235 welcome' : '334 UGFzc3dvcmQ6')
    }
  }
  socket.on('data', onData)
}

function secured(socket: Socket, greeting?: string) {
  const tls = new TLSSocket(socket, { isServer: true, key: certs.key, cert: certs.cert })
  tls.on('error', () => undefined)
  talk(tls, true)
  if (greeting !== undefined) tls.write(greeting)
}

beforeAll(async () => {
  certs = certificates(NAME)
  server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => undefined)
    if (implicitTls) secured(socket, `220 ${NAME}\r\n`)
    else {
      socket.write(`220 ${NAME}\r\n`)
      talk(socket, false)
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

afterEach(() => {
  answers = {}
  implicitTls = true
  login = 'PLAIN LOGIN'
  seen = []
  mail = ''
})

afterAll(async () => {
  for (const socket of sockets) socket.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const settings = (smtpPort: 465 | 587 = 465): MailServer => ({
  smtpHost: NAME,
  smtpPort,
  username: 'alerts',
  password: LOGIN,
  from: 'alerts@example.test',
  to: ['one@example.test', 'two@example.test'],
})

const send = (smtpPort: 465 | 587 = 465, network: { ca?: string; address?: string } = {}) => {
  implicitTls = smtpPort === 465
  return createMailSender({
    resolve: async () => [{ address: network.address ?? PUBLIC_ADDRESS, family: 4 }],
    dial: () => ({ address: '127.0.0.1', family: 4, port }),
    ca: network.ca ?? certs.ca,
    timeoutMs: 1_500,
  })(settings(smtpPort), {
    id: 'ndl_1',
    subject: 'Größer: the backup storage of "db" cannot be read.',
    text: 'First line\n.\nlast line',
    atMs: Date.UTC(2026, 11, 22, 14, 0, 0),
  })
}

const header = (name: string) =>
  new RegExp(`^${name}: (.*(?:\\r\\n .*)*)`, 'm').exec(mail)?.[1]?.replaceAll('\r\n ', ' ')

describe('the mail client', () => {
  it.each([465, 587] as const)('sends login and message only inside TLS on port %i', async (p) => {
    await send(p)
    const clear = seen.filter((s) => !s.secure).map((s) => s.command)
    expect(clear).toEqual(p === 465 ? [] : ['EHLO example.test', 'STARTTLS'])
    expect(seen.filter((s) => s.command.startsWith('RCPT')).map((s) => s.command)).toEqual([
      'RCPT TO:<one@example.test>',
      'RCPT TO:<two@example.test>',
    ])
    expect(header('Message-ID')).toBe('<ndl_1@example.test>')
    expect(header('Date')).toBe('Tue, 22 Dec 2026 14:00:00 +0000')
    const subject = (header('Subject') ?? '')
      .split(' ')
      .map((w) => Buffer.from(/^=\?UTF-8\?B\?(.*)\?=$/.exec(w)?.[1] ?? '', 'base64').toString())
      .join('')
    expect(subject).toBe('Größer: the backup storage of "db" cannot be read.')
    const body = mail.slice(mail.indexOf('\r\n\r\n') + 4)
    expect(Buffer.from(body, 'base64').toString()).toBe('First line\n.\nlast line')
  })

  it('logs in with AUTH LOGIN where PLAIN is missing', async () => {
    login = 'LOGIN'
    await send()
    expect(mail).not.toBe('')
  })

  it('sends nothing without STARTTLS, with a foreign certificate, or to a refused address', async () => {
    answers = { STARTTLS: '502 not here' }
    await expect(send(587)).rejects.toMatchObject({ code: 'mail_tls' })
    // Text that arrived before TLS would be read as if TLS had protected it.
    answers = { STARTTLS: '220 go ahead\r\n250 injected' }
    await expect(send(587)).rejects.toMatchObject({ code: 'mail_tls' })
    const foreign = certificates('other.mail.test').ca
    answers = {}
    for (const p of [465, 587] as const) {
      await expect(send(p, { ca: foreign })).rejects.toMatchObject({ code: 'mail_tls' })
    }
    await expect(send(465, { address: '10.0.0.5' })).rejects.toMatchObject({
      name: 'WebhookAddressRefused',
    })
    expect(seen.some((s) => /AUTH|MAIL|DATA/.test(s.command))).toBe(false)
    expect(mail).toBe('')
  })

  it.each([
    [{ AUTH: '535 no' }, 'mail_login'],
    [{ AUTH: '454 too many logins' }, 'mail_login_later'],
    [{ MAIL: '550 no' }, 'mail_refused'],
    [{ RCPT: '550 nobody' }, 'mail_refused'],
    [{ RCPT: '451 later' }, 'mail_later'],
    [{ BODY: '554 spam' }, 'mail_refused'],
    [{ EHLO: 'hello' }, 'mail_refused'],
  ])('names the failure %j without the words of the server', async (other, code) => {
    answers = other
    const error = await send().catch((e: unknown) => e)
    expect(error).toMatchObject({ name: 'MailRefused', code, message: code })
  })

  it('sends to the others when one recipient is refused, and says so', async () => {
    answers = { 'RCPT TO:<one@example.test>': '550 no such mailbox' }
    await expect(send()).resolves.toEqual({ refused: 1, later: [] })
    expect(mail).not.toBe('')
    answers = { 'RCPT TO:<two@example.test>': '452 mailbox full' }
    await expect(send()).resolves.toEqual({ refused: 0, later: [1] })
  })

  it('gives up on a server that does not answer', async () => {
    answers = { MAIL: null }
    await expect(send()).rejects.toMatchObject({ name: 'TimeoutError' })
  })

  it('keeps every header on lines of its own, whatever the subject says', () => {
    const source = mailSource(settings(), {
      id: 'ndl_1',
      subject: `x\r\nBcc: other@example.test\r\n${'long '.repeat(40)}`,
      text: 'x',
      atMs: 0,
    })
    expect(source).not.toMatch(/^Bcc/m)
    for (const line of source.split('\r\n')) expect(line.length).toBeLessThanOrEqual(78)
  })
})

describe('the words of a mail', () => {
  const alert = {
    alertId: 'alr_01M94098XTDH9Y470FYR9P3A2T',
    code: 'backup_storage_unreadable',
    severity: 'critical',
    title: 'The backup storage cannot be read.',
    cause: 'The last check failed.',
    consequence: 'New backups may fail.',
    nextStep: 'Check the storage.',
    openedAt: '2026-12-22T14:00:00.000Z',
    resolvedAt: null,
  }

  it('say what happened, what follows and what to do', () => {
    const words = mailWords('alert.opened', { alert })
    expect(words.subject).toBe('[ExponetDB] Critical: The backup storage cannot be read.')
    expect(words.text).toContain('What happened: The last check failed.')
    expect(words.text).toContain('What follows: New backups may fail.')
    expect(words.text).toContain('Next step: Check the storage.')
    const over = mailWords('alert.resolved', {
      alert: { ...alert, resolvedAt: '2026-12-22T14:05:00.000Z' },
    })
    expect(over.subject).toBe('[ExponetDB] Over: The backup storage cannot be read.')
    expect(over.text).toContain('was over at 2026-12-22T14:05:00.000Z')
  })

  it('list the facts of every other event', () => {
    const words = mailWords('notify.channel_changed', {
      event: 'notify.channel_changed',
      deliveryId: 'ndl_1',
      change: 'created',
      endpointHost: null,
    })
    expect(words.subject).toBe('[ExponetDB] A notification channel was added or changed.')
    expect(words.text).toContain('change: created')
    expect(words.text).not.toMatch(/deliveryId|endpointHost/)
  })
})
