import type { Scope, Tier } from '@exponetdb/contracts'
import { expect } from 'vitest'
import { ORIGIN, type Person } from './node-world.ts'

const REDIRECT = 'http://127.0.0.1:33418/callback'

type Request = (input: string, init?: RequestInit) => Response | Promise<Response>

/** An approved MCP client and the access token a person consented to, through the real OAuth routes. */
export async function mcpGrant(
  request: Request,
  owner: Person,
  grant: { readonly name: string; readonly scopes: readonly Scope[]; readonly tiers: Tier[] },
): Promise<string> {
  const registered = await request(`${ORIGIN}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: grant.name,
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
    }),
  })
  expect(registered.status).toBe(201)
  const clientId = String(JSON.parse(await registered.text()).client_id)
  const listed = await owner.browser.call('GET', '/api/v1/oauth-clients?state=pending')
  const pending = listed.body.items.find((c: { clientId: string }) => c.clientId === clientId)
  await owner.reauth()
  const approved = await owner.browser.call('POST', `/api/v1/oauth-clients/${pending.id}/approve`, {
    fingerprint: pending.metadataFingerprint,
  })
  expect(approved.body.state).toBe('active')
  const verifier = 'v'.repeat(64)
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: grant.scopes.join(' '),
    state: 'state-1',
    code_challenge: Buffer.from(digest).toString('base64url'),
    code_challenge_method: 'S256',
    resource: `${ORIGIN}/mcp`,
  })
  const authorize = await owner.browser.call('GET', `/oauth/authorize?${query.toString()}`)
  expect(authorize.status, authorize.text).toBe(302)
  const location = authorize.headers.get('location') ?? ''
  const decided = await owner.browser.call('POST', '/auth/oauth/consent', {
    request: location.slice(location.indexOf('#request=') + '#request='.length),
    decision: 'allow',
    scopes: grant.scopes,
    tiers: grant.tiers,
    lifetimeDays: 30,
  })
  expect(decided.status, decided.text).toBe(200)
  const issued = await request(`${ORIGIN}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: new URL(decided.body.redirectTo).searchParams.get('code') ?? '',
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    }).toString(),
  })
  const body = JSON.parse(await issued.text())
  expect(issued.status, JSON.stringify(body)).toBe(200)
  return body.access_token
}
