import { setTimeout } from 'node:timers/promises'
import type {
  HealthCondition,
  HealthSummary,
  ProbeResult,
  TargetHealth,
  TargetHealthView,
} from '@exponetdb/contracts'
import {
  type ControlStore,
  ControlStoreError,
  type Queryable,
  type Row,
  type Tx,
} from '@exponetdb/control-store'
import { isJsonObject, type JsonObject, newId } from '@exponetdb/kernel'
import {
  type DatabaseLimit,
  type ExecutionRoleFacts,
  executionRoleFacts,
  probeExtended,
  probeSimple,
  readActivity,
  readArchiving,
  readCapacity,
  readDatabaseLimit,
  TargetError,
} from '@exponetdb/postgres'
import {
  activeExceptions,
  brand,
  type Connector,
  catalogReadable,
  type EndpointRecord,
  type ExecutionRoleExceptionRecord,
  isObserved,
  listEndpoints,
  RegistryError,
  type TargetRecord,
} from '@exponetdb/registry'
import { ArchivingMemory } from './archiving-memory.ts'
import {
  EXCEPTION_FINDING_CODE,
  EXCEPTION_FINDING_PREFIX,
  exceptionDrift,
  exceptionDriftDetails,
  exceptionDriftSummary,
  exceptionFindingKey,
} from './execution-role-exceptions.ts'
import { type FindingRecord, openFindings, recordFinding, resolveFinding } from './findings.ts'
import { checkIdentity, mismatchField } from './identity.ts'
import {
  type ArchivingSample,
  DEFAULT_THRESHOLDS,
  type EndpointSample,
  type HealthResult,
  type HealthSample,
  type IdentitySample,
  type ReadSample,
  reduceHealth,
  type Thresholds,
  TOO_MANY_CONNECTIONS,
} from './reducer.ts'

/**
 * The health sampler ([health.md §2, §4, §6, §7](../../../exponetdb-docs/10-observability/health.md),
 * order §128 to §136), run by the worker every 15 seconds per active or
 * suspended target:
 *
 * - every registered endpoint is a client path and is probed on its own
 *   observer session, opened over the simple protocol so a path whose
 *   extended protocol hangs still opens: `SELECT 1` (simple) and
 *   `SELECT $1::int` (extended), each with its deadline;
 * - one separate diagnostic session on a direct path reads the identity
 *   marker, the capacity settings and the activity summary, each on its
 *   own: a read that fails is recorded as failed with its class, never as
 *   zero sessions;
 * - the pure reducer turns the sample into a state with named conditions;
 *   the worker replaces the latest status and appends the raw sample to
 *   its daily partition;
 * - an identity mismatch opens a critical finding and plans the target's
 *   suspension through the Operations Engine (nothing is re-stamped);
 *   plaintext client connections open a security finding;
 * - every active execution-role exception of the target's environment is
 *   compared with the role on the target (ADR-0034 §4): a declaration that
 *   no longer matches keeps one finding open; a failed read changes none.
 *
 * Pages and API reads never probe: they read the latest status
 * ({@link targetHealth}), which says how old it is.
 */
export interface HealthDeps {
  /** The worker's Control Store login. */
  readonly store: ControlStore
  /** The worker's connector. */
  readonly connector: Connector
  readonly installationId: string
  readonly thresholds?: Thresholds
  /** Deadline of each probe (default 5 s, health.md §2). */
  readonly probeDeadlineMs?: number
  /** What was last read of archiving, kept between samples; without it every sample reads. */
  readonly archiving?: ArchivingMemory
  /** Plans the system suspension of a target on an identity mismatch (registry). */
  readonly suspend: (targetId: string, observed: JsonObject) => Promise<unknown>
}

export interface HealthObservation {
  readonly targetId: string
  readonly observedAt: string
  readonly result: HealthResult
  /** Whether a suspension was requested in this sample. */
  readonly suspensionRequested: boolean
}

export const SAMPLE_INTERVAL_MS = 15_000

