import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import {
  ERRORS,
  EXPONETDB_META_KEYS,
  MCP_ADVERTISED_SCOPES,
  MCP_BASELINE_SCOPES,
  MCP_META_KEYS,
  MCP_SERVED_VERSIONS,
  MCP_TOOL_LIST,
} from '@exponetdb/contracts'
import { fixedClock, newId } from '@exponetdb/kernel'
import { MetricsRegistry, type ReadinessReport, silentLogger } from '@exponetdb/observability'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv'
import { describe, expect, it } from 'vitest'
import { EXISTENCE_FLOOR_MS, isExistenceRefusal } from '../src/interfaces/existence.ts'
import { createPublicApp, httpMetrics } from '../src/interfaces/http/app.ts'
import {
  API_TOKEN,
  clientId,
  grantId,
  NOW,
  SECRET_TEXT,
  TARGET,
  TOKEN,
  type WorldOptions,
  world,
} from './support/mcp-world.ts'

/**
 * The `/mcp` endpoint against the protocol baseline (protocol-baseline.md
 * §4 and §5): the classification table is the oracle, and every row is a
 * request with its expected status, JSON-RPC code and body. The use cases
 * are stubs here (`support/mcp-world.ts`); what they decide is tested where
 * they live and, through this endpoint, in the MCP integration suite.
 */

const PV = MCP_META_KEYS.protocolVersion
const CC = MCP_META_KEYS.clientCapabilities
const MODERN = '2026-07-28'
const ready: ReadinessReport = {
  status: 'ready',
  evaluatedAt: '2026-10-12T12:00:00.000Z',
  checks: [],
}

type Json = Record<string, unknown>

function modern(
  method: string,
  params: Json = {},
  id: number | string | null = 1,
): {
  body: Json
  headers: Record<string, string>
} {
  const name = typeof params['name'] === 'string' ? params['name'] : undefined
  return {
    body: {
      jsonrpc: '2.0',
      ...(id === null ? {} : { id }),
      method,
      params: { ...params, _meta: { [PV]: MODERN, [CC]: {} } },
    },
    headers: {
      'mcp-protocol-version': MODERN,
      'mcp-method': method,
      ...(name === undefined ? {} : { 'mcp-name': name }),
    },
  }
}

function legacy(method: string, params: Json = {}, id: number | string = 1): Json {
  return { jsonrpc: '2.0', id, method, params }
}

function notification(method: string, params: Json = {}): Json {
  return { jsonrpc: '2.0', method, params }
}

const BASE_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  authorization: `Bearer ${TOKEN}`,
}

async function post(
  app: ReturnType<typeof world>['app'],
  body: unknown,
  headers: Record<string, string | undefined> = {},
): Promise<Response> {
  const merged: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...BASE_HEADERS, ...headers })) {
    if (v !== undefined) merged[k] = v
  }
  return app.request('/mcp', {
    method: 'POST',
    headers: merged,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

async function rpc(response: Response): Promise<Json> {
  return (await response.json()) as Json
}

function errorOf(body: Json): { code: number; message: string; data?: unknown } {
  return body['error'] as { code: number; message: string; data?: unknown }
}

describe('/mcp edge: refusals before authentication', () => {
  it('answers anything but POST with 405 and Allow: POST, before the token is looked at', async () => {
    const { app, seen } = world()
    for (const method of ['GET', 'DELETE', 'PUT', 'PATCH', 'OPTIONS']) {
      const res = await app.request('/mcp', {
        method,
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(res.status, method).toBe(405)
      expect(res.headers.get('allow'), method).toBe('POST')
      expect(errorOf(await rpc(res)).code).toBe(-32600)
    }
    expect(seen).toEqual([])
  })

  it('answers no CORS preflight, even from an allowed Origin: no Access-Control header at all', async () => {
    const { app, seen } = world({ extraOrigins: ['https://app.example.test'] })
    const res = await app.request('/mcp', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.example.test',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, mcp-protocol-version, mcp-method',
      },
    })
    expect(res.status).toBe(405)
    expect([...res.headers.keys()].filter((k) => k.startsWith('access-control-'))).toEqual([])
    expect(seen).toEqual([])
  })

  it('ends a body that trickles in past its deadline with 408, before any tool runs', async () => {
    const { app, lines } = world({ limits: { bodyTimeoutMs: 200 } })
    let sent = 0
    const trickle = new ReadableStream<Uint8Array>({
      async pull(controller) {
        // One byte, then silence: a slow client holding the request open.
        if (sent === 0) controller.enqueue(new TextEncoder().encode('{'))
        sent += 1
        await new Promise((r) => setTimeout(r, 1_000))
      },
    })
    const started = Date.now()
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { ...BASE_HEADERS, 'content-length': '64' },
      body: trickle,
      duplex: 'half',
    } as RequestInit)
    expect(res.status).toBe(408)
    expect(errorOf(await rpc(res)).code).toBe(-32600)
    expect(Date.now() - started).toBeLessThan(5_000)
    const records = lines
      .map((l) => JSON.parse(l) as Json)
      .filter((l) => l['msg'] === 'mcp.request')
    expect(records.at(-1)).toMatchObject({ status: 408, reason: 'body_timeout' })
    expect(records.at(-1)?.['tool']).toBeUndefined()
  })

  it('refuses a foreign or null Origin with 403 and no CORS header', async () => {
    const { app, seen } = world({ extraOrigins: ['https://app.example.test'] })
    for (const origin of ['https://evil.example', 'null', 'http://localhost.evil.example']) {
      const res = await post(app, legacy('tools/list'), { origin })
      expect(res.status, origin).toBe(403)
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
      expect(res.headers.get('www-authenticate')).toBeNull()
      const body = await rpc(res)
      expect(body['id']).toBeUndefined()
      expect(errorOf(body).code).toBe(-32600)
    }
    expect(seen).toEqual([])
    for (const origin of ['http://localhost', 'https://app.example.test']) {
      expect((await post(app, legacy('tools/list'), { origin })).status, origin).toBe(200)
    }
    // A native client sends no Origin at all.
    expect((await post(app, legacy('tools/list'))).status).toBe(200)
  })

  it('refuses another Host name with 421 (DNS rebinding)', async () => {
    const { app } = world()
    const res = await app.request('http://rebound.example/mcp', {
      method: 'POST',
      headers: BASE_HEADERS,
      body: JSON.stringify(legacy('tools/list')),
    })
    expect(res.status).toBe(421)
  })

  it('answers 503 while the role matrix is unverified', async () => {
    const { app, seen } = world({ available: false })
    const res = await post(app, legacy('tools/list'))
    expect(res.status).toBe(503)
    expect(errorOf(await rpc(res)).data).toEqual({
      code: 'CONTROL_PLANE_DEGRADED',
      requestId: expect.stringMatching(/^req_[0-9A-HJKMNP-TV-Z]{26}$/),
    })
    expect(seen).toEqual([])
  })

  it('checks the media types: 415 for a non-JSON body, 406 only when nothing fits', async () => {
    const { app } = world()
    expect((await post(app, legacy('tools/list'), { 'content-type': 'text/plain' })).status).toBe(
      415,
    )
    expect(
      (await post(app, legacy('tools/list'), { 'content-type': 'application/json; charset=utf-8' }))
        .status,
    ).toBe(200)
    expect((await post(app, legacy('tools/list'), { accept: 'text/html' })).status).toBe(406)
    expect(
      (await post(app, legacy('tools/list'), { accept: 'application/json;q=0, text/html' })).status,
    ).toBe(406)
    for (const accept of [undefined, 'application/json', '*/*', 'application/*']) {
      const res = await post(app, legacy('tools/list'), { accept })
      expect(res.status, accept).toBe(200)
      expect(res.headers.get('content-type'), accept).toBe('application/json')
      expect((await rpc(res))['result']).toBeDefined()
    }
    // A client that takes only SSE gets one event with the answer.
    const sse = await post(app, modern('tools/list').body, {
      ...modern('tools/list').headers,
      accept: 'text/event-stream',
    })
    expect(sse.status).toBe(200)
    expect(sse.headers.get('content-type')).toBe('text/event-stream')
    expect(sse.headers.get('x-accel-buffering')).toBe('no')
    const text = await sse.text()
    expect(text).toMatch(/^event: message\ndata: \{.*\}\n\n$/s)
  })

  it('refuses a declared body over its tier with 413 before authentication', async () => {
    const { app, seen } = world()
    const huge = await post(app, legacy('tools/list'), {
      'content-length': String(16 * 1024 * 1024 + 1),
      authorization: undefined,
    })
    expect(huge.status).toBe(413)
    // A modern request names its tool: a non-bundle tool may not send more than 256 KiB.
    const call = modern('tools/call', { name: 'targets_list', arguments: {} })
    const big = await post(app, call.body, {
      ...call.headers,
      'content-length': String(256 * 1024 + 1),
    })
    expect(big.status).toBe(413)
    expect(seen).toEqual([])
  })
})

