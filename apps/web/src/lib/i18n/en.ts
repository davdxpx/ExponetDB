/**
 * The English message catalog of the Web App (OD-1: English behind typed
 * message keys; a German catalog is another object of the same shape).
 * Sentence case, verbs that name the outcome, no exclamation marks; errors
 * say what failed and what to do next. `{name}` placeholders are filled as
 * text, never as markup.
 */
import { accessMessages } from './messages/access.ts'
import { accessAdminMessages } from './messages/access-admin.ts'
import { accessDetailMessages } from './messages/access-detail.ts'
import { accessLifecycleMessages } from './messages/access-lifecycle.ts'
import { accountMessages } from './messages/account.ts'
import { auditMessages } from './messages/audit.ts'
import { breakGlassMessages } from './messages/break-glass.ts'
import { changesMessages } from './messages/changes.ts'
import { connectSheetMessages } from './messages/connect-sheet.ts'
import { connectionsMessages } from './messages/connections.ts'
import { coreMessages } from './messages/core.ts'
import { fleetMessages } from './messages/fleet.ts'
import { infrastructureMessages } from './messages/infrastructure.ts'
import { oauthMessages } from './messages/oauth.ts'
import { plansMessages } from './messages/plans.ts'
import { projectsMessages } from './messages/projects.ts'
import { resourceFormMessages } from './messages/resource-forms.ts'
import { schemaMessages } from './messages/schema.ts'
import { settingsMessages } from './messages/settings.ts'
import { sqlMessages } from './messages/sql.ts'
import { targetMessages } from './messages/target.ts'
import { targetOverviewMessages } from './messages/target-overview.ts'
import { targetPageMessages } from './messages/target-pages.ts'
import { wave9Messages } from './messages/wave9.ts'

const core = coreMessages

/**
 * The parts of the catalog: the core messages and one module per feature
 * under `messages/` (a feature adds its own module and one line here). A key
 * defined in two parts fails `test/i18n/catalog-parts.test.ts`.
 */
export const CATALOG_PARTS = {
  core,
  target: targetMessages,
  account: accountMessages,
  oauth: oauthMessages,
  access: accessMessages,
  plans: plansMessages,
  fleet: fleetMessages,
  projects: projectsMessages,
  targetOverview: targetOverviewMessages,
  schema: schemaMessages,
  changes: changesMessages,
  targetPages: targetPageMessages,
  sql: sqlMessages,
  connections: connectionsMessages,
  connectSheet: connectSheetMessages,
  wave9: wave9Messages,
  infrastructure: infrastructureMessages,
  accessAdmin: accessAdminMessages,
  audit: auditMessages,
  settings: settingsMessages,
  resourceForms: resourceFormMessages,
  accessDetail: accessDetailMessages,
  accessLifecycle: accessLifecycleMessages,
  breakGlass: breakGlassMessages,
} as const

export const en = {
  ...core,
  ...targetMessages,
  ...accountMessages,
  ...oauthMessages,
  ...accessMessages,
  ...plansMessages,
  ...fleetMessages,
  ...projectsMessages,
  ...targetOverviewMessages,
  ...schemaMessages,
  ...changesMessages,
  ...targetPageMessages,
  ...sqlMessages,
  ...connectionsMessages,
  ...connectSheetMessages,
  ...wave9Messages,
  ...infrastructureMessages,
  ...accessAdminMessages,
  ...auditMessages,
  ...settingsMessages,
  ...resourceFormMessages,
  ...accessDetailMessages,
  ...accessLifecycleMessages,
  ...breakGlassMessages,
} as const

export type MessageKey = keyof typeof en
export type Catalog = { readonly [K in MessageKey]: string }
