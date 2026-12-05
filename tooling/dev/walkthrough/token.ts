/**
 * An OAuth access token of a walkthrough identity for API-level tests
 * (README.md in this directory): the authorization-code flow with PKCE, the
 * person's consent given over HTTP with their passkey session, exactly what
 * a person does on the consent page.
 *
 *   bun tooling/dev/walkthrough/token.ts [who] [--resource api|mcp] [--scope "a b"] [--tier nonprod,prod]
 *
 * `--resource api` (default) uses the first-party CLI client and is for
 * `/api/v1` (`Authorization: Bearer <access_token>`); `--resource mcp` uses
 * the lab's MCP client (seed.ts) and is for `/mcp`. Prints the token
 * response as JSON and keeps it in `.exdb-walkthrough/tokens/` (0600).
 */
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { identity, readJson, STACK_FILE, STATE_DIR, sessionOf, writePrivateJson } from './lib.ts'

const args = process.argv.slice(2)
const flag = (name: string) => {
  const at = args.indexOf(`--${name}`)
  return at < 0 ? undefined : args[at + 1]
}
const who = args[0] !== undefined && !args[0].startsWith('--') ? args[0] : 'owner'
const resource = flag('resource') ?? 'api'
if (resource !== 'api' && resource !== 'mcp') throw new Error('--resource is api or mcp')
const tiers = (flag('tier') ?? 'nonprod').split(',')
const DEFAULT_SCOPES = {
  api: 'targets.read schema.read diagnostics.read migrations.read migrations.plan migrations.apply:nonprod audit.read',
  mcp: 'targets.read schema.read diagnostics.read migrations.read migrations.plan migrations.apply:nonprod data.read:nonprod',
}
const explicitScope = flag('scope')
const scopes = (explicitScope ?? DEFAULT_SCOPES[resource]).split(/\s+/).filter((s) => s !== '')

const person = identity(who)
const origin = person.origin
const stack = readJson<{ mcpClientId?: string }>(STACK_FILE)
const clientId = resource === 'api' ? 'exponetdb-cli' : stack?.mcpClientId
if (clientId === undefined) throw new Error('no MCP client in stack.json: run up.sh')
const redirect = 'http://127.0.0.1:51234/callback'

const s = await sessionOf(who)
const production = tiers.includes('prod')

/** One authorization-code round with PKCE; the consent reply when it is refused. */
async function authorizeOnce(requested: readonly string[]) {
  const verifier = randomBytes(48).toString('base64url')
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId ?? '',
    redirect_uri: redirect,
    scope: requested.join(' '),
    state: randomBytes(8).toString('hex'),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: `${origin}/${resource}`,
  })
  const authorize = await s.call('GET', `/oauth/authorize?${query}`)
  const location = authorize.headers.get('location') ?? ''
  if (authorize.status !== 302 || !location.includes('#request=')) {
    throw new Error(
      `authorize: HTTP ${authorize.status} ${location} ${authorize.text.slice(0, 400)}`,
    )
  }
  const handle = location.slice(location.indexOf('#request=') + '#request='.length)
  if (production) await s.reauth(person.passkey)
  const decided = await s.call('POST', '/auth/oauth/consent', {
    request: handle,
    decision: 'allow',
    scopes: requested,
    tiers,
    lifetimeDays: 30,
    ...(production ? { acknowledgeProduction: true } : {}),
  })
  return { decided, verifier }
}

// The default scope set is the developer's; a person who does not hold some of them (a
// viewer) gets the rest. Scopes named with --scope are never narrowed silently.
let granted = scopes
let round = await authorizeOnce(granted)
if (
  explicitScope === undefined &&
  round.decided.status === 403 &&
  round.decided.body?.code === 'SCOPE_NOT_DELEGABLE'
) {
  const refused = new Set<string>(round.decided.body.details?.scopes ?? [])
  granted = scopes.filter((x) => !refused.has(x))
  console.error(`token: ${who} does not hold ${[...refused].join(', ')}; asking without them`)
  round = await authorizeOnce(granted)
}
if (round.decided.status !== 200) {
  throw new Error(`consent: HTTP ${round.decided.status} ${round.decided.text.slice(0, 600)}`)
}
const code = new URL(round.decided.body.redirectTo).searchParams.get('code') ?? ''
const issued = await fetch(`${origin}/oauth/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: redirect,
    code_verifier: round.verifier,
  }).toString(),
})
const token = (await issued.json()) as Record<string, unknown>
if (issued.status !== 200) throw new Error(`token: HTTP ${issued.status} ${JSON.stringify(token)}`)
const result = {
  who,
  resource: `${origin}/${resource}`,
  clientId,
  obtainedAt: new Date().toISOString(),
  ...token,
}
writePrivateJson(join(STATE_DIR, 'tokens', `${who}-${resource}.json`), result)
console.log(JSON.stringify(result, null, 2))
