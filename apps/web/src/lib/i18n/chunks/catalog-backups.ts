import { repositoryLifecycleMessages } from '../messages/repository-lifecycle.ts'
import { targetBackupsMessages } from '../messages/target-backups.ts'

/** The `backups` chunk of the message catalog (`../chunks.ts`): the Backups page of a target. */
export const messages = { ...targetBackupsMessages, ...repositoryLifecycleMessages } as const
