import type { OperationKind } from '@exponetdb/operations'
import type { MigrationKindDeps } from './deps.ts'
import { MigrationGiveUpKind } from './give-up.ts'
import { MigrationApplyKind } from './kind.ts'
import { ImportReplayKind, MigrationBaselineKind } from './legacy.ts'
import { RevisionPurgeKind } from './purge.ts'
import { LedgerReconcileKind } from './reconcile.ts'
import { MigrationVerifyKind } from './reverify.ts'
import { MigrationRollbackKind } from './rollback.ts'

/** The migration kinds the worker registers (`migration.resume` is the apply kind over a resume plan). */
export function migrationKinds(deps: MigrationKindDeps): readonly OperationKind[] {
  return [
    new MigrationApplyKind(deps),
    new MigrationApplyKind(deps, 'migration.resume'),
    new MigrationGiveUpKind(deps),
    new MigrationVerifyKind(deps),
    new MigrationRollbackKind(deps),
    new ImportReplayKind(deps),
    new MigrationBaselineKind(deps),
    new LedgerReconcileKind(deps),
    // OD-70 (d): the purge of never-planned bundle revisions.
    new RevisionPurgeKind(deps),
  ]
}
