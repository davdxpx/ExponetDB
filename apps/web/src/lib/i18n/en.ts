/**
 * The English message catalog of the Web App (OD-1: English behind typed
 * message keys; a German catalog is another object of the same shape).
 * Sentence case, verbs that name the outcome, no exclamation marks; errors
 * say what failed and what to do next. `{name}` placeholders are filled as
 * text, never as markup.
 */
import { accessMessages } from './messages/access.ts'
import { accessAdminMessages } from './messages/access-admin.ts'
import { accountMessages } from './messages/account.ts'
import { auditMessages } from './messages/audit.ts'
import { backupPrerequisitesMessages } from './messages/backup-prerequisites.ts'
import { bundleDiscardMessages } from './messages/bundle-discard.ts'
import { changesMessages } from './messages/changes.ts'
import { clusterAdminMessages } from './messages/cluster-admin.ts'
import { connectDeniedMessages } from './messages/connect-denied.ts'
import { connectSheetMessages } from './messages/connect-sheet.ts'
import { connectionsMessages } from './messages/connections.ts'
import { coreMessages } from './messages/core.ts'
import { draftExecutionMessages } from './messages/draft-execution.ts'
import { errorCodeMessages } from './messages/error-codes.ts'
import { executionRolesMessages } from './messages/execution-roles.ts'
import { fleetMessages } from './messages/fleet.ts'
import { infrastructureMessages } from './messages/infrastructure.ts'
import { migrationFailureMessages } from './messages/migration-failure.ts'
import { migrationRecoveryMessages } from './messages/migration-recovery.ts'
import { migrationReviseMessages } from './messages/migration-revise.ts'
import { nodeEnrollmentMessages } from './messages/node-enrollment.ts'
import { oauthMessages } from './messages/oauth.ts'
import { planLineageMessages } from './messages/plan-lineage.ts'
import { planLintMessages } from './messages/plan-lint.ts'
import { plansMessages } from './messages/plans.ts'
import { projectsMessages } from './messages/projects.ts'
import { refusalMessages } from './messages/refusals.ts'
import { repositoryLifecycleMessages } from './messages/repository-lifecycle.ts'
import { schemaMessages } from './messages/schema.ts'
import { sessionEndedMessages } from './messages/session-ended.ts'
import { settingsMessages } from './messages/settings.ts'
import { sqlMessages } from './messages/sql.ts'
import { sqlstateMessages } from './messages/sqlstate.ts'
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
  refusals: refusalMessages,
  executionRoles: executionRolesMessages,
  repositoryLifecycle: repositoryLifecycleMessages,
  clusterAdmin: clusterAdminMessages,
  migrationRecovery: migrationRecoveryMessages,
  draftExecution: draftExecutionMessages,
  migrationRevise: migrationReviseMessages,
  sqlstate: sqlstateMessages,
  planLint: planLintMessages,
  errorCodes: errorCodeMessages,
  nodeEnrollment: nodeEnrollmentMessages,
  backupPrerequisites: backupPrerequisitesMessages,
  sessionEnded: sessionEndedMessages,
  bundleDiscard: bundleDiscardMessages,
  migrationFailure: migrationFailureMessages,
  planLineage: planLineageMessages,
  connectDenied: connectDeniedMessages,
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
  ...refusalMessages,
  ...executionRolesMessages,
  ...repositoryLifecycleMessages,
  ...clusterAdminMessages,
  ...migrationRecoveryMessages,
  ...draftExecutionMessages,
  ...migrationReviseMessages,
  ...sqlstateMessages,
  ...planLintMessages,
  ...errorCodeMessages,
  ...nodeEnrollmentMessages,
  ...backupPrerequisitesMessages,
  ...sessionEndedMessages,
  ...bundleDiscardMessages,
  ...migrationFailureMessages,
  ...planLineageMessages,
  ...connectDeniedMessages,
} as const

export type MessageKey = keyof typeof en
export type Catalog = { readonly [K in MessageKey]: string }
