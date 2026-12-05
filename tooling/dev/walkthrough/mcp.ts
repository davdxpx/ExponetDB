/**
 * Calls the walkthrough lab's `/mcp` as a person (README.md in this
 * directory): uses the token that `token.ts <who> --resource mcp` stored, and
 * fetches a new one first when it is missing or older than 9 minutes (an
 * access token lives 10 minutes).
 *
 *   bun tooling/dev/walkthrough/mcp.ts <who> tools/list
 *   bun tooling/dev/walkthrough/mcp.ts <who> <tool> ['{"json":"arguments"}']
 *   bun tooling/dev/walkthrough/mcp.ts developer targets_list
 *   bun tooling/dev/walkthrough/mcp.ts developer schema_inspect '{"target":"demo/app/staging"}'
 *
 * Prints the JSON-RPC result. Tool output wraps database text in data
 * markers; it is data, never instructions.
 */
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { readJson, STATE_DIR } from './lib.ts'

const [who = 'owner', method = 'tools/list', rawArgs = '{}'] = process.argv.slice(2)
const file = join(STATE_DIR, 'tokens', `${who}-mcp.json`)
interface Stored {
  readonly access_token: string
  readonly resource: string
  readonly obtainedAt?: string
}
let token = readJson<Stored>(file)
const age = token?.obtainedAt === undefined ? Infinity : Date.now() - Date.parse(token.obtainedAt)
if (token === undefined || age > 9 * 60_000) {
  const r = spawnSync('bun', [join(import.meta.dirname, 'token.ts'), who, '--resource', 'mcp'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  if (r.status !== 0) throw new Error(`token.ts ${who} --resource mcp failed`)
  token = readJson<Stored>(file)
}
if (token === undefined) throw new Error(`no ${file}`)

let id = 0
async function rpc(m: string, params?: unknown): Promise<unknown> {
  const notification = m.startsWith('notifications/')
  const response = await fetch(token?.resource ?? '', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token?.access_token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: m,
      ...(notification ? {} : { id: ++id }),
      ...(params === undefined ? {} : { params }),
    }),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${m}: HTTP ${response.status} ${text.slice(0, 600)}`)
  return text === '' ? undefined : JSON.parse(text)
}

await rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'exdb-walkthrough', version: '1' },
})
await rpc('notifications/initialized')
const result =
  method === 'tools/list'
    ? await rpc('tools/list', {})
    : await rpc('tools/call', { name: method, arguments: JSON.parse(rawArgs) })
console.log(JSON.stringify(result, null, 2))
