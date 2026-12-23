import { targetOverviewMessages } from '../messages/target-overview.ts'
import { timelineMessages } from '../messages/timeline.ts'

/** The `overview` chunk of the message catalog (`../chunks.ts`), loaded beside the pages that use it. */
export const messages = { ...targetOverviewMessages, ...timelineMessages } as const
