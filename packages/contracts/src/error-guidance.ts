import { ERRORS, type ErrorCode, type ErrorDefinition } from './errors.ts'
import type { AgentUpdateEndReason, CatalogReadReason, NodeFailureReason } from './node-failures.ts'
import type { Resolution, ResolutionKind } from './resolution.ts'

export interface ErrorGuidance {
  readonly resolution: ResolutionKind
  /**
   * The remediation of a code whose catalog entry (`ERRORS`) has none. A code
   * has exactly one remediation source; the completeness test enforces it.
   */
  readonly remediation?: string
  /** For `retry` and `wait`: a default poll interval when details give none. */
  readonly pollAfterSeconds?: number
  /**
   * Guidance that replaces the above when `details.reason` names a cause
   * with a different fix (maturation AGT): the remediation and the class of
   * that cause. The catalog's own remediation stays the text for no reason.
   */
  readonly byReason?: Readonly<
    Record<string, { readonly resolution: ResolutionKind; readonly remediation: string }>
  >
  /**
   * Where the cause for `byReason` is read (maturation round 2): `details.reason` by default,
   * `details.state` (the state that refused it), `issue` (the first `details.errors[].code`
   * that `byReason` names), or `finding` (the same with `details.findings[].rule`).
   */
  readonly reasonFrom?: 'state' | 'issue' | 'finding'
}

const ADMIN = 'ask_admin' as const
const HUMAN = 'ask_human' as const

type ReasonGuidance = { readonly resolution: ResolutionKind; readonly remediation: string }

const AGENT_LOG =
  'journalctl -u exponetdb-node -u exponetdb-node-helper on the host shows the cause'

/** The next step per reason a node did not do what a job asked. */
const NODE_FAILURE_GUIDANCE = {
  journal_corrupt: {
    resolution: ADMIN,
    remediation:
      'The node agent refuses every job because it cannot write its journal, or the journal is full or damaged. If the disk of its state directory is full, make room there; the agent goes on by itself (node runbook, section 8.2; an agent up to 0.9.0 needs a restart). Otherwise run "exponetdb-node status" on the host: at about 64 MiB the journal is full, and updating the agent to the current release makes room by itself (node runbook, section 8.1). Otherwise follow section 8 there. Never edit or delete the journal by hand. Then start the operation again.',
  },
  signature_invalid: {
    resolution: ADMIN,
    remediation:
      'The node could not verify the signature of the job. Compare the job keys "exponetdb-node status" shows on the host with "exponetdb node-pki job-key list". If the active key is missing there, decommission the node and enroll it again (node runbook, section 3); otherwise report it to an administrator before anything is tried again.',
  },
  unknown_signing_key: {
    resolution: ADMIN,
    remediation:
      'The node does not trust the key that now signs the jobs, so no job can bring it that key either. Decommission the node and enroll it again (node runbook, section 3), then start the operation again.',
  },
  envelope_invalid: {
    resolution: ADMIN,
    remediation:
      'The node could not read the job, so the agent and the Control Plane do not fit together. Update the node agent to the release of the Control Plane, then start the operation again.',
  },
  node_mismatch: {
    resolution: ADMIN,
    remediation:
      'The job reached another node than the one it names. Check for a copied host or a duplicate enrollment (node_status), then start the operation again.',
  },
  job_replayed: {
    resolution: HUMAN,
    remediation:
      'The node had already seen this job and never runs one twice. Start the operation again; if it repeats, report it to an administrator.',
  },
  nonce_replayed: {
    resolution: HUMAN,
    remediation:
      'The node had already seen this job and never runs one twice. Start the operation again; if it repeats, report it to an administrator.',
  },
  args_invalid: {
    resolution: ADMIN,
    remediation:
      'The node does not accept the arguments of the job, usually because the agent is older than the Control Plane. Update the node agent, then start the operation again.',
  },
  args_hash_mismatch: {
    resolution: ADMIN,
    remediation:
      'The arguments the node received are not the signed ones, so it refused the job. Report it to an administrator before anything is tried again.',
  },
  precondition_failed: {
    resolution: ADMIN,
    remediation: `The host is not in the state the job needs: for example the PostgreSQL instance is not running, not mapped or a different one, or the repository is not set up for this node. ${AGENT_LOG}; correct it there, then start the operation again.`,
  },
  expired: {
    resolution: HUMAN,
    remediation:
      'The job reached the node after its time window. Check that the node is active (node_status) and that the time on its host is right, then start the operation again.',
  },
  not_yet_valid: {
    resolution: ADMIN,
    remediation:
      'The node refused the job because of its clock. Check on the host that the time is right and synchronized (timedatectl), then start the operation again.',
  },
  clock_untrusted: {
    resolution: ADMIN,
    remediation:
      'The node refused the job because of its clock. Check on the host that the time is right and synchronized (timedatectl), then start the operation again.',
  },
  start_unacknowledged: {
    resolution: HUMAN,
    remediation:
      'The node lost its connection before it could announce the start, so it did not run the job. Check the connection from the host to the gateway, then start the operation again.',
  },
  capability_unsupported: {
    resolution: ADMIN,
    remediation:
      'Nothing is broken and nothing was changed: the node agent on the database host does not offer this capability in the version ExponetDB needs. If the node page shows an older agent, install the current node agent on that host and restart both of its services (docs: node-runbook.md, section 11), then start again. If the agent is current, its operator turned the capability off (disabledCapabilities in the node configuration); turning it on again is their decision.',
  },
  capability_disabled: {
    resolution: ADMIN,
    remediation:
      'The operator of the host turned this capability off (disabledCapabilities in the node configuration). It is their decision to turn it on again.',
  },
  request_invalid: {
    resolution: ADMIN,
    remediation:
      'The root helper on the host did not accept the request of the agent: the two are from different releases. Install both from the same release and restart them, then start the operation again.',
  },
  job_invalid: {
    resolution: ADMIN,
    remediation: `The root helper on the host refused the job (signature, time window, arguments or a damaged ledger). Check the clock of the host and that agent and helper are from the same release; ${AGENT_LOG}. Then start the operation again.`,
  },
  operation_mismatch: {
    resolution: ADMIN,
    remediation:
      'The host does not allow this capability: it is turned off in the node configuration (disabledCapabilities), or helper and agent are from different releases. Correct it on the host, then start the operation again.',
  },
  replayed: {
    resolution: HUMAN,
    remediation:
      'The root helper had already carried out this job and never does so twice. Read the current state first, then start a new operation if it is still needed.',
  },
  not_configured: {
    resolution: ADMIN,
    remediation:
      'The configuration of the node does not contain what the job names (the PostgreSQL instance or the repository). Add it on the host (node runbook, backup adoption guide), then start the operation again.',
  },
  unsupported: {
    resolution: ADMIN,
    remediation: `The host cannot do this: a program or version it needs is missing. ${AGENT_LOG}; install it, then start the operation again.`,
  },
  outcome_unknown: {
    resolution: HUMAN,
    remediation:
      'The host could not say whether the step took effect. Read the current state before anything is started again.',
  },
  repository_missing: {
    resolution: ADMIN,
    remediation:
      'The backup repository has no stanza for this cluster: it was deleted, moved or never created. Check the location and the stanza in the pgBackRest configuration of the host, then refresh the list again.',
  },
  repository_unreadable: {
    resolution: ADMIN,
    remediation: `The backup engine could not read the repository: a wrong cipher key, damaged files, or storage it cannot reach. Run "pgbackrest info" for the stanza on the host as the engine user to see the error, correct it, then refresh the list again.`,
  },
  failed: {
    resolution: ADMIN,
    remediation: `The root helper on the host tried the step and it failed. ${AGENT_LOG}; correct it, then start the operation again.`,
  },
  helper_unavailable: {
    resolution: ADMIN,
    remediation:
      'The agent could not reach the root helper on the host. Check it there (systemctl status exponetdb-node-helper.socket exponetdb-node-helper.service), restart it if needed, then start the operation again.',
  },
  run_limit: {
    resolution: HUMAN,
    remediation: `The step took longer than the node allows and was stopped. Check the load of the host and whether the storage answers slowly, then start the operation again; ${AGENT_LOG}.`,
  },
  interrupted: {
    resolution: HUMAN,
    remediation:
      'The step was stopped, for example because the node agent was restarted; it is not resumed. Start the operation again once the node is active (node_status).',
  },
  result_invalid: {
    resolution: ADMIN,
    remediation:
      'The answer of the node does not have the agreed form, so it was not used. Update the node agent to the release of the Control Plane, then start the operation again.',
  },
  capability_failed: {
    resolution: ADMIN,
    remediation: `The node tried the step and it failed. ${AGENT_LOG}; correct it, then start the operation again.`,
  },
  proof_invalid: {
    resolution: ADMIN,
    remediation:
      'The node did not prove that it holds the key it generated, so no certificate was issued. Start the operation again; if it repeats, check the node before you trust it.',
  },
  drill_host_refused: {
    resolution: ADMIN,
    remediation:
      "The server that runs this cluster's drills refused it, and nothing was restored. The journal of the root helper there names the cause (journalctl -u exponetdb-node-helper): for example no entry in /etc/exponetdb-node/foreign-clusters.json, a pgBackRest configuration others can read, a missing PostgreSQL version or pgBackRest, another restore that runs there, or a copy of an earlier drill. Correct it, then start the drill again.",
  },
  copy_in_use: {
    resolution: ADMIN,
    remediation:
      'Nothing was removed: the process that the postmaster.pid of the restored copy names may be a server on that copy. Look at it on the host: its number is the first line of postmaster.pid in the directory of the copy under /var/lib/exponetdb-node-engine/scratch. The number 1 means a server in a container that was given this directory; look for that container. If a server uses the copy, stop it, then discard the copy again. Otherwise discard it again after that process has ended; only when you are sure that no server and no container uses the copy, delete its postmaster.pid and discard it again.',
  },
  statement_invalid: {
    resolution: ADMIN,
    remediation:
      'The answer of the node carries no valid signature, so it was not used. Check the node and its identity (node_status) before anything is started again.',
  },
  no_answer: {
    resolution: HUMAN,
    remediation:
      'The node did not take the job in time, or never reported how it ended. Check that the node is active and sends heartbeats (node_status), then start the operation again.',
  },
  worker_interrupted: {
    resolution: HUMAN,
    remediation:
      'The Control Plane stopped before the step ended, usually because its server was restarted. Start the operation again.',
  },
} as const satisfies Record<NodeFailureReason, ReasonGuidance>

