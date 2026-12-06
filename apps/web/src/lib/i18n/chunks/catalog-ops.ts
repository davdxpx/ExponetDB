import { backupPrerequisitesMessages } from '../messages/backup-prerequisites.ts'
import { clusterAdminMessages } from '../messages/cluster-admin.ts'
import { nodeEnrollmentMessages } from '../messages/node-enrollment.ts'
import { repositoryLifecycleMessages } from '../messages/repository-lifecycle.ts'
import { wave9Messages } from '../messages/wave9.ts'

/** The `ops` chunk of the message catalog (`../chunks.ts`), loaded beside the pages that use it. */
export const messages = {
  ...wave9Messages,
  ...backupPrerequisitesMessages,
  ...nodeEnrollmentMessages,
  ...clusterAdminMessages,
  ...repositoryLifecycleMessages,
} as const
