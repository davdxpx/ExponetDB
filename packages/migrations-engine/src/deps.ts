import type { ControlStore, Tx } from '@exponetdb/control-store'
import type { Clock } from '@exponetdb/kernel'
import type { Snapshot } from '@exponetdb/postgres'
import type { Connector, Keyring } from '@exponetdb/registry'
import type { PieceHost } from './piece-runner.ts'
import type { ManagedScope } from './target.ts'

/** What the migration kinds need from the worker. */
export interface MigrationKindDeps {
  /** The worker's Control Store login. */
  readonly store: ControlStore
  readonly clock: Clock
  /** The worker's connector (migrator, verifier, observer). */
  readonly connector: Connector
  readonly installationId: string
  /** `<package version>+<commit>`, recorded in each ledger row. */
  readonly engineVersion: string
  /**
   * The worker's keyring, for the installation's excused-value key (OD-56
   * (a)). Without it a failure of a value is never excused: the analysis
   * stays incomplete and a baseline's verification fails closed.
   */
  readonly keyring?: Keyring
  /**
   * Records the schema a verified migration left as the target's expected
   * state for drift checks (drift-detection.md §7; the worker composes it
   * from diagnostics). Never changes an operation's outcome.
   */
  readonly expected?: ExpectedSchema
  /** Shorter slices and smaller pieces of a data change in pieces, for the tests. */
  readonly pace?: PieceHost['pace']
}

export interface ExpectedSchema {
  record(input: {
    readonly targetId: string
    readonly generation: number
    readonly operationId: string
    /** The fingerprint the verification saw after the last migration of the operation. */
    readonly fingerprint: string
    /**
     * The fingerprint the operation's plan started from; the baseline is not
     * replaced when the target's was another (the schema had drifted, TC-006).
     */
    readonly preFingerprint?: string
    /**
     * The operation resumed an interrupted migration. Its start says nothing about the time the
     * migration stood still, so the store decides from the snapshot taken at the interruption.
     */
    readonly resumed?: boolean
  }): Promise<unknown>
  /**
   * Keeps the schema an operation started from, or left without a passed verification: the
   * documents a later drift check tells its changes from others by, and the evidence a resume is
   * judged by. Never changes what is expected.
   */
  observe?(input: {
    readonly targetId: string
    readonly generation: number
    readonly operationId: string
    /** The schema the plan or the ledger recorded; undefined for a migration that stopped part-way. */
    readonly fingerprint?: string
    /**
     * The schema itself, when the migration's own transaction read it: only its document is kept,
     * since it may not be the target's any more. Left out, the schema is read now.
     */
    readonly snapshot?: Snapshot
  }): Promise<unknown>
  /**
   * What a migration that was given up left becomes expected, because the person who approved the
   * plan accepted it, but only when it is proven that nothing else changed since it began.
   */
  recordGivenUp?(input: {
    readonly targetId: string
    readonly generation: number
    readonly operationId: string
    /** The operation that ran last for the migration. */
    readonly lastAttempt: string
    /** The index the give-up removed, if any: the only difference it explains. */
    readonly removed: { readonly schema: string; readonly name: string } | null
    /** The schema before the migration, the one the give-up found, and the one it left. */
    readonly beforeMigration: string | null
    readonly stoppedAt: string
    readonly fingerprint: string
  }): Promise<unknown>
}

/**
 * The project's registry data the engine binds besides execution roles:
 * trusted extensions and the managed scope. Execution roles are resolved per
 * target by `execution-roles.ts` only (ADR-0034 §5).
 */
export async function projectRegistry(
  store: Pick<ControlStore | Tx, 'query'>,
  projectId: string,
): Promise<{
  readonly trustedExtensions: string[]
  readonly scope: ManagedScope
}> {
  const { rows } = await store.query(
    'migrations.project.registry',
    'SELECT trusted_extensions, managed_scope FROM registry.projects WHERE project_id = $1',
    [projectId],
  )
  const row = rows[0]
  const trusted = row?.json('trusted_extensions')
  const scope = row?.json('managed_scope') as
    | { includeSchemas?: unknown; excludeSchemas?: unknown }
    | undefined
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  return {
    trustedExtensions: strings(trusted),
    scope: {
      ...(Array.isArray(scope?.includeSchemas)
        ? { includeSchemas: strings(scope?.includeSchemas) }
        : {}),
      excludeSchemas: strings(scope?.excludeSchemas),
    },
  }
}
