import { planDecisionMessages } from '../messages/plan-decision.ts'

/** The `approvals` chunk of the message catalog (`../chunks.ts`), loaded beside the pages that use it. */
export const messages = { ...planDecisionMessages } as const
