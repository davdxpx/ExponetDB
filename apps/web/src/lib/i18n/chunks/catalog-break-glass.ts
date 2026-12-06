import { breakGlassMessages } from '../messages/break-glass.ts'

/**
 * The `break-glass` chunk of the message catalog (`../chunks.ts`): the pages of break-glass
 * settings, grants and their review.
 */
export const messages = {
  ...breakGlassMessages,
} as const