const errorClass = (error: unknown): string => {
  if (error instanceof TargetError) return error.reason
  if (error instanceof RegistryError) {
    const reason = error.details?.['reason']
    return typeof reason === 'string' ? reason : error.code.toLowerCase()
  }
  return 'internal'
}

type Opened = Awaited<ReturnType<Connector['open']>>

async function probeEndpoint(
  deps: HealthDeps,
  target: TargetRecord,
  endpoint: EndpointRecord,
  deadline: number,
  limitOf: (session: Opened['session']) => Promise<void>,
): Promise<EndpointSample> {
  const base = { endpointId: endpoint.endpointId, kind: endpoint.kind, label: endpoint.label }
  const placement = target.placement
  if (placement === null) {
    return { ...base, connect: { ok: false, code: 'TARGET_UNAVAILABLE', reason: 'no_placement' } }
  }
  let opened: Awaited<ReturnType<Connector['open']>>
  try {
    opened = await deps.connector.open({
      clusterId: placement.clusterId,
      database: placement.databaseName,
      role: 'observer',
      purpose: `health/${target.targetId}`,
      endpointId: endpoint.endpointId,
      guardProtocol: 'simple',
    })
  } catch (error) {
    if (error instanceof TargetError) {
      return { ...base, connect: { ok: false, code: error.code, reason: error.reason } }
    }
    throw error
  }
  try {
    const simple = await probeSimple(opened.session, deadline)
    const extended = opened.session.usable
      ? await probeExtended(opened.session, deadline)
      : undefined
    if (extended?.status === 'ok') await limitOf(opened.session)
    return {
      ...base,
      connect: { ok: true },
      simple,
      ...(extended === undefined ? {} : { extended }),
    }
  } finally {
    await opened.session.close()
  }
}

interface DiagnosticReads {
  readonly diagnosticEndpointId: string | null
  readonly identity: IdentitySample
  readonly settings: HealthSample['settings']
  readonly activity: HealthSample['activity']
  readonly archiving?: ArchivingSample
  /** The declared exceptions' roles, read only on a database whose identity matched. */
  readonly exceptionRoles: RoleRead
}

type RoleRead = ReadSample<readonly ExecutionRoleFacts[]> | { readonly status: 'not_run' }

async function read<T>(run: () => Promise<T>): Promise<ReadSample<T>> {
  try {
    return { status: 'ok', value: await run() }
  } catch (error) {
    return { status: 'failed', errorClass: errorClass(error) }
  }
}

function archivingOf(
  deps: HealthDeps,
  target: TargetRecord,
  session: Opened['session'],
): Promise<ArchivingSample | undefined> {
  const ask = () =>
    session.usable
      ? read(() => readArchiving(session))
      : Promise.resolve({ status: 'failed', errorClass: 'session_closed' } as const)
  const memory = deps.archiving ?? new ArchivingMemory()
  return memory.sample(target.placement?.clusterId ?? '', target.targetId, ask)
}

