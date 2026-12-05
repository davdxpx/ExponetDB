import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:tls'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createWebhookFetch, webhookStatusClass } from '../src/webhook-fetch.ts'

/**
 * REV-BG N-1: a webhook endpoint controls the status line of its answer. A raw TLS listener on
 * 127.0.0.1 answers what each test writes; the client resolves the synthetic name to a public
 * address (so the address policy passes as it would in production) and the connection to that
 * pinned address is sent to the listener. TLS verification stays on, against a test CA made with
 * OpenSSL at test time (no key material is committed).
 */
const NAME = 'hooks.webhook.test'
const PUBLIC_ADDRESS = '192.175.48.1'

function openssl(dir: string, args: string[]): void {
  execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' })
}

function certificates() {
  const dir = mkdtempSync(join(tmpdir(), 'exdb-webhook-'))
  try {
    const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes']
    openssl(dir, [
      'req',
      '-x509',
      ...ec,
      '-keyout',
      'ca.key',
      '-out',
      'ca.crt',
      '-days',
      '1',
      '-subj',
      '/CN=ExponetDB webhook test CA',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign',
    ])
    openssl(dir, ['req', ...ec, '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', `/CN=${NAME}`])
    writeFileSync(join(dir, 'ext.cnf'), `subjectAltName=DNS:${NAME}\nextendedKeyUsage=serverAuth\n`)
    openssl(dir, [
      'x509',
      '-req',
      '-in',
      'leaf.csr',
      '-CA',
      'ca.crt',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-out',
      'leaf.crt',
      '-days',
      '1',
      '-extfile',
      'ext.cnf',
    ])
    return {
      ca: readFileSync(join(dir, 'ca.crt'), 'utf8'),
      key: readFileSync(join(dir, 'leaf.key'), 'utf8'),
      cert: readFileSync(join(dir, 'leaf.crt'), 'utf8'),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

let server: Server
let port = 0
let ca = ''
let answer = ''

beforeAll(async () => {
  const c = certificates()
  ca = c.ca
  server = createServer({ key: c.key, cert: c.cert }, (socket) => {
    socket.on('error', () => undefined)
    socket.once('data', () => socket.end(answer))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const post = () =>
  createWebhookFetch({
    resolve: async () => [{ address: PUBLIC_ADDRESS, family: 4 }],
    dial: () => ({ address: '127.0.0.1', family: 4 }),
    ca,
    timeoutMs: 5_000,
  })(`https://${NAME}:${port}/hook`, { method: 'POST', body: '{}' })

describe('webhook answers an endpoint controls', () => {
  it('report a 2xx and a 5xx as their status number', async () => {
    answer = 'HTTP/1.1 204 No Content\r\nconnection: close\r\n\r\n'
    expect(await post()).toEqual({ status: 204 })
    answer = 'HTTP/1.1 503 Busy\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
    expect(await post()).toEqual({ status: 503 })
  })

  it('report a status of 999 as a number, never throwing outside the promise', async () => {
    const uncaught: unknown[] = []
    const onUncaught = (e: unknown) => uncaught.push(e)
    process.on('uncaughtException', onUncaught)
    try {
      answer = 'HTTP/1.1 999 Odd\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
      const result = await post()
      expect(result).toEqual({ status: 999 })
      expect(webhookStatusClass(result.status)).toBe('http_invalid')
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })

  it('reject a malformed status line as an error of the promise', async () => {
    const uncaught: unknown[] = []
    const onUncaught = (e: unknown) => uncaught.push(e)
    process.on('uncaughtException', onUncaught)
    try {
      for (const line of [
        'HTTP/1.1 abc Nope\r\n\r\n',
        'HTTP/1.1 20 Short\r\n\r\n',
        'garbage\r\n\r\n',
        'HTTP/1.1 1000 Long\r\n\r\n',
      ]) {
        answer = line
        await expect(post(), line).rejects.toBeInstanceOf(Error)
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })

  it('still refuses a special address after resolution', async () => {
    await expect(
      createWebhookFetch({
        resolve: async () => [{ address: '127.0.0.1', family: 4 }],
        ca,
      })(`https://${NAME}:${port}/hook`, { method: 'POST', body: '{}' }),
    ).rejects.toMatchObject({ name: 'WebhookAddressRefused' })
  })
})

describe('webhook status classes', () => {
  it('store a class, never the exact status, and a class of its own for invalid ones', () => {
    expect(webhookStatusClass(200)).toBeNull()
    expect(webhookStatusClass(299)).toBeNull()
    expect(webhookStatusClass(101)).toBe('http_1xx')
    expect(webhookStatusClass(302)).toBe('http_3xx')
    expect(webhookStatusClass(404)).toBe('http_4xx')
    expect(webhookStatusClass(599)).toBe('http_5xx')
    for (const s of [0, 99, 600, 999, -1, 200.5, Number.NaN, '200', undefined]) {
      expect(webhookStatusClass(s), String(s)).toBe('http_invalid')
    }
  })
})
