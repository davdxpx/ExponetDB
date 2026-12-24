import { breakGlassShellMessages } from '../messages/break-glass-shell.ts'
import { connectDeniedMessages } from '../messages/connect-denied.ts'
import { connectSheetMessages } from '../messages/connect-sheet.ts'
import { dialogMessages } from '../messages/dialogs.ts'
import { executionRolesMessages } from '../messages/execution-roles.ts'
import { fleetMessages } from '../messages/fleet.ts'
import { fleetAnswerMessages } from '../messages/fleet-answer.ts'
import { infrastructureSharedMessages } from '../messages/infrastructure-shared.ts'
import { plansMessages } from '../messages/plans.ts'
import { projectsMessages } from '../messages/projects.ts'
import { refusalMessages } from '../messages/refusals.ts'
import { searchMessages } from '../messages/search.ts'
import { targetMessages } from '../messages/target.ts'
import { targetPageMessages } from '../messages/target-pages.ts'

/** The `app` chunk of the message catalog (`../chunks.ts`), loaded beside the pages that use it. */
export const messages = {
  ...plansMessages,
  ...connectDeniedMessages,
  ...connectSheetMessages,
  ...executionRolesMessages,
  ...fleetMessages,
  ...fleetAnswerMessages,
  ...searchMessages,
  ...infrastructureSharedMessages,
  ...refusalMessages,
  ...targetMessages,
  ...targetPageMessages,
  ...projectsMessages,
  ...breakGlassShellMessages,
  ...dialogMessages,
} as const