const UNSETTLED =
  'Do not start the operation again until its outcome is settled: ExponetDB asks this node again by itself once it answers.'

/** Once the node is enrolled again, the old one cannot be asked any more. */
const ENROLL_AGAIN =
  'If the node must be enrolled again, first look on the host whether the step ran and record it (exponetdb operation force-release), because the new node cannot be asked about it.'

const AGENT_UPDATE_LOG =
  'The node runs its earlier agent version. Read "journalctl -u exponetdb-node-update-guard -u exponetdb-node -u exponetdb-node-helper" on the host for the cause, correct it, then plan the update again.'

const agentUpdate = (cause: string): ReasonGuidance => ({
  resolution: ADMIN,
  remediation: `${cause} ${AGENT_UPDATE_LOG}`,
})

/** The next step per reason a new agent version did not stay. */
const AGENT_UPDATE_GUIDANCE = {
  not_confirmed_in_time: {
    resolution: ADMIN,
    remediation:
      'The new version was not confirmed within 15 minutes, usually because the connection between the host and the gateway, or the worker, was interrupted. The node runs its earlier agent version. Check that the node is active and the worker runs, then plan the update again.',
  },
  not_started_in_time: {
    resolution: HUMAN,
    remediation:
      'The switch did not begin within 10 minutes, so it was given up; nothing on the host changed. Plan the update again.',
  },
  host_restarted: {
    resolution: HUMAN,
    remediation:
      'The host was restarted before the new version ran. The node runs its earlier agent version. Plan the update again.',
  },
  run_active: {
    resolution: 'replan',
    remediation:
      'A backup or a restore was running on the host, so the agent was not stopped; nothing on the host changed. Plan the update again once it has ended.',
  },
  agent_restarts: agentUpdate('The new agent ended and was started again three times.'),
  helper_failed: agentUpdate('The root helper of the new version did not run.'),
  watch_restarted: agentUpdate(
    'The host or its update guard restarted repeatedly during the trial.',
  ),
  switch_failed: agentUpdate('The host could not switch to the new version.'),
  guard_not_started: agentUpdate('The update guard could not be started, so nothing was switched.'),
  guard_restarted: agentUpdate('The update guard ended while it switched.'),
  link_changed: agentUpdate('Someone changed the installed version on the host during the trial.'),
  record_lost: agentUpdate('The record of the update on the host was lost or damaged.'),
} as const satisfies Record<AgentUpdateEndReason, ReasonGuidance>

/** The same for an operation whose outcome nobody can tell yet: the node cannot even be asked. */
const UNSETTLED_GUIDANCE = {
  journal_corrupt: {
    resolution: ADMIN,
    remediation: `The node agent refuses every job because it cannot write its journal, or the journal is full or damaged, so it cannot say what ran either. If the disk of its state directory is full, make room there; the agent goes on by itself (node runbook, section 8.2; an agent up to 0.9.0 needs a restart). Otherwise run "exponetdb-node status" on the host: at about 64 MiB the journal is full, and updating the agent makes room by itself (node runbook, section 8.1); otherwise follow section 8 there. ${UNSETTLED} ${ENROLL_AGAIN}`,
  },
  signature_invalid: {
    resolution: ADMIN,
    remediation: `The node could not verify the signature of the job, so it cannot be asked what ran either. Compare the job keys "exponetdb-node status" shows on the host with "exponetdb node-pki job-key list". ${UNSETTLED} ${ENROLL_AGAIN}`,
  },
  unknown_signing_key: {
    resolution: ADMIN,
    remediation: `The node does not trust the key that now signs the jobs, so it cannot be asked what ran either. Look on the host whether the step ran and record it (exponetdb operation force-release); only then decommission the node and enroll it again (node runbook, section 3), because the new node cannot be asked about it.`,
  },
} as const satisfies Partial<Record<NodeFailureReason, ReasonGuidance>>

const IDENTITY_MISMATCH = {
  identity_mismatch: {
    resolution: ADMIN,
    remediation:
      'The repository holds the backups of another PostgreSQL cluster than the registered one, so nothing of it was read. Check the stanza and the repository index of the record against the pgBackRest configuration of the host.',
  },
} as const satisfies Record<string, ReasonGuidance>

/** The next step per reason a backup was not proven (`backup.verify`). */
const BACKUP_VERIFY_GUIDANCE = {
  backup_check_failed: {
    resolution: ADMIN,
    remediation:
      'The verification of the backup ended with a problem: a damaged or missing file, a gap in the WAL archive after it, or an archive that could not be listed. Do not rely on it until it is settled: check that the host reaches the repository and that WAL archiving works, then verify again. If it fails again, make a new full backup and verify that one.',
  },
  backup_damaged: {
    resolution: ADMIN,
    remediation:
      'The verification read the backup and found files that are damaged, incomplete or missing. Do not rely on it: make a new backup now, verify that one, and look at the storage of the repository. An older backup may still be whole; verify it before it is needed.',
  },
  backup_not_read: {
    resolution: ADMIN,
    remediation:
      'The verification did not read the backup to its end, so nothing is proven about it. Check that the host reaches the repository, that its credentials are valid and that the host has the memory and the PostgreSQL programs for it, then verify again. If that fails too, make a new backup and verify that one.',
  },
} as const satisfies Record<string, ReasonGuidance>

