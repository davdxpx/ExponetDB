import { lookup as dnsLookup } from 'node:dns'
import { request } from 'node:https'
import { isIP } from 'node:net'

/**
 * The worker's webhook client (REV-BG F-5): the endpoint's host is resolved here, every address
 * is checked against the special ranges (loopback, private, link-local, CGNAT, metadata,
 * documentation, multicast, unspecified; IPv4 and IPv6, also IPv4 embedded in IPv6), and the
 * connection goes to the checked address (the lookup returns it, so a DNS answer that changes
 * between check and connect cannot redirect it). TLS still verifies the host name. Redirects are
 * never followed; only the status is reported.
 */
export class WebhookAddressRefused extends Error {
  override readonly name = 'WebhookAddressRefused'
}

function v4(address: string): number[] | undefined {
  const parts = address.split('.').map((p) => Number(p))
  return parts.length === 4 && parts.every((p) => Number.isInteger(p) && p >= 0 && p <= 255)
    ? parts
    : undefined
}

function v4Refused(address: string): boolean {
  const p = v4(address)
  if (p === undefined) return true
  const [a = 0, b = 0, c = 0] = p
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  )
}

/** The 16-bit groups of an IPv6 address, or undefined. */
function v6Groups(address: string): number[] | undefined {
  let text = address.toLowerCase()
  const zone = text.indexOf('%')
  if (zone >= 0) text = text.slice(0, zone)
  let tail: number[] = []
  const lastColon = text.lastIndexOf(':')
  const maybeV4 = text.slice(lastColon + 1)
  if (maybeV4.includes('.')) {
    const p = v4(maybeV4)
    if (p === undefined) return undefined
    tail = [((p[0] ?? 0) << 8) | (p[1] ?? 0), ((p[2] ?? 0) << 8) | (p[3] ?? 0)]
    text = `${text.slice(0, lastColon + 1)}0:0`
  }
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const parse = (s: string) => (s === '' ? [] : s.split(':').map((g) => Number.parseInt(g, 16)))
  const head = parse(halves[0] ?? '')
  const rest = halves.length === 2 ? parse(halves[1] ?? '') : []
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0
  const groups = [...head, ...Array<number>(Math.max(0, fill)).fill(0), ...rest]
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) {
    return undefined
  }
  if (tail.length === 2) {
    groups[6] = tail[0] ?? 0
    groups[7] = tail[1] ?? 0
  }
  return groups
}

function v6Refused(address: string): boolean {
  const g = v6Groups(address)
  if (g === undefined) return true
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g
  const embedded = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) {
    // ::, ::1, IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible addresses.
    if (g5 === 0xffff) return v4Refused(embedded)
    return true
  }
  if (g0 === 0x64 && g1 === 0xff9b) return v4Refused(embedded) // NAT64
  if ((g0 & 0xfe00) === 0xfc00) return true // unique local
  if ((g0 & 0xffc0) === 0xfe80) return true // link-local
  if ((g0 & 0xff00) === 0xff00) return true // multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true // documentation
  if (g0 === 0x2002) return true // 6to4 (may embed any IPv4)
  if (g0 === 0x2001 && g1 === 0) return true // Teredo
  return false
}

/** Whether an address is one a webhook may never reach. */
export function webhookAddressRefused(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return v4Refused(address)
  if (family === 6) return v6Refused(address)
  return true
}

/**
 * Posts once to a webhook endpoint, refusing special addresses, connecting to the checked
 * address, following no redirect; answers a `Response` with the status only.
 */
export function webhookFetch(url: string, init: RequestInit): Promise<Response> {
  const target = new URL(url)
  if (target.protocol !== 'https:' || isIP(target.hostname.replace(/^\[|\]$/g, '')) !== 0) {
    return Promise.reject(new WebhookAddressRefused('only https to a host name'))
  }
  const timeoutMs = 10_000
  return new Promise((resolve, reject) => {
    const req = request(
      {
        protocol: 'https:',
        hostname: target.hostname,
        port: target.port === '' ? 443 : Number(target.port),
        path: `${target.pathname}${target.search}`,
        method: init.method ?? 'POST',
        headers: Object.fromEntries(new Headers(init.headers).entries()),
        servername: target.hostname,
        lookup: (hostname, options, callback) => {
          dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
            if (error !== null) {
              callback(error, '', 4)
              return
            }
            const list = Array.isArray(addresses) ? addresses : []
            if (list.length === 0 || list.some((a) => webhookAddressRefused(a.address))) {
              callback(new WebhookAddressRefused('the host resolves to a refused address'), '', 4)
              return
            }
            const first = list[0]
            if (first === undefined) {
              callback(new WebhookAddressRefused('no address'), '', 4)
              return
            }
            if ((options as { all?: boolean }).all === true) {
              ;(callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(
                null,
                [{ address: first.address, family: first.family }],
              )
            } else {
              callback(null, first.address, first.family)
            }
          })
        },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(new Response(null, { status: res.statusCode ?? 599 })))
        res.on('error', reject)
      },
    )
    req.setTimeout(timeoutMs, () =>
      req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })),
    )
    req.on('error', reject)
    const body = init.body
    if (typeof body === 'string') req.write(body)
    req.end()
  })
}
