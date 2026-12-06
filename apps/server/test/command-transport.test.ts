import { describe, expect, it } from 'vitest'
import { runCommand } from '../src/commands/index.ts'

/**
 * SEC-07, REV-SEC R-04: a one-shot program warns like the roles when it
 * reaches a Control Store on another host without verified TLS, and is quiet
 * when plaintext is acknowledged. `0.0.0.0` is not a loopback name, so it is
 * classified as another host, yet the connection is refused at once (port 1),
 * so the command fails fast without any server.
 */
const url = ['postgres://exdb_serve:', 'not-a-real-password', '@0.0.0.0:1/exponetdb_control'].join(
  '',
)

async function run(env: Record<string, string>) {
  const err: string[] = []
  const out: string[] = []
  const code = await runCommand(['control-store', 'status'], {
    env: { EXPONETDB_CONTROL_STORE_URL: url, ...env },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
  })
  return { code, err: err.join(''), out: out.join('') }
}

describe('the Control Store transport warning of one-shot commands (R-04)', () => {
  it('warns once, with the reason and never the URL, when plaintext is not acknowledged', async () => {
    const { code, err } = await run({})
    expect(code).not.toBe(0)
    const warnings = err.split('\n').filter((l) => l.includes('startup.control_store_transport'))
    expect(warnings).toHaveLength(1)
    expect(JSON.parse(warnings[0] ?? '{}')).toMatchObject({
      level: 'warn',
      reason: 'control_store_plaintext',
    })
    expect(err).not.toContain('not-a-real-password')
  })

  it('is quiet when plaintext is acknowledged, and refuses to start under require', async () => {
    const quiet = await run({ EXPONETDB_CONTROL_STORE_TLS: 'disable' })
    expect(quiet.err).not.toContain('startup.control_store_transport')
    const strict = await run({ EXPONETDB_CONTROL_STORE_TLS: 'require' })
    expect(strict.code).toBe(2)
    expect(strict.err).toContain('EXPONETDB_CONTROL_STORE_URL')
    expect(strict.err).not.toContain('not-a-real-password')
  })
})