const READ_AGAIN = {
  read_again_since: {
    resolution: HUMAN,
    remediation:
      'The repository was read again since, so the reason of this read is no longer kept. Look at the state of the backup repositories; if a list is still incomplete, refresh again.',
  },
} as const satisfies Record<string, ReasonGuidance>

const STALE_LIST =
  'Until then the protection state treats the list as out of date, and no backup is marked as missing.'

/** The next step per reason a backup list was not read completely (`backup.catalog.refresh`). */
const CATALOG_READ_GUIDANCE = {
  entries_not_understood: {
    resolution: ADMIN,
    remediation: `The backup engine lists backups whose entries the node agent cannot read; all others were read. Update the node agent; if it stays, compare "pgbackrest info" (or "restic snapshots") on the host with the list here. ${STALE_LIST}`,
  },
  too_many_archives: {
    resolution: ADMIN,
    remediation: `The repository holds more than 64 WAL archive ids, more than the node reports. An administrator decides whether archives of old PostgreSQL versions are still needed; nothing has to be removed for the backups that were read. ${STALE_LIST}`,
  },
  list_changed_while_read: {
    resolution: HUMAN,
    remediation: `The repository changed during every attempt to read its list, for example while a backup or an expiry ran. Refresh again once it is finished. ${STALE_LIST}`,
  },
  list_too_long: {
    resolution: ADMIN,
    remediation: `The repository lists more backups or WAL gaps than one refresh reads. Shorten the retention of the repository, then refresh again. ${STALE_LIST}`,
  },
  archives_over_limit: {
    resolution: ADMIN,
    remediation: `The installed node agent reports at most 16 WAL archive ids. Update the node agent: a current one reports 64. ${STALE_LIST}`,
  },
  backups_over_limit: {
    resolution: ADMIN,
    remediation: `The installed node agent reports at most 1000 backups in one list. Update the node agent: a current one is read page by page, to the end. ${STALE_LIST}`,
  },
  wal_gaps_over_limit: {
    resolution: ADMIN,
    remediation: `The installed node agent reports at most 64 gaps of the WAL archive and cannot say whether anything else is missing from the list. Update the node agent: a current one is read page by page, to the end. ${STALE_LIST}`,
  },
} as const satisfies Record<CatalogReadReason, ReasonGuidance>

/**
 * Resolution class and the missing remediation texts of every catalog code
 * (maturation AGT; error-model.md §3.1). Kept beside `ERRORS` instead of in
 * it so the catalog entries stay unchanged; `satisfies Record<ErrorCode, …>`
 * makes a new code without guidance a type error.
 */
