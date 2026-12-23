/**
 * What the Web App and the CLI do not share, each with the reason
 * ([`15-cli/README.md` §11](../../../../exponetdb-docs/15-cli/README.md#11-the-cli-and-the-web-app)).
 * `web-app-parity.test.ts` compares the REST operations the two sources name and fails when
 *
 * - one side uses an operation the other does not, and it has no entry here;
 * - an entry is no longer true (both sides, or neither, use the operation);
 * - a page of the Web App's navigation has no entry in `PAGES`, or an entry names a command
 *   that does not exist.
 *
 * So a new page or command either gets its counterpart in the same change or says here, in one
 * line, why not. `intended` differences stay; `open` ones are gaps somebody may close.
 *
 * Operations whose action the server refuses to the CLI (`clientKinds` in `packages/contracts`)
 * need no entry: they belong to the browser session by contract (approving, passkeys, your own
 * sessions and connected apps, typing a password, raw statement text).
 */
export interface Difference {
  readonly kind: 'intended' | 'open'
  readonly reason: string
}

const intended = (reason: string): Difference => ({ kind: 'intended', reason })
const open = (reason: string): Difference => ({ kind: 'open', reason })

const FRESH_PROOF = intended(
  'The server asks for a passkey or authenticator proof made moments ago, and the server’s step-up hand-off (ADR-0026) is not built for this action, so a person does it in the browser.',
)
const NO_REMOTE_SQL = intended(
  'The CLI runs no SQL on a target (README §8): programs and agents use it with a person’s sign-in, and the server could not tell their reads from the person’s (OD-13).',
)
const NO_SQL_EDITOR = intended(
  'Belongs to the SQL editor, and the CLI has none (README §8); reading it alone would help nobody.',
)
const NOT_BUILT = open('Not built in the CLI yet.')

/** Operations the Web App uses and the CLI does not. */
export const WEB_APP_ONLY: Readonly<Record<string, Difference>> = {
  // SQL page and Data page.
  runQuery: NO_REMOTE_SQL,
  explainQuery: NO_REMOTE_SQL,
  cancelQuery: NO_REMOTE_SQL,
  listQueryHistory: NO_SQL_EDITOR,
  listSavedQueries: NO_SQL_EDITOR,
  getSavedQuery: NO_SQL_EDITOR,
  classifySql: intended('Colors the statement while it is typed in the SQL editor.'),
  lintMigrations: intended(
    '`migration lint` runs the same rules on the local bundles without a server.',
  ),
  validateMigrations: intended(
    'Checks a draft of the SQL editor; `migration plan` sends the local bundles through the same check.',
  ),

  // One database.
  getTargetHealthHistory: NOT_BUILT,
  listSchemaObjects: NOT_BUILT,
  listDriftChecks: NOT_BUILT,
  planDriftAcceptance: NOT_BUILT,
  getLockGraph: NOT_BUILT,
  listTargetSettings: NOT_BUILT,
  listTargetRoles: NOT_BUILT,

  // Migrations.
  getMigrationStream: NOT_BUILT,
  getBundle: NOT_BUILT,
  getBundleFile: NOT_BUILT,
  discardBundle: NOT_BUILT,
  planRevisionPurge: NOT_BUILT,

  // The installation and its servers.
  getFleet: NOT_BUILT,
  getInstallationHealth: NOT_BUILT,
  listNodeCertificates: NOT_BUILT,
  listNodeJobs: NOT_BUILT,
  getAuditChain: NOT_BUILT,
  getServerRetirement: NOT_BUILT,
  getClusterRetirement: NOT_BUILT,
  listEnrollmentTokens: intended(
    '`node enrollment create` reveals its token at once into a private file; one whose reveal was not confirmed is revealed in the Web App.',
  ),

  // Access.
  getIdentity: NOT_BUILT,
  listAccessReview: NOT_BUILT,
  listGrants: NOT_BUILT,
  listServiceAccounts: NOT_BUILT,
  getServiceAccount: NOT_BUILT,
  listApiKeys: NOT_BUILT,
  getOAuthClient: NOT_BUILT,
  planRoleBinding: NOT_BUILT,
  planRoleBindingRemoval: NOT_BUILT,
  planIdentityEnable: NOT_BUILT,
  planIdentityErasure: NOT_BUILT,
  registerCimdClient: NOT_BUILT,
  refreshOAuthClientMetadata: NOT_BUILT,
  inviteIdentity: FRESH_PROOF,
  reissueInvitation: FRESH_PROOF,
  disableIdentity: FRESH_PROOF,
  revokeGrant: FRESH_PROOF,
  approveOAuthClient: FRESH_PROOF,
  rejectOAuthClient: FRESH_PROOF,
  disableOAuthClient: FRESH_PROOF,
  createServiceAccount: FRESH_PROOF,
  registerServiceAccountClient: FRESH_PROOF,
  replaceServiceAccountClientKeys: FRESH_PROOF,
  createMachineGrant: FRESH_PROOF,
  createApiKey: FRESH_PROOF,
  revokeApiKey: FRESH_PROOF,

  // Settings, notifications, authorizations.
  getPolicySettings: NOT_BUILT,
  planPolicySettings: NOT_BUILT,
  listMyNotifications: NOT_BUILT,
  acknowledgeMyNotification: NOT_BUILT,
  listNotificationChannels: NOT_BUILT,
  planNotificationChannel: NOT_BUILT,
  planNotificationChannelChange: NOT_BUILT,
  listAuthorizationWindows: NOT_BUILT,
  revokeAuthorizationWindow: NOT_BUILT,
}