/** One separate diagnostic session (direct path) for identity, settings, activity and exception roles. */
async function diagnosticReads(
  deps: HealthDeps,
  target: TargetRecord,
  roles: readonly string[],
  limitOf: (session: Opened['session']) => Promise<void>,
): Promise<DiagnosticReads> {
  let opened: Awaited<ReturnType<Connector['forTarget']>>
  try {
    opened = await deps.connector.forTarget(target, 'observer', `health/diag/${target.targetId}`)
  } catch (error) {
    const failed = { status: 'failed', errorClass: errorClass(error) } as const
    if (error instanceof TargetError && error.code === 'CLUSTER_IDENTITY_MISMATCH') {
      return {
        diagnosticEndpointId: null,
        identity: { status: 'mismatch', field: 'system_identifier' },
        settings: failed,
        activity: failed,
        exceptionRoles: failed,
      }
    }
    if (error instanceof RegistryError && error.code === 'TARGET_IDENTITY_MISMATCH') {
      // An observed target whose database oid changed (ADR-0039 §2), refused by the connector.
      return {
        diagnosticEndpointId: null,
        identity: { status: 'mismatch', field: 'database_oid' },
        settings: failed,
        activity: failed,
        exceptionRoles: failed,
      }
    }
    if (error instanceof TargetError && error.code === 'TARGET_IDENTITY_MISMATCH') {
      return {
        diagnosticEndpointId: null,
        identity: { status: 'mismatch', field: 'database' },
        settings: failed,
        activity: failed,
        exceptionRoles: failed,
      }
    }
    return {
      diagnosticEndpointId: null,
      identity: { status: 'failed', reason: errorClass(error) },
      settings: failed,
      activity: failed,
      exceptionRoles: failed,
    }
  }
  try {
    let identity: IdentitySample
    try {
      identity = await checkIdentity(opened.session, target, deps.installationId)
    } catch (error) {
      identity = { status: 'failed', reason: errorClass(error) }
    }
    const settings = opened.session.usable
      ? await read(() => readCapacity(opened.session))
      : ({ status: 'failed', errorClass: 'session_closed' } as const)
    const activity = opened.session.usable
      ? await read(() => readActivity(opened.session))
      : ({ status: 'failed', errorClass: 'session_closed' } as const)
    // Another database's roles say nothing about this target's declarations.
    const exceptionRoles: RoleRead =
      roles.length === 0
        ? { status: 'ok', value: [] }
        : identity.status !== 'match'
          ? { status: 'failed', errorClass: 'identity' }
          : opened.session.usable
            ? await read(() => opened.session.readOnly((rtx) => executionRoleFacts(rtx, roles)))
            : { status: 'failed', errorClass: 'session_closed' }
    if (opened.session.usable) await limitOf(opened.session)
    // Last: when its deadline ends the session, everything else is read.
    const archiving =
      identity.status === 'match' ? await archivingOf(deps, target, opened.session) : undefined
    return {
      diagnosticEndpointId: opened.endpoint.endpointId,
      identity,
      settings,
      activity,
      ...(archiving === undefined ? {} : { archiving }),
      exceptionRoles,
    }
  } finally {
    await opened.session.close()
  }
}

/** A refused backend still counts for a moment after its client was told. */
const REFUSED_PAUSE_MS = 250

async function askAgain(
  deps: HealthDeps,
  target: TargetRecord,
  placement: NonNullable<TargetRecord['placement']>,
  endpointId: string,
  limitOf: (session: Opened['session']) => Promise<void>,
): Promise<void> {
  let opened: Opened
  try {
    opened = await deps.connector.open({
      clusterId: placement.clusterId,
      database: placement.databaseName,
      role: 'observer',
      purpose: `health/limit/${target.targetId}`,
      endpointId,
      guardProtocol: 'simple',
    })
  } catch (error) {
    // No session, no answer (the database may be full by now); the sample already has the refusal.
    if (error instanceof TargetError || error instanceof RegistryError) return
    throw error
  }
  try {
    await limitOf(opened.session)
  } finally {
    await opened.session.close()
  }
}

/** Takes one health sample of a target (probes and reads only; nothing is written to it). */
export async function takeHealthSample(
  deps: HealthDeps,
  target: TargetRecord,
): Promise<HealthSample> {
  return (await takeSample(deps, target, [])).sample
}