export const ERROR_GUIDANCE = {
  // ----- Plans and operations -----
  PLAN_STALE: { resolution: 'replan' },
  PLAN_EXPIRED: { resolution: 'replan' },
  ORDER_DIVERGES_FROM_EVIDENCE: { resolution: HUMAN },
  PLAN_ALREADY_USED: {
    resolution: 'replan',
    remediation:
      'The plan was consumed. If you applied it yourself through this client, plan_apply with the same planId returns its operation; otherwise list operations with operation_list {planId} to find it, or make a new plan.',
  },
  PLAN_NOT_FOUND: { resolution: 'fix_input' },
  PLAN_BINDING_ACTOR: {
    resolution: 'replan',
    remediation:
      'A plan is bound to the identity and client that created it. Make a new plan with your own client and apply that one.',
  },
  PLAN_DENIED: {
    resolution: 'fix_input',
    remediation:
      'The plan is stored but can never be applied. Read why with plan_explain (the planId of this refusal; details.rules names the denying rules), change the bundle or the order of work so they pass, and plan again. A rule plan_explain marks overridableByBreakGlass can be overridden only by a person, never by you: give your human the plan link; they may activate break-glass and plan again under the grant.',
  },
  APPROVAL_REQUIRED: {
    resolution: HUMAN,
    remediation:
      'A person must approve this change in the Web App. Give your human the approval link of the operation; you cannot approve it yourself.',
  },
  HUMAN_APPLY_REQUIRED: { resolution: HUMAN },
  APPROVALS_PENDING_LIMIT: { resolution: HUMAN },
  REAUTH_REQUIRED: {
    resolution: HUMAN,
    remediation:
      'A person must prove presence again (passkey or TOTP) in the Web App or the CLI, then repeat the request. An agent cannot satisfy it.',
  },
  APPROVAL_COOLING_PERIOD: {
    resolution: 'retry',
    remediation:
      'Only a person meets this code (an agent never applies a critical plan): after the time in details, the person applies again with a fresh re-authentication.',
  },
  SELF_APPROVAL_UNACKNOWLEDGED: {
    resolution: 'fix_input',
    remediation: 'Confirm in the request that you approve your own plan, then send it again.',
  },
  // Maturation APR (D-7, D-9, D-8): the catalog carries the remediation; each is
  // fixed by changing the request (apply alone, leave a plan out of the set).
  SELF_APPROVAL_TWO_STEP: { resolution: 'fix_input' },
  APPROVAL_BATCH_REFUSED: { resolution: 'fix_input' },
  AUTHORIZATION_WINDOW_REFUSED: { resolution: 'fix_input' },
  APPROVAL_NOT_PENDING: {
    resolution: 'none',
    remediation:
      'Read the operation (operation_get): it was decided, canceled, expired or never needed an approval.',
  },
  APPROVAL_EXPIRED: { resolution: 'replan' },
  APPROVAL_DUPLICATE: {
    resolution: 'none',
    remediation:
      'Your decision is recorded already; another approver must decide if more are needed.',
  },
  BREAK_GLASS_REQUIRED: {
    resolution: HUMAN,
    remediation:
      'Only a person with a break-glass grant can override the listed rules (an agent never can). Report the rules to your human, or change the plan so the rules pass.',
  },
  BREAK_GLASS_UNAVAILABLE: { resolution: HUMAN },
  // Break-glass v2 (maturation BG): only a person activates, revokes or reviews; an agent that
  // meets one of these hands over. The catalog entries carry the remediation.
  BREAK_GLASS_GRANT_ENDED: { resolution: HUMAN },
  BREAK_GLASS_ALREADY_ACTIVE: { resolution: HUMAN },
  BREAK_GLASS_LIMIT_REACHED: { resolution: HUMAN },
  BREAK_GLASS_REVIEW_OVERDUE: { resolution: HUMAN },
  BREAK_GLASS_NOTIFICATION_DEGRADED: { resolution: HUMAN },
  BREAK_GLASS_REVIEW_NOT_INDEPENDENT: { resolution: HUMAN },
  BREAK_GLASS_RELEASE_NOT_INDEPENDENT: { resolution: HUMAN },
  BREAK_GLASS_RULE_NOT_APPLICABLE: { resolution: 'fix_input' },
  OPERATION_NOT_FOUND: { resolution: 'fix_input' },
  OPERATION_CONFLICT: {
    resolution: 'retry',
    pollAfterSeconds: 15,
    remediation:
      'Another operation holds the same exclusivity domain (details.blockingOperationId). Observe it with operation_get and send the request again once it finished.',
  },
  OPERATION_NOT_CANCELABLE: {
    resolution: 'none',
    remediation:
      'A started operation is never interrupted. Observe it with operation_get until it finishes.',
    // Round-2 UXT-5 N5: the text follows the state that refused the cancel.
    reasonFrom: 'state',
    byReason: {
      canceled: {
        resolution: 'none',
        // AGT's wording (UXT-5 N5, merged): a canceled operation never started.
        remediation: 'It was already canceled and never ran; nothing to cancel.',
      },
      succeeded: {
        resolution: 'none',
        remediation:
          'It already finished (succeeded); nothing to cancel. operation_get shows its outcome.',
      },
      failed: {
        resolution: 'none',
        remediation:
          'It already finished (failed); nothing to cancel. Read it with operation_get and follow its resolution.',
      },
      verification_failed: {
        resolution: 'none',
        remediation:
          'It already finished (verification failed); nothing to cancel. Read it with operation_get and follow its resolution.',
      },
      needs_attention: {
        resolution: 'none',
        remediation:
          'It already ran and needs attention; nothing to cancel. Read it with operation_get and follow its resolution.',
      },
      needs_reconciliation: {
        resolution: 'none',
        remediation:
          'It already ran and needs reconciliation; nothing to cancel. Read it with operation_get and follow its resolution.',
      },
    },
  },

  OPERATION_NOT_RETRYABLE: {
    resolution: 'none',
    remediation:
      'Read the operation (operation_get) and follow its resolution: only an operation that needs attention after an applied change can be verified again.',
  },
  OPERATION_NOT_RELEASABLE: { resolution: 'none' },
  OPERATION_CANCELLED: {
    resolution: 'replan',
    remediation:
      'The operation was canceled (by its requester, or an approver rejected it) and nothing ran; its plan is consumed. Make a new plan if the change is still wanted, and ask your human why it was rejected.',
    // Maturation round 2 (UXT-5 N6): say who ended it.
    byReason: {
      approval_rejected: {
        resolution: 'replan',
        remediation:
          'An approver rejected it and nothing ran; its plan is consumed. Read approval.reason for why (when given); change the plan accordingly or ask your human, then plan again.',
      },
      canceled_by_requester: {
        resolution: 'none',
        remediation:
          'Its requester canceled it before it started and nothing ran; its plan is consumed. Make a new plan only if the change is still wanted.',
      },
    },
  },
  OUTCOME_UNKNOWN: {
    resolution: HUMAN,
    pollAfterSeconds: 60,
    remediation:
      'Do not retry: the outcome is being reconciled. Stop polling in a tight loop and report the operation id to your human; a person resolves it if reconciliation does not.',
    byReason: {
      ...UNSETTLED_GUIDANCE,
      agent_return_failed: {
        resolution: ADMIN,
        remediation:
          'The new agent version did not stay and the earlier one did not come up again, so the node may be out of reach; PostgreSQL is not affected. Both versions are still on the host. Bring the earlier version up as the node runbook says (section 8.3). ExponetDB asks the node again by itself, first after some minutes and then less often, and closes this operation once the earlier version answers; if the node cannot come back or runs another version, record what you found ("exponetdb operation force-release" with this operation, --outcome and --reason).',
      },
      agent_update_open: {
        resolution: ADMIN,
        remediation:
          'The node answers, but the update neither finished nor went back within 30 minutes. Read "journalctl -u exponetdb-node-update-guard" on the host and start that unit if it does not run (node runbook, section 8.3). ExponetDB asks the node again by itself and closes this operation once the host names an end; until then the node and the backups and configuration of its clusters take no other change.',
      },
    },
  },
  PRECONDITION_FAILED: {
    resolution: 'fix_input',
    // Maturation DBX: a missing setup step is named by details.reason, its fix by failure.remediation.
    remediation:
      'When details.reason names a missing setup step of the installation, complete that step (a failed operation names the fix in failure.remediation); otherwise read the object again and repeat the request with its current state.',
  },
  IDEMPOTENCY_KEY_REUSED: {
    resolution: 'fix_input',
    remediation:
      'Use a new idempotency key for a different request, or repeat the original arguments to get the first answer.',
  },
  // ----- Migrations -----
  MIGRATION_CHECKSUM_MISMATCH: { resolution: 'fix_input' },
  MIGRATION_DEPENDENCY_MISSING: {
    resolution: 'fix_input',
    remediation:
      'Plan the missing dependency together with this migration, or apply it first (migration_status lists what is applied).',
  },
  MIGRATION_DEPENDENCY_UNVERIFIED: {
    resolution: 'replan',
    remediation: 'Verify the dependency on this target first (migration_verify), then plan again.',
  },
  MIGRATION_DEPENDENCY_CYCLE: {
    resolution: 'fix_input',
    remediation: 'Remove the cycle from dependsOn in the manifests and plan again.',
  },
  MIGRATION_DEPENDENCY_UNKNOWN: {
    resolution: 'fix_input',
    remediation:
      'Correct dependsOn, or include the named bundle in the request (or ingest it first with bundle_ingest).',
  },
  MIGRATION_MANIFEST_INVALID: {
    resolution: 'fix_input',
    remediation:
      'Correct migration.yaml against the manifest schema (resource exponetdb://schemas/migration-manifest/v1) and send it again.',
    // Round-2 UXT-4 F1: a missing execution value is set by the project defaults (a SQL draft has
    // no migration.yaml of its own), so the remediation names them and where they are sent.
    reasonFrom: 'issue',
    byReason: {
      unresolved_execution_role: {
        resolution: 'fix_input',
        remediation:
          'Name an execution role alias: send the project defaults with the request (REST and MCP: defaults.role, an alias migration_validate lists for the target, with defaults.searchPath; CLI: the defaults block of exponetdb.project.yaml), or set execution.role in migration.yaml.',
      },
      unresolved_search_path: {
        resolution: 'fix_input',
        remediation:
          'Give a search path: send the project defaults with the request (REST and MCP: defaults.searchPath, for example ["public"]; CLI: the defaults block of exponetdb.project.yaml), or set execution.searchPath in migration.yaml.',
      },
    },
  },
  MIGRATION_BUNDLE_INVALID: {
    resolution: 'fix_input',
    remediation: 'Correct the bundle named in details (layout, encoding, files) and send it again.',
    byReason: {
      rollback_file_mismatch: {
        resolution: 'fix_input',
        remediation:
          'down.sql and the manifest disagree. With a down.sql, migration.yaml needs "rollback:" with "script: down.sql" and "safety: safe", "lossy" or "unsafe" under it; without one, it must not name it. Correct it and send the bundle again.',
      },
      verify_file_mismatch: {
        resolution: 'fix_input',
        remediation:
          'verify.sql and the manifest disagree. With a verify.sql, migration.yaml needs "verification:" with "runtimeChecks: verify.sql" under it; without one, "runtimeChecks: none". Correct it and send the bundle again.',
      },
    },
  },
  MIGRATION_LINT_BLOCKED: {
    resolution: 'fix_input',
    remediation:
      'Run migration_lint, fix the blocking findings in the bundle (the authoring guide shows the safe patterns) and plan again.',
    reasonFrom: 'finding',
    byReason: {
      nontransactional_not_alone: {
        resolution: 'fix_input',
        remediation:
          'The plan holds several bundles, and one of them, perhaps a pending dependency it pulls in, runs outside a transaction; what is in them was not checked yet. Each one with execution.transactional: false needs a plan of its own. Follow dependsOn: plan and apply what comes before it, then it alone, then the rest. Both are in migration.yaml, and in bundles_list for stored bundles.',
      },
    },
  },
  MIGRATION_ALREADY_APPLIED: {
    resolution: 'none',
    remediation:
      'Nothing to do: the migration is applied. Check migration_status for its verification.',
  },
  VERIFY_CONSTRUCT_UNSUPPORTED: { resolution: 'fix_input' },
  MIGRATION_STATEMENT_FORBIDDEN: { resolution: 'fix_input' },
  MIGRATION_LOCK_TIMEOUT: { resolution: 'replan', pollAfterSeconds: 60 },
  MIGRATION_EXECUTION_FAILED: {
    resolution: 'fix_input',
    remediation:
      'Nothing was committed for a transactional bundle. Read the operation for the SQLSTATE, fix the bundle under a new migration id or revision, and plan again.',
  },
  MIGRATION_REQUIREMENT_UNMET: {
    resolution: ADMIN,
    remediation:
      'An administrator must provide the PostgreSQL version or extension the manifest requires, or change the requirement in the bundle.',
  },
  MIGRATION_INCOMPLETE: { resolution: 'replan' },
  MIGRATION_REVERTED: { resolution: 'fix_input' },
  MIGRATION_ROLLBACK_BLOCKED: {
    resolution: HUMAN,
    // Round-2 UXT-1 N-09: the catalog text fits dependents_applied only; each reason its own.
    byReason: {
      dependents_applied: {
        resolution: 'fix_input',
        remediation:
          'Migrations that depend on it are applied: roll those back first (newest first), or write a forward migration.',
      },
      not_latest: {
        resolution: 'fix_input',
        remediation:
          'Only the newest applied migration can be rolled back: roll back the later ones first, or write a forward migration.',
      },
      no_down_sql: {
        resolution: 'fix_input',
        remediation:
          'No stored revision with this applied checksum has a down.sql. Store one (the same id, up.sql and execution fields with a down.sql and rollback in migration.yaml: the apply checksum does not change) and plan the rollback again, or undo it with a forward migration.',
      },
    },
  },
  // Maturation F-10: the catalog's remediation names the step per details.reason.
  MIGRATION_BUNDLE_NOT_DISCARDABLE: { resolution: HUMAN },
  VERIFICATION_FAILED: {
    resolution: HUMAN,
    remediation:
      'The change is applied but its verification failed; nothing is rolled back automatically. Read the failing expectations (operation_get). If verify.sql is wrong, store a verify revision (same migration id and up.sql, corrected verify.sql) and verify again (migration_verify); if the change is wrong, a forward fix is a new migration that depends on it.',
    // A catalog refresh reads several repositories: the first one not read, or not completely.
    byReason: {
      ...NODE_FAILURE_GUIDANCE,
      ...CATALOG_READ_GUIDANCE,
      ...IDENTITY_MISMATCH,
      ...READ_AGAIN,
      ...BACKUP_VERIFY_GUIDANCE,
      gave_way: {
        resolution: 'none',
        remediation:
          'ExponetDB stopped its own check or drill, because something somebody asked for was waiting, the time of the next backup had come, or the weekly drill was switched off. This says nothing about the backup. While its schedule is on, it is tried again by itself.',
      },
      time_limit: {
        resolution: HUMAN,
        remediation:
          'The drill did not get through in its time and was stopped. This says nothing about the backup, but it proves nothing either. One that ExponetDB started has three hours, one a person starts has a day. If that is not enough either, restore on a faster server.',
      },
      space_reserve: {
        resolution: ADMIN,
        remediation:
          'The drill was stopped before it filled the disk that its copy shares. This says nothing about the backup. Make room on that disk, then start a drill.',
      },
      run_lost: {
        resolution: HUMAN,
        remediation:
          'Nobody saw how the drill ended, for example because its server or its agent went away. This says nothing about the backup. Look whether the agent answers, then start a drill again.',
      },
    },
  },
  VERIFICATION_ERROR: {
    resolution: 'retry',
    pollAfterSeconds: 60,
    remediation:
      'Verification could not run. Run migration_verify again later, or ask a person to retry the verification of the operation (Web App or CLI).',
    byReason: {
      backup_list_not_read: {
        resolution: 'retry',
        remediation:
          'The backup run ended, but the list of its repository could not be read to confirm the backup. The backup repositories name the reason; once it is corrected, a person retries the verification of the operation (Web App or CLI): the list is read again, no second backup runs. Until then this operation holds back later runs of the cluster; force-release ends it without that proof.',
      },
    },
  },
  SCHEMA_FINGERPRINT_MISMATCH: {
    resolution: 'replan',
    remediation:
      'The schema changed since it was observed. Check drift (drift_check), then plan again on the current state.',
  },
  LEDGER_DIVERGENCE: { resolution: ADMIN },
  LEDGER_NOT_INITIALIZED: {
    resolution: ADMIN,
    remediation:
      'An administrator must initialize the target (a baseline or a legacy import) before migrations can be planned.',
  },
  LEGACY_IMPORT_AMBIGUOUS: {
    resolution: HUMAN,
    remediation: 'A person must decide the listed import items in the Web App or the CLI.',
  },
  LEGACY_IMPORT_TRUNCATED: { resolution: HUMAN },
  LEGACY_IMPORT_ANALYSIS_OUTDATED: { resolution: HUMAN },
  // ----- Evidence and policy -----
  STAGING_EVIDENCE_MISSING: {
    resolution: 'replan',
    remediation:
      'Apply and verify the same checksum on the evidence target first (normally staging: migration_plan and plan_apply there), then plan production again.',
  },
  STAGING_VERIFICATION_FAILED: {
    resolution: 'fix_input',
    remediation:
      'Verification on the evidence target failed or is pending. Resolve it there (operation_get on its operation), then plan production again.',
  },
  STAGING_EVIDENCE_UNREACHABLE: {
    resolution: 'retry',
    pollAfterSeconds: 60,
    remediation:
      'The evidence target could not be read. Plan again later; if it persists, report it.',
  },
  EVIDENCE_CHAIN_MISCONFIGURED: {
    resolution: ADMIN,
    remediation:
      'An administrator must correct the evidence configuration of the project or environment.',
  },
  POLICY_DENIED: {
    resolution: 'fix_input',
    remediation:
      'Read the denying rules (details, plan_get or plan_explain) and change the request so they pass; policy settings are changed only by people.',
  },
  MAINTENANCE_WINDOW_REQUIRED: {
    resolution: 'replan',
    remediation:
      'Plan and apply inside the maintenance window, or ask a person to schedule it for the window.',
  },
  BACKUP_REQUIRED: {
    resolution: ADMIN,
    remediation:
      'A verified backup newer than the required age must exist first; ask an administrator to run and verify one (a logical backup does not count), then plan again.',
  },
  BACKUP_NOT_VERIFIED: {
    resolution: ADMIN,
    remediation: 'Ask an administrator to verify the backup, or use a verified one.',
  },
  // ----- Authentication and authorization -----
  UNAUTHENTICATED: {
    resolution: HUMAN,
    remediation: 'Sign in again (a new OAuth authorization for an MCP client).',
  },
  TOKEN_EXPIRED: {
    resolution: 'fix_input',
    remediation: 'Refresh the access token, then send the request with the new one.',
  },
  INSUFFICIENT_SCOPE: { resolution: HUMAN },
  PERMISSION_DENIED: {
    resolution: ADMIN,
    byReason: {
      // REV-AGT P2-1: no role makes a people-only action possible for an agent.
      human_only: {
        resolution: HUMAN,
        remediation:
          'Only a person through the Web App or the CLI can do this; no role or consent lets this client do it. Tell your human.',
      },
      client_kind: {
        resolution: HUMAN,
        remediation:
          'This client kind may not do this; a person through the Web App or the CLI can. Tell your human.',
      },
      grant_restriction: {
        resolution: HUMAN,
        remediation:
          'This grant excludes it (whoami lists its scopes and restrictions). Report it to your human; a wider consent is their decision.',
      },
      tier_unknown: {
        resolution: ADMIN,
        remediation:
          "The target's tier is not known, so nothing tier-bound is allowed; an administrator must place it in an environment with a tier.",
      },
    },
  },
  TARGET_NOT_IN_GRANT: {
    resolution: HUMAN,
    remediation:
      'This grant does not cover the target (whoami lists its restrictions). Report it to your human; a wider consent is their decision, and only if the task needs it.',
  },
  TIER_NOT_PERMITTED: {
    resolution: HUMAN,
    remediation:
      'This grant does not cover this tier (whoami lists its tiers). Report it to your human; a wider consent is their decision, and only if the task needs it.',
  },
  GRANT_REVOKED: {
    resolution: HUMAN,
    remediation: 'The grant was revoked. Your human must authorize the client again.',
  },
  CLIENT_NOT_APPROVED: {
    resolution: ADMIN,
    remediation: 'An administrator must approve the OAuth client before it can be used.',
  },
  AUTHORIZATION_REQUEST_INVALID: { resolution: HUMAN },
  USER_CODE_INVALID: { resolution: HUMAN },
  SCOPE_NOT_DELEGABLE: {
    resolution: ADMIN,
    remediation:
      'Request only scopes whose permission the person holds and the client may receive; an administrator grants missing roles.',
  },
  PRODUCTION_CONFIRMATION_REQUIRED: {
    resolution: 'fix_input',
    remediation: 'Confirm production authority explicitly in the request, then send it again.',
  },
  CLIENT_METADATA_INVALID: {
    resolution: 'retry',
    remediation:
      'Retry the authorization later; if it fails again, the client metadata document must be corrected or republished.',
  },
  AUTHENTICATION_FAILED: {
    resolution: HUMAN,
    remediation: 'Check what was entered and start the sign-in again.',
  },
  SESSION_EXPIRED: { resolution: HUMAN, remediation: 'Sign in again.' },
  AMBIGUOUS_CREDENTIALS: {
    resolution: 'fix_input',
    remediation: 'Send either the session cookie or the bearer credential, not both.',
  },
  CSRF_FAILED: {
    resolution: 'fix_input',
    remediation:
      'Reload the page to get a fresh CSRF token and send the request from the Web App origin.',
  },
  AUTH_CHALLENGE_EXPIRED: { resolution: HUMAN, remediation: 'Start the ceremony again.' },
  AUTH_CHALLENGE_INVALID: { resolution: HUMAN, remediation: 'Start the ceremony again.' },
  LINK_INVALID: { resolution: HUMAN, remediation: 'Ask for a new link.' },
  RECOVERY_REQUIRED: {
    resolution: HUMAN,
    remediation: 'Set up a new passkey and authenticator in the Web App first.',
  },
  PASSWORD_REJECTED: {
    resolution: 'fix_input',
    remediation: 'Choose a longer, uncommon fallback credential.',
  },
  ENROLLMENT_INCOMPLETE: {
    resolution: HUMAN,
    remediation: 'Finish enrollment (passkey, fallback credential, authenticator) in the Web App.',
  },
  IDENTITY_EXISTS: {
    resolution: 'fix_input',
    remediation: 'Use the existing identity, or another e-mail address.',
  },
  IDENTITY_STATE_INVALID: {
    resolution: ADMIN,
    remediation: 'Read the identity and change its state first.',
  },
  BINDING_EXISTS: { resolution: 'none', remediation: 'Nothing to do: the role is held already.' },
  LAST_FACTOR: {
    resolution: 'fix_input',
    remediation: 'Add another passkey first, then remove this one.',
  },
  OWNER_INVARIANT: {
    resolution: ADMIN,
    remediation: 'Make another identity an active owner first.',
  },
  RESPONSIBILITIES_OPEN: {
    resolution: ADMIN,
    remediation:
      'Open the person in the Web App under Access and choose for each service account, key and client key: end it, keep the key on purpose, or give the account to somebody else. For a stolen account, disable the person and end everything in one step. A disabled client with a key of somebody who left gets new public keys on the page of its service account.',
  },
  RESPONSIBLE_NOT_ELIGIBLE: {
    resolution: ADMIN,
    remediation:
      "Name another active person who holds every permission of the account's roles in the same scope, or end the account. A disabled account is enabled only after that.",
  },
  // ----- Targets, clusters, nodes -----
  TARGET_NOT_FOUND: { resolution: 'fix_input' },
  TARGET_SUSPENDED: {
    resolution: ADMIN,
    remediation:
      'An administrator must resolve the suspension (identity check, registry state) before writes resume; reads keep working.',
  },
  TARGET_OBSERVED_ONLY: {
    resolution: 'none',
    byReason: {
      recovery: {
        resolution: HUMAN,
        remediation:
          'ExponetDB plans no recovery for a database it only observes. Do not register it as managed for this: that changes nothing about its backups. A copy can still be possible: backups_list for this target shows the backups ExponetDB knows of its cluster. If a repository is listed, a person restores from it with the offline script into a new directory (exponetdb restore runbook <cluster> --repository <id> --out recover.sh; run it with RESTORE_TYPE=time and RESTORE_TARGET set to a time just before the damage, because without them it brings the damage along). If none is listed, that proves nothing: whoever runs the backups of that server knows whether there are others. Tell your human the database, the table and the time just before the damage.',
      },
    },
  },
  TARGET_UNAVAILABLE: {
    resolution: 'retry',
    pollAfterSeconds: 30,
    remediation: 'Retry later; check target_health. If it persists, report it to an administrator.',
  },
  TARGET_CREDENTIAL_INVALID: {
    resolution: ADMIN,
    remediation: 'An administrator must rotate or repair the target credential.',
  },
  TARGET_TLS_FAILED: {
    resolution: ADMIN,
    remediation:
      'An administrator must correct the TLS configuration or the pinned trust of the target.',
  },
  TARGET_IDENTITY_MISMATCH: {
    resolution: ADMIN,
    remediation:
      'Stop: the database is not the registered target. An administrator must investigate before any write.',
  },
  TARGET_READ_ONLY: { resolution: ADMIN },
  CLUSTER_IDENTITY_MISMATCH: { resolution: ADMIN },
  TARGET_REGISTRATION_REFUSED: {
    resolution: 'fix_input',
    byReason: {
      // UXT-2 round 2 F-N1: the cluster's bootstrap SQL grants CREATE per registered database.
      ledger_owner_cannot_create: {
        resolution: ADMIN,
        remediation:
          "The ledger owner role may not create the exponetdb schema in this database: the cluster's bootstrap SQL grants that per registered database. Run the cluster's bootstrap SQL again as the cluster administrator (cluster page, Bootstrap SQL; it lists every registered database), then plan the registration again. Nothing was written to the database.",
      },
      event_trigger_function_owner: {
        resolution: ADMIN,
        remediation:
          'An enabled event trigger of this database calls a function that a role other than a superuser owns. ExponetDB creates its ledger only where such functions belong to a superuser: as a superuser, change the owner of the function (ALTER FUNCTION <name>() OWNER TO <superuser>) or disable the event trigger (its owner can do that too), then plan the registration again. Nothing was written to the database.',
      },
      stamp_failed: {
        resolution: 'fix_input',
        remediation:
          'Writing the identity marker and the ledger failed before it was committed and was rolled back; nothing in the database changed. The target and its placement stay recorded as registered (not active) on purpose, so the registration can resume: fix the cause on the database, then plan the registration of the same database with the same product, project and environment (the same target path) again. Another path for this database is refused while it is placed there.',
      },
    },
  },
  REGISTRY_CONFLICT: {
    resolution: 'fix_input',
    remediation:
      'Read the current registry state and choose another name, path or address, or change the object state first.',
    byReason: {
      archive_time_unknown: {
        resolution: 'fix_input',
        remediation:
          'The backup is there, but the time of the newest WAL is not known, so no time can be proven. Refresh the backup list (exponetdb backup refresh, or the button in the Web App), then plan again.',
      },
      point_in_time_outside_window: {
        resolution: 'fix_input',
        remediation:
          'No copy can be proven to reach this time. The first and last time that can be reached in this repository stand beside this refusal (window; empty: none is proven). Choose a time inside them. The latest point is no way around it when something was damaged: it holds the damage too. The end is the last WAL copy the node reported: for a later time, a person refreshes the backup list first (exponetdb backup refresh).',
      },
      // UXT-2 round 2 F-N8: the adoption's own reasons, not the naming advice.
      node_not_served: {
        resolution: ADMIN,
        remediation:
          'The node agent of this server is not live: it is not active, or its last heartbeat is older than four heartbeat intervals. Start the agent on the host, wait until the node page shows it active with a recent heartbeat and this cluster among its reported clusters, then plan again.',
      },
      member_is_primary: {
        resolution: 'fix_input',
        remediation:
          'This server is the primary of the cluster, so it cannot be its member as well. Name the server that holds the standby.',
      },
      member_exists: {
        resolution: 'fix_input',
        remediation: 'Nothing to do: this server is already a member of the cluster.',
      },
      cluster_has_member: {
        resolution: 'fix_input',
        remediation:
          'A cluster has one standby for now, and another server is its member already. Remove that member first (exponetdb cluster member-remove), then plan again.',
      },
      node_not_of_cluster: {
        resolution: 'fix_input',
        remediation:
          "This node does not answer for the cluster. Ask the node of the cluster's server. The node of a second server answers for replication.inspect@1 only, once that server is a member of the cluster (exponetdb cluster member-add).",
      },
      member_not_found: {
        resolution: 'fix_input',
        remediation:
          'This server is not a member of the cluster now. Read the members of the cluster and name one of them.',
      },
      member_has_standby: {
        resolution: 'fix_input',
        remediation:
          'Ending the record alone would leave the data of this standby, and perhaps its slot on the primary, behind. Stop the standby unless it is stopped already, then erase it: that ends the membership. When its host is gone for good, decommission its node instead of the erasure, then remove the member.',
      },
      policy_drill_node_omitted: {
        resolution: 'fix_input',
        remediation:
          "The current policy names a node for restore drills (drillNodeId) and the new one does not mention it. Repeat the node to keep it, or send null to run the drills on the cluster's own server again.",
      },
      drill_node_not_named: {
        resolution: 'fix_input',
        remediation:
          "The cluster's backup policy names another node for its restore drills. Leave the node out of the request, or change the policy first.",
      },
      drill_node_is_source: {
        resolution: 'fix_input',
        remediation:
          "This node serves the cluster's own server. Name a node on another server, or null: without a name the drills run on the cluster's own server.",
      },
      drill_node_holds_cluster: {
        resolution: 'fix_input',
        remediation:
          'The server of this node holds this very cluster: its agent reports it, for example a standby or a copy of the data directory, or the server is a member of the cluster. Restore drills run only on a host that does not hold the cluster.',
      },
      cluster_unmapped: {
        resolution: ADMIN,
        remediation:
          "No live node of the server reports this cluster's system identifier. Enroll a node agent on the host (server page), wait until its status lists this cluster, then plan again.",
      },
      cluster_ambiguous: {
        resolution: ADMIN,
        remediation:
          'More than one node, or one node twice, reports this cluster (a standby or a copied data directory). Remove the copy, or, to adopt a cluster that two hosts report, name the node. Then plan again.',
      },
      cluster_not_confirmed: {
        resolution: 'fix_input',
        remediation:
          "The cluster is not confirmed yet, so its system identifier is not pinned. Hand over the observer credential on the cluster's credentials page and wait for the confirmation, then plan again.",
      },
      backup_before_timeline_change: {
        resolution: HUMAN,
        remediation:
          "The archive holds, or the server reports, a higher timeline than the backup's: a server was promoted, or somebody switched to a restored copy, after it was taken. Restored to the end, it can bring back rows that were given up and lack newer ones, without an error. Choose a verified backup taken after the change; if there is none, take a new full backup and verify it first. For a point before the change, when the running server is lost and no newer backup exists, or when the server never changed and somebody only opened a copy that archived into this repository, a person uses the repository's offline script, which asks which history is meant.",
      },
      agent_release_missing: {
        resolution: ADMIN,
        remediation:
          'The image of this Control Plane carries no agent release. Deploy a published release of ExponetDB (its image carries the signed agent package), then plan the update again.',
      },
      agent_release_not_newer: {
        resolution: 'fix_input',
        remediation:
          'Nothing to do: the node already runs the agent release of this Control Plane, or a later one. An earlier version is only installed by hand on the host (upgrades.md, section 2).',
      },
      agent_release_incompatible: {
        resolution: ADMIN,
        remediation:
          'The agent release of this image does not speak the protocol of this Control Plane, so a node would no longer be reachable. Deploy another release of ExponetDB, then plan the update again.',
      },
    },
  },
  NODE_OFFLINE: {
    resolution: 'retry',
    pollAfterSeconds: 60,
    remediation:
      'Retry once the node sends heartbeats again; if it stays offline, report it to an administrator.',
  },
  NODE_REVOKED: { resolution: ADMIN, remediation: 'An administrator must enroll the node again.' },
  CAPABILITY_UNAVAILABLE: {
    resolution: ADMIN,
    byReason: {
      capability_unsupported: NODE_FAILURE_GUIDANCE.capability_unsupported,
      capability_disabled: NODE_FAILURE_GUIDANCE.capability_disabled,
      capability_replaced: {
        resolution: 'replan',
        remediation:
          'Nothing is broken and nothing was read: this inspection was accepted before the server was updated and asks for a version that is no longer used. Start the inspection again. An exponetdb CLI from before the update needs an update first.',
      },
      agent_update_by_hand: {
        resolution: ADMIN,
        remediation:
          'The agent on this host cannot be updated through ExponetDB: it is older than this function, was installed by copying its files instead of with "exponetdb-node-helper install" or "setup", or the operator of the host turned it off. Install the current agent package once by hand on the host (upgrades.md, section 2); later updates then run from here.',
      },
    },
  },
  JOB_EXPIRED: {
    resolution: 'replan',
    remediation: 'The job was never claimed. Check the node (node_status), then plan again.',
    byReason: NODE_FAILURE_GUIDANCE,
  },
  NODE_PROTOCOL_UNSUPPORTED: { resolution: ADMIN },
  NODE_ENROLLMENT_REFUSED: { resolution: ADMIN },
  NODE_PROOF_INVALID: {
    resolution: ADMIN,
    remediation:
      'The node identity does not verify; an administrator must check the node and enroll it again.',
  },
  NODE_ALREADY_ENROLLED: { resolution: ADMIN },
  NODE_CERTIFICATE_REFUSED: {
    resolution: ADMIN,
    remediation: 'An administrator must check the node state and its current certificate.',
  },
  NODE_CAPABILITY_FAILED: {
    resolution: HUMAN,
    remediation:
      'Look at the node (node_status) and at the log of its agent on the host, correct the cause, then start the operation again.',
    byReason: {
      ...NODE_FAILURE_GUIDANCE,
      agent_update_refused: {
        resolution: ADMIN,
        remediation:
          'The host did not begin the update, and the installed version still runs: for example a backup or restore run is active, an earlier update is still open, the disk has no room, the download was interrupted, or the signature or format of the release does not fit this host. "journalctl -u exponetdb-node" on the host names the cause ("agent update not begun"); correct it, then plan the update again.',
      },
    },
  },
  NODE_AGENT_UPDATE_NOT_KEPT: {
    resolution: ADMIN,
    remediation: AGENT_UPDATE_LOG,
    byReason: AGENT_UPDATE_GUIDANCE,
  },
  HBA_WOULD_LOCK_OUT: { resolution: 'fix_input' },
  EVENT_TRIGGERS_ENABLED: { resolution: ADMIN },
  NODE_OBSERVATION_STALE: { resolution: 'replan' },
  // ----- Backup and restore -----
  BACKUP_FAILED: {
    resolution: ADMIN,
    remediation: 'Read the operation for the failing step and report it to an administrator.',
  },
  BACKUP_REPOSITORY_UNAVAILABLE: {
    resolution: 'retry',
    pollAfterSeconds: 300,
    remediation: 'Retry later; if the repository stays unreachable, report it to an administrator.',
    byReason: {
      repository_missing: {
        resolution: 'retry',
        remediation: NODE_FAILURE_GUIDANCE.repository_missing.remediation,
      },
      repository_unreadable: {
        resolution: 'retry',
        remediation: NODE_FAILURE_GUIDANCE.repository_unreadable.remediation,
      },
      retired: {
        resolution: 'retry',
        remediation:
          'The repository was retired while the operation ran. Choose another repository of the cluster, or adopt it again.',
      },
    },
  },
  RESTORE_TARGET_MISMATCH: {
    resolution: 'replan',
    remediation: 'Plan the restore again for the destination as it is now.',
    byReason: IDENTITY_MISMATCH,
  },
  RESTORE_SOURCE_INVALID: {
    resolution: 'fix_input',
    remediation:
      'Choose a complete backup or a point in time inside the recoverable window (backups_list).',
  },
  RESTORE_FAILED: {
    resolution: HUMAN,
    remediation: 'Read the operation for the failing step; a person decides the next attempt.',
  },
  FEATURE_NOT_ACTIVATED: { resolution: ADMIN },
  // ----- Queries and diagnostics -----
  QUERY_NOT_READ_ONLY: { resolution: 'fix_input' },
  QUERY_CONSTRUCT_UNSUPPORTED: {
    resolution: 'fix_input',
    remediation:
      'details.construct names what was refused. A table or view without its schema: write the schema (public.orders). A function or operator that may have side effects or is not known: leave it out. Then send the query again.',
  },
  QUERY_TIMEOUT: {
    resolution: 'retry',
    pollAfterSeconds: 10,
    remediation:
      'Retry once later; if it times out again, narrow the query (filters, LIMIT, an index) or explain it with sql_explain first.',
  },
  QUERY_FAILED: { resolution: 'fix_input' },
  QUERY_CANCELED: { resolution: 'none' },
  QUERY_RESULT_TOO_LARGE: {
    resolution: 'fix_input',
    remediation: 'Select fewer columns or rows (a narrower SELECT or a LIMIT).',
  },
  QUERY_PARSE_ERROR: {
    resolution: 'fix_input',
    remediation: 'Correct the SQL syntax (one statement, PostgreSQL dialect) and send it again.',
  },
  DATA_READ_NOT_PERMITTED: {
    resolution: HUMAN,
    byReason: {
      // OD-68 (b): the policy allows the read; the cluster has no declared memory limit.
      target_memory_unlimited: {
        resolution: ADMIN,
        remediation:
          "Not a policy decision: agents read no rows of a cluster without a declared memory limit (OD-68). An administrator declares the cluster's memory limit (cgroup or overcommit) with `exponetdb cluster declare-memory-limit <cluster>` or on the cluster page; until then a person can run the read.",
      },
      columns_not_granted: {
        resolution: 'fix_input',
        remediation:
          "Agents read only the columns this target grants to the role exponetdb_agent; everything else (personal data, free text, JSON, columns not yet classified) is refused wherever the statement uses it, SELECT * included. List the readable columns with: SELECT table_name, column_name FROM information_schema.column_privileges WHERE grantee = 'exponetdb_agent'. Ask a person if you need another column.",
      },
      agent_role_unfit: {
        resolution: ADMIN,
        remediation:
          "The target's cluster has no fit role exponetdb_agent (NOLOGIN, BYPASSRLS, member of no role, SET granted to exponetdb_reader). An administrator runs the cluster's bootstrap script again.",
      },
    },
  },
  STATEMENT_NOT_AVAILABLE: { resolution: 'none' },
  SAMPLE_STALE: {
    resolution: 'retry',
    pollAfterSeconds: 60,
    remediation: 'Retry later; the sampler or the target is behind.',
  },
  // ----- Generic -----
  VALIDATION_FAILED: { resolution: 'fix_input' },
  NOT_FOUND: { resolution: 'fix_input' },
  CONFLICT: {
    resolution: 'fix_input',
    remediation: 'Read the resource again and repeat the change against its current version.',
  },
  SECRET_KEY_UNAVAILABLE: {
    resolution: ADMIN,
    remediation:
      'An administrator must load the named key into the keyring (RB-14) and restart the server.',
  },
  CONTROL_STORE_VOLUME_FULL: {
    resolution: ADMIN,
    remediation: 'An administrator must free or grow the Control Store volume (RB-17).',
  },
  RATE_LIMITED: {
    resolution: 'retry',
    remediation:
      'Wait for the time in details.retryAfterSeconds (or Retry-After), then repeat the request.',
  },
  AUDIT_CLOCK_SKEW: { resolution: 'retry', pollAfterSeconds: 300 },
  CONTROL_PLANE_DEGRADED: {
    resolution: 'retry',
    pollAfterSeconds: 30,
    remediation:
      'Retry later; ExponetDB itself is starting or degraded (the targets are not affected).',
  },
  INTERNAL: {
    resolution: 'retry',
    pollAfterSeconds: 30,
    remediation: 'Retry once; if it fails again, report the request id.',
  },
} as const satisfies Record<ErrorCode, ErrorGuidance>