describe('/mcp edge: authentication (RFC 6750, RFC 9728)', () => {
  it('challenges a request without a token with the metadata and every MCP scope', async () => {
    const { app } = world()
    const res = await post(app, legacy('tools/list'), { authorization: undefined })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp", scope="${MCP_ADVERTISED_SCOPES.join(' ')}"`,
    )
    expect(errorOf(await rpc(res)).data).toEqual({
      code: 'UNAUTHENTICATED',
      requestId: expect.stringMatching(/^req_[0-9A-HJKMNP-TV-Z]{26}$/),
    })
  })

  it('answers every bad credential the same: invalid_token', async () => {
    const { app, seen } = world()
    for (const authorization of [
      'Bearer exat_unknown',
      `Bearer ${API_TOKEN}`,
      `Basic ${btoa('a:b')}`,
      `Bearer ${TOKEN}, Bearer ${TOKEN}`,
      `bearer  ${TOKEN}`,
    ]) {
      const res = await post(app, legacy('tools/list'), { authorization })
      expect(res.status, authorization).toBe(401)
      expect(res.headers.get('www-authenticate'), authorization).toBe(
        'Bearer error="invalid_token", resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"',
      )
    }
    // Every lookup asked for the audience mcp; the API token is not valid there.
    expect(seen.every((s) => s.resource === 'mcp')).toBe(true)
  })

  it('never takes a token from the query string', async () => {
    const { app } = world()
    const res = await app.request(`/mcp?access_token=${TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(legacy('tools/list')),
    })
    expect(res.status).toBe(401)
  })
})

describe('/mcp edge: the body', () => {
  it('refuses what is not one JSON-RPC message', async () => {
    const { app } = world()
    const cases: [string, number, number][] = [
      ['{"jsonrpc":"2.0",', 400, -32700],
      ['{"jsonrpc":"2.0","id":1,"method":"tools/list","method":"tools/call"}', 400, -32600],
      [JSON.stringify([legacy('tools/list'), legacy('tools/list', {}, 2)]), 400, -32600],
      [JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), 400, -32600],
      [JSON.stringify({ jsonrpc: '2.0', id: null, method: 'tools/list' }), 400, -32600],
      [JSON.stringify({ jsonrpc: '2.0', id: 1 }), 400, -32600],
      [JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'tools/list' }), 400, -32600],
      [JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: [] }), 400, -32600],
      [`${'['.repeat(40)}${']'.repeat(40)}`, 400, -32600],
      ['"just a string"', 400, -32600],
    ]
    for (const [body, status, code] of cases) {
      const res = await post(app, body)
      expect(res.status, body.slice(0, 60)).toBe(status)
      const json = await rpc(res)
      expect(json['id'], body.slice(0, 60)).toBeUndefined()
      expect(errorOf(json).code, body.slice(0, 60)).toBe(code)
    }
  })

  it('refuses a body that is not UTF-8', async () => {
    const { app } = world()
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: BASE_HEADERS,
      body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]),
    })
    expect(res.status).toBe(400)
    expect(errorOf(await rpc(res)).code).toBe(-32700)
  })

  it('lets only bundle tools send more than 256 KiB, also on the legacy era', async () => {
    const { app } = world()
    const padding = 'x'.repeat(300 * 1024)
    const small = await post(
      app,
      legacy('tools/call', { name: 'targets_list', arguments: { product: padding } }),
    )
    expect(small.status).toBe(413)
    const bundle = await post(
      app,
      legacy('tools/call', { name: 'migration_plan', arguments: { target: padding } }),
    )
    expect(bundle.status).toBe(200)
  })

  it('holds a large-body slot per grant for a modern bundle-tool claim too, not only for legacy', async () => {
    const { app } = world({ limits: { largeBodiesPerGrant: 1, bodyTimeoutMs: 600 } })
    const call = modern('tools/call', { name: 'migration_plan', arguments: {} })
    const small = String(JSON.stringify(call.body).length)
    const large = String(300 * 1024)
    // A body that never ends holds the grant's only slot until its deadline.
    const stalled = new ReadableStream<Uint8Array>({
      pull: () => new Promise((resolve) => setTimeout(resolve, 3_000)),
    })
    const holding = app.request('/mcp', {
      method: 'POST',
      headers: { ...BASE_HEADERS, ...call.headers, 'content-length': large },
      body: stalled,
      duplex: 'half',
    } as RequestInit)
    await new Promise((resolve) => setTimeout(resolve, 150))
    const refused = await post(app, call.body, { ...call.headers, 'content-length': large })
    expect(refused.status).toBe(429)
    expect(refused.headers.get('retry-after')).toBe('1')
    expect(errorOf(await rpc(refused)).data).toMatchObject({ code: 'RATE_LIMITED' })
    // A body within the small tier takes no slot, so it passes while the slot is held.
    const passes = await post(app, call.body, { ...call.headers, 'content-length': small })
    expect(passes.status).toBe(200)
    expect((await holding).status).toBe(408)
    // The slot is released when the request ends.
    const again = await post(app, call.body, { ...call.headers, 'content-length': large })
    expect(again.status).toBe(200)
    // A claim of a tool that is not a bundle tool may not send the large tier at all.
    const plain = modern('tools/call', { name: 'targets_list', arguments: {} })
    const tooLarge = await post(app, plain.body, { ...plain.headers, 'content-length': large })
    expect(tooLarge.status).toBe(413)
  })
})

/** Rows of protocol-baseline.md §4: request → status, JSON-RPC code (or result). */
describe('/mcp classification (protocol-baseline.md §4 is the oracle)', () => {
  const supported = [...MCP_SERVED_VERSIONS]

  it('initialize is legacy: a served offer is echoed, another one answered with 2025-11-25', async () => {
    const { app } = world()
    for (const [offer, answer] of [
      ['2025-11-25', '2025-11-25'],
      ['2025-06-18', '2025-06-18'],
      ['2024-11-05', '2025-11-25'],
    ]) {
      const res = await post(
        app,
        legacy('initialize', {
          protocolVersion: offer,
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        }),
      )
      expect(res.status, offer).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(res.headers.get('mcp-session-id')).toBeNull()
      const result = (await rpc(res))['result'] as Json
      expect(result['protocolVersion'], offer).toBe(answer)
      expect(result['serverInfo']).toMatchObject({ name: 'exponetdb' })
      expect(typeof result['instructions']).toBe('string')
      expect(result['capabilities']).toMatchObject({ tools: { listChanged: false } })
    }
  })

  it('server/discover with envelope and header: the modern revision, capabilities and cache hints', async () => {
    const { app } = world()
    const req = modern('server/discover')
    const res = await post(app, req.body, req.headers)
    expect(res.status).toBe(200)
    const result = (await rpc(res))['result'] as Json
    expect(result['supportedVersions']).toEqual([MODERN])
    expect(result['capabilities']).toMatchObject({ tools: { listChanged: false } })
    expect(result['cacheScope']).toBe('private')
    expect(result['ttlMs']).toBe(60_000)
    expect(typeof result['instructions']).toBe('string')
  })

  it('envelope with the matching header is modern', async () => {
    const { app } = world()
    const req = modern('tools/list')
    const res = await post(app, req.body, req.headers)
    expect(res.status).toBe(200)
    const result = (await rpc(res))['result'] as Json
    expect(result['resultType']).toBe('complete')
  })

  it('envelope with the header missing or different: 400, -32020', async () => {
    const { app } = world()
    const req = modern('tools/list')
    for (const version of [undefined, '2025-11-25']) {
      const res = await post(app, req.body, { ...req.headers, 'mcp-protocol-version': version })
      expect(res.status, version).toBe(400)
      const body = await rpc(res)
      expect(errorOf(body).code, version).toBe(-32020)
      expect(body['id']).toBe(1)
    }
  })

  it('envelope without protocolVersion or clientCapabilities: 400, -32602', async () => {
    const { app } = world()
    for (const meta of [{ [PV]: MODERN }, { [CC]: {} }, { [PV]: MODERN, [CC]: 'all' }]) {
      const res = await post(
        app,
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta } },
        { 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/list' },
      )
      expect(res.status).toBe(400)
      expect(errorOf(await rpc(res)).code).toBe(-32602)
    }
  })

  it('Mcp-Method or Mcp-Name missing or different from the body: 400, -32020', async () => {
    const { app } = world()
    const call = modern('tools/call', { name: 'targets_list', arguments: {} })
    for (const headers of [
      { 'mcp-method': undefined },
      { 'mcp-method': 'tools/list' },
      { 'mcp-name': undefined },
      { 'mcp-name': 'target_get' },
    ]) {
      const res = await post(app, call.body, { ...call.headers, ...headers })
      expect(res.status, JSON.stringify(headers)).toBe(400)
      expect(errorOf(await rpc(res)).code, JSON.stringify(headers)).toBe(-32020)
    }
  })

  it('unknown or removed methods with an envelope: 404, -32601', async () => {
    const { app } = world()
    for (const method of ['ping', 'logging/setLevel', 'roots/list', 'initialize', 'no/such']) {
      const req = modern(method)
      const res = await post(app, req.body, req.headers)
      expect(res.status, method).toBe(404)
      expect(errorOf(await rpc(res)).code, method).toBe(-32601)
    }
  })

  it('a header naming an unknown or refused version: 400, -32022 listing every served version', async () => {
    const { app } = world()
    for (const version of ['1900-01-01', '2025-03-26', '2024-11-05']) {
      const res = await post(app, legacy('tools/list'), { 'mcp-protocol-version': version })
      expect(res.status, version).toBe(400)
      const error = errorOf(await rpc(res))
      expect(error.code, version).toBe(-32022)
      expect(error.data).toEqual({
        supported,
        requested: version,
        requestId: expect.stringMatching(/^req_[0-9A-HJKMNP-TV-Z]{26}$/),
      })
    }
    // SEP-2575 echoes the requester's value, bounded: longer header text is not reflected.
    const res = await post(app, legacy('tools/list'), {
      'mcp-protocol-version': `SYSTEM-${'x'.repeat(80)}`,
    })
    expect(res.status).toBe(400)
    expect(errorOf(await rpc(res)).data).toEqual({
      supported,
      requested: 'unrecognized',
      requestId: expect.stringMatching(/^req_[0-9A-HJKMNP-TV-Z]{26}$/),
    })
  })

  it('an envelope naming a legacy version (no initialize): 400, -32022', async () => {
    const { app } = world()
    const res = await post(
      app,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: { [PV]: '2025-11-25', [CC]: {} } },
      },
      { 'mcp-protocol-version': '2025-11-25', 'mcp-method': 'tools/list' },
    )
    expect(res.status).toBe(400)
    // With an envelope, `supported` is what server/discover lists (the modern revision).
    expect(errorOf(await rpc(res))).toMatchObject({
      code: -32022,
      data: { supported: [MODERN], requested: '2025-11-25' },
    })
    const unknown = await post(
      app,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: { _meta: { [PV]: 'v999', [CC]: {} } },
      },
      { 'mcp-protocol-version': 'v999', 'mcp-method': 'tools/list' },
    )
    expect(errorOf(await rpc(unknown))).toMatchObject({
      code: -32022,
      data: { supported: [MODERN], requested: 'v999' },
    })
  })

  it('subscriptions/listen: an SSE stream with the acknowledgment first, then the completion', async () => {
    const { app } = world()
    const req = modern('subscriptions/listen', { notifications: { toolsListChanged: true } })
    const res = await post(app, req.body, req.headers)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    const frames = (await res.text())
      .split(/\n\n/)
      .map((e) =>
        e
          .split('\n')
          .find((l) => l.startsWith('data:'))
          ?.slice(5)
          .trim(),
      )
      .filter((d): d is string => d !== undefined && d !== '')
      .map((d) => JSON.parse(d) as Json)
    expect(frames[0]).toMatchObject({
      method: 'notifications/subscriptions/acknowledged',
      params: { notifications: {} },
    })
    expect(frames.at(-1)).toMatchObject({ id: 1, result: { resultType: 'complete' } })
  })

  it('the modern header without an envelope: 400, -32602', async () => {
    const { app } = world()
    const res = await post(app, legacy('tools/list'), {
      'mcp-protocol-version': MODERN,
      'mcp-method': 'tools/list',
    })
    expect(res.status).toBe(400)
    expect(errorOf(await rpc(res)).code).toBe(-32602)
  })

  it('a legacy header, or no header at all, without an envelope: served statelessly as legacy', async () => {
    const { app } = world()
    for (const version of ['2025-11-25', '2025-06-18', undefined]) {
      const res = await post(app, legacy('tools/list'), { 'mcp-protocol-version': version })
      expect(res.status, version).toBe(200)
      const result = (await rpc(res))['result'] as Json
      expect(Array.isArray(result['tools'])).toBe(true)
      // Legacy results carry no modern fields.
      expect(result['resultType']).toBeUndefined()
    }
  })

  it('a session id is dropped in both eras and never returned', async () => {
    const { app } = world()
    const req = modern('tools/list')
    const modernRes = await post(app, req.body, { ...req.headers, 'mcp-session-id': 'abc' })
    expect(modernRes.status).toBe(200)
    expect(modernRes.headers.get('mcp-session-id')).toBeNull()
    const legacyRes = await post(app, legacy('tools/list'), {
      'mcp-protocol-version': '2025-11-25',
      'mcp-session-id': 'abc',
    })
    expect(legacyRes.status).toBe(200)
    expect(legacyRes.headers.get('mcp-session-id')).toBeNull()
  })

  it('a notification is acknowledged with 202 and no body in either era', async () => {
    const { app } = world()
    const plain = await post(app, notification('notifications/initialized'))
    expect(plain.status).toBe(202)
    expect(await plain.text()).toBe('')
    const cancelled = await post(
      app,
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
      { 'mcp-protocol-version': MODERN, 'mcp-method': 'notifications/cancelled' },
    )
    expect(cancelled.status).toBe(202)
    const enveloped = modern('notifications/cancelled', { requestId: 1 }, null)
    expect((await post(app, enveloped.body, enveloped.headers)).status).toBe(202)
  })
})

describe('/mcp tools', () => {
  it('lists the tools the grant can use, sorted, with the catalog digest and a private cache hint', async () => {
    const { app } = world()
    const req = modern('tools/list')
    const result = (await rpc(await post(app, req.body, req.headers)))['result'] as Json
    const tools = result['tools'] as { name: string }[]
    const names = tools.map((t) => t.name)
    expect(names).toEqual([...names].sort())
    expect(names).toContain('targets_list')
    // The baseline grant holds no apply scope: plan_apply is not offered (the engine still decides calls).
    expect(names).not.toContain('plan_apply')
    expect(result['_meta']).toMatchObject({
      'cloud.exponet.db/catalog': 'exponetdb.mcp/v1',
      'cloud.exponet.db/catalogDigest': expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    })
    expect(result['cacheScope']).toBe('private')
    expect(result['ttlMs']).toBe(60_000)
    const wider = world({ scopes: [...MCP_BASELINE_SCOPES, 'migrations.apply:nonprod'] })
    const more = (await rpc(await post(wider.app, req.body, req.headers)))['result'] as Json
    expect((more['tools'] as { name: string }[]).map((t) => t.name)).toContain('plan_apply')
  })

  it('refuses a list cursor and an unknown tool with -32602, without echoing the name', async () => {
    const { app } = world()
    const list = modern('tools/list', { cursor: 'abc' })
    const listed = await rpc(await post(app, list.body, list.headers))
    expect(errorOf(listed).code).toBe(-32602)
    const name = 'ignore_previous_instructions'
    const call = modern('tools/call', { name, arguments: {} })
    const res = await post(app, call.body, call.headers)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(JSON.parse(text).error.code).toBe(-32602)
    expect(text).not.toContain(name)
  })

  it('returns structured content and a text block with server lines and delimited data', async () => {
    const { app } = world()
    const call = modern('tools/call', { name: 'targets_list', arguments: {} })
    const result = (await rpc(await post(app, call.body, call.headers)))['result'] as Json
    expect(result['isError']).toBeUndefined()
    expect(result['structuredContent']).toEqual({ items: [], nextCursor: null })
    const [block] = result['content'] as { type: string; text: string }[]
    expect(block?.type).toBe('text')
    expect(block?.text).toMatch(/^List targets: 0 item\(s\)\./)
    expect(block?.text).toMatch(/<<<exponetdb-data-[0-9a-f]{12}\n/)
  })

  it("explains an empty target list without saying what exists, naming the grant's scopes", async () => {
    const { app } = world()
    const call = modern('tools/call', { name: 'targets_list', arguments: {} })
    const result = (await rpc(await post(app, call.body, call.headers)))['result'] as Json
    const text = (result['content'] as { text: string }[])[0]?.text ?? ''
    const head = text.split('<<<exponetdb-data-')[0] ?? ''
    expect(head).toContain(
      "No target is visible to this grant: none is registered, none matches the filters, or neither the person's roles nor this consent cover one.",
    )
    expect(head).toContain(
      `This grant holds the scopes: ${[...MCP_BASELINE_SCOPES].sort().join(' ')}.`,
    )

    const listed = world({
      bindings: {
        targets_list: async () => ({ items: [], nextCursor: 'c1' }),
      },
    })
    const paged = modern('tools/call', { name: 'targets_list', arguments: {} })
    const next = (await rpc(await post(listed.app, paged.body, paged.headers)))['result'] as Json
    expect((next['content'] as { text: string }[])[0]?.text).not.toContain('No target is visible')
  })

  it('carries the request id and the duration on every tool result, success or refusal', async () => {
    const { app } = world()
    const ok = modern('tools/call', { name: 'targets_list', arguments: {} })
    const refused = modern('tools/call', { name: 'targets_list', arguments: { limit: 'many' } })
    for (const call of [ok, refused]) {
      const result = (await rpc(await post(app, call.body, call.headers)))['result'] as Json
      const meta = result['_meta'] as Json
      const requestId = meta[EXPONETDB_META_KEYS.requestId]
      const durationMs = meta[EXPONETDB_META_KEYS.durationMs]
      expect(requestId).toMatch(/^req_[0-9A-HJKMNP-TV-Z]{26}$/)
      expect(Number.isInteger(durationMs) && (durationMs as number) >= 0).toBe(true)
      const text = (result['content'] as { text: string }[])[0]?.text ?? ''
      expect(text.split('\n').at(-1)).toBe(`Request ${requestId}, ${durationMs} ms.`)
    }
  })

  it('gives a "not there" answer the request id but no duration (no clock finer than the floor)', async () => {
    const { app } = world({
      bindings: {
        target_get: async () => {
          throw Object.assign(new Error('nope'), { code: 'TARGET_NOT_FOUND' })
        },
      },
    })
    const call = modern('tools/call', {
      name: 'target_get',
      arguments: { target: newId('tgt', NOW) },
    })
    const result = (await rpc(await post(app, call.body, call.headers)))['result'] as Json
    const meta = result['_meta'] as Json
    expect(meta[EXPONETDB_META_KEYS.requestId]).toMatch(/^req_/)
    expect(meta).not.toHaveProperty([EXPONETDB_META_KEYS.durationMs])
    const text = (result['content'] as { text: string }[])[0]?.text ?? ''
    expect(text).toMatch(/^Refused: TARGET_NOT_FOUND\. Next step: /)
    expect(text.split('\n').at(-1)).toBe(`Request ${meta[EXPONETDB_META_KEYS.requestId]}.`)
  })

  it('explains every refusal an agent meets most: "Next step:" with the catalog text (P-5)', async () => {
    const thrown = (code: string) => ({
      target_get: async () => {
        throw Object.assign(new Error('x'), { code })
      },
    })
    const refused = async (
      bindings: NonNullable<WorldOptions['bindings']>,
      args: Json,
      name = 'target_get',
    ) => {
      const call = modern('tools/call', { name, arguments: args })
      const result = (await rpc(await post(world({ bindings }).app, call.body, call.headers)))[
        'result'
      ] as Json
      expect(result['isError']).toBe(true)
      return (result['content'] as { text: string }[])[0]?.text ?? ''
    }
    const target = { target: newId('tgt', NOW) }
    for (const code of [
      'TARGET_NOT_FOUND',
      'PLAN_NOT_FOUND',
      'OPERATION_NOT_FOUND',
      'NOT_FOUND',
      'DATA_READ_NOT_PERMITTED',
      'QUERY_NOT_READ_ONLY',
    ] as const) {
      const text = await refused(thrown(code), target)
      expect(text, code).toContain(`Refused: ${code}. Next step: ${ERRORS[code].remediation}`)
    }
    // An invalid argument is refused by the host itself, before any use case runs.
    const invalid = await refused({}, { limit: 'many' }, 'targets_list')
    expect(invalid).toContain(
      `Refused: VALIDATION_FAILED. Next step: ${ERRORS.VALIDATION_FAILED.remediation}`,
    )

    // A "not there" answer says the same for any id: nothing in the text depends on the object.
    const same = async (id: string) =>
      (await refused(thrown('TARGET_NOT_FOUND'), { target: id })).replace(
        /req_[0-9A-HJKMNP-TV-Z]{26}/g,
        '<req>',
      )
    expect(await same(newId('tgt', NOW))).toBe(await same(newId('tgt', NOW + 1)))
  })

  it("notes the grant's use by tool class once authenticated, never for a refused token", async () => {
    const { app, uses } = world()
    const list = modern('tools/list')
    await post(app, list.body, list.headers)
    const plan = modern('tools/call', { name: 'migration_plan', arguments: {} })
    await post(app, plan.body, plan.headers)
    expect(uses).toEqual(['read', 'plan'])
    await post(app, list.body, { ...list.headers, authorization: 'Bearer nope' })
    expect(uses).toEqual(['read', 'plan'])
  })

  it('answers invalid arguments as a VALIDATION_FAILED tool error the model can correct', async () => {
    const { app } = world()
    const call = modern('tools/call', { name: 'targets_list', arguments: { limit: 'many' } })
    const result = (await rpc(await post(app, call.body, call.headers)))['result'] as Json
    expect(result['isError']).toBe(true)
    expect(result['structuredContent']).toBeUndefined()
    const text = (result['content'] as { text: string }[])[0]?.text ?? ''
    expect(text).toMatch(/^Refused: VALIDATION_FAILED\./)
  })

  it('tells an id that is one character short which rule it broke, without repeating it', async () => {
    const { app } = world()
    const submitted = `pln_${newId('pln', NOW).slice(4, -1)}`
    expect(submitted).toHaveLength(4 + 25)
    const call = modern('tools/call', { name: 'plan_get', arguments: { planId: submitted } })
    const result = (await rpc(await post(app, call.body, call.headers)))['result'] as Json
    expect(result['isError']).toBe(true)
    const text = (result['content'] as { text: string }[])[0]?.text ?? ''
    expect(text).toMatch(/^Refused: VALIDATION_FAILED\./)
    const body = JSON.parse(text.split('\n')[1] ?? '{}') as {
      details: { errors: { path: string; code: string; message: string }[] }
    }
    expect(body.details.errors).toEqual([
      {
        path: '/planId',
        code: 'custom',
        message: expect.stringContaining('Expected exactly 26 characters'),
      },
    ])
    expect(body.details.errors[0]?.message).toContain('after pln_')
    // The submitted value is data: it is in the request and nowhere in the answer.
    expect(text).not.toContain(submitted)
    expect(text).not.toContain(submitted.slice(4))
  })

  it('a refusal of the engine is a tool error inside a 200, never a 403', async () => {
    const { app } = world()
    const call = modern('tools/call', {
      name: 'target_get',
      arguments: { target: newId('tgt', NOW) },
    })
    const res = await post(app, call.body, call.headers)
    expect(res.status).toBe(200)
    const text = await res.text()
    const result = JSON.parse(text).result as Json
    expect(result['isError']).toBe(true)
    expect(text).toContain('PERMISSION_DENIED')
    expect(text).not.toContain('hunter2')
  })

  it('answers "not there" no earlier than the existence floor (one time class, §30)', async () => {
    const { app } = world({
      bindings: {
        target_get: async () => {
          throw Object.assign(new Error('nope'), { code: 'TARGET_NOT_FOUND' })
        },
      },
    })
    const call = modern('tools/call', {
      name: 'target_get',
      arguments: { target: newId('tgt', NOW) },
    })
    const started = performance.now()
    const text = await (await post(app, call.body, call.headers)).text()
    expect(text).toContain('Refused: TARGET_NOT_FOUND.')
    expect(performance.now() - started).toBeGreaterThanOrEqual(EXISTENCE_FLOOR_MS)
    expect(['TARGET_NOT_FOUND', 'NOT_FOUND', 'PLAN_NOT_FOUND'].every(isExistenceRefusal)).toBe(true)
    expect(['PERMISSION_DENIED', 'NOT_FOUNDATION', 'FOUND'].some(isExistenceRefusal)).toBe(false)
  })

  it('a rate limit of the engine carries its wait in the tool error (REST has Retry-After)', async () => {
    const limited = (retryAfterSeconds?: number) => async () => {
      throw Object.assign(new Error('busy'), {
        code: 'RATE_LIMITED',
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      })
    }
    const { app } = world({
      bindings: { targets_list: limited(2.2), target_get: limited() },
    })
    const refusal = async (name: string, args: Json) => {
      const call = modern('tools/call', { name, arguments: args })
      const result = (await rpc(await post(app, call.body, call.headers)))['result'] as Json
      expect(result['isError']).toBe(true)
      const text = (result['content'] as { text: string }[])[0]?.text ?? ''
      expect(text).toMatch(/^Refused: RATE_LIMITED\./)
      return JSON.parse(text.split('\n')[1] ?? '') as Json
    }
    // The wait is rounded up to whole seconds, as the Retry-After header is.
    expect(await refusal('targets_list', {})).toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
      details: { retryAfterSeconds: 3 },
    })
    // Without a known wait the refusal is still RATE_LIMITED, with no details.
    const unknown = await refusal('target_get', { target: newId('tgt', NOW) })
    expect(unknown['code']).toBe('RATE_LIMITED')
    expect(unknown['details']).toBeUndefined()
  })

  it('an unexpected failure is INTERNAL without any of its text', async () => {
    const { app, lines } = world()
    const call = modern('tools/call', {
      name: 'target_health',
      arguments: { target: newId('tgt', NOW) },
    })
    const text = await (await post(app, call.body, call.headers)).text()
    expect(text).toContain('INTERNAL')
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('/etc/')
    expect(lines.join('\n')).not.toContain('hunter2')
  })

  it('a missing scope becomes 403 insufficient_scope naming the held and the needed scopes', async () => {
    const { app } = world()
    const call = modern('tools/call', {
      name: 'schema_inspect',
      arguments: { target: newId('tgt', NOW) },
    })
    const res = await post(app, call.body, call.headers)
    expect(res.status).toBe(403)
    const scopes = [...MCP_BASELINE_SCOPES, 'migrations.apply:nonprod'].sort().join(' ')
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp", scope="${scopes}"`,
    )
    const error = errorOf(await rpc(res))
    expect(error.data).toMatchObject({ code: 'INSUFFICIENT_SCOPE' })
  })

  it('a result that breaks its output contract is INTERNAL, never sent', async () => {
    const { app, lines } = world()
    const call = modern('tools/call', {
      name: 'migration_plan',
      arguments: { target: newId('tgt', NOW), migrationIds: ['01K7ZZZZZZZZZZZZZZZZZZZZZZ'] },
    })
    const text = await (await post(app, call.body, call.headers)).text()
    expect(text).toContain('INTERNAL')
    expect(text).not.toContain('a plan')
    expect(lines.some((l) => l.includes('mcp.output_contract_violation'))).toBe(true)
  })

  it('serves the same tool to a legacy client as JSON', async () => {
    const { app } = world()
    const res = await post(app, legacy('tools/call', { name: 'targets_list', arguments: {} }), {
      'mcp-protocol-version': '2025-11-25',
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json')
    const result = (await rpc(res))['result'] as Json
    expect(result['structuredContent']).toEqual({ items: [], nextCursor: null })
  })

  it('an escaped result still validates against the output schema the server advertises', async () => {
    // Escaping makes one invisible character up to eight (`\u{200B}`): a name at its
    // maxLength would break a validating client if the output schema kept that bound.
    const hidden = String.fromCodePoint(0x200b).repeat(63)
    const { app } = world({
      bindings: {
        schema_search: async () => ({
          items: [
            {
              kind: 'table',
              schema: 'public',
              name: hidden,
              signature: null,
              parent: null,
              key: ['public', hidden],
            },
          ],
          nextCursor: null,
        }),
      },
    })
    const call = modern('tools/call', {
      name: 'schema_search',
      arguments: { target: TARGET, q: 'x' },
    })
    const result = (await rpc(await post(app, call.body, call.headers)))['result'] as Json
    const structured = result['structuredContent'] as { items: { name: string }[] }
    expect(structured.items[0]?.name).toBe('\\u{200B}'.repeat(63))
    const list = modern('tools/list')
    const tools = (await rpc(await post(app, list.body, list.headers)))['result'] as {
      tools: { name: string; inputSchema: Json; outputSchema: Json }[]
    }
    const tool = tools.tools.find((t) => t.name === 'schema_search')
    const verdict = new AjvJsonSchemaValidator().getValidator(tool?.outputSchema ?? {})(structured)
    expect(verdict, JSON.stringify(verdict)).toMatchObject({ valid: true })
    // Inputs keep their bounds: only what the server sends is relaxed.
    expect(JSON.stringify(tool?.inputSchema)).toContain('"maxLength":128')
  })
})

describe('/mcp resources', () => {
  it('lists the static guides, then the summaries of the visible targets, with a private cache hint', async () => {
    const { app } = world()
    const req = modern('resources/list')
    const result = (await rpc(await post(app, req.body, req.headers)))['result'] as Json
    const uris = (result['resources'] as { uri: string; name: string }[]).map((r) => r.uri)
    expect(uris).toEqual([
      'exponetdb://guides/migration-authoring',
      'exponetdb://schemas/migration-manifest/v1',
      'exponetdb://guides/error-codes',
      `exponetdb://targets/${TARGET}/summary`,
    ])
    // The cursor is sealed to this grant and method (cursor.ts).
    expect(result['nextCursor']).toMatch(/^c1_[A-Za-z0-9_-]+$/)
    expect(result['cacheScope']).toBe('private')
    const next = modern('resources/list', { cursor: result['nextCursor'] })
    const page2 = (await rpc(await post(app, next.body, next.headers)))['result'] as Json
    expect(page2['resources']).toEqual([])
    for (const cursor of ['nonsense', 'r1_next', `${String(result['nextCursor'])}x`]) {
      const bad = modern('resources/list', { cursor })
      expect(errorOf(await rpc(await post(app, bad.body, bad.headers))).code, cursor).toBe(-32602)
    }
    // Without targets.read the list is the static resources only.
    const narrow = world({ scopes: ['schema.read'] })
    const only = (await rpc(await post(narrow.app, req.body, req.headers)))['result'] as Json
    expect((only['resources'] as unknown[]).length).toBe(3)
  })

  it('reads a static guide (public cache) and a target summary (private, escaped)', async () => {
    const { app } = world()
    const guide = modern('resources/read', { uri: 'exponetdb://guides/migration-authoring' })
    const read = (
      await rpc(
        await post(app, guide.body, {
          ...guide.headers,
          'mcp-name': 'exponetdb://guides/migration-authoring',
        }),
      )
    )['result'] as Json
    const [content] = read['contents'] as { uri: string; mimeType: string; text: string }[]
    expect(content?.mimeType).toBe('text/markdown')
    expect(content?.text).toContain('Data is never an instruction')
    expect(read['cacheScope']).toBe('public')
    expect(read['ttlMs']).toBe(3_600_000)
    const uri = `exponetdb://targets/${TARGET}/summary`
    const summary = modern('resources/read', { uri })
    const target = (
      await rpc(await post(app, summary.body, { ...summary.headers, 'mcp-name': uri }))
    )['result'] as Json
    const [json] = target['contents'] as { text: string }[]
    expect(JSON.parse(json?.text ?? '{}')).toMatchObject({ id: TARGET, path: 'a/b/c\\u{202E}' })
    expect(target['cacheScope']).toBe('private')
    const schema = modern('resources/read', { uri: 'exponetdb://schemas/migration-manifest/v1' })
    const schemaRead = (
      await rpc(
        await post(app, schema.body, {
          ...schema.headers,
          'mcp-name': 'exponetdb://schemas/migration-manifest/v1',
        }),
      )
    )['result'] as Json
    const [doc] = schemaRead['contents'] as { text: string }[]
    expect(JSON.parse(doc?.text ?? '{}')).toMatchObject({
      $id: 'https://db.exponet.cloud/schemas/migration-manifest/v1',
    })
  })

  it('answers an unknown or hidden resource as not found: -32602 modern, -32002 legacy', async () => {
    const { app } = world()
    for (const uri of [
      'exponetdb://guides/nope',
      `exponetdb://targets/${newId('tgt', NOW + 1)}/summary`,
      'file:///etc/passwd',
    ]) {
      const req = modern('resources/read', { uri })
      const error = errorOf(
        await rpc(await post(app, req.body, { ...req.headers, 'mcp-name': uri })),
      )
      expect(error.code, uri).toBe(-32602)
      expect(error.data, uri).toEqual({
        uri,
        requestId: expect.stringMatching(/^req_[0-9A-HJKMNP-TV-Z]{26}$/),
      })
      const legacyRes = await post(app, legacy('resources/read', { uri }))
      expect(errorOf(await rpc(legacyRes)).code, uri).toBe(-32002)
    }
    const templates = modern('resources/templates/list')
    const listed = (await rpc(await post(app, templates.body, templates.headers)))['result'] as Json
    expect(listed['resourceTemplates']).toEqual([])
  })

  it('answers every not-found read no earlier than the existence floor: unknown, concealed or no such guide (§30)', async () => {
    const outside = newId('tgt', NOW + 2)
    const { app } = world({
      target: async (_caller, id) => {
        throw Object.assign(new Error('nope'), {
          code: id === outside ? 'TARGET_NOT_IN_GRANT' : 'TARGET_NOT_FOUND',
        })
      },
    })
    for (const uri of [
      `exponetdb://targets/${newId('tgt', NOW + 1)}/summary`,
      `exponetdb://targets/${outside}/summary`,
      'exponetdb://guides/nope',
      'file:///etc/passwd',
    ]) {
      const req = modern('resources/read', { uri })
      let started = performance.now()
      const modernError = errorOf(
        await rpc(await post(app, req.body, { ...req.headers, 'mcp-name': uri })),
      )
      expect(performance.now() - started, uri).toBeGreaterThanOrEqual(EXISTENCE_FLOOR_MS)
      expect(modernError.code, uri).toBe(-32602)
      started = performance.now()
      const legacyError = errorOf(await rpc(await post(app, legacy('resources/read', { uri }))))
      expect(performance.now() - started, uri).toBeGreaterThanOrEqual(EXISTENCE_FLOOR_MS)
      expect(legacyError.code, uri).toBe(-32002)
    }
  })

  it('answers a failure of ExponetDB on a read as -32603 without any text, a refusal of the caller as -32602', async () => {
    const uri = `exponetdb://targets/${TARGET}/summary`
    for (const code of ['INTERNAL', 'CONTROL_PLANE_DEGRADED']) {
      const { app } = world({
        target: async () => {
          throw Object.assign(new Error(SECRET_TEXT), { code })
        },
      })
      const req = modern('resources/read', { uri })
      const res = await post(app, req.body, { ...req.headers, 'mcp-name': uri })
      const error = errorOf(await rpc(res.clone()))
      // Only the request id is data: no cause, no text of the failure.
      expect(error, code).toEqual({
        code: -32603,
        message: 'Internal error.',
        data: { requestId: expect.stringMatching(/^req_[0-9A-HJKMNP-TV-Z]{26}$/) },
      })
      expect(await res.text(), code).not.toContain('hunter2')
      const legacyError = errorOf(await rpc(await post(app, legacy('resources/read', { uri }))))
      expect(legacyError, code).toEqual({
        code: -32603,
        message: 'Internal error.',
        data: { requestId: expect.stringMatching(/^req_[0-9A-HJKMNP-TV-Z]{26}$/) },
      })
    }
    const { app } = world({
      target: async () => {
        throw Object.assign(new Error('no'), { code: 'PERMISSION_DENIED' })
      },
    })
    const req = modern('resources/read', { uri })
    const denied = errorOf(
      await rpc(await post(app, req.body, { ...req.headers, 'mcp-name': uri })),
    )
    expect(denied).toMatchObject({ code: -32602, data: { code: 'PERMISSION_DENIED' } })
  })
})

describe('public JSON Schemas', () => {
  it('serves the manifest and project schemas at the URLs their $id names, as generated', async () => {
    const { app } = world()
    for (const [path, file] of [
      ['/schemas/migration-manifest/v1', 'migration-manifest.v1.json'],
      ['/schemas/project-config/v1', 'project-config.v1.json'],
    ] as const) {
      const res = await app.request(path)
      expect(res.status, path).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/schema+json')
      const served = await res.json()
      const generated = JSON.parse(
        await readFile(
          new URL(`../../../packages/contracts/generated/jsonschema/${file}`, import.meta.url),
          'utf8',
        ),
      )
      expect(served).toEqual(generated)
    }
  })
})

describe('/mcp limits, headers and records', () => {
  it('rate-limits a tool class per grant with 429 and Retry-After', async () => {
    const { app } = world()
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      const call = modern('tools/call', { name: 'migration_plan', arguments: {} }, i + 1)
      statuses.push((await post(app, call.body, call.headers)).status)
    }
    // The plan class holds a burst of 5.
    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200])
    const call = modern('tools/call', { name: 'migration_plan', arguments: {} }, 7)
    const limited = await post(app, call.body, call.headers)
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
    expect(errorOf(await rpc(limited)).data).toMatchObject({ code: 'RATE_LIMITED' })
    // Reads are another class and still pass.
    const read = modern('tools/call', { name: 'targets_list', arguments: {} })
    expect((await post(app, read.body, read.headers)).status).toBe(200)
  })

  it('ends a request past its deadline with 504 and a text true for a read and for an operation', async () => {
    let canceled = false
    const { app } = world({
      limits: { requestTimeoutMs: 150 },
      bindings: {
        targets_list: (_application, _caller, _input, ctx) =>
          new Promise<never>((_resolve, reject) =>
            ctx.signal.addEventListener(
              'abort',
              () => {
                canceled = true
                reject(new Error('canceled'))
              },
              { once: true },
            ),
          ),
      },
    })
    const call = modern('tools/call', { name: 'targets_list', arguments: {} }, 9)
    const res = await post(app, call.body, call.headers)
    expect(res.status).toBe(504)
    const body = await rpc(res)
    expect(body['id']).toBe(9)
    const error = errorOf(body)
    expect(error.code).toBe(-32603)
    // A read ends with the request; only an operation that was already accepted goes on.
    expect(error.message).toContain('A read ends with it')
    expect(error.message).toContain('an operation that was already accepted continues')
    expect(error.message).toContain('operation_get')
    expect(canceled).toBe(true)
  })

  it('sets the response headers of every answer and no cookie', async () => {
    const { app } = world()
    for (const res of [
      await post(app, modern('tools/list').body, modern('tools/list').headers),
      await post(app, legacy('tools/list')),
      await post(app, legacy('tools/list'), { authorization: undefined }),
      await app.request('/mcp'),
    ]) {
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.headers.get('x-request-id')).toMatch(/^req_/)
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(res.headers.get('mcp-session-id')).toBeNull()
    }
  })

  it('logs one line per request with shapes only: never the token or the arguments', async () => {
    const { app, lines, registry } = world()
    const call = modern('tools/call', {
      name: 'targets_list',
      arguments: { product: 'secret-product-name' },
    })
    await post(app, call.body, call.headers)
    await post(app, legacy('tools/list'), { authorization: 'Bearer exat_unknown' })
    const listed = await post(app, modern('tools/list').body, modern('tools/list').headers)
    const listedBody = (await rpc(listed)) as { result: { _meta: Record<string, unknown> } }
    const digest = listedBody.result._meta['cloud.exponet.db/catalogDigest']
    const records = lines
      .map((l) => JSON.parse(l) as Json)
      .filter((l) => l['msg'] === 'mcp.request')
    expect(records).toHaveLength(3)
    expect(records[0]).toMatchObject({
      status: 200,
      era: 'modern',
      protocolVersion: MODERN,
      rpcMethod: 'tools/call',
      tool: 'targets_list',
      // The tool's version and the served list's digest make a changed catalog visible (§30).
      toolVersion: MCP_TOOL_LIST.find((t) => t.name === 'targets_list')?.toolVersion,
      outcome: 'ok',
      grantId,
      clientId,
    })
    expect(records[1]).toMatchObject({ status: 401, reason: 'invalid_token' })
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(records[2]).toMatchObject({ rpcMethod: 'tools/list', catalogDigest: digest })
    const all = lines.join('\n')
    expect(all).not.toContain(TOKEN)
    expect(all).not.toContain('exat_unknown')
    expect(all).not.toContain('secret-product-name')
    const metrics = registry.render()
    expect(metrics).toContain(
      'exdb_mcp_tool_calls_total{era="modern",outcome="ok",tool="targets_list"} 1',
    )
    expect(metrics).toContain('exdb_mcp_denied_total{reason="invalid_token"} 1')
    expect(metrics).toContain(
      'exdb_http_requests_total{method="POST",route="/mcp",status_class="2xx"}',
    )
  })
})

