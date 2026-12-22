import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { TEST_TARGETS_ENV, testTargets } from '@exponetdb/testkit'

/**
 * A certificate like the run's own (same CA, same key, same names) that ended yesterday. The run's
 * throwaway CA key lies beside the description file (`tooling/dev/targets.sh`).
 */
export function expiredServerCertificate(): string {
  const run = dirname(process.env[TEST_TARGETS_ENV] ?? '')
  const { serverName } = testTargets()
  const dir = mkdtempSync(join(tmpdir(), 'exdb-expired-'))
  const file = (name: string) => join(dir, name)
  const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'pipe' })
  try {
    writeFileSync(file('ext'), `subjectAltName=DNS:${serverName}\nextendedKeyUsage=serverAuth\n`)
    openssl(
      ...['req', '-new', '-key', join(run, 'server.key')],
      ...['-subj', `/CN=${serverName}`, '-out', file('csr')],
    )
    openssl(
      ...['x509', '-req', '-in', file('csr'), '-days', '-1', '-out', file('crt')],
      ...['-CA', join(run, 'ca.crt'), '-CAkey', join(run, 'ca.key')],
      ...['-CAserial', file('serial'), '-CAcreateserial', '-extfile', file('ext')],
    )
    return readFileSync(file('crt'), 'utf8')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
