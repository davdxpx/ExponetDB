import { agentApi } from '@exponetdb/application'
import {
  AgentGateway,
  type AgentPackage,
  certificatePem,
  type GatewayPki,
  gatewayIdentityDue,
  loadGatewayPki,
  mintGatewayIdentity,
} from '@exponetdb/nodes'
import type { HealthCheck } from '@exponetdb/observability'
import type { GatewayConfig } from '../config/env.ts'
import { type AgentListener, listenAgentApi } from '../interfaces/gateway/agent-listener.ts'
import { imageAgentPackage } from './agent-release.ts'
import type { RoleServices } from './role.ts'
import type { Runtime } from './runtime.ts'

/**
 * The gateway role's agent listener ([control-plane.md §5](../../../../exponetdb-docs/07-node-agent/control-plane.md#5-gateway)).
 * Without `EXPONETDB_GATEWAY_LISTEN` nothing listens. With it, the gateway
 * waits for the agent PKI (`exponetdb node-pki init`), then opens the
 * HTTP/2 mTLS listener with a TLS identity it mints in memory from the
 * server CA and replaces daily, or within a minute when it is not valid yet
 * because the clock was ahead. Readiness says whether agents can connect.
 */

const PKI_RETRY_MS = 30_000
/** How often the gateway looks whether its identity is still right for the time it is now. */
const IDENTITY_CHECK_MS = 60_000

export interface GatewayComposition {
  readonly check: HealthCheck
  start(): Promise<void>
  stop(): Promise<void>
}

export function composeGateway(
  config: GatewayConfig,
  services: Pick<RoleServices, 'store' | 'keyring'>,
  runtime: Runtime,
  options: { readonly identityCheckMs?: number } = {},
): GatewayComposition {
  const log = runtime.logger
  let listener: AgentListener | undefined
  let state: 'off' | 'waiting_for_pki' | 'listening' | 'failed' =
    config.agentListen === undefined ? 'off' : 'waiting_for_pki'
  let timer: NodeJS.Timeout | undefined
  let stopped = false

  // Without a readable release the gateway serves everything else.
  const offered = async (): Promise<AgentPackage | undefined> => {
    try {
      const found = await imageAgentPackage()
      log.info('gateway.agent_package', { version: found?.version ?? 'none' })
      return found
    } catch (error) {
      log.error('gateway.agent_package.unreadable', { err: error })
      return undefined
    }
  }

  const open = async (pki: GatewayPki, endpoint: { host: string; port: number }) => {
    const gateway = new AgentGateway({
      store: services.store,
      pki,
      clock: runtime.clock,
      installationId: config.installationId,
      agentPackage: await offered(),
      onDuplicateIdentity: (nodeId, unrecorded) => {
        if (unrecorded === undefined) log.warn('gateway.node_identity.duplicated', { nodeId })
        else log.error('gateway.node_identity.unrecorded', { nodeId, err: unrecorded.error })
      },
    })
    let identity = mintGatewayIdentity(pki, runtime.clock)
    listener = await listenAgentApi({
      host: endpoint.host,
      port: endpoint.port,
      identity,
      clientRootPem: certificatePem(pki.rootCertificate),
      api: agentApi(gateway),
      logger: log.child({ component: 'agent_listener' }),
    })
    state = 'listening'
    log.info('gateway.agent_listener.open', { port: listener.port })
    timer = setInterval(() => {
      if (!gatewayIdentityDue(identity, runtime.clock.nowMs())) return
      try {
        const next = mintGatewayIdentity(pki, runtime.clock)
        listener?.setIdentity(next)
        identity = next
        log.info('gateway.identity.renewed')
      } catch (error) {
        log.error('gateway.identity.renew_failed', { err: error })
      }
    }, options.identityCheckMs ?? IDENTITY_CHECK_MS)
    timer.unref()
  }

  const attempt = async (): Promise<void> => {
    const endpoint = config.agentListen
    if (endpoint === undefined || stopped) {
      return
    }
    try {
      const pki = await loadGatewayPki(services.store, services.keyring)
      if (pki === undefined) {
        log.warn('gateway.pki_missing', { reason: 'node_pki_init_required' })
      } else {
        await open(pki, endpoint)
        return
      }
    } catch (error) {
      state = 'failed'
      log.error('gateway.agent_listener.failed', { err: error })
    }
    if (!stopped) {
      timer = setTimeout(() => void attempt(), PKI_RETRY_MS)
      timer.unref()
    }
  }

  return {
    check: {
      name: 'agent_listener',
      severity: 'critical',
      run: async () =>
        state === 'off' || state === 'listening'
          ? { status: 'pass' }
          : { status: 'fail', reason: state },
    },
    start: attempt,
    async stop() {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
      }
      await listener?.close(config.shutdownTimeoutMs / 2)
    },
  }
}
