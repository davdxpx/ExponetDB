import { infrastructureMessages } from '../messages/infrastructure.ts'

/** The `infrastructure` chunk of the message catalog (`../chunks.ts`), loaded beside the pages that use it. */
export const messages = {
  ...infrastructureMessages,
} as const