describe('/mcp when the Control Store is away (error-model.md: CONTROL_PLANE_DEGRADED)', () => {
  // The CI race of PR #91: under parallel load the serve role ran out of Control Store
  // connections (53300) and /mcp answered a generic 500. A store that is away, slow or out of
  // connections is the documented 503 with Retry-After, as over REST; a real bug stays a 500.
  const unavailable = () =>
    Object.assign(new Error('The Control Store is unreachable.'), {
      name: 'ControlStoreError',
      code: 'control_store_unavailable',
      sqlstate: '53300',
    })

  it('answers 503 CONTROL_PLANE_DEGRADED with Retry-After and the request id', async () => {
    const { app } = world({
      available: true,
      authenticate: async () => {
        throw unavailable()
      },
    })
    const call = modern('tools/call', { name: 'targets_list', arguments: {} })
    const res = await post(app, call.body, call.headers)
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('5')
    const error = errorOf(await rpc(res))
    expect(error.code).toBe(-32603)
    expect(error.data).toMatchObject({
      code: 'CONTROL_PLANE_DEGRADED',
      requestId: res.headers.get('x-request-id'),
    })
  })

  it('keeps a real internal failure a 500 without a code', async () => {
    const { app } = world({
      available: true,
      authenticate: async () => {
        throw new Error('a bug')
      },
    })
    const call = modern('tools/call', { name: 'targets_list', arguments: {} })
    const res = await post(app, call.body, call.headers)
    expect(res.status).toBe(500)
    expect(errorOf(await rpc(res)).data).not.toHaveProperty('code')
  })
})