async function takeSample(
  deps: HealthDeps,
  target: TargetRecord,
  roles: readonly string[],
): Promise<{ readonly sample: HealthSample; readonly exceptionRoles: RoleRead }> {
  const observedAt = new Date().toISOString()
  const lifecycle = target.state
  const placement = target.placement
  if (placement === null) {
    return {
      sample: {
        lifecycle,
        unavailable: 'no_placement',
        endpoints: [],
        diagnosticEndpointId: null,
        identity: { status: 'not_run' },
        settings: { status: 'not_run' },
        activity: { status: 'not_run' },
        observedAt,
      },
      exceptionRoles: { status: 'not_run' },
    }
  }
  const deadline = deps.probeDeadlineMs ?? 5000
  const endpoints = await listEndpoints(deps.store, placement.clusterId, 'active')
  // Near the limit one of the two sessions is refused, and it can be either: both ask, so that
  // the one that got in names the limit. An unanswered question says nothing.
  let databaseLimit: DatabaseLimit | null = null
  let answered = false
  const limitOf = async (session: Opened['session']) => {
    try {
      const found = await readDatabaseLimit(session, deadline)
      answered = true
      if (found !== null) {
        databaseLimit = {
          limit: found.limit,
          others: Math.max(found.others, databaseLimit?.others ?? 0),
          held: Math.max(found.held, databaseLimit?.held ?? 0),
        }
      }
    } catch (error) {
      if (!(error instanceof TargetError)) throw error
    }
  }
  let samples: EndpointSample[]
  let diagnostics: DiagnosticReads
  try {
    ;[samples, diagnostics] = await Promise.all([
      Promise.all(endpoints.map((e) => probeEndpoint(deps, target, e, deadline, limitOf))),
      diagnosticReads(deps, target, roles, limitOf),
    ])
  } catch (error) {
    // ExponetDB itself cannot probe (no observer credential, no usable endpoint).
    if (error instanceof RegistryError) {
      return {
        sample: {
          lifecycle,
          unavailable: errorClass(error),
          endpoints: [],
          diagnosticEndpointId: null,
          identity: { status: 'not_run' },
          settings: { status: 'not_run' },
          activity: { status: 'not_run' },
          observedAt,
        },
        exceptionRoles: { status: 'not_run' },
      }
    }
    throw error
  }
  const refused = samples.find((e) => !e.connect.ok && e.connect.reason === TOO_MANY_CONNECTIONS)
  if (!answered && refused !== undefined) {
    // Two sessions that start at once can take the last place from each other. One more session,
    // now that both are gone, asks for the limit only: the recorded probes stay as they were.
    await setTimeout(REFUSED_PAUSE_MS)
    await askAgain(deps, target, placement, refused.endpointId, limitOf)
  }
  return {
    sample: {
      lifecycle,
      endpoints: samples,
      diagnosticEndpointId: diagnostics.diagnosticEndpointId,
      identity: diagnostics.identity,
      settings: diagnostics.settings,
      activity: diagnostics.activity,
      ...(diagnostics.archiving === undefined ? {} : { archiving: diagnostics.archiving }),
      databaseLimit,
      observedAt,
    },
    exceptionRoles: diagnostics.exceptionRoles,
  }
}

const IDENTITY_FINDING = 'health:identity_mismatch'
const PLAINTEXT_FINDING = 'health:plaintext_connections'

function identityObserved(sample: HealthSample): JsonObject | undefined {
  const endpointMismatch = sample.endpoints.find(
    (e) =>
      !e.connect.ok &&
      (e.connect.code === 'CLUSTER_IDENTITY_MISMATCH' ||
        e.connect.code === 'TARGET_IDENTITY_MISMATCH'),
  )
  const s = sample.identity.status
  if (s === 'mismatch' || s === 'absent' || s === 'unreadable') {
    return { field: mismatchField(sample.identity), endpointId: sample.diagnosticEndpointId }
  }
  if (endpointMismatch !== undefined && !endpointMismatch.connect.ok) {
    return {
      field:
        endpointMismatch.connect.code === 'CLUSTER_IDENTITY_MISMATCH'
          ? 'system_identifier'
          : 'database',
      endpointId: endpointMismatch.endpointId,
    }
  }
  return undefined
}

/**
 * Samples a target, records the result (latest status and the raw sample),
 * keeps the health findings current and, on an identity mismatch of an
 * active target, plans its suspension.
 */
