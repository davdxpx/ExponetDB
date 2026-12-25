import { appendAuditEvent } from '@exponetdb/audit'
import { AuthError } from '@exponetdb/auth'
import {
  type AccessRole,
  type EnrollmentTokenReveal,
  type EnrollmentTokenStatusList,
  EnrollmentTokenStatusListSchema,
  type Node,
  type NodeCertificates,
  NodeCertificatesSchema,
  type NodeChange,
  type NodeConfigUpdateRequest,
  type NodeInspectionRequest,
  type NodeJob,
  NodeJobSchema,
  type NodeObservation,
  NodeObservationSchema,
  NodeSchema,
  type NodeStatus,
  NodeStatusSchema,
  type OperationView,
  type PlanView,
  type RoleVerifierSubmission,
} from '@exponetdb/contracts'
import { isId } from '@exponetdb/kernel'
import {
  agentSetup,
  getNode,
  listNodeJobs,
  listNodes,
  listObservations,
  NodeError,
  nodeState,
  planCredentialRotation,
  planNodeAgentUpdate,
  planNodeConfigUpdate,
  planNodeDecommission,
  planNodeEnroll,
  planNodeInspection,
  planNodeOperation,
  planNodeRevoke,
  planRoleVerifierSet,
  readCertificates,
  revealEnrollmentToken,
} from '@exponetdb/nodes'
import { decodeCursor, encodeCursor, type PageRequest } from '@exponetdb/registry'
import { type CallerLike, type Idempotency, type RegistryHost, registryActor } from './registry.ts'

/**
 * The node use cases ([control-plane.md §4, §7](../../../exponetdb-docs/07-node-agent/control-plane.md#7-interfaces)):
 * plans of `node.enroll`, `node.revoke` and `node.decommission` (applied
 * through `plan.apply`, which enforces their re-authentication), the
 * one-time reveal of an enrollment token, and node reads. Same engine and
 * rules as the registry; `packages/nodes` holds the domain.
 */
export class NodeUseCases {
  readonly #h: RegistryHost

  constructor(host: RegistryHost) {
    this.#h = host
  }