/** Operations the CLI uses and the Web App does not. */
export const CLI_ONLY: Readonly<Record<string, Difference>> = {
  getProduct: intended('The Web App shows a product from the list it has already read.'),
  getFindingSummary: intended('The Web App counts the open findings on its Overview.'),
  checkScratchTarget: intended(
    'Prepares the scratch database of a legacy import together with the shell commands the CLI prints.',
  ),
  checkScratchTargetForFiles: intended(
    'As `checkScratchTarget`, for the legacy files in the working directory.',
  ),
  requestStepUp: intended('How the CLI hands the proof of presence to the browser (ADR-0026).'),
}

/**
 * Where each page of the Web App's navigation is in the CLI: the commands (canonical names), or
 * why there is none. The keys are the paths `navigation.ts` declares, each with its label.
 */
export const PAGES: Readonly<Record<string, readonly string[] | Difference>> = {
  '/ Overview': NOT_BUILT,
  '/findings Findings': ['finding list'],
  '/projects Projects': ['project list'],
  '/targets Databases': ['target list'],
  '/changes All changes': ['plan list', 'operation list'],
  '/changes/plans Plans': ['plan list'],
  '/changes/operations Operations': ['operation list'],
  '/changes/promotion Promotion': NOT_BUILT,
  '/approvals Approvals': ['approval list'],
  '/infrastructure/servers Servers': ['server list'],
  '/infrastructure/clusters Clusters': ['cluster list'],
  '/infrastructure/nodes Nodes': ['node list'],
  '/infrastructure/certificates Certificates': NOT_BUILT,
  '/backups Backups': ['backup overview'],
  '/access/people People': ['access identities'],
  '/access/roles Roles': ['access roles', 'access bindings'],
  '/access/review Access review': NOT_BUILT,
  '/access/service-accounts Service accounts': NOT_BUILT,
  '/access/oauth-clients OAuth clients': ['access oauth-clients'],
  '/access/connected-apps Connected apps': intended(
    'The server shows and ends your own consents only in the browser (`clientKinds`).',
  ),
  '/connect Connect a client': intended('A guide for setting up an MCP client; it reads nothing.'),
  '/audit Audit': ['audit list'],
  '/settings/products Products': ['product list'],
  '/settings/projects Projects': ['project list'],
  '/settings/environments Environments': ['environment list'],
  '/settings/policies Policies': NOT_BUILT,
  '/settings/notifications Notifications': NOT_BUILT,
  '/settings/installation Installation': ['whoami'],
  '/settings/break-glass Break-glass': ['break-glass list'],
}

/** The same for the pages of one database; the keys are the suffixes of `/t/<path>`. */
export const DATABASE_PAGES: Readonly<Record<string, readonly string[] | Difference>> = {
  ' Overview': ['target show', 'health'],
  '/data Data': NO_REMOTE_SQL,
  '/schema Schema': ['schema overview', 'schema show'],
  '/sql SQL': NO_REMOTE_SQL,
  '/migrations Migrations': ['migration status'],
  '/compare Compare environments': ['schema compare'],
  '/drift Drift': ['drift check'],
  '/connections Connections': ['session list'],
  '/locks Locks': NOT_BUILT,
  '/performance Performance': ['diagnose query-stats', 'diagnose table-stats'],
  '/activity Activity': ['operation list', 'audit list'],
  '/findings Findings': ['finding list'],
  '/advisors Advisors': ['diagnose advisors'],
  '/backups Backups': ['backup list'],
  '/configuration Configuration': NOT_BUILT,
}