/** The guidance of a code (resolution class and default poll interval). */
export function errorGuidance(code: ErrorCode): ErrorGuidance {
  return ERROR_GUIDANCE[code]
}

/** The guidance of a refusal's `details.reason`, when the code has one for it. */
function reasonGuidance(
  code: ErrorCode,
  details: Readonly<Record<string, unknown>> | undefined,
): { readonly resolution: ResolutionKind; readonly remediation: string } | undefined {
  const guidance = ERROR_GUIDANCE[code] as ErrorGuidance
  const byReason = guidance.byReason
  const reason =
    guidance.reasonFrom === 'state'
      ? details?.['state']
      : guidance.reasonFrom === 'issue'
        ? listedReason(details?.['errors'], 'code', byReason)
        : guidance.reasonFrom === 'finding'
          ? listedReason(details?.['findings'], 'rule', byReason)
          : details?.['reason']
  return typeof reason === 'string' && byReason !== undefined && Object.hasOwn(byReason, reason)
    ? byReason[reason]
    : undefined
}

/** The first entry of a list in the details whose `field` has its own guidance. */
function listedReason(
  entries: unknown,
  field: 'code' | 'rule',
  byReason: ErrorGuidance['byReason'],
): string | undefined {
  if (!Array.isArray(entries) || byReason === undefined) return undefined
  for (const e of entries) {
    const c =
      typeof e === 'object' && e !== null ? (e as Record<string, unknown>)[field] : undefined
    if (typeof c === 'string' && Object.hasOwn(byReason, c)) return c
  }
  return undefined
}

/**
 * The one remediation of a refusal: the one of its `details.reason` when the
 * guidance has one, else the catalog's, else the guidance's.
 */
export function remediationOf(
  code: ErrorCode,
  details?: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const own: ErrorDefinition = ERRORS[code]
  return (
    reasonGuidance(code, details)?.remediation ??
    own.remediation ??
    (ERROR_GUIDANCE[code] as ErrorGuidance).remediation
  )
}

/**
 * The resolution of a refusal: the catalog class, and for `retry`/`wait` a
 * poll interval (from `details.retryAfterSeconds` when the code carries it).
 */
export function resolutionOf(
  code: ErrorCode,
  details?: Readonly<Record<string, unknown>> | undefined,
): Resolution {
  const g = ERROR_GUIDANCE[code] as ErrorGuidance
  const kind = reasonGuidance(code, details)?.resolution ?? g.resolution
  const after = details?.['retryAfterSeconds']
  const poll =
    typeof after === 'number' && Number.isInteger(after) && after >= 1
      ? Math.min(after, 3600)
      : g.pollAfterSeconds
  return { kind, ...(poll === undefined ? {} : { pollAfterSeconds: poll }) }
}
