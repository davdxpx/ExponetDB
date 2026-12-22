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
 * Kinds that also have a loop of their own. A backup or a restore keeps the common loop busy until
 * it ends; the refresh of the backup catalog only reads, holds no exclusivity domain and has to
 * run meanwhile, because a storage that can no longer be read is alerted within minutes
 * (self-observability.md §8). The common loop still claims it when it is free: the lease decides.
 * Only for kinds without an effect: both loops are one owner, so a lapsed lease can change loops.
 */
const MEANWHILE: ReadonlySet<string> = new Set(['backup.catalog.refresh'])

/**
 * The worker's operations loop over the kinds this build registers (Wave
 * 3A: the access kinds). Operations of kinds this build does not know are
 * never claimed. `admit` is the dispatch admission (Wave 5 correction F2).
 */
export function operationsLoop(
  services: RoleServices,
  runtime: Runtime,
  productKinds: readonly OperationKind[],
  admit: DispatchAdmission,
  pollMs = 2000,
) {
  const kinds = new KindRegistry(productKinds)
  const runs = runtime.metrics.counter<'outcome'>(
    'exdb_operations_loop_total',
    'Operations loop iterations by outcome.',
    {
      outcome: { values: ['idle', 'waiting', 'lease_lost', 'start_failed', 'done', 'error'] },
    },
  )
  let stopped = false
  let paused: string | undefined

  async function tick(kinds: KindRegistry): Promise<void> {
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
        // The step's outcome is already unknown or error; this makes the cause visible.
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

  const loops = [kinds, new KindRegistry(productKinds.filter((k) => MEANWHILE.has(k.kind)))]
    .filter((own) => own.names().length > 0)
    .map((own) => {
      let timer: NodeJS.Timeout | undefined
      let running: Promise<void> = Promise.resolve()
      const loop = () => {
        running = tick(own).finally(() => {
          if (!stopped) {
            timer = setTimeout(loop, pollMs)
          }
        })
      }
      return {
        start: loop,
        async stop() {
          clearTimeout(timer)
          await running
        },
      }
    })

  return {
    start() {
      if (loops.length === 0) {
        runtime.logger.info('operations.no_kinds_registered', { count: 0 })
      }
      for (const loop of loops) loop.start()
    },
    async stop() {
      stopped = true
      await Promise.all(loops.map((loop) => loop.stop()))
    },
  }
}