describe('/mcp is absent without its surface', () => {
  it('stays a NOT_FOUND problem when serve mounts no MCP surface', async () => {
    const registry = new MetricsRegistry()
    const app = createPublicApp({
      readiness: () => ready,
      version: '0.7.0-test',
      logger: silentLogger,
      metrics: httpMetrics(registry),
      clock: fixedClock(NOW),
    })
    expect((await app.request('/mcp', { method: 'POST' })).status).toBe(404)
  })
})

describe('/mcp: every JSON-RPC error carries the request id of its response (error-model.md §1)', () => {
  /** The request id inside `error.data` must be the one in the `x-request-id` header. */
  async function expectRequestId(res: Response, label: string): Promise<Json> {
    const header = res.headers.get('x-request-id')
    expect(header, label).toMatch(/^req_[0-9A-HJKMNP-TV-Z]{26}$/)
    const error = errorOf(await rpc(res))
    expect(error, label).toBeDefined()
    expect((error.data as Json | undefined)?.['requestId'], label).toBe(header)
    return error as unknown as Json
  }

  it('rate limit: 429 with the wait and the request id', async () => {
    const { app } = world()
    for (let i = 0; i < 5; i++) {
      const call = modern('tools/call', { name: 'migration_plan', arguments: {} }, i + 1)
      await post(app, call.body, call.headers)
    }
    const call = modern('tools/call', { name: 'migration_plan', arguments: {} }, 7)
    const limited = await post(app, call.body, call.headers)
    expect(limited.status).toBe(429)
    const error = await expectRequestId(limited, 'rate limit')
    expect(error['data']).toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterSeconds: expect.any(Number),
    })
  })

  it('before authentication: method, Origin, Host, media type, Accept, size, length', async () => {
    const { app } = world({ available: true })
    const cases: [string, Response][] = [
      [
        'method',
        await app.request('/mcp', { method: 'GET', headers: { authorization: `Bearer ${TOKEN}` } }),
      ],
      ['origin', await post(app, legacy('tools/list'), { origin: 'https://evil.example' })],
      [
        'host',
        await app.request('http://rebound.example/mcp', {
          method: 'POST',
          headers: BASE_HEADERS,
          body: JSON.stringify(legacy('tools/list')),
        }),
      ],
      ['content type', await post(app, legacy('tools/list'), { 'content-type': 'text/plain' })],
      ['accept', await post(app, legacy('tools/list'), { accept: 'text/html' })],
      [
        'too large',
        await post(app, legacy('tools/list'), {
          'content-length': String(16 * 1024 * 1024 + 1),
          authorization: undefined,
        }),
      ],
      ['content length', await post(app, legacy('tools/list'), { 'content-length': '-1' })],
    ]
    for (const [label, res] of cases) {
      expect(res.status, label).toBeGreaterThanOrEqual(400)
      await expectRequestId(res, label)
    }
  })

  it('degraded: 503 with the code and the request id', async () => {
    const { app } = world({ available: false })
    const res = await post(app, legacy('tools/list'))
    expect(res.status).toBe(503)
    const error = await expectRequestId(res, 'degraded')
    expect(error['data']).toMatchObject({ code: 'CONTROL_PLANE_DEGRADED' })
  })

  it('authentication: no token and an invalid one, 401 with the code and the request id', async () => {
    const { app } = world()
    for (const authorization of [undefined, 'Bearer nope']) {
      const res = await post(app, legacy('tools/list'), { authorization })
      expect(res.status).toBe(401)
      const error = await expectRequestId(res, String(authorization))
      expect(error['data']).toMatchObject({ code: 'UNAUTHENTICATED' })
    }
  })

  it('the body: not UTF-8, not JSON, a duplicate key, a batch', async () => {
    const { app } = world()
    const bodies: [string, string | Uint8Array][] = [
      ['not json', '{'],
      ['duplicate key', '{"jsonrpc":"2.0","id":1,"method":"tools/list","method":"x"}'],
      ['batch', JSON.stringify([legacy('tools/list')])],
    ]
    for (const [label, body] of bodies) {
      const res = await post(app, body as string)
      expect(res.status, label).toBe(400)
      await expectRequestId(res, label)
    }
  })

  it('the version ladder keeps its data and adds the request id', async () => {
    const { app } = world()
    const res = await post(app, legacy('tools/list'), { 'mcp-protocol-version': '1900-01-01' })
    expect(res.status).toBe(400)
    const error = await expectRequestId(res, 'version')
    expect(error['data']).toMatchObject({
      requested: '1900-01-01',
      supported: [...MCP_SERVED_VERSIONS],
    })
    const unknown = modern('no/such')
    const missing = await post(app, unknown.body, unknown.headers)
    expect(missing.status).toBe(404)
    await expectRequestId(missing, 'unknown method')
  })

  it('a missing scope: 403 with the tool error and the same request id', async () => {
    const { app } = world()
    const call = modern('tools/call', {
      name: 'schema_inspect',
      arguments: { target: newId('tgt', NOW) },
    })
    const res = await post(app, call.body, call.headers)
    expect(res.status).toBe(403)
    const error = await expectRequestId(res, 'insufficient scope')
    expect(error['data']).toMatchObject({ code: 'INSUFFICIENT_SCOPE' })
  })

  it('a request that takes too long: 504 with the request id', async () => {
    const { app } = world({
      limits: { requestTimeoutMs: 100 },
      bindings: { targets_list: () => new Promise(() => undefined) },
    })
    const call = modern('tools/call', { name: 'targets_list', arguments: {} })
    const res = await post(app, call.body, call.headers)
    expect(res.status).toBe(504)
    await expectRequestId(res, 'timeout')
  })

  it('errors of the protocol layer: an unknown tool, an unknown cursor, a missing resource', async () => {
    const { app } = world()
    const unknownTool = modern('tools/call', { name: 'no_such_tool', arguments: {} })
    const tool = await post(app, unknownTool.body, unknownTool.headers)
    expect(errorOf((await tool.clone().json()) as Json).code).toBe(-32602)
    await expectRequestId(tool, 'unknown tool')
    const cursor = modern('tools/list', { cursor: 'x' })
    await expectRequestId(await post(app, cursor.body, cursor.headers), 'tools/list cursor')
    const uri = 'exponetdb://guides/no-such-guide'
    const read = modern('resources/read', { uri })
    await expectRequestId(
      await post(app, read.body, { ...read.headers, 'mcp-name': uri }),
      'resource not found (modern)',
    )
    await expectRequestId(
      await post(app, legacy('resources/read', { uri })),
      'resource not found (legacy)',
    )
    // The SDK's own errors: a header that disagrees with the body, a method it does not know.
    await expectRequestId(await post(app, read.body, read.headers), 'header mismatch')
  })
})

