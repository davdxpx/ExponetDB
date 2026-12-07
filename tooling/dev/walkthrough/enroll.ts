/**
 * Node enrollment against the walkthrough lab (maturation DBX, UXT-2 F2):
 * as `owner`, registers a server record (or reuses the one named), plans and
 * applies `node.enroll`, waits for the worker, and reveals the token once.
 * The token goes to a new 0600 file, never to standard output.
 *
 *   bun tooling/dev/walkthrough/enroll.ts [server name] [token file]
 *
 * Development only: the lab's own containers, `@example.test` identities.
 * Exits non-zero, with the operation's error code, reason and remediation,
 * when the enrollment fails.
 */
import { closeSync, openSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { identity, STATE_DIR, sessionOf } from './lib.ts'

const name = process.argv[2] ?? 'walk-node-host'
const tokenFile = process.argv[3] ?? join(STATE_DIR, `enroll-${Date.now()}.token`)
const owner = identity('owner')
const s = await sessionOf('owner')
const say = (line: string) => console.error(`enroll: ${line}`)

async function settle(operationId: string) {
  for (let i = 0; i < 60; i++) {
    const op = (await s.must('GET', `/api/v1/operations/${operationId}`)).body
    if (['succeeded', 'failed', 'canceled', 'verification_failed'].includes(op.state)) return op
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error(`operation ${operationId} did not finish in 60 s`)
}

async function applied(planId: string) {
  await s.reauth(owner.passkey)
  const op = await settle((await s.must('POST', `/api/v1/plans/${planId}/apply`, {})).body.id)
  if (op.state !== 'succeeded') {
    say(`${op.kind} ${op.state}: ${op.errorCode ?? 'no code'} ${op.errorReason ?? ''}`)
    if (op.errorRemediation !== undefined) say(`what to do: ${op.errorRemediation}`)
    process.exit(1)
  }
  return op
}

const servers = (await s.must('GET', '/api/v1/servers?limit=200')).body.items as {
  id: string
  displayName: string
  state: string
}[]
let server = servers.find((x) => x.displayName === name && x.state === 'active')
if (server === undefined) {
  const planned = await s.must('POST', '/api/v1/servers', { displayName: name, provider: 'other' })
  await applied(planned.body.id)
  server = ((await s.must('GET', '/api/v1/servers?limit=200')).body.items as typeof servers).find(
    (x) => x.displayName === name && x.state === 'active',
  )
  if (server === undefined) throw new Error('the server record was not found after its plan')
  say(`server ${server.id} registered`)
}
const plan = (await s.must('POST', `/api/v1/servers/${server.id}/nodes/enroll`, {})).body
await applied(plan.id)
say(`node.enroll applied for ${server.id}; revealing token ${plan.change.content.tokenId}`)
await s.reauth(owner.passkey)
const revealed = await s.must(
  'POST',
  `/api/v1/enrollment-tokens/${plan.change.content.tokenId}/reveal`,
  {},
)
const fd = openSync(tokenFile, 'wx', 0o600)
writeSync(fd, `${revealed.body.token}\n`)
closeSync(fd)
console.log(JSON.stringify({ serverId: server.id, tokenFile, expiresAt: revealed.body.expiresAt }))
