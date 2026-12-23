import { describe, expect, it, vi } from 'vitest'
import { ApiClient, fillPath, queryString } from '../../src/lib/api/client.ts'
import { CSRF_HEADER, readCsrf } from '../../src/lib/api/csrf.ts'
import { ApiError, problemOf } from '../../src/lib/api/errors.ts'

interface Sent {
  readonly url: string
  readonly init: RequestInit
}

function harness(answers: (sent: Sent, n: number) => Response) {
  const sent: Sent[] = []
  let cookies = '__Host-exdb_csrf=first_token'
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const record = { url: String(url), init: init ?? {} }
    sent.push(record)
    return answers(record, sent.length)
  })
  const gone = vi.fn()
  const client = new ApiClient({
    fetch: fetchFn as unknown as typeof fetch,
    cookies: () => cookies,
    onSessionGone: gone,
  })
  return {
    client,
    sent,
    gone,
    setCookies: (value: string) => {
      cookies = value
    },
  }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

const header = (init: RequestInit, name: string): string | undefined =>
  (init.headers as Record<string, string> | undefined)?.[name]

describe('the CSRF cookie', () => {
  it('is read by exact name and shape only', () => {
    expect(readCsrf('a=b; __Host-exdb_csrf=abc_DEF-123; c=d')).toBe('abc_DEF-123')
    expect(readCsrf('__Host-exdb_csrf=bad value')).toBeUndefined()
    expect(readCsrf('x__Host-exdb_csrf=abc')).toBeUndefined()
    // Ported from the Wave 3A app (safe.test.ts): only the CSRF cookie, never the session cookie.
    expect(readCsrf('__Host-exdb_session=exst_x')).toBeUndefined()
    expect(readCsrf('__Host-exdb_csrf=<script>')).toBeUndefined()
    expect(readCsrf('__Host-exdb_csrf=')).toBeUndefined()
    expect(readCsrf(`__Host-exdb_csrf=${'a'.repeat(129)}`)).toBeUndefined()
    expect(readCsrf('')).toBeUndefined()
  })
})

describe('paths and queries', () => {
  it('encodes each parameter as one segment and refuses a missing one', () => {
    expect(fillPath('/targets/{target}/schema', { target: 'acme/platform/production' })).toBe(
      '/targets/acme%2Fplatform%2Fproduction/schema',
    )
    expect(fillPath('/plans/{planId}', { planId: '../x?y#z' })).toBe('/plans/..%2Fx%3Fy%23z')
    expect(() => fillPath('/plans/{planId}', {})).toThrow(/planId/)
  })

  it('drops undefined values and repeats arrays', () => {
    expect(queryString({ a: 1, b: undefined, c: ['x', 'y'], d: null })).toBe('?a=1&c=x&c=y')
    expect(queryString({})).toBe('')
  })
})

describe('the API client', () => {
  it('sends same-origin, no-store, the CSRF header and never an Authorization header', async () => {
    const { client, sent } = harness(() => json(200, { items: [], nextCursor: null }))
    await client.operation('listTargets', { query: { tier: 'prod' } })
    const [request] = sent
    expect(request?.url).toBe('/api/v1/targets?tier=prod')
    expect(request?.init.method).toBe('GET')
    expect(request?.init.credentials).toBe('same-origin')
    expect(request?.init.cache).toBe('no-store')
    expect(header(request?.init ?? {}, CSRF_HEADER)).toBe('first_token')
    expect(header(request?.init ?? {}, 'authorization')).toBeUndefined()
    expect(request?.init.body).toBeUndefined()
  })

  it('reads the CSRF cookie fresh for every request', async () => {
    const h = harness(() => json(200, {}))
    await h.client.ceremony('/auth/logout')
    h.setCookies('__Host-exdb_csrf=rotated')
    await h.client.ceremony('/auth/logout')
    expect(h.sent.map((s) => header(s.init, CSRF_HEADER))).toEqual(['first_token', 'rotated'])
  })

  it('sends JSON bodies for mutations', async () => {
    const { client, sent } = harness(() => json(202, { id: 'op_1' }))
    await client.operation('applyPlan', { params: { planId: 'pln_1' }, body: {} })
    expect(sent[0]?.url).toBe('/api/v1/plans/pln_1/apply')
    expect(sent[0]?.init.method).toBe('POST')
    expect(header(sent[0]?.init ?? {}, 'content-type')).toBe('application/json')
    expect(sent[0]?.init.body).toBe('{}')
  })

  it('turns a problem into an ApiError with the catalog message, code and Retry-After', async () => {
    const { client } = harness(() =>
      json(429, { code: 'RATE_LIMITED', message: 'Too many requests.' }, { 'retry-after': '7' }),
    )
    const error = await client.ceremony('/auth/login/password', {}).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ code: 'RATE_LIMITED', status: 429, retryAfterSeconds: 7 })
    expect((error as ApiError).message).toBe('Too many requests.')
  })

  it('never shows text from a body that is not a problem of the catalog', () => {
    expect(problemOf(500, '<html>stack trace</html>', null)).toMatchObject({
      code: 'UNKNOWN',
      message: 'The request failed.',
    })
    expect(problemOf(500, { code: 'lower case', message: 'leak' }, null).message).toBe(
      'The request failed.',
    )
  })

  it('reports an unreachable server with fixed text', async () => {
    const client = new ApiClient({
      fetch: (async () => {
        throw new TypeError('connect ECONNREFUSED 10.0.0.1:5432')
      }) as unknown as typeof fetch,
      cookies: () => '',
      onSessionGone: () => {},
    })
    const error = await client.ceremony('/auth/logout').catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'NETWORK', message: 'The server could not be reached.' })
  })

  it('ends the session in the page when the server says it expired', async () => {
    const h = harness(() => json(401, { code: 'SESSION_EXPIRED', message: 'Sign in again.' }))
    await expect(h.client.operation('getMe')).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
    expect(h.gone).toHaveBeenCalledTimes(1)
    expect(h.sent).toHaveLength(1)
  })

  it('does not loop when the retried request expires as well', async () => {
    let n = 0
    const h = harness(() => {
      n++
      h.setCookies(`__Host-exdb_csrf=rotated${n}`)
      return json(401, { code: 'SESSION_EXPIRED', message: 'Sign in again.' })
    })
    await expect(h.client.operation('getMe')).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
    expect(h.sent).toHaveLength(2)
    expect(h.gone).toHaveBeenCalledTimes(1)
  })
})