export async function sampleTarget(
  deps: HealthDeps,
  target: TargetRecord,
): Promise<HealthObservation | undefined> {
  if (!catalogReadable(target)) {
    return undefined
  }
  const exceptions = await activeExceptions(deps.store, target.projectId, target.environmentId)
  const { sample, exceptionRoles } = await takeSample(deps, target, [
    ...new Set(exceptions.map((e) => e.role)),
  ])
  const result = reduceHealth(sample, deps.thresholds ?? DEFAULT_THRESHOLDS)
  const mismatch = identityObserved(sample)
  const plaintext =
    sample.activity.status === 'ok' && sample.activity.value.plaintextRemote > 0
      ? sample.activity.value.plaintextRemote
      : 0
  await deps.store.transaction('observation.health.record', async (tx) => {
    await tx.query(
      'observation.health.status',
      // The worker's clock may run ahead: a time is never later than the database's
      // (a future time would read as fresh and block the samples of other workers).
      `INSERT INTO observation.target_status AS s (target_id, state, conditions, probes, unknown_because, observed_at)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, LEAST($6::timestamptz, clock_timestamp()))
       ON CONFLICT (target_id) DO UPDATE SET state = EXCLUDED.state, conditions = EXCLUDED.conditions,
         probes = EXCLUDED.probes, unknown_because = EXCLUDED.unknown_because,
         observed_at = EXCLUDED.observed_at, updated_at = clock_timestamp()
       WHERE s.observed_at <= EXCLUDED.observed_at`,
      [
        target.targetId,
        result.state,
        JSON.stringify(result.conditions),
        JSON.stringify(result.probes),
        result.unknownBecause,
        sample.observedAt,
      ],
    )
    await tx
      .savepoint(async (sp) => {
        await sp.query(
          'observation.health.sample',
          `INSERT INTO observation.health_samples (sample_id, target_id, endpoint_id, observed_at, state, probes, conditions)
         VALUES ($1, $2, NULL, LEAST($3::timestamptz, clock_timestamp()), $4, $5::jsonb, $6::jsonb)`,
          [
            newId('smp', Date.now()),
            target.targetId,
            sample.observedAt,
            result.state,
            JSON.stringify(result.probes),
            JSON.stringify(result.conditions),
          ],
        )
      })
      .catch((error: unknown) => {
        // No partition for this day yet (the worker creates them ahead): the latest
        // status is still recorded; the history has a gap, which reads as a gap.
        if (!(error instanceof ControlStoreError && error.sqlstate === '23514')) throw error
      })
    const open = await openFindings(tx, target.targetId, 'health')
    const openKey = (key: string) => open.find((f) => f.dedupKey === key)
    if (mismatch !== undefined) {
      await recordFinding(tx, {
        targetId: target.targetId,
        kind: 'health',
        code: 'identity_mismatch',
        severity: 'critical',
        dedupKey: IDENTITY_FINDING,
        summary: isObserved(target)
          ? 'The database behind this observed target is not the one registered (its cluster or database oid differs); its reads are refused until a person resolves it.'
          : 'The database behind this target no longer carries its identity marker; writes are stopped until a person resolves it.',
        details: { ...mismatch, securityRelevant: true, object: null },
      })
    } else if (sample.identity.status === 'match') {
      const f = openKey(IDENTITY_FINDING)
      if (f !== undefined) await resolveFinding(tx, f.findingId, 'cleared', null)
    }
    if (plaintext > 0) {
      await recordFinding(tx, {
        targetId: target.targetId,
        kind: 'health',
        code: 'plaintext_connections',
        severity: 'warning',
        dedupKey: PLAINTEXT_FINDING,
        summary: 'Clients connect to this database from other hosts without TLS.',
        details: { count: plaintext, securityRelevant: true, object: null },
      })
    } else if (sample.activity.status === 'ok') {
      const f = openKey(PLAINTEXT_FINDING)
      if (f !== undefined) await resolveFinding(tx, f.findingId, 'cleared', null)
    }
    if (exceptionRoles.status === 'ok') {
      await keepExceptionFindings(tx, target, exceptions, exceptionRoles.value, open)
    }
  })
  let suspensionRequested = false
  if (mismatch !== undefined && target.state === 'active') {
    await deps.suspend(target.targetId, mismatch)
    suspensionRequested = true
  }
  return { targetId: target.targetId, observedAt: sample.observedAt, result, suspensionRequested }
}

/**
 * One open finding per active declaration that no longer matches its role;
 * the finding of a declaration that matches again, was revoked or is gone
 * is resolved `cleared`. Only called after the roles were read.
 */
