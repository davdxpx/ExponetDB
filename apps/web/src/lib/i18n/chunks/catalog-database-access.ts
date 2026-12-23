import { databaseAccessMessages } from '../messages/database-access.ts'

/** The `database-access` chunk of the message catalog (`../chunks.ts`): who may do what in a database. */
export const messages = {
  ...databaseAccessMessages,
} as const
