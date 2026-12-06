import { accountMessages } from '../messages/account.ts'
import { oauthMessages } from '../messages/oauth.ts'
import { sessionEndedMessages } from '../messages/session-ended.ts'

/** The `auth` chunk of the message catalog (`../chunks.ts`), loaded beside the pages that use it. */
export const messages = {
  ...accountMessages,
  ...oauthMessages,
  ...sessionEndedMessages,
} as const