async function keepExceptionFindings(
  tx: Tx,
  target: TargetRecord,
  exceptions: readonly ExecutionRoleExceptionRecord[],
  facts: readonly ExecutionRoleFacts[],
  open: readonly FindingRecord[],
): Promise<void> {
  const byRole = new Map(facts.map((f) => [f.role, f]))
  const kept = new Set<string>()
  for (const e of exceptions) {
    const drift = exceptionDrift(e, byRole.get(e.role))
    if (drift === null) continue
    const dedupKey = exceptionFindingKey(e.exceptionId)
    kept.add(dedupKey)
    await recordFinding(tx, {
      targetId: target.targetId,
      kind: 'health',
      code: EXCEPTION_FINDING_CODE,
      severity: drift.severity,
      dedupKey,
      summary: exceptionDriftSummary(drift),
      details: exceptionDriftDetails(drift),
    })
  }
  for (const f of open) {
    if (f.dedupKey.startsWith(EXCEPTION_FINDING_PREFIX) && !kept.has(f.dedupKey)) {
      await resolveFinding(tx, f.findingId, 'cleared', null)
    }
  }
}

/** What the sampler covers of `registry.targets t`: active, suspended and observed ones (ADR-0039). */
export const SAMPLED_TARGET = `(t.state IN ('active', 'suspended') OR (t.state = 'registered' AND t.mode = 'observed'))`

/** Targets the sampler covers, with a placement. */
export async function targetsToSample(q: Queryable): Promise<string[]> {
  const { rows } = await q.query(
    'observation.health.targets',
    `SELECT t.target_id FROM registry.targets t
      WHERE ${SAMPLED_TARGET}
        AND EXISTS (SELECT FROM registry.placements p WHERE p.target_id = t.target_id AND p.valid_to IS NULL)
      ORDER BY t.target_id`,
  )
  return rows.map((r) => r.text('target_id'))
}

/** Creates the next days' sample partitions and drops expired ones (data-retention.md §2). */
export async function maintainSamplePartitions(
  worker: Queryable,
  retentionDays = 14,
): Promise<{ readonly created: number; readonly dropped: number }> {
  const created = await worker.query(
    'observation.health.partitions.ensure',
    'SELECT observation.ensure_sample_partitions(2) AS n',
  )
  const dropped = await worker.query(
    'observation.health.partitions.drop',
    'SELECT observation.drop_expired_sample_partitions($1) AS n',
    [retentionDays],
  )
  return { created: created.rows[0]?.int('n') ?? 0, dropped: dropped.rows[0]?.int('n') ?? 0 }
}

// ----- reads (serve): the latest status, with its age -----

export interface StatusRecord {
  readonly targetId: string
  readonly state: TargetHealth['state']
  readonly conditions: HealthCondition[]
  readonly probes: ProbeResult[]
  readonly unknownBecause: string | null
  /**
   * The connections the sample measured: client backends and usable slots,
   * both from the same sample; `null` when it measured either of them not
   * (a failed read, an unreachable target, a row written before the numbers
   * were stored). Never zero as a stand-in.
   */
  readonly capacity: { readonly clientBackends: number; readonly usableSlots: number } | null
  readonly observedAt: string
  readonly ageMs: number
}

const HEALTH_STATES: readonly TargetHealth['state'][] = [
  'healthy',
  'degraded',
  'unhealthy',
  'unreachable',
  'unknown',
  'suspended',
]

