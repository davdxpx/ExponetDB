import { describeError } from '@exponetdb/observability'
import {
  type DispatchAdmission,
  KindRegistry,
  type OperationKind,
  processNextOperation,
} from '@exponetdb/operations'
import type { RoleServices } from './role.ts'
import type { Runtime } from './runtime.ts'

/**
 * Kinds that change nothing a person works with and can take hours. They have a lane of their own, so
 * that nothing else waits for them; the exclusivity domains keep apart what must not run beside them.
 */
export const LONG_RUNS: ReadonlySet<string> = new Set(['backup.verify', 'restore.drill'])

/**
 * The worker's operations loop over the kinds this build registers (Wave
 * 3A: the access kinds). Operations of kinds this build does not know are
 * never claimed. `admit` is the dispatch admission (Wave 5 correction F2).
 * Two lanes, each with one operation at a time: the long runs, and the rest.
 */
export function operationsLoop(
  services: RoleServices,
  runtime: Runtime,
  productKinds: readonly OperationKind[],
  admit: DispatchAdmission,
  pollMs = 2000,
) {
  const runs = runtime.metrics.counter<'outcome'>(
    'exdb_operations_loop_total',
    'Operations loop iterations by outcome.',
    {
      outcome: { values: ['idle', 'waiting', 'lease_lost', 'start_failed', 'done', 'error'] },
    },
  )
  const lanes = [
    productKinds.filter((k) => !LONG_RUNS.has(k.kind)),
    productKinds.filter((k) => LONG_RUNS.has(k.kind)),
  ]
    .filter((kinds) => kinds.length > 0)
    .map((kinds) => lane(services, runtime, new KindRegistry(kinds), admit, runs, pollMs))

  return {
    start() {
      if (lanes.length === 0) runtime.logger.info('operations.no_kinds_registered', { count: 0 })
      for (const l of lanes) l.start()
    },
    async stop() {
      await Promise.all(lanes.map((l) => l.stop()))
    },
  }
}

function lane(
  services: RoleServices,
  runtime: Runtime,
  kinds: KindRegistry,
  admit: DispatchAdmission,
  runs: { inc(labels: { outcome: string }): void },
  pollMs: number,
) {
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  let running: Promise<void> = Promise.resolve()

  let paused: string | undefined

  async function tick(): Promise<void> {
    if (stopped) {
      return
    }
    // VC-064: a Control Store migrated by another build is not this build's; nothing is claimed.
    const schema = services.readiness.latest().checks.find((c) => c.name === 'schema')
    if (schema !== undefined && schema.status !== 'pass') {
      const reason = schema.reason ?? 'schema_not_current'
      if (paused !== reason) {
        paused = reason
        runtime.logger.warn('operations.claim_paused', { reason })
      }
      return
    }
    if (paused !== undefined) {
      paused = undefined
      runtime.logger.info('operations.claim_resumed', {})
    }
    try {
      const result = await processNextOperation(services.store, {
        workerId: services.processId,
        kinds,
        clock: runtime.clock,
        admit,
        // The step's outcome is already unknown, error or not recorded; this makes the cause visible.
        onStepError: ({ operationId, kind, step, error }) =>
          runtime.logger.warn('operations.step_threw', {
            operationId,
            kind,
            task: step,
            ...describeError(error),
          }),
      })
      runs.inc({ outcome: result.status })
      if (result.status === 'start_failed') {
        // STB-01/02: the start threw, timed out or lost its lease; nothing ran. The code is a
        // stable name (never a message), the count says how close the operation is to its cap.
        runtime.logger.warn('operations.start_failed', {
          operationId: result.operationId,
          code: result.code,
          attempt: result.failures,
          outcome: result.ended ? 'ended_failed' : 'backing_off',
        })
      }
    } catch (error) {
      runs.inc({ outcome: 'error' })
      // STB-09: the error's class, its stable code and its cause's code (describeError reads codes
      // only, never messages), so a failing claim can be told apart from a Control Store outage.
      runtime.logger.warn('operations.loop_failed', { ...describeError(error) })
    }
  }

  return {
    start() {
      const loop = () => {
        running = tick().finally(() => {
          if (!stopped) {
            timer = setTimeout(loop, pollMs)
          }
        })
      }
      loop()
    },
    async stop() {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
      }
      await running
    },
  }
}
