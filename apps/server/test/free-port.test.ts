import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { describe, expect, it } from 'vitest'
import { freePort } from './support/free-port.ts'

const RANGE = '/proc/sys/net/ipv4/ip_local_port_range'

describe('freePort', () => {
  it('gives ports the system does not give out by itself, each once', async () => {
    const from = existsSync(RANGE) ? Number(readFileSync(RANGE, 'utf8').split(/\s+/)[0]) : 49_152
    const ports: number[] = []
    for (let i = 0; i < 20; i++) ports.push(await freePort())
    expect(new Set(ports).size).toBe(20)
    expect(Math.min(...ports)).toBeGreaterThan(1024)
    expect(Math.max(...ports)).toBeLessThan(from)
  })

  it('leaves out a port that is taken', async () => {
    const taken = createServer().listen((await freePort()) + 1, '127.0.0.1')
    await once(taken, 'listening')
    const address = taken.address()
    try {
      expect(address).toMatchObject({ port: expect.any(Number) })
      expect(await freePort()).not.toBe((address as { port: number }).port)
    } finally {
      taken.close()
    }
  })
})