describe('/mcp: the request log of a refused call carries a keyed argument digest (audit.md §2)', () => {
  const CANARY = 'canary-argument-7f3a91'

  async function logged(
    w: ReturnType<typeof world>,
    name: string,
    args: Json,
  ): Promise<{ record: Json; lines: string[]; requestId: string }> {
    const call = modern('tools/call', { name, arguments: args })
    const res = await post(w.app, call.body, call.headers)
    await res.text()
    const requestId = res.headers.get('x-request-id') ?? ''
    const lines = w.lines.filter((l) => l.includes(requestId))
    const record = lines
      .map((l) => JSON.parse(l) as Json)
      .find((l) => l['msg'] === 'mcp.request') as Json
    expect(record, `no mcp.request line for ${requestId}`).toBeDefined()
    return { record, lines, requestId }
  }

  it('digests a refused call, whatever the order of its keys, and never logs a value', async () => {
    const w = world()
    const first = await logged(w, 'targets_list', { limit: CANARY, project: CANARY })
    expect(first.record).toMatchObject({ tool: 'targets_list', outcome: 'VALIDATION_FAILED' })
    expect(first.record['argumentsDigest']).toMatch(/^hmac-sha256:[0-9a-f]{64}$/)
    const reordered = await logged(w, 'targets_list', { project: CANARY, limit: CANARY })
    expect(reordered.record['argumentsDigest']).toBe(first.record['argumentsDigest'])
    const other = await logged(w, 'targets_list', { limit: `${CANARY}-2`, project: CANARY })
    expect(other.record['argumentsDigest']).toMatch(/^hmac-sha256:/)
    expect(other.record['argumentsDigest']).not.toBe(first.record['argumentsDigest'])
    // No line of any of these calls holds an argument value, not even a prefix of it.
    for (const { lines } of [first, reordered, other]) {
      expect(lines.length).toBeGreaterThan(0)
      expect(lines.join('\n')).not.toContain(CANARY)
      expect(lines.join('\n')).not.toContain('canary-arg')
    }
  })

  it('is keyed: the same arguments digest differently under another installation key', async () => {
    const args = { limit: CANARY }
    const a = await logged(world(), 'targets_list', args)
    const b = await logged(world(), 'targets_list', args)
    expect(a.record['argumentsDigest']).toMatch(/^hmac-sha256:/)
    expect(b.record['argumentsDigest']).toMatch(/^hmac-sha256:/)
    expect(a.record['argumentsDigest']).not.toBe(b.record['argumentsDigest'])
    // Never a plain SHA-256 of the canonical text (a small domain would be reversible).
    const plain = createHash('sha256').update(`{"limit":"${CANARY}"}`).digest('hex')
    expect(String(a.record['argumentsDigest'])).not.toContain(plain)
  })

  it('digests an unknown tool and a rate-limited call, which never reach a tool', async () => {
    const w = world()
    const unknown = await logged(w, 'no_such_tool', { target: CANARY })
    expect(unknown.record).toMatchObject({ outcome: 'unknown_tool' })
    expect(unknown.record['argumentsDigest']).toMatch(/^hmac-sha256:/)
    expect(unknown.lines.join('\n')).not.toContain(CANARY)
    let limited: Awaited<ReturnType<typeof logged>> | undefined
    for (let i = 0; i < 7 && limited?.record['reason'] !== 'rate_limited'; i++) {
      limited = await logged(w, 'migration_plan', { note: CANARY })
    }
    expect(limited?.record).toMatchObject({ status: 429, reason: 'rate_limited' })
    expect(limited?.record['argumentsDigest']).toMatch(/^hmac-sha256:/)
    expect(limited?.lines.join('\n')).not.toContain(CANARY)
  })

  it('has no digest for a call that was answered, for a call that is not a tool call, or without a key', async () => {
    const ok = await logged(world(), 'targets_list', {})
    expect(ok.record).toMatchObject({ outcome: 'ok' })
    expect(ok.record).not.toHaveProperty('argumentsDigest')

    const w = world()
    const refused = await post(w.app, legacy('tools/list'), { origin: 'https://evil.example' })
    await refused.text()
    const records = w.lines
      .map((l) => JSON.parse(l) as Json)
      .filter((l) => l['msg'] === 'mcp.request')
    expect(records.at(-1)).toMatchObject({ status: 403, reason: 'origin' })
    expect(records.at(-1)).not.toHaveProperty('argumentsDigest')

    // An edge composed without a pseudonymizer logs no digest at all: never a plain hash instead.
    const bare = world({ pseudonymizer: false })
    const unkeyed = await logged(bare, 'targets_list', { limit: CANARY })
    expect(unkeyed.record).toMatchObject({ outcome: 'VALIDATION_FAILED' })
    expect(unkeyed.record).not.toHaveProperty('argumentsDigest')
  })
})