describe('a request is sent again only for the same person', () => {
  const ME = '/api/v1/me'
  const expired = () => json(401, { code: 'SESSION_EXPIRED', message: 'Sign in again.' })

  /** A browser in which `person` is signed in with `token`; `answer` is every other request's. */
  function browser(answer: (n: number) => Response | Promise<Response>) {
    const state = { person: 'idn_a', token: 'token_a', meFails: false }
    const sent: string[] = []
    let others = 0
    const left: string[] = []
    const gone = vi.fn()
    const client = new ApiClient({
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const path = String(url)
        sent.push(`${init?.method} ${path} ${header(init ?? {}, CSRF_HEADER)}`)
        if (path !== ME) return answer(++others)
        if (state.meFails) throw new TypeError('Failed to fetch')
        return json(200, { identity: { id: state.person } })
      }) as unknown as typeof fetch,
      cookies: () => `__Host-exdb_csrf=${state.token}`,
      onSessionGone: gone,
      onPersonChanged: (person) => left.push(person),
    })
    const signIn = (person: string, token: string) => Object.assign(state, { person, token })
    return { client, sent, state, signIn, gone, left }
  }
  const apply = (client: ApiClient) =>
    client.operation('applyPlan', { params: { planId: 'pln_1' }, body: {} })
  const APPLY = 'POST /api/v1/plans/pln_1/apply'

  it('does not send it when another person signed in meanwhile, and leaves the page', async () => {
    const b = browser((n) => {
      if (n > 1) return json(202, { id: 'op_1' })
      b.signIn('idn_b', 'token_b')
      return expired()
    })
    await b.client.operation('getMe')
    await expect(apply(b.client)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
    expect(b.sent).toEqual([`GET ${ME} token_a`, `${APPLY} token_a`, `GET ${ME} token_b`])
    expect(b.left).toEqual(['idn_a'])
    // Nothing leaves the page afterwards, not even a question who is signed in.
    await expect(apply(b.client)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
    await expect(b.client.operation('getMe')).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
    expect(b.sent).toHaveLength(3)
    expect(b.left).toHaveLength(1)
  })

  it('sends it once more after the same person proved who they are', async () => {
    const b = browser((n) => {
      if (n > 1) return json(202, { id: 'op_1' })
      b.signIn('idn_a', 'token_a2')
      return expired()
    })
    await b.client.operation('getMe')
    expect(await apply(b.client)).toEqual({ id: 'op_1' })
    expect(b.sent.slice(1)).toEqual([`${APPLY} token_a`, `GET ${ME} token_a2`, `${APPLY} token_a2`])
    expect(b.gone).not.toHaveBeenCalled()
    expect(b.left).toEqual([])
  })

  it('sends the question who is signed in once more when the token rotated under it', async () => {
    const h = harness((_, n) => {
      if (n > 1) return json(200, { identity: { id: 'idn_a' } })
      h.setCookies('__Host-exdb_csrf=rotated')
      return expired()
    })
    expect(await h.client.operation('getMe')).toEqual({ identity: { id: 'idn_a' } })
    expect(h.sent.map((s) => header(s.init, CSRF_HEADER))).toEqual(['first_token', 'rotated'])
    expect(h.gone).not.toHaveBeenCalled()
  })

  it.each([
    ['a read', 404, 'NOT_FOUND', 'listTargets'],
    ['a change', 403, 'CSRF_FAILED', 'applyPlan'],
  ] as const)(
    'leaves when %s was refused after another person signed in',
    async (_, status, code, id) => {
      const b = browser(() => {
        b.signIn('idn_b', 'token_b')
        return json(status, { code, message: 'Refused.' })
      })
      await b.client.operation('getMe')
      const call = id === 'applyPlan' ? apply(b.client) : b.client.operation(id)
      await expect(call).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
      expect(b.left).toEqual(['idn_a'])
      expect(b.gone).not.toHaveBeenCalled()
    },
  )

  it('keeps the refusal when the page cannot learn who is signed in', async () => {
    const b = browser(() => {
      b.signIn('idn_a', 'token_a2')
      b.state.meFails = true
      return json(403, { code: 'CSRF_FAILED', message: 'Refused.' })
    })
    await b.client.operation('getMe')
    await expect(apply(b.client)).rejects.toMatchObject({ code: 'CSRF_FAILED' })
  })

  it('leaves for the other person, not for sign-in, when they signed in during the second try', async () => {
    const b = browser((n) => {
      b.signIn(n === 1 ? 'idn_a' : 'idn_b', `token_${n}`)
      return expired()
    })
    await b.client.operation('getMe')
    await expect(apply(b.client)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
    expect(b.sent.filter((line) => line.startsWith(APPLY))).toHaveLength(2)
    expect(b.left).toEqual(['idn_a'])
    expect(b.gone).not.toHaveBeenCalled()
  })

  it('leaves once when two answers name the other person', async () => {
    const b = browser(() => json(200, {}))
    await b.client.operation('getMe')
    b.signIn('idn_b', 'token_b')
    await Promise.allSettled([b.client.checkPerson(), b.client.operation('getMe')])
    expect(b.left).toEqual(['idn_a'])
    expect(b.client.ended).toBe(true)
  })

  it('does not send it when the page cannot learn who is signed in', async () => {
    const b = browser(() => {
      b.signIn('idn_a', 'token_a2')
      b.state.meFails = true
      return expired()
    })
    await b.client.operation('getMe')
    await expect(apply(b.client)).rejects.toMatchObject({ code: 'NETWORK' })
    expect(b.sent.filter((line) => line.startsWith(APPLY))).toHaveLength(1)
    expect(b.left).toEqual([])
  })

  it('does not send it when the page never knew its person', async () => {
    const b = browser(() => {
      b.signIn('idn_a', 'token_a2')
      return expired()
    })
    await expect(apply(b.client)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
    expect(b.sent).toEqual([`${APPLY} token_a`])
    expect(b.gone).toHaveBeenCalledTimes(1)
  })

  it('sends no new request of the page either once another person is signed in', async () => {
    const b = browser(() => json(202, { id: 'op_1' }))
    await b.client.operation('getMe')
    b.signIn('idn_b', 'token_b')
    await expect(apply(b.client)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' })
    expect(b.sent).toEqual([`GET ${ME} token_a`, `GET ${ME} token_b`])
    expect(b.left).toEqual(['idn_a'])
  })

  it('shows no answer that arrived after another person signed in', async () => {
    const b = browser(() => {
      b.signIn('idn_b', 'token_b')
      return json(200, { items: ['x'], nextCursor: null })
    })
    await b.client.operation('getMe')
    await expect(b.client.operation('listTargets')).rejects.toMatchObject({
      code: 'SESSION_EXPIRED',
    })
    expect(b.left).toEqual(['idn_a'])
  })

  it('asks once for several requests that wait, and again for each new token', async () => {
    const b = browser(() => json(200, { items: [], nextCursor: null }))
    await b.client.operation('getMe')
    b.signIn('idn_a', 'token_a2')
    await Promise.all([b.client.operation('listTargets'), b.client.operation('listNodes')])
    expect(b.sent.filter((line) => line.includes(ME))).toHaveLength(2)
    b.signIn('idn_a', 'token_a3')
    await b.client.operation('listTargets')
    expect(b.sent.filter((line) => line.includes(ME))).toHaveLength(3)
  })

  it('notices another person when the page comes back into view', async () => {
    const b = browser(() => json(200, {}))
    await b.client.operation('getMe')
    await b.client.checkPerson()
    expect(b.sent).toHaveLength(1)
    b.state.meFails = true
    b.signIn('idn_b', 'token_b')
    await b.client.checkPerson()
    expect(b.left).toEqual([])
    b.state.meFails = false
    await b.client.checkPerson()
    expect(b.left).toEqual(['idn_a'])
  })
})
