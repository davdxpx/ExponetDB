import { accessMessages } from '../messages/access.ts'
import { accessAdminMessages } from '../messages/access-admin.ts'
import { accessDetailMessages } from '../messages/access-detail.ts'
import { accessLifecycleMessages } from '../messages/access-lifecycle.ts'
import { auditMessages } from '../messages/audit.ts'
import { projectRolesMessages } from '../messages/project-roles.ts'
import { resourceFormMessages } from '../messages/resource-forms.ts'
import { settingsMessages } from '../messages/settings.ts'

/** The `admin` chunk of the message catalog (`../chunks.ts`), loaded beside the pages that use it. */
export const messages = {
  ...accessMessages,
  ...accessAdminMessages,
  ...accessDetailMessages,
  ...accessLifecycleMessages,
  ...projectRolesMessages,
  ...settingsMessages,
  ...resourceFormMessages,
  ...auditMessages,
} as const
