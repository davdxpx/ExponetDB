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
import { backupPrerequisitesMessages } from './messages/backup-prerequisites.ts'
import { breakGlassMessages } from './messages/break-glass.ts'
import { breakGlassShellMessages } from './messages/break-glass-shell.ts'
import { bundleDiscardMessages } from './messages/bundle-discard.ts'
import { changesMessages } from './messages/changes.ts'
import { clusterAdminMessages } from './messages/cluster-admin.ts'
import { connectDeniedMessages } from './messages/connect-denied.ts'
import { connectSheetMessages } from './messages/connect-sheet.ts'
import { connectionsMessages } from './messages/connections.ts'
import { coreMessages } from './messages/core.ts'
import { databaseAccessMessages } from './messages/database-access.ts'
import { dialogMessages } from './messages/dialogs.ts'
import { draftExecutionMessages } from './messages/draft-execution.ts'
import { errorCodeMessages } from './messages/error-codes.ts'
import { executionRolesMessages } from './messages/execution-roles.ts'
import { fleetMessages } from './messages/fleet.ts'
import { fleetAnswerMessages } from './messages/fleet-answer.ts'
import { infrastructureMessages } from './messages/infrastructure.ts'
import { infrastructureSharedMessages } from './messages/infrastructure-shared.ts'
import { migrationFailureMessages } from './messages/migration-failure.ts'
import { migrationRecoveryMessages } from './messages/migration-recovery.ts'
import { migrationReviseMessages } from './messages/migration-revise.ts'
import { nodeEnrollmentMessages } from './messages/node-enrollment.ts'
import { oauthMessages } from './messages/oauth.ts'
import { operationFailureMessages } from './messages/operation-failure.ts'
import { performanceMessages } from './messages/performance.ts'
import { planLineageMessages } from './messages/plan-lineage.ts'
import { planLintMessages } from './messages/plan-lint.ts'
import { plansMessages } from './messages/plans.ts'
import { projectRolesMessages } from './messages/project-roles.ts'
import { projectsMessages } from './messages/projects.ts'
import { refusalMessages } from './messages/refusals.ts'
import { repositoryLifecycleMessages } from './messages/repository-lifecycle.ts'
import { resourceFormMessages } from './messages/resource-forms.ts'
import { rollbackDraftMessages } from './messages/rollback-draft.ts'
import { schemaMessages } from './messages/schema.ts'
import { searchMessages } from './messages/search.ts'
import { sessionEndedMessages } from './messages/session-ended.ts'
import { settingsMessages } from './messages/settings.ts'
import { sqlMessages } from './messages/sql.ts'
import { sqlstateMessages } from './messages/sqlstate.ts'
import { targetMessages } from './messages/target.ts'
import { targetBackupsMessages } from './messages/target-backups.ts'
import { targetOverviewMessages } from './messages/target-overview.ts'
import { targetPageMessages } from './messages/target-pages.ts'
import { timelineMessages } from './messages/timeline.ts'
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
  fleetAnswer: fleetAnswerMessages,
  search: searchMessages,
  timeline: timelineMessages,
  projects: projectsMessages,
  targetOverview: targetOverviewMessages,
  schema: schemaMessages,
  changes: changesMessages,
  targetPages: targetPageMessages,
  sql: sqlMessages,
  connections: connectionsMessages,
  connectSheet: connectSheetMessages,
  wave9: wave9Messages,
  targetBackups: targetBackupsMessages,
  performance: performanceMessages,
  infrastructure: infrastructureMessages,
  infrastructureShared: infrastructureSharedMessages,
  accessAdmin: accessAdminMessages,
  audit: auditMessages,
  breakGlass: breakGlassMessages,
  databaseAccess: databaseAccessMessages,
  breakGlassShell: breakGlassShellMessages,
  dialogs: dialogMessages,
  operationFailure: operationFailureMessages,
  settings: settingsMessages,
  resourceForms: resourceFormMessages,
  accessDetail: accessDetailMessages,
  accessLifecycle: accessLifecycleMessages,
  projectRoles: projectRolesMessages,
  backupPrerequisites: backupPrerequisitesMessages,
  bundleDiscard: bundleDiscardMessages,
  clusterAdmin: clusterAdminMessages,
  connectDenied: connectDeniedMessages,
  draftExecution: draftExecutionMessages,
  errorCodes: errorCodeMessages,
  executionRoles: executionRolesMessages,
  migrationFailure: migrationFailureMessages,
  migrationRecovery: migrationRecoveryMessages,
  migrationRevise: migrationReviseMessages,
  rollbackDraft: rollbackDraftMessages,
  nodeEnrollment: nodeEnrollmentMessages,
  planLineage: planLineageMessages,
  planLint: planLintMessages,
  refusals: refusalMessages,
  repositoryLifecycle: repositoryLifecycleMessages,
  sessionEnded: sessionEndedMessages,
  sqlstate: sqlstateMessages,
} as const

export const en = {
  ...core,
  ...targetMessages,
  ...accountMessages,
  ...oauthMessages,
  ...accessMessages,
  ...plansMessages,
  ...fleetMessages,
  ...fleetAnswerMessages,
  ...searchMessages,
  ...timelineMessages,
  ...projectsMessages,
  ...targetOverviewMessages,
  ...schemaMessages,
  ...changesMessages,
  ...targetPageMessages,
  ...sqlMessages,
  ...connectionsMessages,
  ...connectSheetMessages,
  ...wave9Messages,
  ...targetBackupsMessages,
  ...performanceMessages,
  ...infrastructureMessages,
  ...infrastructureSharedMessages,
  ...accessAdminMessages,
  ...auditMessages,
  ...breakGlassMessages,
  ...databaseAccessMessages,
  ...breakGlassShellMessages,
  ...dialogMessages,
  ...operationFailureMessages,
  ...settingsMessages,
  ...resourceFormMessages,
  ...accessDetailMessages,
  ...accessLifecycleMessages,
  ...projectRolesMessages,
  ...backupPrerequisitesMessages,
  ...bundleDiscardMessages,
  ...clusterAdminMessages,
  ...connectDeniedMessages,
  ...draftExecutionMessages,
  ...errorCodeMessages,
  ...executionRolesMessages,
  ...migrationFailureMessages,
  ...migrationRecoveryMessages,
  ...migrationReviseMessages,
  ...rollbackDraftMessages,
  ...nodeEnrollmentMessages,
  ...planLineageMessages,
  ...planLintMessages,
  ...refusalMessages,
  ...repositoryLifecycleMessages,
  ...sessionEndedMessages,
  ...sqlstateMessages,
} as const

export type MessageKey = keyof typeof en
export type Catalog = { readonly [K in MessageKey]: string }
