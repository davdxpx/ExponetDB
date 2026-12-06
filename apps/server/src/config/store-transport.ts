import { isIP } from 'node:net'
import { parse } from 'pg-connection-string'

/**
 * How the `pg` driver will reach the Control Store for a connection string
 * (SEC-07, REV-SEC R-03). The URL is read with the driver's own parser
 * (`pg-connection-string`, the version `pg` uses), so the answer follows
 * what the driver does and not a second reading of the URL: the last of a
 * repeated parameter wins, a `host` query parameter overrides the
 * authority, `ssl=true` and `sslnegotiation=direct` turn TLS on, and in
 * this driver `prefer`, `require` and `verify-ca` verify the certificate
 * and the name like `verify-full` unless `uselibpqcompat=true` gives them
 * libpq's weaker meaning.
 *
 * - `local`: a Unix socket or a literal loopback address (`localhost`,
 *   `127.0.0.0/8`, `::1`), never a name that merely starts with `127.`;
 * - `verified`: TLS that checks the certificate and the server name;
 * - `unverified`: TLS that skips either check;
 * - `plaintext`: no TLS.
 *
 * Certificate and key files are not read here (`sslcert`, `sslkey`,
 * `sslrootcert` only switch TLS on); the driver reads them when it connects.
 */
export type StoreTransportClass = 'local' | 'verified' | 'unverified' | 'plaintext'

const FILE_PARAMETERS = ['sslcert', 'sslkey', 'sslrootcert'] as const

export function classifyStoreTransport(connectionString: string): StoreTransportClass {
  const url = new URL(connectionString)
  const files = FILE_PARAMETERS.some((name) => url.searchParams.has(name))
  for (const name of FILE_PARAMETERS) url.searchParams.delete(name)
  const parsed = parse(url.toString())
  const host = parsed.host ?? ''
  if (host.startsWith('/') || isLoopbackHost(host)) {
    return 'local'
  }
  let ssl: unknown = parsed.ssl
  if (files && (ssl === undefined || ssl === null)) ssl = {}
  if (ssl === undefined || ssl === null || ssl === false) {
    return 'plaintext'
  }
  if (ssl === true) {
    return 'verified'
  }
  if (typeof ssl === 'object') {
    const options = ssl as { rejectUnauthorized?: unknown; checkServerIdentity?: unknown }
    return options.rejectUnauthorized === false || options.checkServerIdentity !== undefined
      ? 'unverified'
      : 'verified'
  }
  return 'plaintext'
}

/** A literal loopback address: `localhost`, an IPv4 address in 127.0.0.0/8, or `::1`. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (bare.toLowerCase() === 'localhost') return true
  if (isIP(bare) === 4) return bare.split('.')[0] === '127'
  if (isIP(bare) === 6) return bare === '::1' || /^(0{1,4}:){7}0{0,3}1$/.test(bare)
  return false
}
