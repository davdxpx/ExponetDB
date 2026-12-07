import { changesMessages } from '../messages/changes.ts'
import { errorCodeMessages } from '../messages/error-codes.ts'
import { migrationFailureMessages } from '../messages/migration-failure.ts'
import { operationFailureMessages } from '../messages/operation-failure.ts'
import { planLineageMessages } from '../messages/plan-lineage.ts'
import { planLintMessages } from '../messages/plan-lint.ts'
import { sqlstateMessages } from '../messages/sqlstate.ts'

/** The `changes` chunk of the message catalog (`../chunks.ts`), loaded beside the pages that use it. */
export const messages = {
  ...changesMessages,
  ...errorCodeMessages,
  ...sqlstateMessages,
  ...migrationFailureMessages,
  ...planLintMessages,
  ...planLineageMessages,
  ...operationFailureMessages,
} as const