/** A whole, non-negative number a successful read stored with its probe (see {@link StoredProbe}), or `null`. */
function storedNumber(probes: readonly JsonObject[], probe: string, key: string): number | null {
  const found = probes.find((p) => p['probe'] === probe && p['outcome'] === 'ok')
  const values = found?.['values']
  const value = isJsonObject(values) ? values[key] : undefined
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** The probe without what only the capacity reads: the public probe shape. */
function publicProbe(probe: JsonObject): ProbeResult {
  const { values: _values, ...rest } = probe
  return rest as unknown as ProbeResult
}

export function healthState(state: string): TargetHealth['state'] {
  return (HEALTH_STATES as readonly string[]).includes(state)
    ? (state as TargetHealth['state'])
    : 'unknown'
}

function statusFrom(row: Row): StatusRecord {
  const state = row.text('state')
  const conditions = row.json('conditions')
  const stored = row.json('probes')
  const probes = Array.isArray(stored) ? stored.filter(isJsonObject) : []
  const clientBackends = storedNumber(probes, 'activity', 'clientBackends')
  const usableSlots = storedNumber(probes, 'settings', 'usableSlots')
  return {
    targetId: row.text('target_id'),
    state: healthState(state),
    conditions: Array.isArray(conditions)
      ? (conditions.filter(isJsonObject) as unknown as HealthCondition[])
      : [],
    probes: probes.map(publicProbe),
    unknownBecause: row.textOrNull('unknown_because'),
    capacity:
      clientBackends === null || usableSlots === null ? null : { clientBackends, usableSlots },
    observedAt: row.text('observed_at'),
    ageMs: Math.max(0, Math.round(Number(row.text('age_ms')))),
  }
}

export async function readStatuses(
  q: Queryable,
  targetIds: readonly string[],
): Promise<Map<string, StatusRecord>> {
  if (targetIds.length === 0) return new Map()
  const { rows } = await q.query(
    'observation.health.read',
    `SELECT s.target_id, s.state, s.conditions, s.probes, s.unknown_because,
            to_char(s.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at,
            (extract(epoch FROM clock_timestamp() - s.observed_at) * 1000)::bigint::text AS age_ms
       FROM observation.target_status s WHERE s.target_id = ANY($1::text[])`,
    [[...targetIds]],
  )
  return new Map(rows.map((r) => [r.text('target_id'), statusFrom(r)]))
}

/** Older than two sampling intervals: served as `cached` (stale), never as a fresh sample. */
export const STALE_AFTER_MS = 2 * SAMPLE_INTERVAL_MS
/** Older than eight intervals: the sampler is lagging and the state is `unknown`. */
export const LAGGING_AFTER_MS = 8 * SAMPLE_INTERVAL_MS

export function healthSummary(
  status: Pick<StatusRecord, 'state' | 'observedAt' | 'ageMs'> | undefined,
): HealthSummary | null {
  if (status === undefined) return null
  if (status.ageMs > LAGGING_AFTER_MS) {
    return { state: 'unknown', source: 'cached', observedAt: status.observedAt }
  }
  return {
    state: status.state,
    source: status.ageMs > STALE_AFTER_MS ? 'cached' : 'sampled',
    observedAt: status.observedAt,
  }
}

/** What a target's health carries beside the sample: its node and its backup protection. */
export type HealthCompanions = Pick<TargetHealthView, 'node' | 'backups' | 'missing'>

/**
 * The health of a target as the latest sample shows it (health.md §1, §9).
 * The REST view adds `capacity` (the MCP tool's schema drops it): present
 * only when the sample measured the connections, with that sample's source
 * and time. The node and the backup protection come from the caller of this
 * function, which knows what the reader may see; `missing` says why one of
 * them is `null`.
 */
export function targetHealthView(
  target: TargetRecord,
  status: StatusRecord | undefined,
  companions: HealthCompanions,
  now: string = new Date().toISOString(),
): TargetHealthView {
  const base = {
    targetId: brand('tgt', target.targetId),
    lifecycle: target.state,
    node: companions.node,
    backups: companions.backups,
    ...(companions.missing === undefined ? {} : { missing: companions.missing }),
  }
  if (status === undefined) {
    return {
      ...base,
      state: 'unknown',
      source: 'inferred',
      observedAt: now,
      conditions: [],
      unknownBecause: 'never_sampled',
      probes: [],
    }
  }
  const lagging = status.ageMs > LAGGING_AFTER_MS
  const source = status.ageMs > STALE_AFTER_MS ? 'cached' : 'sampled'
  return {
    ...base,
    state: lagging ? 'unknown' : status.state,
    source,
    observedAt: status.observedAt,
    conditions: status.conditions,
    unknownBecause: lagging ? 'sampler_lagging' : status.unknownBecause,
    probes: status.probes,
    ...(status.capacity === null
      ? {}
      : { capacity: { ...status.capacity, source, observedAt: status.observedAt } }),
  }
}