  #services() {
    const s = this.#h.services
    if (s === undefined) {
      throw new AuthError('CONTROL_PLANE_DEGRADED')
    }
    return s
  }

  planEnrollment(caller: CallerLike, serverId: string, idem?: Idempotency) {
    const { plans } = this.#services()
    return this.#h.plan(
      caller,
      'node.enroll.plan',
      idem,
      async () => ({ kind: 'server', serverId }),
      (tx, actor) => planNodeEnroll(tx, { policy: plans.policy }, actor, serverId),
    )
  }

  async #nodeSubject(nodeId: string) {
    const node = await nodeState(this.#h.store, nodeId)
    if (node === undefined) {
      throw new NodeError('NOT_FOUND')
    }
    return { kind: 'server' as const, serverId: node.serverId }
  }

  planRevocation(caller: CallerLike, nodeId: string, idem?: Idempotency) {
    const { plans } = this.#services()
    return this.#h.plan(
      caller,
      'node.revoke.plan',
      idem,
      () => this.#nodeSubject(nodeId),
      (tx, actor) => planNodeRevoke(tx, { policy: plans.policy }, actor, nodeId),
    )
  }

  /** `node.config.update`: job keys added to or removed from one node (control-plane.md §9.8). */
  planConfigUpdate(
    caller: CallerLike,
    nodeId: string,
    request: NodeConfigUpdateRequest,
    idem?: Idempotency,
  ): Promise<PlanView> {
    const { plans } = this.#services()
    return this.#h.plan(
      caller,
      'node.config.update.plan',
      idem,
      () => this.#nodeSubject(nodeId),
      (tx, actor) => planNodeConfigUpdate(tx, { policy: plans.policy }, actor, nodeId, request),
    )
  }

  /** `node.agent.update`: the agent of one node to the release of this image (control-plane.md §9.10). */
  planAgentUpdate(caller: CallerLike, nodeId: string, idem?: Idempotency): Promise<PlanView> {
    const { plans } = this.#services()
    return this.#h.plan(
      caller,
      'node.agent.update.plan',
      idem,
      () => this.#nodeSubject(nodeId),
      (tx, actor) =>
        planNodeAgentUpdate(
          tx,
          {
            policy: plans.policy,
            ...(plans.agentRelease === undefined ? {} : { agentRelease: plans.agentRelease }),
          },
          actor,
          nodeId,
        ),
    )
  }

  planDecommissioning(caller: CallerLike, nodeId: string, idem?: Idempotency) {
    const { plans } = this.#services()
    return this.#h.plan(
      caller,
      'node.decommission.plan',
      idem,
      () => this.#nodeSubject(nodeId),
      (tx, actor) => planNodeDecommission(tx, { policy: plans.policy }, actor, nodeId),
    )
  }

  /**
   * The one-time reveal (Web App, re-authentication, the identity that
   * applied `node.enroll`): the only moment the token secret exists. The
   * audit event names the token, never its value.
   */
  async revealToken(
    requestId: string,
    requested: CallerLike,
    tokenId: string,
  ): Promise<EnrollmentTokenReveal> {
    const { plans } = this.#services()
    if (!isId('ent', tokenId)) {
      throw new NodeError('NOT_FOUND')
    }
    return this.#h.store.transaction('application.nodes.reveal', async (tx) => {
      const { rows } = await tx.query(
        'application.nodes.token_server',
        'SELECT server_id FROM nodes.enrollment_tokens WHERE token_id = $1',
        [tokenId],
      )
      const serverId = rows[0]?.text('server_id')
      if (serverId === undefined || !isId('srv', serverId)) {
        throw new NodeError('NOT_FOUND')
      }
      // The person's CLI proves presence with a step-up bound to this token (ADR-0026).
      const stepUp = await this.#h.withStepUp(tx, requested, {
        action: 'node.enrollment_token.reveal',
        planId: null,
        planHash: null,
        tokenId,
      })
      const caller = stepUp.caller
      await this.#h.authorize(tx, 'node.enrollment_token.reveal', caller, {
        kind: 'server',
        serverId,
      })
      const actor = registryActor(this.#h.planActor(caller))
      const revealed = await revealEnrollmentToken(tx, this.#h.keyring, this.#h.clock, {
        tokenId,
        identityId: actor.identityId,
        installationId: plans.installationId,
      })
      // Verified by reading back what the reveal wrote, in its transaction:
      // the token is issued, with a redeem hash and a bind key (Principle 3).
      const check = await tx.query(
        'application.nodes.reveal_check',
        `SELECT 1 FROM nodes.enrollment_tokens
          WHERE token_id = $1 AND state = 'issued' AND redeem_hash IS NOT NULL
            AND bind_secret_id IS NOT NULL`,
        [tokenId],
      )
      if (check.rows.length !== 1) {
        throw new NodeError('INTERNAL')
      }
      await appendAuditEvent(
        tx,
        {
          action: 'node.enrollment_token.revealed',
          phase: 'completed',
          actor: {
            kind: 'human',
            identityId: actor.identityId,
            label: actor.label as never,
            reauthAt: actor.reauthAt,
          },
          client: { clientId: actor.clientId ?? null, kind: actor.client ?? 'web' },
          subject: { serverId },
          changes: { tokenId, expiresAt: revealed.expiresAt },
          result: { status: 'succeeded', applyOutcome: 'applied', verificationOutcome: 'passed' },
          ...(isId('req', requestId) ? { request: { requestId } } : {}),
        },
        { clock: this.#h.clock },
      )
      await stepUp.redeem()
      return {
        tokenId: tokenId,
        serverId,
        token: revealed.token,
        expiresAt: revealed.expiresAt,
      }
    })
  }

  // ----- capability operations (control-plane.md §9) -----

  /** `node.inspect`: planned and accepted at once; the worker runs the job (§9.2). */
  inspect(
    caller: CallerLike,
    nodeId: string,
    request: NodeInspectionRequest,
    idem?: Idempotency,
  ): Promise<OperationView> {
    const { plans } = this.#services()
    return this.#h.inline(
      caller,
      'node.inspect',
      idem,
      async (tx) => {
        // Asked here, so that a repeated request is judged before it is answered from its record.
        const { clusterId } = request
        if (clusterId !== null) {
          await this.#h.authorize(tx, 'node.inspect', caller, { kind: 'cluster', clusterId })
        }
        return this.#nodeSubject(nodeId)
      },
      (tx, actor) => planNodeInspection(tx, { policy: plans.policy }, actor, nodeId, request),
    )
  }

  /** The latest node-signed observations of a node (§9.2). */
  async observations(
    caller: CallerLike,
    nodeId: string,
    filter: { readonly capability?: string; readonly clusterId?: string },
  ): Promise<{ items: NodeObservation[] }> {
    const subject = await this.#nodeSubject(nodeId)
    await this.#h.authorize(this.#h.store, 'node.get', caller, subject)
    if (filter.clusterId !== undefined) {
      const { clusterId } = filter
      await this.#h.authorize(this.#h.store, 'node.get', caller, { kind: 'cluster', clusterId })
    }
    // What was read of a cluster is shown to whom that cluster may be shown.
    const items = await listObservations(this.#h.store, nodeId, filter)
    const readable = await this.#readableClusters(caller, items)
    return {
      items: items.filter((o) => readable(o.clusterId)).map((o) => NodeObservationSchema.parse(o)),
    }
  }

  /** `node.plan`: a PostgreSQL operation through the node, bound to an observation (§9.3). */
  planOperation(
    caller: CallerLike,
    nodeId: string,
    request: { readonly clusterId: string; readonly change: NodeChange },
    idem?: Idempotency,
  ): Promise<PlanView> {
    const { plans } = this.#services()
    return this.#h.plan(
      caller,
      'node.plan',
      idem,
      async () => ({ kind: 'cluster', clusterId: request.clusterId }),
      (tx, actor) =>
        planNodeOperation(
          tx,
          { policy: plans.policy, egressAddresses: plans.egressAddresses ?? [] },
          actor,
          nodeId,
          request,
        ),
    )
  }

  /** `credential.rotate` on an agent-managed cluster (§9.7). */
  planCredentialRotation(
    caller: CallerLike,
    clusterId: string,
    role: AccessRole,
    idem?: Idempotency,
  ): Promise<PlanView> {
    const { plans } = this.#services()
    return this.#h.plan(
      caller,
      'credential.rotate.plan',
      idem,
      async () => ({ kind: 'cluster', clusterId }),
      (tx, actor) => planCredentialRotation(tx, { policy: plans.policy }, actor, clusterId, role),
    )
  }

  /**
   * A consumer role's SCRAM verifier, write-only (owner decision S3,
   * credentials-and-roles.md §4): sealed and stored at once, and
   * `postgres.roles.verifier.set` planned for it; `plan.apply` runs it
   * through the node. The verifier never comes back from here.
   */
  submitRoleVerifier(
    requestId: string,
    caller: CallerLike,
    clusterId: string,
    submission: RoleVerifierSubmission,
  ): Promise<PlanView> {
    const { plans } = this.#services()
    return this.#h.plan(
      caller,
      'postgres.roles.verifier.plan',
      undefined,
      async () => ({ kind: 'cluster', clusterId }),
      (tx, actor) =>
        planRoleVerifierSet(
          tx,
          { policy: plans.policy, keyring: this.#h.keyring, requestId },
          actor,
          clusterId,
          submission,
        ),
    )
  }

  /**
   * `node.list`. A grant restricted to tiers or targets sees the nodes whose
   * server it covers (the server's tier, authorization.md §1; one without a known
   * tier passes only an unrestricted grant), never a refusal of the whole
   * list (authorization.md §1, Wave 7 decision). At most `SCAN_LIMIT` nodes
   * are examined per call; the cursor continues the scan.
   */
  async nodes(
    caller: CallerLike,
    request: PageRequest,
  ): Promise<{ items: Node[]; nextCursor: string | null }> {
    const restriction = this.#h.restrictions(caller)
    if (
      restriction !== undefined &&
      (restriction.targetIds !== undefined || (restriction.tiers?.length ?? 2) < 2)
    ) {
      return this.#visibleNodes(caller, request)
    }
    await this.#h.authorize(this.#h.store, 'node.list', caller, { kind: 'installation' })
    const page = await listNodes(this.#h.store, {
      after: decodeCursor(request.cursor),
      limit: request.limit,
    })
    return {
      items: page.items.map((n) => NodeSchema.parse(n)),
      nextCursor: page.more && page.last !== null ? encodeCursor(page.last) : null,
    }
  }

  async #visibleNodes(
    caller: CallerLike,
    request: PageRequest,
  ): Promise<{ items: Node[]; nextCursor: string | null }> {
    const SCAN_LIMIT = 2000
    await this.#h.admit(this.#h.store, 'node.list', caller)
    const decided = new Map<string, boolean>()
    const items: Node[] = []
    let after = decodeCursor(request.cursor)
    let scanned = 0
    for (;;) {
      const page = await listNodes(this.#h.store, {
        after,
        limit: Math.min(200, SCAN_LIMIT - scanned),
      })
      for (const node of page.items) {
        scanned++
        let allowed = decided.get(node.serverId)
        if (allowed === undefined) {
          allowed = await this.#h.allowed(this.#h.store, 'node.list', caller, {
            kind: 'server',
            serverId: node.serverId,
          })
          decided.set(node.serverId, allowed)
        }
        if (allowed) items.push(NodeSchema.parse(node))
        after = node.id
        const more = page.more || node !== page.items[page.items.length - 1]
        if (items.length === request.limit || scanned === SCAN_LIMIT) {
          return { items, nextCursor: more ? encodeCursor(node.id) : null }
        }
      }
      if (!page.more) return { items, nextCursor: null }
    }
  }

  /**
   * `node.job.list` (Wave 8): recent jobs of one node, newest first, by a
   * keyset on the job id. A job is shown by its capability, state, times and
   * reported outcome; the envelope, the arguments, the completion and any
   * signature stay in the store.
   */
  async jobs(
    caller: CallerLike,
    nodeId: string,
    request: PageRequest,
  ): Promise<{ items: NodeJob[]; nextCursor: string | null }> {
    const subject = await this.#nodeSubject(nodeId)
    await this.#h.authorize(this.#h.store, 'node.job.list', caller, subject)
    const page = await listNodeJobs(this.#h.store, nodeId, {
      after: decodeCursor(request.cursor),
      limit: request.limit,
    })
    return {
      items: page.items.map((j) => NodeJobSchema.parse(j)),
      nextCursor: page.more && page.last !== null ? encodeCursor(page.last) : null,
    }
  }

  /**
   * `node.certificate.list` (Wave 8): the agent PKI's and the PostgreSQL CA's
   * certificates by their facts, and the expiry of each node's certificate.
   * Installation-wide, so a restricted grant is refused. What is not known
   * is part of the answer: the gateway's TLS certificate lives in the
   * gateway's memory, and an external cluster's server certificate is never
   * probed.
   */
  /**
   * The caller's own enrollment tokens with the server's reveal window (maturation DBX, REV-DBX
   * P3-4): only rows whose reveal belongs to the caller, so the answer says nothing about the
   * tokens of others; never a redeem hash, a bind key or a secret.
   */
  async tokens(caller: CallerLike): Promise<EnrollmentTokenStatusList> {
    await this.#h.authorize(this.#h.store, 'node.enrollment_token.list', caller, {
      kind: 'installation',
    })
    const identityId = this.#h.planActor(caller).identityId
    const { rows } = await this.#h.store.query(
      'application.nodes.own_tokens',
      `SELECT t.token_id, t.server_id, t.created_by_operation_id, t.state,
              t.reveal_until > clock_timestamp() AS window_open,
              to_char(t.reveal_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS reveal_until,
              to_char(t.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at
         FROM nodes.enrollment_tokens t
        WHERE t.reveal_by = $1
        ORDER BY t.reveal_until DESC, t.token_id DESC
        LIMIT 51`,
      [identityId],
    )
    const stateOf = (state: string, open: boolean) =>
      state === 'created'
        ? open
          ? ('revealable' as const)
          : ('reveal_window_over' as const)
        : state === 'issued'
          ? ('revealed' as const)
          : state === 'used'
            ? ('used' as const)
            : ('expired' as const)
    return EnrollmentTokenStatusListSchema.parse({
      items: rows.slice(0, 50).map((r) => ({
        tokenId: r.text('token_id'),
        serverId: r.text('server_id'),
        operationId: r.text('created_by_operation_id'),
        state: stateOf(r.text('state'), r.bool('window_open')),
        revealUntil: r.text('reveal_until'),
        expiresAt: r.textOrNull('expires_at'),
      })),
      truncated: rows.length > 50,
      agentSetup: await agentSetup(this.#h.services?.plans.agentRelease),
      source: 'live',
      observedAt: new Date(this.#h.clock.nowMs()).toISOString(),
    })
  }

  async certificates(caller: CallerLike): Promise<NodeCertificates> {
    await this.#h.authorize(this.#h.store, 'node.certificate.list', caller, {
      kind: 'installation',
    })
    const read = await readCertificates(this.#h.store)
    return NodeCertificatesSchema.parse({
      authorities: read.authorities,
      notRecorded: read.notRecorded.map((n) => ({ role: n.role, reason: 'not_initialized' })),
      nodes: read.nodes,
      nodesTruncated: read.nodesTruncated,
      notKnown: [
        { subject: 'gateway_leaf', reason: 'in_memory_only' },
        { subject: 'external_server_certificates', reason: 'not_probed' },
      ],
      source: 'live',
      observedAt: new Date(this.#h.clock.nowMs()).toISOString(),
    })
  }

  async node(caller: CallerLike, nodeId: string): Promise<NodeStatus> {
    const subject = await this.#nodeSubject(nodeId)
    await this.#h.authorize(this.#h.store, 'node.get', caller, subject)
    const node = await getNode(this.#h.store, nodeId)
    if (node === undefined) {
      throw new NodeError('NOT_FOUND')
    }
    // A host can run a cluster that is registered elsewhere: it is named to whom it may be shown.
    const readable = await this.#readableClusters(caller, node.clusters)
    const clusters = node.clusters.filter((c) => readable(c.clusterId))
    return NodeStatusSchema.parse({ ...node, clusters })
  }

  /** Which of the named clusters `node.get` covers; what names no cluster is the node's own. */
  async #readableClusters(
    caller: CallerLike,
    items: readonly { readonly clusterId: string | null }[],
  ): Promise<(clusterId: string | null) => boolean> {
    const readable = new Set<string | null>([null])
    for (const clusterId of new Set(items.map((i) => i.clusterId))) {
      if (clusterId === null) continue
      const cluster = { kind: 'cluster' as const, clusterId }
      if (await this.#h.allowed(this.#h.store, 'node.get', caller, cluster)) readable.add(clusterId)
    }
    return (clusterId) => readable.has(clusterId)
  }
}
