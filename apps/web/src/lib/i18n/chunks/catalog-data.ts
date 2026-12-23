import { bundleDiscardMessages } from '../messages/bundle-discard.ts'
import { connectionsMessages } from '../messages/connections.ts'
import { draftExecutionMessages } from '../messages/draft-execution.ts'
import { migrationRecoveryMessages } from '../messages/migration-recovery.ts'
import { migrationReviseMessages } from '../messages/migration-revise.ts'
import { rollbackDraftMessages } from '../messages/rollback-draft.ts'
import { schemaMessages } from '../messages/schema.ts'
import { sqlMessages } from '../messages/sql.ts'
import { targetOverviewMessages } from '../messages/target-overview.ts'
import { timelineMessages } from '../messages/timeline.ts'

/** The `data` chunk of the message catalog (`../chunks.ts`), loaded beside the pages that use it. */
export const messages = {
  ...schemaMessages,
  ...sqlMessages,
  ...targetOverviewMessages,
  ...timelineMessages,
  ...connectionsMessages,
  ...draftExecutionMessages,
  ...migrationRecoveryMessages,
  ...migrationReviseMessages,
  ...rollbackDraftMessages,
  ...bundleDiscardMessages,
} as const
