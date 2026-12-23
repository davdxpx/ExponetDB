// Generated from packages/contracts (OpenAPI 3.1) by tooling/generators/sdk.ts.
// Do not edit by hand: run `bun run generate` (CI checks it is current).

export type AccessReview = {
  readonly items: readonly AccessReviewItem[]
  readonly nextCursor: string | null
  readonly observedAt: string
}

export type AccessReviewItem = {
  readonly binding: RoleBinding
  readonly flags: ReadonlyArray<"no_end" | "global_scope" | "owner_role" | "service_account" | "no_responsible_person">
  readonly grantedBy: {
    readonly displayName?: string | null
    readonly identityId: string | null
    readonly label: string | null
  }
  readonly identity: {
    readonly displayName: string | null
    readonly id: string
    readonly kind: "human" | "service"
    readonly label: string
    readonly state: "invited" | "active"
  }
  readonly lastUseRecorded: false
  readonly lastUsedAt: null
  readonly productionTargets: {
    readonly count: number
    readonly paths: readonly string[]
  }
  readonly scopeName: string | null
}

export type AccessRole = "observer" | "reader" | "verifier" | "operator" | "migrator"

export type ActivityHistory = {
  readonly applications: ReadonlyArray<{
    readonly application: string
    readonly connections: ReadonlyArray<number | null>
    readonly connectionsMax: number
    readonly idleInTransactionMax: number
    readonly lockWaitsMax: number
    readonly role: string
  }>
  readonly applicationsTruncated: boolean
  readonly bucketSeconds: number
  readonly observedAt: string
  readonly points: ReadonlyArray<{
    readonly activeMax: number | null
    readonly connectionsAverage: number | null
    readonly connectionsMax: number | null
    readonly deadlocks: number | null
    readonly failedSamples: number
    readonly from: string
    readonly idleInTransactionMax: number | null
    readonly lockWaitsMax: number | null
    readonly longestLockWaitMs: number | null
    readonly longestTransactionMs: number | null
    readonly maxConnections: number | null
    readonly samples: number
    readonly samplesWithLockWaits: number | null
    readonly serverConnectionsMax: number | null
    readonly state: "measured" | "no_sample"
    readonly to: string
  }>
  readonly range: "24h" | "7d" | "30d" | "90d"
  readonly sampling: HistorySampling
  readonly source: string
  readonly targetId: string
  readonly window: {
    readonly from: string
    readonly to: string
  }
}

export type Actor = ({
  readonly agent?: boolean
  readonly identityId: string
  readonly kind: "human" | "service"
  readonly via: "web" | "rest" | "mcp" | "cli" | "ci"
}) | ({
  readonly identityId: null
  readonly kind: "system"
  readonly via: "system"
})

export type AdvisorCategory = "security" | "performance" | "operations" | "change_safety"

export type AdvisorRun = {
  readonly catalogVersion?: number
  readonly findings: ReadonlyArray<{
    readonly category: AdvisorCategory
    readonly draft?: "none" | "migration_draft"
    readonly evidence?: {
      readonly [key: string]: string | number | boolean | null
    }
    readonly findingId?: string | null
    readonly level: "info" | "warning" | "critical"
    readonly message: string
    readonly object: string | null
    readonly remediation: string
    readonly rule: string
  }>
  readonly id?: string
  readonly ranAt: string
  readonly skipped?: ReadonlyArray<{
    readonly reason: "needs_node" | "version_unsupported" | "not_permitted" | "timeout" | "error" | "stats_window_short"
    readonly rule: string
  }>
  readonly targetId: string
}

export type AdvisorRunRequest = {
  readonly categories?: readonly AdvisorCategory[]
}

export type ApiKey = {
  readonly createdAt: string
  readonly createdBy: string
  readonly expiresAt: string
  readonly id: string
  readonly label: string | null
  readonly lastUse?: {
    readonly clientRecorded: false
    readonly precisionSeconds: number
  }
  readonly lastUsedAt: string | null
  readonly restrictions: GrantRestrictions
  readonly revokedAt: string | null
  readonly scopes: ReadonlyArray<"targets.read" | "schema.read" | "diagnostics.read" | "data.read:nonprod" | "data.read:prod" | "migrations.read" | "migrations.plan" | "migrations.apply:nonprod" | "migrations.apply:prod" | "connections.operate:nonprod" | "connections.operate:prod" | "backups.read" | "backups.run" | "restore.plan" | "nodes.read" | "nodes.plan" | "nodes.operate:nonprod" | "nodes.operate:prod" | "audit.read" | "api" | "registry.manage" | "access.read" | "access.manage" | "policy.manage" | "restore.execute" | "plans.approve" | "operations.recover" | "breakglass.activate" | "diagnostics.read_sensitive" | "data.read_sensitive" | "migrations.import" | "schema.manage">
  readonly serviceAccountId: string
  readonly state: "active" | "revoked" | "expired"
}

export type ApiKeyCreateRequest = {
  readonly acknowledgeProductionWrite?: true
  readonly label?: string
  readonly lifetimeDays: number
  readonly restrictions: GrantRestrictions
  readonly scopes: ReadonlyArray<"targets.read" | "schema.read" | "diagnostics.read" | "data.read:nonprod" | "data.read:prod" | "migrations.read" | "migrations.plan" | "migrations.apply:nonprod" | "migrations.apply:prod" | "connections.operate:nonprod" | "connections.operate:prod" | "backups.read" | "backups.run" | "restore.plan" | "nodes.read" | "nodes.plan" | "nodes.operate:nonprod" | "nodes.operate:prod" | "audit.read" | "api" | "registry.manage" | "access.read" | "access.manage" | "policy.manage" | "restore.execute" | "plans.approve" | "operations.recover" | "breakglass.activate" | "diagnostics.read_sensitive" | "data.read_sensitive" | "migrations.import" | "schema.manage">
}

export type ApiKeyCreated = {
  readonly apiKey: ApiKey
  readonly secret: string
}

export type ApplyOutcome = "not_started" | "applied" | "not_applied" | "partially_applied" | "unknown"

export type Approval = {
  readonly approverIdentityId: string
  readonly decidedAt: string
  readonly decision: "approved" | "rejected"
  readonly id: string
  readonly notBefore: string
  readonly operationId: string
  readonly planHash: string
  readonly planId: string
  readonly reason?: string | null
  readonly selfApproval: boolean
}

export type ApprovalBatchResult = {
  readonly digest: string
  readonly items: ReadonlyArray<{
    readonly approval: Approval
    readonly operationId: string
    readonly state: OperationState
  }>
}

export type ApprovalQueueItem = {
  readonly actorClient: "web" | "rest" | "mcp" | "cli" | "ci" | "system"
  readonly actorIdentityId: string | null
  readonly approvals: readonly Approval[]
  readonly breakGlass?: PlanBreakGlass
  readonly change?: {
    readonly analysis: JsonValue
    readonly content: JsonValue
  }
  readonly class: "read" | "low" | "standard" | "high" | "critical"
  readonly expiresAt?: string | null
  readonly kind: "installation.get" | "credential.current.get" | "migration.validate" | "installation.health.get" | "product.list" | "product.get" | "environment.list" | "project.list" | "project.get" | "target.list" | "target.get" | "target.health.get" | "target.finding.list" | "schema.overview.get" | "schema.object.get" | "schema.search" | "schema.fingerprint.get" | "schema.diff" | "query.run" | "query.explain" | "query.cancel" | "migration.lint" | "migration.status.get" | "migration.get" | "migration.stream.get" | "migration.bundle.get" | "migration.import.report.get" | "migration.import.scratch_check" | "session.list" | "lock.list" | "pg_setting.list" | "pg_role.list" | "database_access.get" | "query_stats.list" | "table_stats.list" | "advisor.run" | "server.list" | "server.get" | "cluster.list" | "cluster.get" | "registry.cluster.retirement.get" | "registry.server.retirement.get" | "node.list" | "node.get" | "backup.list" | "audit.search" | "plan.get" | "operation.get" | "operation.list" | "plan.list" | "drift.check" | "migration.plan" | "migration.rollback.plan" | "migration.bundle.ingest" | "migration.bundle.discard" | "migration.import.analyze" | "migration.baseline.plan" | "drift.accept.plan" | "operation.force_release.plan" | "migration.revisions.purge.plan" | "migration.resume.plan" | "migration.import.decide" | "ledger.reconcile.plan" | "connections.terminate.plan" | "node.plan" | "restore.plan" | "plan.withdraw" | "operation.cancel" | "operation.retry_verification" | "approval.approve" | "approval.reject" | "approval.approve_batch" | "breakglass.activate" | "plan.apply" | "target.register" | "target.suspend" | "target.resume" | "target.decommission" | "target.identity.stamp" | "ledger.initialize" | "credential.rotate" | "migration.apply" | "migration.verify" | "migration.rollback" | "migration.baseline" | "migration.import.replay" | "migration.resume" | "migration.give_up" | "migration.rebaseline" | "ledger.reconcile" | "drift.accept" | "operation.force_release" | "migration.revisions.purge" | "connections.cancel" | "connections.terminate" | "postgres.config.apply" | "postgres.reload" | "postgres.restart" | "postgres.tls.rotate" | "postgres.roles.apply" | "postgres.extensions.apply" | "postgres.hba.apply" | "packages.apply_update" | "backup.run" | "backup.verify" | "restore.execute" | "node.enroll" | "node.revoke" | "node.decommission" | "node.enroll.plan" | "node.revoke.plan" | "node.config.update.plan" | "node.agent.update.plan" | "node.decommission.plan" | "credential.rotate.plan" | "node.inspect" | "node.enrollment_token.list" | "node.enrollment_token.reveal" | "node.agent.update" | "node.config.update" | "access.role_binding.create" | "access.role_binding.delete" | "access.policy_settings.update" | "auth.login" | "auth.enrollment" | "me.get" | "auth.session.list" | "auth.factor.list" | "auth.logout" | "auth.reauth" | "auth.session.revoke" | "auth.passkey.add" | "auth.passkey.remove" | "auth.password.change" | "auth.totp.replace" | "auth.recovery_codes.regenerate" | "step_up.request" | "step_up.get" | "step_up.cancel" | "step_up.confirm" | "identity.list" | "identity.get" | "role.list" | "role.get" | "role_binding.list" | "access_review.list" | "policy_settings.get" | "approval.list" | "approval.impact" | "authorization_window.create" | "authorization_window.list" | "authorization_window.revoke" | "authorization_window.preview" | "access.identity.invite" | "access.invitation.reissue" | "access.identity.disable" | "access.identity.responsibilities.get" | "access.identity.enable" | "access.identity.erase" | "access.role_binding.create.plan" | "access.role_binding.delete.plan" | "access.policy_settings.update.plan" | "access.identity.enable.plan" | "access.identity.erase.plan" | "endpoint.list" | "database.list" | "credential.list" | "cluster.bootstrap_sql.get" | "registry.product.create.plan" | "registry.environment.create.plan" | "registry.environment.update.plan" | "registry.project.create.plan" | "registry.project.update.plan" | "registry.server.create.plan" | "registry.server.retire.plan" | "registry.cluster.retire.plan" | "registry.cluster.adopt_agent.plan" | "registry.cluster.register.plan" | "registry.cluster.confirm.plan" | "registry.endpoint.add.plan" | "registry.endpoint.retire.plan" | "registry.database.register.plan" | "target.register.plan" | "target.suspend.plan" | "target.resume.plan" | "target.decommission.plan" | "registry.product.create" | "registry.environment.create" | "registry.environment.update" | "registry.project.create" | "registry.project.update" | "registry.server.create" | "registry.server.retire" | "registry.cluster.retire" | "registry.cluster.adopt_agent" | "registry.cluster.register" | "registry.cluster.confirm" | "registry.endpoint.add" | "registry.endpoint.retire" | "registry.database.register" | "registry.database.retire.plan" | "registry.database.retire" | "registry.cluster.declare_tier.plan" | "registry.cluster.declare_memory_limit.plan" | "project.execution_roles.get" | "registry.execution_role_binding.set.plan" | "registry.execution_role_binding.set" | "registry.execution_role_exception.declare.plan" | "registry.execution_role_exception.declare" | "registry.execution_role_exception.revoke.plan" | "registry.execution_role_exception.revoke" | "registry.cluster.declare_memory_limit" | "registry.cluster.declare_tier" | "registry.credential.submit" | "oauth.metadata.get" | "oauth.authorize" | "oauth.token" | "oauth.revoke" | "oauth.register" | "oauth.device_authorization" | "oauth.consent.get" | "oauth.consent" | "oauth.grant.list_own" | "oauth.grant.revoke_own" | "oauth.client.list" | "oauth.client.get" | "oauth.client.register_cimd" | "oauth.client.refresh_metadata" | "oauth.client.approve" | "oauth.client.reject" | "oauth.client.disable" | "oauth.grant.list" | "oauth.grant.revoke" | "service_account.list" | "service_account.get" | "service_account.create" | "service_account.responsible.change" | "service_account.client.register" | "service_account.client.keys.replace" | "service_account.grant.create" | "api_key.list" | "api_key.create" | "api_key.revoke" | "target.health.history.get" | "node.job.list" | "node.certificate.list" | "audit.chain.get" | "fleet.get" | "finding.list" | "sql.classify" | "statement.raw.get" | "breakglass.list" | "breakglass.review" | "breakglass.revoke_own" | "breakglass.revoke" | "breakglass.read" | "me.breakglass.list" | "me.breakglass.availability" | "me.notifications.list" | "me.notifications.acknowledge" | "notify.channel.create.plan" | "notify.channel.change.plan" | "notify.channel.list" | "notify.channel.create" | "notify.channel.change" | "query.history.list" | "saved_query.list" | "saved_query.get" | "saved_query.create" | "saved_query.update" | "saved_query.delete" | "me.profile.update" | "me.avatar.set" | "me.avatar.delete" | "identity.avatar.get" | "audit.export" | "postgres.roles.verifier.plan" | "postgres.roles.verifier.set" | "backup.overview" | "backup.repository.list" | "backup.policy.get" | "backup.run.list" | "restore.list" | "restore.preview" | "restore.runbook.get" | "cluster.finding.list" | "finding.summary" | "backup.repository.adopt.plan" | "backup.repository.adopt" | "backup.repository.ownership.plan" | "backup.repository.ownership" | "backup.repository.retire.plan" | "backup.repository.retire" | "backup.repository.attest_offline_key.plan" | "backup.repository.attest_offline_key" | "backup.repository.record_check.plan" | "backup.repository.record_check" | "backup.policy.set.plan" | "backup.policy.set" | "backup.catalog.refresh" | "backup.run.plan" | "restore.drill.plan" | "restore.drill" | "restore.discard.plan" | "restore.discard" | "restore.drill.offline.record"
  readonly operationId: string
  readonly ownPlan: boolean
  readonly planHash: string
  readonly planId: string
  readonly requestedAt: string
  readonly requester?: {
    readonly clientId: string | null
    readonly clientName: string | null
    readonly identityId: string | null
    readonly label: string | null
    readonly name: string | null
    readonly via: "web" | "rest" | "mcp" | "cli" | "ci" | "system"
  }
  readonly required: number
  readonly review?: ApprovalReview
  readonly summary?: PlanSummary
  readonly targetPath?: string | null
  readonly tier: "prod" | "nonprod" | null
}

export type ApprovalRejectRequest = {
  readonly acknowledgeSelfApproval?: true
  readonly planHash: string
  readonly reason?: string
}

export type ApprovalReview = {
  readonly clientName: string | null
  readonly plan: PlanView
  readonly sources: readonly ReviewSource[]
}

export type ApprovalRules = {
  readonly approvers: {
    readonly humanOnly: true
    readonly permission: "plans.approve"
    readonly roles: readonly RoleId[]
  }
  readonly changeBy: {
    readonly callerIsOwner: boolean
    readonly loosen: "owner"
    readonly planKind: "access.policy_settings.update"
    readonly tighten: "policy.manage"
  }
  readonly requirements: ReadonlyArray<{
    readonly appliesTo: readonly string[]
    readonly approvals: number
    readonly description: string
    readonly ruleId: string
    readonly source: "default" | "setting"
    readonly targetOverrides: number
  }>
  readonly selfApproval: {
    readonly allowed: boolean
    readonly criticalCoolingSeconds: number
    readonly revision: number | null
    readonly ruleId: "approval.self-approval"
    readonly source: "default" | "setting"
  }
}

export type AuditAccessDetail = {
  readonly apiKeyId?: string | null
  readonly bindingId?: string | null
  readonly executor?: string | null
  readonly expiresAt?: string | null
  readonly identityId?: string | null
  readonly identityLabel?: string | null
  readonly label?: string | null
  readonly lifetimeDays?: number | null
  readonly purpose?: "incident" | null
  readonly revision?: number | null
  readonly roleId?: string | null
  readonly ruleId?: string | null
  readonly scopeId?: string | null
  readonly scopeKind?: "global" | "product" | "project" | "environment" | "target" | "installation" | null
  readonly scopes?: readonly string[] | null
  readonly serviceAccountId?: string | null
  readonly serviceAccountLabel?: string | null
  readonly targets?: string | null
  readonly tiers?: ReadonlyArray<"prod" | "nonprod"> | null
}

export type AuditChain = {
  readonly checkpoints: ReadonlyArray<{
    readonly createdAt: string
    readonly hash: string
    readonly reason: "scheduled" | "retention" | "manual"
    readonly seq: number
  }>
  readonly exports: {
    readonly sinks: ReadonlyArray<{
      readonly kind: "file" | "s3" | "other"
      readonly lastExportedAt: string | null
      readonly lastExportedSeq: number | null
      readonly pendingCheckpoints: number
      readonly state: "up_to_date" | "behind"
    }>
    readonly task: AuditChainRun | null
  }
  readonly head: ({
    readonly hash: string
    readonly occurredAt: string
    readonly seq: number
  }) | null
  readonly observedAt: string
  readonly source: string
  readonly verification: AuditChainVerification
  readonly workerVerification: {
    readonly full: AuditChainRun | null
    readonly incremental: AuditChainRun | null
    readonly resultPersisted: false
    readonly runsIn: "worker"
    readonly standingBreaks?: ReadonlyArray<{
      readonly confirmedAt: string
      readonly foundAt: string
      readonly foundBy: string
      readonly reason: string
      readonly scope: string
      readonly seq: number | null
    }>
  }
}

export type AuditChainRun = {
  readonly consecutiveFailures: number
  readonly finishedAt: string | null
  readonly nextRunAt: string
  readonly outcome: "succeeded" | "failed" | "skipped" | null
  readonly reason: string | null
}

export type AuditChainVerification = ({
  readonly anchorCheckpointSeq: number | null
  readonly fromSeq: number
  readonly scope: "from_checkpoint" | "full"
  readonly status: "verified"
  readonly throughSeq: number
  readonly verifiedAt: string
  readonly verifiedEvents: number
}) | ({
  readonly anchorCheckpointSeq: number | null
  readonly failingSeq: number
  readonly reason: string
  readonly scope: "from_checkpoint" | "full"
  readonly status: "broken"
  readonly verifiedAt: string
  readonly verifiedEvents: number
}) | ({
  readonly anchorCheckpointSeq: number | null
  readonly eventsSinceAnchor: number
  readonly limit: number
  readonly reason: string
  readonly status: "not_verified"
})

export type AuditEvent = {
  readonly access?: AuditAccessDetail | null
  readonly action: string
  readonly actor: {
    readonly identityId: string | null
    readonly kind: "human" | "service" | "system"
    readonly label: string
  }
  readonly client: ({
    readonly clientId: string | null
    readonly grantId: string | null
    readonly kind: "web" | "rest" | "mcp" | "cli" | "ci" | "system"
    readonly sessionId: string | null
  }) | null
  readonly denial: ({
    readonly action: string
    readonly reason: string
    readonly tool: string | null
  }) | null
  readonly id: string
  readonly occurredAt: string
  readonly phase: "requested" | "denied" | "accepted" | "completed" | "failed" | "reconciled"
  readonly reason: string | null
  readonly refs: {
    readonly jobId: string | null
    readonly operationId: string | null
    readonly planHash: string | null
    readonly planId: string | null
  }
  readonly result: {
    readonly errorCode: string | null
    readonly status: "succeeded" | "failed" | "denied"
  }
  readonly subject: SubjectRef
}

export type AuditExportEventLine = {
  readonly event: {
    readonly action: string
    readonly actor: {
      readonly identityId: string | null
      readonly kind: "human" | "service" | "system"
      readonly label: string
      readonly reauthAt?: string | null
      readonly viaBreakGlass?: string | null
    }
    readonly changes?: {
      readonly [key: string]: __schema0
    }
    readonly client?: {
      readonly clientId: string | null
      readonly grantId?: string | null
      readonly kind: "web" | "rest" | "mcp" | "cli" | "ci" | "system"
      readonly name?: string
      readonly sessionId?: string | null
    }
    readonly decision?: {
      readonly decision: "allow" | "require" | "deny"
      readonly policyVersion: string
      readonly rules: readonly string[]
    }
    readonly id: string
    readonly occurredAt: string
    readonly phase: "requested" | "denied" | "accepted" | "completed" | "failed" | "reconciled"
    readonly reason?: string
    readonly refs?: {
      readonly approvalIds?: readonly string[]
      readonly boundaryHash?: string
      readonly checkpointSeq?: number
      readonly checksums?: readonly string[]
      readonly droppedThroughSeq?: number
      readonly jobId?: string | null
      readonly keyIds?: readonly string[]
      readonly migrationIds?: readonly string[]
      readonly operationId?: string
      readonly planHash?: string
      readonly planId?: string
    }
    readonly request?: {
      readonly ipHash?: string
      readonly requestId?: string
      readonly traceId?: string
      readonly userAgentHash?: string
    }
    readonly result?: {
      readonly applyOutcome?: "not_started" | "applied" | "not_applied" | "partially_applied" | "unknown"
      readonly errorCode?: string | null
      readonly status: "succeeded" | "failed" | "denied"
      readonly verificationOutcome?: "not_applicable" | "pending" | "passed" | "failed" | "partial" | "error"
    }
    readonly schema: "exponetdb.audit/v1"
    readonly seq: number
    readonly subject?: {
      readonly clusterId?: string
      readonly installationId?: string
      readonly nodeId?: string
      readonly secretId?: string
      readonly serverId?: string
      readonly targetId?: string
      readonly targetPath?: string
      readonly tier?: "prod" | "nonprod"
    }
  }
  readonly hash: string
  readonly prevHash: string
  readonly seq: number
  readonly type: "event"
}

export type AuditExportHeader = {
  readonly chain: "ac1"
  readonly checkpoints: ReadonlyArray<{
    readonly createdAt: string
    readonly hash: string
    readonly seq: number
  }>
  readonly count: number
  readonly firstSeq: number | null
  readonly format: "exponetdb.audit-export/v1"
  readonly from: unknown
  readonly generatedAt: string
  readonly lastSeq: number | null
  readonly more: boolean
  readonly nextCursor: string | null
  readonly to: unknown
  readonly type: "header"
}

export type AuditExportLine = AuditExportHeader | AuditExportEventLine

export type AuthFactor = ({
  readonly backedUp: boolean
  readonly createdAt: string
  readonly deviceType: "singleDevice" | "multiDevice"
  readonly id: string
  readonly kind: "passkey"
  readonly label: string
  readonly lastUsedAt: string | null
}) | ({
  readonly createdAt: string
  readonly id: string
  readonly kind: "password"
}) | ({
  readonly createdAt: string
  readonly id: string
  readonly kind: "totp"
  readonly lastUsedAt: string | null
}) | ({
  readonly createdAt: string
  readonly id: string
  readonly kind: "recovery_codes"
  readonly remaining: number
})

export type AuthorizationWindow = {
  readonly actions: ReadonlyArray<"plan.apply">
  readonly client: "web" | "cli"
  readonly createdAt: string
  readonly digest: string
  readonly expiresAt: string
  readonly id: string
  readonly maxClass: "low" | "standard" | "high"
  readonly maxUses: number
  readonly plans: ReadonlyArray<{
    readonly planHash: string
    readonly planId: string
    readonly usedAt: string | null
  }>
  readonly revokedAt: string | null
  readonly state: "active" | "ended" | "revoked"
  readonly tiers: ReadonlyArray<"prod" | "nonprod" | "unknown">
  readonly uses: number
}

export type AvatarRef = {
  readonly height: number
  readonly sha256: string
  readonly url: string
  readonly width: number
}

export type BackupCatalog = {
  readonly achievableRpoSeconds: number | null
  readonly backups: readonly BackupEntry[]
  readonly clusterId: string
  readonly lastDrillAt: string | null
  readonly nextCursor: string | null
  readonly observedAt: string
  readonly protection: BackupProtection
  readonly repositories: readonly BackupRepositorySummary[]
  readonly source: string
  readonly state: BackupHealthState
  readonly truncated: boolean
  readonly walCoverage: readonly WalCoverage[]
  readonly walWindow: ({
    readonly from: string
    readonly to: string
  }) | null
}

export type BackupDependency = {
  readonly id: string | null
  readonly kind: "repository" | "policy" | "engine_run" | "restore" | "drill" | "lock_retention" | "wal_chain" | "unreadable"
  readonly reason: string
  readonly state: string
}

export type BackupEngine = "pgbackrest" | "pg_dump" | "restic"

export type BackupEngineAdvisory = "none" | "below_floor" | "subkey_check_missing" | "unknown"

export type BackupEntry = {
  readonly divergence: "none" | "missing_in_engine"
  readonly engineLabel: string
  readonly engineVersion: string | null
  readonly finishedAt: string | null
  readonly firstSeenAt: string
  readonly id: string
  readonly kind: "full" | "differential" | "incremental" | "logical"
  readonly lastSeenAt: string
  readonly latestCheck?: {
    readonly finishedAt: string | null
    readonly operationId: string
    readonly reason: string | null
    readonly requestedAt: string
    readonly startedAt: string | null
    readonly state: string
  }
  readonly lsnStart: string | null
  readonly lsnStop: string | null
  readonly postgresMajor: number | null
  readonly repositoryId: string
  readonly repositorySizeBytes: number | null
  readonly restoreTest?: {
    readonly at: string | null
    readonly state: "passed" | "failed" | "never"
  }
  readonly sizeBytes: number | null
  readonly startedAt: string
  readonly state: "running" | "succeeded" | "failed"
  readonly timeline: number | null
  readonly verification: {
    readonly state: "pending" | "passed" | "failed"
    readonly verifiedAt: string | null
  }
}

export type BackupHealthState = "protected" | "at_risk" | "unprotected" | "unproven" | "unknown"

export type BackupLayer = "l1_physical" | "l2_logical" | "l3_offprovider"

export type BackupLockCapability = "unknown" | "unsupported" | "unproven" | "proven"

export type BackupLockMode = "none" | "s3_object_lock" | "r2_bucket_lock" | "unknown"

export type BackupOverview = {
  readonly clusters: readonly BackupOverviewItem[]
  readonly counts: {
    readonly atRisk: number
    readonly protected: number
    readonly unknown: number
    readonly unprotected: number
    readonly unproven: number
  }
  readonly nextCursor: string | null
  readonly observedAt: string
  readonly source: "inferred"
}

export type BackupOverviewItem = {
  readonly clusterId: string
  readonly displayName: string
  readonly managementMode: "agent" | "external"
  readonly protection: BackupProtection
  readonly repositories: number
  readonly serverId: string | null
}

export type BackupPolicy = {
  readonly archiveTimeoutSeconds: number | null
  readonly clusterId: string
  readonly createdAt: string
  readonly drillCadenceDays: number
  readonly id: string
  readonly objectives: {
    readonly rpoSeconds: number | null
    readonly rtoSeconds: number | null
  }
  readonly operationId: string
  readonly retention: {
    readonly differentialCount: number | null
    readonly fullCount: number | null
    readonly logicalDays: number | null
  }
  readonly revision: number
  readonly schedules: readonly BackupSchedule[]
  readonly sizeFloorPercent?: number
  readonly state: "active" | "superseded"
}

export type BackupPolicyBody = {
  readonly archiveTimeoutSeconds: number | null
  readonly drillCadenceDays: number
  readonly objectives: {
    readonly rpoSeconds: number | null
    readonly rtoSeconds: number | null
  }
  readonly retention: {
    readonly differentialCount: number | null
    readonly fullCount: number | null
    readonly logicalDays: number | null
  }
  readonly schedules: readonly BackupSchedule[]
  readonly sizeFloorPercent?: number
}

export type BackupPolicyView = {
  readonly clusterId: string
  readonly observedAt: string
  readonly policy: BackupPolicy | null
  readonly source: "control_store"
}

export type BackupProtection = {
  readonly drill: {
    readonly cadenceDays: number | null
    readonly lastPassedAt: string | null
    readonly state: "passed_in_cadence" | "overdue" | "failed" | "never"
  }
  readonly lastVerifiedBackupAt: string | null
  readonly pitrWindow: ({
    readonly from: string
    readonly to: string
  }) | null
  readonly reasons: readonly string[]
  readonly rpo: {
    readonly achievableSeconds: number | null
    readonly basis: "wal_archive" | "verified_backup" | "none"
    readonly objectiveSeconds: number | null
    readonly uncertaintySeconds: number | null
  }
  readonly rto: {
    readonly drillAt: string | null
    readonly drillId: string | null
    readonly measuredSeconds: number | null
    readonly objectiveSeconds: number | null
  }
  readonly state: "protected" | "at_risk" | "unprotected" | "unproven" | "unknown"
}

export type BackupRepository = {
  readonly checks?: readonly BackupRepositoryCheck[]
  readonly clusterId: string
  readonly createdAt: string
  readonly encryption: {
    readonly cipher: "aes-256-cbc" | "restic" | "none" | "unknown"
    readonly offlineCopyConfirmedAt: string | null
  }
  readonly engine: BackupEngine
  readonly engineVersion: {
    readonly advisory: BackupEngineAdvisory
    readonly observed: string | null
    readonly pinned: string | null
  }
  readonly id: string
  readonly layer: BackupLayer
  readonly location: BackupRepositoryLocation | null
  readonly lock: {
    readonly capability: BackupLockCapability
    readonly mode: BackupLockMode
    readonly provenAt: string | null
    readonly retentionDays: number | null
  }
  readonly ownership: RepositoryOwnership
  readonly priority: number
  readonly provider: StorageProvider
  readonly purpose: "primary" | "secondary" | "offsite"
  readonly reconciliation: ({
    readonly at: string
    readonly errorCode: string | null
    readonly outcome: "ok" | "partial" | "failed"
    readonly reason?: string | null
  }) | null
  readonly retiredAt: string | null
  readonly revision: number
  readonly secretSource: BackupSecretSource
  readonly state: BackupRepositoryState
}

export type BackupRepositoryAdoptRequest = {
  readonly cipher?: "aes-256-cbc" | "restic" | "none" | "unknown"
  readonly declaredLockMode?: BackupLockMode
  readonly engine: BackupEngine
  readonly layer: BackupLayer
  readonly location: BackupRepositoryLocation
  readonly pinnedEngineVersion?: string | null
  readonly priority?: number
  readonly provider: StorageProvider
  readonly purpose?: "primary" | "secondary" | "offsite"
}

export type BackupRepositoryCheck = {
  readonly checkedAt: string
  readonly observed: string
  readonly operationId: string
  readonly outcome: "passed" | "failed"
  readonly recordedAt: string
  readonly recordedBy: {
    readonly identityId: string
    readonly name: string | null
  }
  readonly subject: string
}

export type BackupRepositoryCheckRequest = {
  readonly checkedAt: string
  readonly observed: string
  readonly outcome: "passed" | "failed"
  readonly subject: "deletion_lock" | "encryption_subkeys"
}

export type BackupRepositoryList = {
  readonly clusterId: string
  readonly observedAt: string
  readonly repositories: readonly BackupRepository[]
  readonly source: "control_store"
}

export type BackupRepositoryLocation = {
  readonly bucket: string | null
  readonly endpointHost: string | null
  readonly prefix: string
  readonly region: string | null
  readonly repoIndex: number | null
  readonly stanza: string | null
}

export type BackupRepositoryOfflineKeyAttestRequest = {
  readonly statement: string
}

export type BackupRepositoryOwnershipRequest = {
  readonly acknowledge: {
    readonly hostConfigurationUnchanged: true
  }
  readonly to: "adopted_runs" | "owned"
}

export type BackupRepositoryRetireRequest = {
  readonly acknowledge: {
    readonly noLongerProtectedByExponetdb: true
    readonly storageKept: true
  }
  readonly reason?: string
}

export type BackupRepositoryState = "registered" | "observing" | "active" | "degraded" | "retired"

export type BackupRepositorySummary = {
  readonly engine: BackupEngine
  readonly id: string
  readonly incompleteReason?: string
  readonly layer: BackupLayer
  readonly lockCapability: BackupLockCapability
  readonly ownership: RepositoryOwnership
  readonly provider: StorageProvider
  readonly reconciledAt: string | null
  readonly recoverable?: ({
    readonly from: string
    readonly to: string
  }) | null
  readonly state: BackupRepositoryState
}

export type BackupSchedule = {
  readonly cron: string
  readonly enabled: boolean
  readonly kind: "full" | "differential" | "incremental" | "logical"
  readonly repositoryId: string
}

export type BackupSecretSource = "host_config" | "sealed"

export type BaselinePlanRequest = {
  readonly covers?: readonly string[]
  readonly importReportId: string
}

export type BindingScope = ({
  readonly kind: "global"
}) | ({
  readonly kind: "product"
  readonly productId: string
}) | ({
  readonly kind: "project"
  readonly projectId: string
}) | ({
  readonly environmentId: string
  readonly kind: "environment"
}) | ({
  readonly kind: "target"
  readonly targetId: string
})

export type BreakGlassActivateRequest = {
  readonly acknowledgeDegradedNotification?: boolean
  readonly basedOnPlanId?: string
  readonly durationMinutes?: number
  readonly incidentRef?: BreakGlassIncidentRef
  readonly maxUses?: number
  readonly reason: string
  readonly rules: readonly string[]
}

export type BreakGlassActivation = {
  readonly activationId: string
  readonly grants: readonly BreakGlassGrant[]
  readonly incidentRef: BreakGlassIncidentRef | null
  readonly notificationMode: BreakGlassNotificationMode
  readonly notifications: {
    readonly deliveriesQueued: number
    readonly inProduct: number
  }
  readonly riskTier: BreakGlassRiskTier
}

export type BreakGlassActivationBinding = {
  readonly request: BreakGlassActivateRequest
  readonly targets: readonly string[]
}

export type BreakGlassActivationRequest = {
  readonly acknowledgeDegradedNotification?: boolean
  readonly basedOnPlanId?: string
  readonly durationMinutes?: number
  readonly incidentRef?: BreakGlassIncidentRef
  readonly maxUses?: number
  readonly reason: string
  readonly rules: readonly string[]
  readonly targets: readonly string[]
}

export type BreakGlassAvailability = {
  readonly activateUrl: string
  readonly caps: ({
    readonly degradedMaxMinutes: number
    readonly degradedMaxUses: number
    readonly maxMinutes: number
    readonly maxUses: number
  }) | null
  readonly capsByRiskTier?: {
    readonly critical: ({
      readonly maxMinutes: number
      readonly maxUses: number
    }) | null
    readonly degraded: ({
      readonly maxMinutes: number
      readonly maxUses: number
    }) | null
    readonly elevated: ({
      readonly maxMinutes: number
      readonly maxUses: number
    }) | null
    readonly high: ({
      readonly maxMinutes: number
      readonly maxUses: number
    }) | null
  }
  readonly modes: {
    readonly degraded: {
      readonly possible: boolean
      readonly refusals: ReadonlyArray<{
        readonly code: string
        readonly details?: {
          readonly [key: string]: unknown
        }
        readonly remediation?: string
      }>
    }
    readonly external: {
      readonly possible: boolean
      readonly refusals: ReadonlyArray<{
        readonly code: string
        readonly details?: {
          readonly [key: string]: unknown
        }
        readonly remediation?: string
      }>
    }
  }
  readonly notification: {
    readonly degradedAllowed: boolean
    readonly enabledChannels: number
  }
  readonly observedAt: string
  readonly permitted: boolean
  readonly replan: ({
    readonly body: {
      readonly breakGlassGrantId: string | null
      readonly defaults?: {
        readonly [key: string]: unknown
      }
      readonly migrationIds: readonly string[]
    }
    readonly method: "POST"
    readonly path: string
  }) | null
  readonly riskTier: BreakGlassRiskTier | null
  readonly rules: ReadonlyArray<{
    readonly applicable: boolean
    readonly id: string
    readonly overridable: boolean
    readonly riskTier: BreakGlassRiskTier | null
  }>
  readonly target: {
    readonly path: string
    readonly targetId: string
    readonly tier: "prod" | "nonprod"
  }
  readonly usableGrant: ({
    readonly expiresAt: string
    readonly grantId: string
    readonly usesLeft: number | null
  }) | null
}

export type BreakGlassGrant = {
  readonly activationId?: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly grantId: string
  readonly incidentRef?: BreakGlassIncidentRef | null
  readonly maxUses: number | null
  readonly notificationMode?: BreakGlassNotificationMode
  readonly notifications: {
    readonly failed: number
    readonly recorded: number
    readonly sent: number
  }
  readonly reason: string
  readonly reviewedAt: string | null
  readonly revokedAt: string | null
  readonly riskTier?: BreakGlassRiskTier
  readonly rules: readonly string[]
  readonly targetId: string
  readonly uses: number
}

export type BreakGlassGrantDetail = {
  readonly acknowledgements: ReadonlyArray<{
    readonly acknowledgedAt: string
    readonly identityId: string
  }>
  readonly deliveries: ReadonlyArray<{
    readonly attempts: number
    readonly channelId: string
    readonly deliveryId: string
    readonly event: string
    readonly lastErrorCode: string | null
    readonly sentAt: string | null
    readonly status: "pending" | "sent" | "failed" | "abandoned"
  }>
  readonly grant: BreakGlassGrantRecord
  readonly observedAt: string
  readonly plans: ReadonlyArray<{
    readonly createdAt: string
    readonly kind: string
    readonly planId: string
    readonly state: string
  }>
  readonly siblings: readonly string[]
  readonly timeline: readonly BreakGlassTimelineEntry[]
  readonly uses: ReadonlyArray<{
    readonly operation: {
      readonly applyOutcome: string
      readonly errorCode: string | null
      readonly state: string
      readonly verificationOutcome: string
    }
    readonly operationId: string
    readonly planId: string
    readonly useNo: number
    readonly usedAt: string
  }>
}

export type BreakGlassGrantList = {
  readonly items: readonly BreakGlassGrantRecord[]
  readonly nextCursor: string | null
  readonly observedAt: string
  readonly source: "live"
}

export type BreakGlassGrantRecord = {
  readonly activatedBy: {
    readonly identityId: string
    readonly label?: string | null
  }
  readonly activation?: ({
    readonly activationId: string
    readonly clientKind: "web" | "cli"
    readonly incidentRef: BreakGlassIncidentRef | null
    readonly notificationMode: BreakGlassNotificationMode
    readonly riskTier: BreakGlassRiskTier
    readonly targetCount: number
  }) | null
  readonly createdAt: string
  readonly expiresAt: string
  readonly grantId: string
  readonly independentReviewRequired?: boolean
  readonly maxUses: number | null
  readonly reason: string
  readonly review: ({
    readonly note: string
    readonly reviewedAt: string
    readonly reviewedBy: {
      readonly identityId: string
      readonly label?: string | null
    }
  }) | null
  readonly reviewOverdueAt?: string | null
  readonly reviewState?: "pending" | "due" | "overdue" | "done"
  readonly revocation?: ({
    readonly cause: "manual" | "emergency_stop" | "identity_disabled" | "identity_erased" | "role_removed" | "sessions_revoked"
    readonly kind: "self" | "owner" | "admin" | "system"
    readonly reason: string | null
    readonly recordedAt: string
    readonly revokedBy: ({
      readonly identityId: string
      readonly label?: string | null
    }) | null
  }) | null
  readonly revokedAt: string | null
  readonly rules: readonly string[]
  readonly state: BreakGlassGrantState
  readonly target: {
    readonly path: string
    readonly targetId: string
    readonly tier: "prod" | "nonprod"
  }
  readonly uses: number
}

export type BreakGlassGrantState = "active" | "expired" | "revoked" | "used_up"

export type BreakGlassIncidentRef = string

export type BreakGlassNotificationMode = "external" | "degraded_acknowledged"

export type BreakGlassReviewRequest = {
  readonly note: string
}

export type BreakGlassRevokeAllRequest = {
  readonly reason: string
  readonly target?: string
}

export type BreakGlassRevokeAllResult = {
  readonly observedAt: string
  readonly operationsStopped: number
  readonly plansInvalidated: number
  readonly replayed?: boolean
  readonly revoked: readonly string[]
}

export type BreakGlassRevokeRequest = {
  readonly reason?: string
}

export type BreakGlassRiskTier = "elevated" | "high" | "critical"

export type BreakGlassTimelineEntry = {
  readonly actor: ({
    readonly identityId: string
    readonly label?: string | null
  }) | null
  readonly at: string
  readonly detail: {
    readonly [key: string]: string | number | boolean | null
  }
  readonly kind: "activated" | "planned" | "used" | "revoked" | "expired" | "plans_invalidated" | "operations_stopped" | "review_due" | "review_overdue" | "escalated" | "notified" | "delivered" | "delivery_failed" | "delivery_abandoned" | "acknowledged" | "reviewed"
  readonly operationId: string | null
  readonly planId: string | null
}

export type CallerCredential = {
  readonly awaitingApproval: number
  readonly client: {
    readonly clientId: string | null
    readonly kind: "web" | "cli" | "mcp" | "ci"
  }
  readonly credential: {
    readonly grantId: string | null
    readonly type: "access_token" | "api_key" | "session"
  }
  readonly identity: {
    readonly identityId: string
    readonly kind: "human" | "service"
  }
  readonly resource: "mcp" | "api" | "web"
  readonly restrictions: {
    readonly targets: ({
      readonly kind: "all"
    }) | ({
      readonly kind: "list"
      readonly targetIds: readonly string[]
    })
    readonly tiers: ReadonlyArray<"prod" | "nonprod">
  }
  readonly scopes: ReadonlyArray<"targets.read" | "schema.read" | "diagnostics.read" | "data.read:nonprod" | "data.read:prod" | "migrations.read" | "migrations.plan" | "migrations.apply:nonprod" | "migrations.apply:prod" | "connections.operate:nonprod" | "connections.operate:prod" | "backups.read" | "backups.run" | "restore.plan" | "nodes.read" | "nodes.plan" | "nodes.operate:nonprod" | "nodes.operate:prod" | "audit.read" | "api" | "registry.manage" | "access.read" | "access.manage" | "policy.manage" | "restore.execute" | "plans.approve" | "operations.recover" | "breakglass.activate" | "diagnostics.read_sensitive" | "data.read_sensitive" | "migrations.import" | "schema.manage">
}

export type CapabilityRef = {
  readonly major: number
  readonly name: string
}

export type CimdClientRequest = {
  readonly clientId: string
}

export type ClientApprovalRequest = {
  readonly fingerprint: string
}

export type ClientDecisionReason = {
  readonly reason?: string
}

export type Cluster = {
  readonly confirmedAt: string | null
  readonly declaredTier?: "prod" | "nonprod" | null
  readonly derivedTier: "prod" | "nonprod" | null
  readonly displayName: string
  readonly health: HealthSummary | null
  readonly id: string
  readonly managementMode: "agent" | "external"
  readonly memoryLimit?: "cgroup" | "overcommit" | "none" | null
  readonly postgresVersion: string | null
  readonly retiredAt?: string | null
  readonly serverId: string | null
  readonly state: "pending" | "active" | "retired"
  readonly systemIdentifier: string | null
}

export type ClusterAgentAdoptionRequest = {
  readonly acknowledgeOneWay: true
  readonly nodeId?: string
}

export type ClusterBootstrapSql = {
  readonly clusterId: string
  readonly databases: readonly string[]
  readonly executionRoles: ReadonlyArray<{
    readonly bypassRlsExcused: boolean
    readonly name: string
  }>
  readonly legacyLedgers: ReadonlyArray<"supabase" | "drizzle" | "applied_migrations">
  readonly pendingDatabases: readonly string[]
  readonly roles: readonly string[]
  readonly script: string
}

export type ClusterConfirmRequest = {
  readonly systemIdentifier?: string
}

export type ClusterDeclaredTierRequest = {
  readonly declaredTier: "prod" | "nonprod"
}

export type ClusterMemoryLimitRequest = {
  readonly memoryLimit: "cgroup" | "overcommit" | "none"
}

export type ClusterRegisterRequest = {
  readonly caBundle: string
  readonly displayName: string
  readonly endpoints: readonly EndpointRequest[]
  readonly serverId?: string
}

export type ClusterRetireRequest = {
  readonly reason?: string
}

export type ConfirmationRequirements = {
  readonly approvals: number
  readonly approve: ({
    readonly proof: {
      readonly required: boolean
      readonly withinSeconds: number | null
    }
    readonly selfApprovalAcknowledged: boolean
  }) | null
  readonly coolingSeconds: number | null
  readonly coveredByWindow?: ({
    readonly expiresAt: string
    readonly windowId: string
  }) | null
  readonly humanOnly: boolean
  readonly proof: {
    readonly required: boolean
    readonly sources: ReadonlyArray<"action" | "policy" | "cli_production">
    readonly withinSeconds: number | null
  }
  readonly ruleIds: readonly string[]
  readonly selfApproveInOneStep: boolean
  readonly subject: {
    readonly kind: "target" | "cluster" | "node" | "server" | "person" | "policy_rule" | "project" | "product" | "environment" | "installation"
    readonly label: string
    readonly production: "yes" | "no" | "unknown"
    readonly typedName: string
  }
  readonly summary: PlanSummary
  readonly typed: "none" | "path" | "path_and_effect"
  readonly why: ReadonlyArray<"kind_requires_proof" | "policy_requires_proof" | "cli_production_requires_proof" | "policy_requires_approval" | "critical_self_approval_cooling" | "critical_human_only" | "class_typed_path" | "class_typed_effect" | "policy_requires_other">
}

export type ConnectionCancelRequest = {
  readonly backendStart: string
  readonly queryStart: string
}

export type ConnectionTerminateRequest = {
  readonly backendStart: string
  readonly condition: "stalled" | "idle_in_transaction" | "long_running" | "any"
  readonly reason?: string
}

export type ControlPlaneHealthState = "operational" | "degraded" | "down"

export type CredentialHandOver = {
  readonly fastCheckSeconds: number
  readonly mode: "staged" | "node"
  readonly slowCheckSeconds: number
  readonly waitSeconds: number
}

export type CredentialSubmission = {
  readonly password: string
}

export type CredentialView = {
  readonly accessRole: AccessRole
  readonly clusterId: string
  readonly failureCode: string | null
  readonly id: string
  readonly roleName: string
  readonly state: "pending" | "active" | "retired" | "failed"
  readonly stateChangedAt: string
  readonly submittedAt: string
  readonly submittedBy: string
  readonly verifiedAt: string | null
  readonly version: number
  readonly waitUntil?: string | null
}

export type DatabaseAccess = {
  readonly database: string
  readonly limits: readonly DbAccessLimit[]
  readonly observedAt: string
  readonly relations: number
  readonly roles: readonly DbAccessRole[]
  readonly schemasNotCovered: readonly string[]
  readonly source: string
  readonly tablesWithRowSecurity: number
  readonly targetId: string
}

export type DatabaseAccessComparison = {
  readonly compared: {
    readonly relations: number
    readonly roles: number
  }
  readonly functions: {
    readonly items: ReadonlyArray<{
      readonly arguments: string
      readonly left: ({
        readonly callers: {
          readonly names: readonly string[]
          readonly total: number
        }
        readonly everyRole: boolean
        readonly owner: string
        readonly trigger: boolean
        readonly withoutUsage: {
          readonly names: readonly string[]
          readonly total: number
        }
      }) | null
      readonly name: string
      readonly right: ({
        readonly callers: {
          readonly names: readonly string[]
          readonly total: number
        }
        readonly everyRole: boolean
        readonly owner: string
        readonly trigger: boolean
        readonly withoutUsage: {
          readonly names: readonly string[]
          readonly total: number
        }
      }) | null
      readonly schema: string
    }>
    readonly total: number
  }
  readonly left: {
    readonly complete: boolean
    readonly database: string
    readonly notCompared: number
    readonly observedAt: string
    readonly pgMajor: number
    readonly schemasNotCovered: readonly string[]
    readonly tablesWithRowSecurity: number
    readonly targetId: string
  }
  readonly limits: ReadonlyArray<"policy_text_not_judged" | "code_not_read" | "connection_rules_not_read" | "indirect_changes_not_followed" | "indirect_reads_not_named" | "system_catalogs_not_covered" | "creating_not_covered" | "other_rights_not_covered" | "content_of_copies_not_known" | "schemas_not_covered" | "list_incomplete" | "matched_by_name" | "ways_not_compared" | "text_not_compared" | "policy_texts_not_read" | "versions_differ">
  readonly relations: {
    readonly items: ReadonlyArray<{
      readonly differs: ReadonlyArray<"row_security" | "forced" | "policies" | "security_invoker" | "owner" | "schema_owner" | "kind" | "parents">
      readonly left: {
        readonly forced: boolean
        readonly kind: "table" | "partitioned_table" | "foreign_table" | "view" | "materialized_view"
        readonly owner: string
        readonly parents: {
          readonly items: ReadonlyArray<{
            readonly name: string
            readonly schema: string
          }>
          readonly total: number
        }
        readonly rowSecurity: boolean
        readonly schemaOwner: string
        readonly securityInvoker: boolean
      }
      readonly name: string
      readonly policies: {
        readonly changed: ReadonlyArray<{
          readonly differs: ReadonlyArray<"command" | "permissive" | "roles" | "text">
          readonly name: string
        }>
        readonly onlyLeft: readonly string[]
        readonly onlyRight: readonly string[]
      }
      readonly right: {
        readonly forced: boolean
        readonly kind: "table" | "partitioned_table" | "foreign_table" | "view" | "materialized_view"
        readonly owner: string
        readonly parents: {
          readonly items: ReadonlyArray<{
            readonly name: string
            readonly schema: string
          }>
          readonly total: number
        }
        readonly rowSecurity: boolean
        readonly schemaOwner: string
        readonly securityInvoker: boolean
      }
      readonly schema: string
    }>
    readonly total: number
  }
  readonly relationsOnOneSide: {
    readonly left: {
      readonly items: ReadonlyArray<{
        readonly name: string
        readonly schema: string
      }>
      readonly total: number
    }
    readonly right: {
      readonly items: ReadonlyArray<{
        readonly name: string
        readonly schema: string
      }>
      readonly total: number
    }
  }
  readonly right: {
    readonly complete: boolean
    readonly database: string
    readonly notCompared: number
    readonly observedAt: string
    readonly pgMajor: number
    readonly schemasNotCovered: readonly string[]
    readonly tablesWithRowSecurity: number
    readonly targetId: string
  }
  readonly rights: {
    readonly items: ReadonlyArray<{
      readonly left: DbAccessSide
      readonly onlyPolicies: boolean
      readonly relations: {
        readonly items: ReadonlyArray<{
          readonly name: string
          readonly schema: string
        }>
        readonly total: number
      }
      readonly right: DbAccessSide
      readonly roles: {
        readonly items: ReadonlyArray<{
          readonly left: string
          readonly right: string
        }>
        readonly total: number
      }
    }>
    readonly total: number
  }
  readonly roles: {
    readonly items: ReadonlyArray<{
      readonly canGrant: {
        readonly onlyLeft: {
          readonly names: readonly string[]
          readonly total: number
        }
        readonly onlyRight: {
          readonly names: readonly string[]
          readonly total: number
        }
      }
      readonly canSetPasswordOf: {
        readonly onlyLeft: {
          readonly names: readonly string[]
          readonly total: number
        }
        readonly onlyRight: {
          readonly names: readonly string[]
          readonly total: number
        }
      }
      readonly canSwitchTo: {
        readonly onlyLeft: {
          readonly names: readonly string[]
          readonly total: number
        }
        readonly onlyRight: {
          readonly names: readonly string[]
          readonly total: number
        }
      }
      readonly differs: ReadonlyArray<"past_policies" | "standouts" | "login" | "connect" | "creates_roles" | "can_switch_to" | "uses_rights_of" | "uses_rights_after_switching" | "can_grant" | "can_set_password_of" | "new_tables">
      readonly left: {
        readonly connect: boolean
        readonly createsRoles: boolean
        readonly login: boolean
        readonly standouts: readonly DbAccessStandout[]
      }
      readonly newTables: {
        readonly onlyLeft: {
          readonly items: ReadonlyArray<{
            readonly createdBy: string
            readonly except: {
              readonly names: readonly string[]
              readonly total: number
            }
            readonly privileges: readonly RelationPrivilege[]
            readonly schema: string | null
          }>
          readonly total: number
        }
        readonly onlyRight: {
          readonly items: ReadonlyArray<{
            readonly createdBy: string
            readonly except: {
              readonly names: readonly string[]
              readonly total: number
            }
            readonly privileges: readonly RelationPrivilege[]
            readonly schema: string | null
          }>
          readonly total: number
        }
      }
      readonly pastPolicies: {
        readonly items: ReadonlyArray<{
          readonly left: DbAccessPastState
          readonly name: string
          readonly right: DbAccessPastState
          readonly schema: string
        }>
        readonly total: number
      }
      readonly right: {
        readonly connect: boolean
        readonly createsRoles: boolean
        readonly login: boolean
        readonly standouts: readonly DbAccessStandout[]
      }
      readonly role: {
        readonly left: string
        readonly right: string
      }
      readonly usesRightsAfterSwitching: {
        readonly onlyLeft: {
          readonly names: readonly string[]
          readonly total: number
        }
        readonly onlyRight: {
          readonly names: readonly string[]
          readonly total: number
        }
      }
      readonly usesRightsOf: {
        readonly onlyLeft: {
          readonly names: readonly string[]
          readonly total: number
        }
        readonly onlyRight: {
          readonly names: readonly string[]
          readonly total: number
        }
      }
    }>
    readonly total: number
  }
  readonly rolesOnOneSide: {
    readonly left: {
      readonly items: readonly DbAccessRole[]
      readonly total: number
    }
    readonly right: {
      readonly items: readonly DbAccessRole[]
      readonly total: number
    }
  }
  readonly same: boolean
  readonly schemas: {
    readonly items: ReadonlyArray<{
      readonly differs: ReadonlyArray<"owner" | "usage">
      readonly left: {
        readonly owner: string
      }
      readonly name: string
      readonly right: {
        readonly owner: string
      }
      readonly usage: {
        readonly onlyLeft: {
          readonly names: readonly string[]
          readonly total: number
        }
        readonly onlyRight: {
          readonly names: readonly string[]
          readonly total: number
        }
      }
    }>
    readonly total: number
  }
  readonly schemasOnOneSide: {
    readonly left: {
      readonly names: readonly string[]
      readonly total: number
    }
    readonly right: {
      readonly names: readonly string[]
      readonly total: number
    }
  }
  readonly source: string
  readonly weaker: {
    readonly left: {
      readonly pastPolicies: number
      readonly pastPoliciesAlone: number
      readonly withoutRowSecurity: number
    }
    readonly right: {
      readonly pastPolicies: number
      readonly pastPoliciesAlone: number
      readonly withoutRowSecurity: number
    }
  }
}

export type DatabaseAccessComparisonRequest = {
  readonly left: {
    readonly target: string
  }
  readonly right: {
    readonly target: string
  }
  readonly rolePairs?: ReadonlyArray<{
    readonly left: string
    readonly right: string
  }>
}

export type DatabaseRegisterRequest = {
  readonly name: string
}

export type DatabaseRetireRequest = {
  readonly reason?: string
}

export type DatabaseView = {
  readonly clusterId: string
  readonly createdAt: string
  readonly id: string
  readonly name: string
  readonly observed: ({
    readonly collation: string
    readonly encoding: string
    readonly observedAt: string
    readonly owner: string
  }) | null
  readonly placement: ({
    readonly generation: number
    readonly targetId: string
    readonly targetState?: "registered" | "active" | "suspended" | "decommissioned"
  }) | null
  readonly state: "registered" | "retired"
}

export type DbAccessBySwitch = {
  readonly reach: DbAccessReach
  readonly role: string
}

export type DbAccessHeld = {
  readonly columnPrivileges: ReadonlyArray<{
    readonly names: readonly string[]
    readonly privilege: RelationPrivilege
  }>
  readonly owner: boolean
  readonly privileges: readonly RelationPrivilege[]
  readonly rows: {
    readonly noRows: ReadonlyArray<"SELECT" | "INSERT" | "UPDATE" | "DELETE">
    readonly state: "not_applicable" | "off" | "bypassed" | "policies"
  }
  readonly schemaUsage: boolean
}

export type DbAccessLimit = "policy_text_not_judged" | "code_not_read" | "connection_rules_not_read" | "indirect_changes_not_followed" | "indirect_reads_not_named" | "system_catalogs_not_covered" | "creating_not_covered" | "other_rights_not_covered" | "content_of_copies_not_known" | "schemas_not_covered" | "list_incomplete"

export type DbAccessPastState = "directly" | "elsewhere" | "held_by_policies" | "not_read"

export type DbAccessReach = {
  readonly columnPrivileges: ReadonlyArray<{
    readonly names: readonly string[]
    readonly privilege: RelationPrivilege
  }>
  readonly owner: boolean
  readonly privileges: readonly RelationPrivilege[]
  readonly rows: DbAccessRows
  readonly schemaUsage: boolean
  readonly ways: readonly DbAccessWay[]
}

export type DbAccessRole = {
  readonly canGrantItself: {
    readonly names: readonly string[]
    readonly total: number
  }
  readonly canSetPasswordOf: {
    readonly names: readonly string[]
    readonly total: number
  }
  readonly canSwitchTo: {
    readonly names: readonly string[]
    readonly total: number
  }
  readonly changes: number
  readonly connect: boolean
  readonly login: boolean
  readonly name: string
  readonly oneStepFromStandingOut: {
    readonly names: readonly string[]
    readonly total: number
  }
  readonly reads: number
  readonly readsPastPolicies: number
  readonly readsPastPoliciesElsewhere: number
  readonly standouts: readonly DbAccessStandout[]
  readonly usedByExponetdb: boolean
}

export type DbAccessRows = {
  readonly because: "superuser" | "bypass_rls" | "owner" | null
  readonly commands: ReadonlyArray<{
    readonly command: "SELECT" | "INSERT" | "UPDATE" | "DELETE"
    readonly noRows: boolean
    readonly policies: readonly string[]
  }>
  readonly notHeldBack: readonly RelationPrivilege[]
  readonly state: "not_applicable" | "off" | "bypassed" | "policies"
}

export type DbAccessSide = {
  readonly asItself: DbAccessHeld | null
  readonly bySwitching: {
    readonly items: ReadonlyArray<{
      readonly held: DbAccessHeld
      readonly role: string
    }>
    readonly total: number
  }
  readonly usableByName: boolean
}

export type DbAccessStandout = {
  readonly bySwitchingTo: string | null
  readonly kind: "superuser" | "runs_server_programs" | "writes_server_files" | "reads_server_files" | "replication" | "bypass_rls" | "owns_tables_with_policies" | "writes_all_data" | "reads_all_data" | "reads_query_texts"
  readonly tables: number | null
  readonly through: readonly string[]
}

export type DbAccessWay = {
  readonly columns: ReadonlyArray<{
    readonly names: readonly string[]
    readonly privilege: RelationPrivilege
  }>
  readonly kind: "superuser" | "owner" | "grant" | "public" | "predefined_role"
  readonly privileges: readonly RelationPrivilege[]
  readonly through: readonly string[]
}

export type DriftAcceptRequest = {
  readonly reason?: string
}

export type DriftCheck = {
  readonly baselineFingerprint: string | null
  readonly checkedAt: string
  readonly counts: {
    readonly drifted: number
    readonly matched: number
    readonly opened: number
    readonly resolved: number
    readonly unmanaged: number
    readonly updated: number
  }
  readonly currentFingerprint: string | null
  readonly errorCode: string | null
  readonly findings: readonly DriftFinding[]
  readonly id: string
  readonly status: string
  readonly targetId: string
  readonly truncated: boolean
}

export type DriftCheckSummary = {
  readonly baselineFingerprint: string | null
  readonly counts: {
    readonly drifted: number
    readonly matched: number
    readonly opened: number
    readonly resolved: number
    readonly unmanaged: number
    readonly updated: number
  }
  readonly currentFingerprint: string | null
  readonly errorCode: string | null
  readonly finishedAt: string
  readonly generation: number
  readonly id: string
  readonly requestedBy: ({
    readonly kind: "schedule"
  }) | ({
    readonly identityId: string
    readonly kind: "identity"
  })
  readonly startedAt: string
  readonly status: string
  readonly targetId: string
}

export type DriftFinding = {
  readonly actual: string | null
  readonly bucket: "drifted" | "matched" | "unmanaged"
  readonly code: string
  readonly driftKind: "A" | "B" | "C" | "D" | "E" | "F"
  readonly expected: string | null
  readonly explainedByOperationId: string | null
  readonly id: string
  readonly object: string | null
  readonly severity: "info" | "warning" | "critical"
}

export type Drill = {
  readonly clusterId: string
  readonly counts?: RestoreCounts | null
  readonly finishedAt: string | null
  readonly id: string
  readonly measuredRtoSeconds: number | null
  readonly mode: "control_plane" | "offline_runbook"
  readonly outcome: "pending" | "passed" | "failed" | "aborted" | "attested"
  readonly repositoryId: string
  readonly restoreId: string | null
  readonly selection: "latest" | "older" | "pitr_random" | "backup" | "pitr"
  readonly startedAt: string | null
}

export type DrillList = {
  readonly clusterId: string
  readonly drills: readonly Drill[]
  readonly nextCursor: string | null
  readonly observedAt: string
  readonly source: "control_store"
}

export type DrillPlanRequest = {
  readonly nodeId?: string
  readonly repositoryId: string
  readonly rowCounts?: ReadonlyArray<{
    readonly database: string
    readonly max: number
    readonly min: number
    readonly schema: string
    readonly table: string
  }>
  readonly selection: DrillSelection
}

export type DrillSelection = ({
  readonly kind: "latest"
}) | ({
  readonly kind: "older"
}) | ({
  readonly kind: "pitr_random"
}) | ({
  readonly backupId: string
  readonly kind: "backup"
}) | ({
  readonly at: string
  readonly kind: "pitr"
})

export type EffectivePermission = {
  readonly permission: "targets.read" | "schema.read" | "schema.manage" | "diagnostics.read" | "diagnostics.read_sensitive" | "data.read" | "data.read_sensitive" | "migrations.read" | "migrations.plan" | "migrations.apply" | "migrations.import" | "connections.operate" | "backups.read" | "backups.run" | "restore.plan" | "restore.execute" | "nodes.read" | "nodes.plan" | "nodes.operate" | "plans.approve" | "operations.recover" | "breakglass.activate" | "audit.read" | "registry.manage" | "access.read" | "access.manage" | "policy.manage"
  readonly scopes: readonly BindingScope[]
}

export type EndpointKind = "private" | "public" | "local_socket" | "pooler"

export type EndpointRequest = {
  readonly host: string
  readonly kind: EndpointKind
  readonly label: string
  readonly loginSuffix?: string
  readonly poolerMode?: "session" | "transaction"
  readonly port: number
  readonly tlsServerName?: string
}

export type EndpointRetireRequest = {
  readonly reason?: string
}

export type EndpointView = {
  readonly clusterId: string
  readonly createdAt: string
  readonly host: string
  readonly id: string
  readonly kind: EndpointKind
  readonly label: string
  readonly loginSuffix: string | null
  readonly poolerMode: "session" | "transaction" | null
  readonly port: number
  readonly retiredAt: string | null
  readonly state: "active" | "retired"
  readonly tlsServerName: string
}

export type EngineRun = {
  readonly clusterId: string
  readonly errorCode: string | null
  readonly exitCode: number | null
  readonly finishedAt: string | null
  readonly id: string
  readonly lastStatusAt: string | null
  readonly nodeId: string
  readonly operationId: string
  readonly progress: ({
    readonly bytes: number | null
    readonly percent: number | null
  }) | null
  readonly purpose: "backup" | "verify" | "expire" | "restore" | "discard"
  readonly repositoryId: string | null
  readonly startedAt: string | null
  readonly state: EngineRunState
}

export type EngineRunList = {
  readonly clusterId: string
  readonly nextCursor: string | null
  readonly observedAt: string
  readonly runs: readonly EngineRun[]
  readonly source: "control_store"
}

export type EngineRunState = "starting" | "running" | "succeeded" | "failed" | "canceled" | "lost" | "unknown"

export type EnrollmentTokenReveal = {
  readonly expiresAt: string
  readonly serverId: string
  readonly token: string
  readonly tokenId: string
}

export type EnrollmentTokenStatus = {
  readonly expiresAt: string | null
  readonly operationId: string
  readonly revealUntil: string
  readonly serverId: string
  readonly state: "revealable" | "reveal_window_over" | "revealed" | "used" | "expired"
  readonly tokenId: string
}

export type EnrollmentTokenStatusList = {
  readonly items: readonly EnrollmentTokenStatus[]
  readonly observedAt: string
  readonly source: string
  readonly truncated: boolean
}

export type Environment = {
  readonly displayName: string
  readonly evidenceFrom: string | null
  readonly id: string
  readonly productId: string
  readonly rank: number
  readonly revision: number
  readonly slug: string
  readonly tier: "prod" | "nonprod"
}

export type EnvironmentChangeRequest = {
  readonly displayName?: string
  readonly evidenceFrom?: string | null
  readonly rank?: number
  readonly tier?: "prod" | "nonprod"
}

export type EnvironmentCreateRequest = {
  readonly displayName: string
  readonly evidenceFrom?: string | null
  readonly rank?: number
  readonly slug: string
  readonly tier: "prod" | "nonprod"
}

export type ExecutionRoleBindingsRequest = {
  readonly roles: {
    readonly [key: string]: string
  }
}

export type ExecutionRoleException = {
  readonly attributes: ReadonlyArray<"bypassrls">
  readonly declaredAt: string
  readonly declaredBy: string
  readonly environmentId: string
  readonly expired: boolean
  readonly id: string
  readonly projectId: string
  readonly reason: string
  readonly reviewBy: string | null
  readonly revision: number
  readonly revokeReason: string | null
  readonly revokedAt: string | null
  readonly revokedBy: string | null
  readonly role: string
  readonly state: "active" | "revoked"
}

export type ExecutionRoleExceptionDeclareRequest = {
  readonly reason: string
  readonly reviewBy?: string
  readonly role: string
}

export type ExecutionRoleExceptionRevokeRequest = {
  readonly reason: string
}

export type ExplainRequest = {
  readonly analyze?: boolean
  readonly params?: readonly unknown[]
  readonly queryId?: string
  readonly sql: string
}

export type ExplainResult = {
  readonly durationMs: number
  readonly plan: JsonValue
  readonly queryId: string
  readonly summary: {
    readonly actualRows: unknown
    readonly misestimates: ReadonlyArray<{
      readonly actual: number
      readonly estimated: number
      readonly node: string
    }>
    readonly planRows: number
    readonly sequentialScans: readonly string[]
    readonly totalCost: number
  }
}

export type FactorSummary = {
  readonly passkeys: number
  readonly password: boolean
  readonly recoveryCodesRemaining: number
  readonly totp: boolean
}

export type Finding = {
  readonly code: string
  readonly firstSeenAt: string
  readonly id: string
  readonly kind: string
  readonly lastSeenAt: string
  readonly object: string | null
  readonly occurrences: number
  readonly resolution: string | null
  readonly resolvedAt: string | null
  readonly securityRelevant: boolean
  readonly severity: "info" | "warning" | "critical"
  readonly state: "open" | "resolved"
  readonly subject: {
    readonly clusterId: string | null
    readonly nodeId: string | null
    readonly targetId: string | null
  }
  readonly summary: string
}

export type FindingSummary = {
  readonly byKind: ReadonlyArray<{
    readonly count: number
    readonly kind: string
  }>
  readonly bySeverity: {
    readonly critical: number
    readonly info: number
    readonly warning: number
  }
  readonly observedAt: string
  readonly open: number
  readonly source: "control_store"
  readonly topCodes: ReadonlyArray<{
    readonly code: string
    readonly count: number
    readonly kind: string
    readonly severity: "info" | "warning" | "critical"
  }>
}

export type Fleet = {
  readonly asOf: string
  readonly findings: FleetFindings
  readonly operations: FleetOperations
  readonly targets: FleetTargets
}

export type FleetFinding = {
  readonly code: string
  readonly firstSeenAt: string
  readonly id: string
  readonly kind: string
  readonly lastSeenAt: string
  readonly object: string | null
  readonly occurrences: number
  readonly resolution: string | null
  readonly resolvedAt: string | null
  readonly securityRelevant: boolean
  readonly severity: "info" | "warning" | "critical"
  readonly state: "open" | "resolved"
  readonly subject: {
    readonly clusterId: string | null
    readonly nodeId: string | null
    readonly targetId: string | null
  }
  readonly summary: string
  readonly targetId: string
  readonly targetPath: string
}

export type FleetFindings = ({
  readonly available: true
  readonly bySeverity: {
    readonly critical: number
    readonly info: number
    readonly warning: number
  }
  readonly lowerBound: boolean
  readonly lowerBoundReason: string | null
  readonly observedAt: string
  readonly open: number
  readonly source: string
}) | ({
  readonly available: false
  readonly reason: string
})

export type FleetOperations = ({
  readonly available: true
  readonly awaiting_approval: number
  readonly failed_recently: number
  readonly lowerBound: boolean
  readonly lowerBoundReason: string | null
  readonly needs_attention: number
  readonly needs_reconciliation: number
  readonly observedAt: string
  readonly running: number
  readonly slow: number
  readonly source: string
  readonly verification_failed_recently: number
}) | ({
  readonly available: false
  readonly reason: string
})

export type FleetTargets = {
  readonly byHealth: {
    readonly degraded: number
    readonly healthy: number
    readonly suspended: number
    readonly unhealthy: number
    readonly unknown: number
    readonly unreachable: number
  }
  readonly bySource: {
    readonly cached: number
    readonly inferred: number
    readonly sampled: number
  }
  readonly byTier: {
    readonly nonprod: number
    readonly prod: number
  }
  readonly decommissioned: number
  readonly lowerBound: boolean
  readonly lowerBoundReason: string | null
  readonly observedAt: string
  readonly oldestSampleAt: string | null
  readonly source: string
  readonly total: number
}

export type Grant = {
  readonly client: OAuthClientSummary
  readonly consentAt: string | null
  readonly createdAt: string
  readonly expiresAt: string
  readonly id: string
  readonly identityId: string
  readonly kind: "delegated" | "machine"
  readonly lastTokenAt: string | null
  readonly lastUseClass?: GrantUseClass | null
  readonly lastUsedAt?: string | null
  readonly resource: "api" | "mcp"
  readonly resourceUri: string
  readonly restrictions: GrantRestrictions
  readonly revokeReason: string | null
  readonly revokedAt: string | null
  readonly scopes: ReadonlyArray<"targets.read" | "schema.read" | "diagnostics.read" | "data.read:nonprod" | "data.read:prod" | "migrations.read" | "migrations.plan" | "migrations.apply:nonprod" | "migrations.apply:prod" | "connections.operate:nonprod" | "connections.operate:prod" | "backups.read" | "backups.run" | "restore.plan" | "nodes.read" | "nodes.plan" | "nodes.operate:nonprod" | "nodes.operate:prod" | "audit.read" | "api" | "registry.manage" | "access.read" | "access.manage" | "policy.manage" | "restore.execute" | "plans.approve" | "operations.recover" | "breakglass.activate" | "diagnostics.read_sensitive" | "data.read_sensitive" | "migrations.import" | "schema.manage">
  readonly state: GrantState
}

export type GrantRestrictions = {
  readonly targets: TargetRestriction
  readonly tiers: ReadonlyArray<"prod" | "nonprod">
}

export type GrantState = "active" | "revoked" | "expired"

export type GrantUseClass = "read" | "plan" | "apply" | "data" | "rest"

export type HealthCondition = {
  readonly condition: string
  readonly count: number | null
  readonly endpointId?: string | null
  readonly observedAt: string
  readonly severity: "info" | "warning" | "critical"
  readonly values?: {
    readonly [key: string]: unknown
  }
}

export type HealthHistoryBucket = {
  readonly counts: HealthHistoryCounts
  readonly samples: number
  readonly start: string
  readonly worst: TargetHealthState
}

export type HealthHistoryCounts = {
  readonly degraded: number
  readonly healthy: number
  readonly suspended: number
  readonly unhealthy: number
  readonly unknown: number
  readonly unreachable: number
}

export type HealthHistoryGap = {
  readonly cause: string
  readonly durationSeconds: number
  readonly from: string
  readonly reason: string | null
  readonly to: string
}

export type HealthSummary = {
  readonly observedAt: string
  readonly source: string
  readonly state: TargetHealthState
}

export type HistorySampling = {
  readonly intervalSeconds: number
  readonly lastErrorCode: string | null
  readonly lastSampleAt: string | null
  readonly state: "active" | "not_sampled_yet" | "not_permitted" | "failing" | "stopped"
}

export type Identity = {
  readonly activatedAt: string | null
  readonly avatar?: AvatarRef | null
  readonly createdAt: string
  readonly displayName: string | null
  readonly email: string | null
  readonly factors: FactorSummary
  readonly id: string
  readonly kind: "human" | "service"
  readonly label: string
  readonly profileDisplayName?: unknown & unknown | null
  readonly recoveryRequired: boolean
  readonly state: IdentityState
}

export type IdentityState = "invited" | "active" | "disabled" | "erased"

export type ImportAnalysisRequest = {
  readonly aliases?: {
    readonly [key: string]: string | readonly string[]
  }
  readonly baseline: string
  readonly files: readonly LegacyFile[]
  readonly ledgers?: ReadonlyArray<"supabase" | "drizzle" | "applied_migrations">
  readonly notApplicable?: readonly string[]
  readonly role?: string
  readonly scratchTarget: string
  readonly searchPath?: readonly string[]
}

export type ImportDecisionRequest = {
  readonly note: string
  readonly state: "recorded_present" | "unrecorded_present" | "recorded_missing" | "unrecorded_missing" | "superseded" | "not_applicable"
}

export type ImportReport = {
  readonly baselineId: string
  readonly createdAt: string
  readonly driftTotal?: number | null
  readonly driftTruncated?: boolean
  readonly fingerprint: string | null
  readonly id: string
  readonly incompleteReason?: string | null
  readonly items: ReadonlyArray<{
    readonly contentDigest: string | null
    readonly decision: ({
      readonly decidedAt: string
      readonly note: string
      readonly state: "recorded_present" | "unrecorded_present" | "recorded_missing" | "unrecorded_missing" | "superseded" | "not_applicable" | "ambiguous"
    }) | null
    readonly evidence?: readonly string[]
    readonly evidenceStrength?: "strong" | "medium" | "low" | "curated" | "weak" | null
    readonly failing?: ({
      readonly items: ReadonlyArray<{
        readonly failed: readonly string[]
        readonly file: string | null
        readonly kind: string
        readonly object: string
        readonly statement: number | null
      }>
      readonly total: number
    }) | null
    readonly itemId: string
    readonly legacyId: string
    readonly name: string
    readonly state: "recorded_present" | "unrecorded_present" | "recorded_missing" | "unrecorded_missing" | "superseded" | "not_applicable" | "ambiguous"
  }>
  readonly projectId: string
  readonly replayFingerprint?: string | null
  readonly scratchTargetId?: string
  readonly state: "pending" | "incomplete" | "open" | "resolved" | "baselined" | "superseded"
  readonly targetId: string
  readonly unresolved: number
}

export type InspectableCapability = "postgres.status@1" | "postgres.restart.plan@2" | "postgres.config.inspect@2" | "postgres.config.plan@2" | "postgres.hba.inspect@2" | "postgres.tls.inspect@1" | "postgres.roles.inspect@2" | "postgres.roles.plan@2" | "postgres.extensions.inspect@1" | "postgres.extensions.inspect@2" | "system.health@1" | "system.reboot_required@1" | "disk.stats@1" | "memory.stats@1" | "cpu.stats@1" | "service.status@1" | "log.inspect@2" | "wal.status@1" | "wal.archive_status@1" | "packages.audit@1" | "packages.plan_update@1" | "agent.diagnostics@2" | "backup.list@1" | "backup.list@2" | "backup.timers@1" | "run.status@1" | "run.status@2" | "restore.prepare@1" | "agent.update.status@1"

export type Installation = {
  readonly contracts: {
    readonly mcpCatalog: "exponetdb.mcp/v1"
    readonly migrationManifest: "exponetdb.migration/v1"
    readonly nodeProtocol: "exponetdb.node/v1"
    readonly projectConfig: "exponetdb.project/v1"
    readonly restApi: "v1"
  }
  readonly features: readonly string[]
  readonly installationId?: string
  readonly minCliVersion?: string
  readonly oauthClientRegistration?: "open" | "review"
  readonly releaseVersion?: string
  readonly version: string
}

export type InstallationComponent = {
  readonly component: string
  readonly observedAt: string
  readonly reasons?: readonly string[]
  readonly source: string
  readonly state: ControlPlaneHealthState
  readonly values?: {
    readonly [key: string]: unknown
  }
}

export type InstallationHealth = {
  readonly accountsLeftBehind?: number
  readonly components: readonly InstallationComponent[]
  readonly observedAt?: string
  readonly state: ControlPlaneHealthState
  readonly unobserved?: ReadonlyArray<{
    readonly component: string
    readonly reason: string
  }>
}

export type Invitation = {
  readonly identity: Identity
  readonly invitation: {
    readonly delivery: InvitationDelivery
    readonly expiresAt: string
    readonly link: string
  }
}

export type InvitationDelivery = {
  readonly channel: "none" | "email"
  readonly status: "not_configured" | "sent" | "failed"
}

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | ({
  readonly [key: string]: JsonValue
})

export type JwkView = {
  readonly alg: "ES256" | "ES384" | "EdDSA" | "PS256" | "RS256" | null
  readonly kid: string
  readonly kty: "EC" | "OKP" | "RSA"
  readonly thumbprint: string
}

export type LedgerEntry = {
  readonly appliedAt: string
  readonly checksum: string
  readonly migrationId: string
  readonly name: string
  readonly operationId: string | null
  readonly origin: "exponetdb" | "legacy_import" | "baseline"
  readonly reverted: boolean
  readonly verification: {
    readonly excused?: number
    readonly status: VerificationStatus
    readonly superseded?: true
    readonly verifiedAt: string | null
    readonly verifyDigest: string | null
    readonly via?: string
  }
}

export type LedgerReconcileRequest = {
  readonly decision: "adopt_target" | "flag_untrusted"
  readonly note: string
}

export type LegacyFile = {
  readonly name: string
  readonly text: string
}

export type LintFinding = {
  readonly blocking: boolean
  readonly code?: "MIGRATION_STATEMENT_FORBIDDEN" | "VERIFY_CONSTRUCT_UNSUPPORTED"
  readonly file: "migration.yaml" | "up.sql" | "verify.sql" | "down.sql" | null
  readonly level: "error" | "warn" | "info"
  readonly message: string
  readonly rule: string
  readonly statementIndex: number | null
}

export type LockGraph = {
  readonly observedAt: string
  readonly source: string
  readonly targetId: string
  readonly truncated: boolean
  readonly waits: ReadonlyArray<{
    readonly blockingPids: readonly number[]
    readonly exponetdbOperationId: string | null
    readonly lockMode: string
    readonly relation: string | null
    readonly waitingPid: number
    readonly waitingSince: string | null
  }>
}

export type MachineGrantRequest = {
  readonly acknowledgeProductionWrite?: true
  readonly lifetimeDays: number
  readonly restrictions: GrantRestrictions
  readonly scopes: ReadonlyArray<"targets.read" | "schema.read" | "diagnostics.read" | "data.read:nonprod" | "data.read:prod" | "migrations.read" | "migrations.plan" | "migrations.apply:nonprod" | "migrations.apply:prod" | "connections.operate:nonprod" | "connections.operate:prod" | "backups.read" | "backups.run" | "restore.plan" | "nodes.read" | "nodes.plan" | "nodes.operate:nonprod" | "nodes.operate:prod" | "audit.read" | "api" | "registry.manage" | "access.read" | "access.manage" | "policy.manage" | "restore.execute" | "plans.approve" | "operations.recover" | "breakglass.activate" | "diagnostics.read_sensitive" | "data.read_sensitive" | "migrations.import" | "schema.manage">
}

export type ManagedScope = {
  readonly excludeSchemas: readonly string[]
  readonly includeSchemas: readonly string[] | null
}

export type ManagedScopeRequest = {
  readonly excludeSchemas?: readonly string[]
  readonly includeSchemas?: readonly string[]
}

export type Me = {
  readonly avatar?: AvatarRef | null
  readonly bindings: readonly RoleBinding[]
  readonly displayName?: unknown & unknown | null
  readonly effectivePermissions: readonly EffectivePermission[]
  readonly identity: Identity
  readonly profileRevision?: number
  readonly recentlyEnded?: readonly RoleBinding[]
  readonly session: WebSession
}

export type MigrationBundle = {
  readonly checksum: string
  readonly dependsOn: readonly string[]
  readonly migrationId: string
  readonly name: string
  readonly projectId: string
  readonly revisions: readonly MigrationBundleRevision[]
  readonly superseded: ReadonlyArray<{
    readonly checksum: string
    readonly ingestedAt: string
  }>
  readonly transactional: boolean
}

export type MigrationBundleDiscardRequest = {
  readonly reason?: string
}

export type MigrationBundleDiscardResult = {
  readonly discardedAt: string
  readonly migrationId: string
  readonly revision: number
  readonly status: "discarded" | "unchanged"
}

export type MigrationBundleFile = {
  readonly bytes: number
  readonly digest: string
  readonly file: "migration.yaml" | "up.sql" | "verify.sql" | "down.sql"
  readonly migrationId: string
  readonly revision: number
  readonly text: string
}

export type MigrationBundleIngestRequest = {
  readonly bundles: readonly MigrationBundleSubmission[]
  readonly defaults?: {
    readonly lockTimeout?: string
    readonly role?: string
    readonly searchPath?: readonly string[]
    readonly statementTimeout?: string
  }
  readonly source?: MigrationSourceClaim
}

export type MigrationBundleIngestResult = {
  readonly items: ReadonlyArray<{
    readonly checksum: string
    readonly migrationId: string
    readonly name: string
    readonly revision: number
    readonly status: "stored" | "unchanged" | "verify_revision" | "rewritten_unapplied"
  }>
}

export type MigrationBundleRevision = {
  readonly bundleDigest: string
  readonly files: {
    readonly [key: string]: {
      readonly bytes: number
      readonly digest: string
    }
  }
  readonly ingestedAt: string
  readonly revision: number
  readonly rollbackDigest: string | null
  readonly source: MigrationSourceReference | null
  readonly sourceDigest: string
  readonly verifyDigest: string | null
}

export type MigrationBundleSubmission = {
  readonly directory: string
  readonly files: {
    readonly "down.sql"?: string
    readonly "migration.yaml": string
    readonly "up.sql": string
    readonly "verify.sql"?: string
  }
}

export type MigrationBundleSummary = {
  readonly checksum: string
  readonly dependsOn: readonly string[]
  readonly ingestedAt: string
  readonly migrationId: string
  readonly name: string
  readonly revision: number
  readonly transactional: boolean
}

export type MigrationDetail = {
  readonly appliedAt: string | null
  readonly checksum: string | null
  readonly events: ReadonlyArray<{
    readonly at: string
    readonly event: "nontx_started" | "nontx_statement_done" | "nontx_failed" | "applied" | "reverted" | "imported" | "baselined" | "ledger_reconciled"
    readonly operationId: string | null
    readonly sqlstate: string | null
    readonly statementIndex: number | null
  }>
  readonly fingerprintAfter: string | null
  readonly fingerprintBefore: string | null
  readonly migrationId: string
  readonly observedAt: string
  readonly operationId: string | null
  readonly planId: string | null
  readonly source: "live" | "cached"
  readonly state: "applied" | "reverted" | "pending" | "partially_applied" | "unknown_to_target"
  readonly targetId: string
  readonly verifications: readonly MigrationVerificationRun[]
}

export type MigrationGate = {
  readonly checks: number
  readonly failed: number
  readonly first: string
  readonly layer: "L0"
}

export type MigrationLintRequest = {
  readonly bundles: readonly MigrationBundleSubmission[]
  readonly defaults?: {
    readonly lockTimeout?: string
    readonly role?: string
    readonly searchPath?: readonly string[]
    readonly statementTimeout?: string
  }
  readonly postgresMajor?: 16 | 17 | 18
}

export type MigrationLintResult = {
  readonly bundles: ReadonlyArray<{
    readonly bundleDigest: string | null
    readonly checksum: string | null
    readonly directory: string
    readonly findings: readonly LintFinding[]
    readonly migrationId: string | null
    readonly rollbackDigest: string | null
    readonly sourceDigest: string | null
    readonly verifyDigest: string | null
  }>
  readonly graph: {
    readonly errors: ReadonlyArray<{
      readonly code: string
      readonly migrationIds: readonly string[]
    }>
    readonly valid: boolean
  }
}

export type MigrationPlanRequest = {
  readonly breakGlassGrantId?: string
  readonly bundles?: readonly MigrationBundleSubmission[]
  readonly defaults?: {
    readonly lockTimeout?: string
    readonly role?: string
    readonly searchPath?: readonly string[]
    readonly statementTimeout?: string
  }
  readonly forwardFixFor?: readonly string[]
  readonly invariants?: ProjectInvariants
  readonly lint?: ProjectLint
  readonly lintProfile?: "strict" | "standard"
  readonly lockWaitSeconds?: number
  readonly migrationIds?: readonly string[]
  readonly source?: MigrationSourceClaim
  readonly sourceComplete?: boolean
}

export type MigrationProgress = {
  readonly applyOutcome: "not_started" | "applied" | "not_applied" | "partially_applied" | "unknown"
  readonly condition?: string
  readonly errorCode: string | null
  readonly failureKind?: "transient" | "environment" | "definition" | "data" | "unknown"
  readonly gate?: MigrationGate
  readonly migrationId: string
  readonly name: string
  readonly nextSteps?: ReadonlyArray<"revise" | "discard" | "retry" | "resume" | "fix_forward">
  readonly sqlstate: string | null
  readonly statementIndex: number | null
  readonly verificationOutcome: "not_applicable" | "pending" | "passed" | "failed" | "partial" | "error"
}

export type MigrationResumeRequest = {
  readonly breakGlassGrantId?: string
  readonly cleanup?: boolean
  readonly giveUp?: boolean
}

export type MigrationRollbackRequest = {
  readonly breakGlassGrantId?: string
}

export type MigrationSourceClaim = {
  readonly commit: string
  readonly path: string
  readonly repository: string
}

export type MigrationSourceReference = {
  readonly commit: string
  readonly path: string
  readonly provenance: "claimed"
  readonly repository: string
}

export type MigrationStatus = {
  readonly applied: readonly LedgerEntry[]
  readonly baselineId: string | null
  readonly discarded?: ReadonlyArray<{
    readonly discardedAt: string
    readonly migrationId: string
    readonly name: string
    readonly revision: number
  }>
  readonly incompleteNontransactional?: readonly string[]
  readonly ledgerStateHash: string | null
  readonly mirror: {
    readonly checkedAt: string
    readonly inSync: boolean
  }
  readonly observedAt: string
  readonly pending: ReadonlyArray<{
    readonly checksum: string
    readonly givenUp?: {
      readonly at: string
      readonly operationId: string | null
    }
    readonly migrationId: string
    readonly name: string
    readonly planned?: boolean
  }>
  readonly source: string
  readonly targetId: string
}

export type MigrationStream = {
  readonly baselines: readonly string[]
  readonly bundleCount: number
  readonly bundles: ReadonlyArray<{
    readonly checksum: string
    readonly dependsOn: readonly string[]
    readonly migrationId: string
    readonly name: string
    readonly revision: number
    readonly states: readonly MigrationStreamCell[]
  }>
  readonly environments: ReadonlyArray<{
    readonly displayName: string
    readonly evidenceFrom: string | null
    readonly mirror: ({
      readonly baselineId: string | null
      readonly divergence: ({
        readonly checksumDiffers: readonly string[]
        readonly missing: readonly string[]
        readonly unrecorded: readonly string[]
      }) | null
      readonly divergent: boolean
      readonly entriesOutsideStream: number
      readonly ledgerStateHash: string
      readonly observedAt: string
    }) | null
    readonly rank: number
    readonly slug: string
    readonly target: ({
      readonly generation: number
      readonly id: string
      readonly lifecycle: TargetState
      readonly path: string
    }) | null
    readonly tier: "prod" | "nonprod"
  }>
  readonly graph: {
    readonly errors: ReadonlyArray<{
      readonly code: string
      readonly migrationIds: readonly string[]
    }>
    readonly valid: boolean
  }
  readonly heads: readonly string[]
  readonly observedAt: string
  readonly projectId: string
  readonly source: string
  readonly truncated: boolean
}

export type MigrationStreamCell = {
  readonly appliedAt: string | null
  readonly checksum: string | null
  readonly checksumMatches: unknown
  readonly environment: string
  readonly observedAt: string | null
  readonly state: string
  readonly verification: ({
    readonly status: VerificationStatus
    readonly verifiedAt: string | null
  }) | null
}

export type MigrationValidateRequest = {
  readonly bundles?: readonly MigrationBundleSubmission[]
  readonly defaults?: {
    readonly lockTimeout?: string
    readonly role?: string
    readonly searchPath?: readonly string[]
    readonly statementTimeout?: string
  }
  readonly postgresMajor?: 16 | 17 | 18
}

export type MigrationValidation = {
  readonly executionRoleAliases: readonly string[]
  readonly lint: MigrationLintResult | null
  readonly targetId: string
}

export type MigrationVerificationRun = {
  readonly engine: {
    readonly acceptedThrough?: {
      readonly last: string
      readonly migrations: number
    }
    readonly checks: number
    readonly excused?: number
    readonly failed: number
    readonly failures?: readonly VerificationFailure[]
    readonly failuresTotal?: number
    readonly firstFailure: ({
      readonly detail: string | null
      readonly name: string
    }) | null
    readonly status: "passed" | "failed" | "partial" | "error" | "skipped"
  }
  readonly fingerprint: string
  readonly finishedAt: string
  readonly migrationId: string
  readonly operationId: string
  readonly runtime: {
    readonly acceptedThrough?: {
      readonly last: string
      readonly migrations: number
    }
    readonly checks: number
    readonly excused?: number
    readonly failed: number
    readonly failures?: readonly VerificationFailure[]
    readonly failuresTotal?: number
    readonly firstFailure: ({
      readonly detail: string | null
      readonly name: string
    }) | null
    readonly status: "passed" | "failed" | "partial" | "error" | "skipped"
  }
  readonly startedAt: string
  readonly status: "passed" | "failed" | "partial" | "error"
  readonly structural: {
    readonly acceptedThrough?: {
      readonly last: string
      readonly migrations: number
    }
    readonly checks: number
    readonly excused?: number
    readonly failed: number
    readonly failures?: readonly VerificationFailure[]
    readonly failuresTotal?: number
    readonly firstFailure: ({
      readonly detail: string | null
      readonly name: string
    }) | null
    readonly status: "passed" | "failed" | "partial" | "error" | "skipped"
  }
  readonly verificationId: string
  readonly verifyDigest: string | null
}

export type MigrationVerifyRequest = {
  readonly revision?: number
}

export type Node = {
  readonly agentVersion: string | null
  readonly capabilities: readonly CapabilityRef[]
  readonly clockSkewMs: number | null
  readonly id: string
  readonly lastHeartbeatAt: string | null
  readonly protocolMajor: number | null
  readonly serverId: string
  readonly state: NodeHealthState
}

export type NodeCertificateAuthority = {
  readonly fingerprint: string
  readonly notAfter: string
  readonly notBefore: string
  readonly role: string
  readonly subjectCommonName: string
}

export type NodeCertificates = {
  readonly authorities: readonly NodeCertificateAuthority[]
  readonly nodes: ReadonlyArray<{
    readonly certificateExpiresAt: string
    readonly nodeId: string
    readonly serverCertificates: ReadonlyArray<{
      readonly expiresAt: string
      readonly localName: string
    }>
    readonly serverId: string
    readonly state: string
  }>
  readonly nodesTruncated: boolean
  readonly notKnown: ReadonlyArray<{
    readonly reason: string
    readonly subject: string
  }>
  readonly notRecorded: ReadonlyArray<{
    readonly reason: string
    readonly role: string
  }>
  readonly observedAt: string
  readonly source: string
}

export type NodeChange = ({
  readonly kind: "postgres.reload"
}) | ({
  readonly kind: "postgres.restart"
}) | ({
  readonly changes: ReadonlyArray<{
    readonly name: string
    readonly value: string | null
  }>
  readonly kind: "postgres.config.apply"
  readonly reload: boolean
}) | ({
  readonly kind: "postgres.hba.apply"
  readonly managedRules: ReadonlyArray<{
    readonly address: string | null
    readonly database: readonly string[]
    readonly map: string | null
    readonly method: "scram-sha-256" | "peer" | "reject"
    readonly type: "local" | "hostssl"
    readonly user: readonly string[]
  }>
  readonly protectedAccess: readonly NodeHbaProtectedAccess[]
}) | ({
  readonly kind: "postgres.roles.apply"
  readonly steps: readonly NodeRoleStep[]
}) | ({
  readonly database: string
  readonly kind: "postgres.extensions.apply"
  readonly steps: ReadonlyArray<{
    readonly name: string
    readonly op: "create" | "update"
    readonly schema: string | null
    readonly version: string
  }>
}) | ({
  readonly dnsNames: readonly string[]
  readonly ipAddresses: readonly string[]
  readonly kind: "postgres.tls.rotate"
  readonly validityDays: number
})

export type NodeConfigUpdateRequest = {
  readonly addJobKeys: readonly string[]
  readonly retireJobKeys: readonly string[]
}

export type NodeHbaProtectedAccess = {
  readonly address: string
  readonly database: string
  readonly method: "scram-sha-256" | "peer"
  readonly role: string
}

export type NodeHealthState = "active" | "degraded" | "offline" | "revoked" | "unknown" | "pending_enrollment" | "decommissioned" | "binding_failed"

export type NodeInspectionRequest = {
  readonly args: {
    readonly [key: string]: JsonValue
  }
  readonly capability: InspectableCapability
  readonly clusterId: string | null
}

export type NodeJob = {
  readonly capability: string
  readonly capabilityMajor: number
  readonly createdAt: string
  readonly finishedAt: string | null
  readonly id: string
  readonly nodeId: string
  readonly operationId: string
  readonly outcome: string | null
  readonly resultVerified: unknown
  readonly startedAt: string | null
  readonly state: string
}

export type NodeJobList = {
  readonly items: readonly NodeJob[]
  readonly nextCursor: string | null
}

export type NodeObservation = {
  readonly argsHash: string
  readonly capability: InspectableCapability
  readonly clusterId: string | null
  readonly jobId: string
  readonly observedAt: string
  readonly operationId: string
  readonly result: JsonValue
  readonly source: "agent_reported"
}

export type NodeObservationList = {
  readonly items: readonly NodeObservation[]
}

export type NodePlanRequest = {
  readonly change: NodeChange
  readonly clusterId: string
}

export type NodeRoleAttributes = {
  readonly bypassrls: unknown
  readonly connectionLimit: number | null
  readonly createdb: unknown
  readonly createrole: unknown
  readonly inherit: unknown
  readonly login: unknown
  readonly replication: unknown
}

export type NodeRoleStep = {
  readonly admin: unknown
  readonly attributes: NodeRoleAttributes | null
  readonly database: string | null
  readonly inherit: unknown
  readonly member: string | null
  readonly op: "create_role" | "alter_role" | "set_password" | "clear_password" | "grant_membership" | "revoke_membership" | "set_role_setting" | "reset_role_setting"
  readonly role: string
  readonly set: unknown
  readonly setting: string | null
  readonly value: string | null
  readonly verifier: NodeSealedValue | null
}

export type NodeSealedValue = {
  readonly ns1: {
    readonly ct: string
    readonly enc: string
  }
}

export type NodeStatus = {
  readonly agentVersion: string | null
  readonly capabilities: readonly CapabilityRef[]
  readonly clockSkewMs: number | null
  readonly clusters: ReadonlyArray<{
    readonly clusterId: string | null
    readonly localName: string
    readonly pendingRestart: boolean
    readonly running: boolean
    readonly serverCertificateExpiresAt: string | null
  }>
  readonly host: ({
    readonly diskUsedPercent: number
    readonly loadAverage1m: number
    readonly memoryUsedBytes: number
  }) | null
  readonly id: string
  readonly lastHeartbeatAt: string | null
  readonly nodeCertificateExpiresAt: string | null
  readonly observedAt: string
  readonly protocolMajor: number | null
  readonly serverId: string
  readonly source: string
  readonly state: NodeHealthState
}

export type Notification = {
  readonly acknowledgedAt: string | null
  readonly createdAt: string
  readonly kind: "breakglass.activated" | "breakglass.escalated" | "breakglass.revoked" | "breakglass.review_due" | "breakglass.review_overdue" | "notification.delivery_abandoned"
  readonly notificationId: string
  readonly subject: {
    readonly activatedBy: ({
      readonly identityId: string
      readonly label?: string | null
    }) | null
    readonly activationId: string | null
    readonly expiresAt: string | null
    readonly grantId: string | null
    readonly notificationMode: BreakGlassNotificationMode | null
    readonly riskTier: BreakGlassRiskTier | null
    readonly rules: readonly string[]
    readonly targetId: string | null
    readonly targetPath: string | null
    readonly tier: "prod" | "nonprod" | null
  }
}

export type NotificationChannel = {
  readonly changedAt: string
  readonly changedByOperationId: string
  readonly channelId: string
  readonly endpointHost: string | null
  readonly kind: "webhook" | "email"
  readonly lastDelivery: ({
    readonly at: string
    readonly errorCode: string | null
    readonly status: "pending" | "sent" | "failed" | "abandoned"
  }) | null
  readonly name: string
  readonly revision: number
  readonly state: "enabled" | "disabled"
}

export type NotificationChannelChangeRequest = {
  readonly secret?: string
  readonly state?: "enabled" | "disabled"
  readonly webhookEndpoint?: string
}

export type NotificationChannelCreateRequest = {
  readonly kind: "webhook"
  readonly name: string
  readonly secret: string
  readonly webhookEndpoint: string
}

export type NotificationChannelList = {
  readonly enabledExternal: number
  readonly items: readonly NotificationChannel[]
  readonly observedAt: string
  readonly source: "live"
}

export type NotificationList = {
  readonly items: readonly Notification[]
  readonly nextCursor: string | null
  readonly observedAt: string
  readonly source: "live"
  readonly unacknowledged: number
}

export type OAuthClient = {
  readonly activeGrantCount?: number
  readonly applicationType: "web" | "native" | null
  readonly approvedAt: string | null
  readonly approvedBy: string | null
  readonly approvedFingerprint: string | null
  readonly clientId: string
  readonly clientUri: string | null
  readonly createdAt: string
  readonly firstParty: boolean
  readonly grantTypes: readonly string[]
  readonly id: string
  readonly keys: readonly JwkView[]
  readonly kind: "web" | "cli" | "mcp" | "ci"
  readonly lastUsedAt?: string | null
  readonly metadataExpiresAt: string | null
  readonly metadataFetchedAt: string | null
  readonly metadataFingerprint: string
  readonly name: string
  readonly pendingExpiresAt: string | null
  readonly redirectUris: readonly string[]
  readonly registration: "first_party" | "pre_registered" | "cimd" | "dcr"
  readonly requesterHash: string | null
  readonly serviceAccountId: string | null
  readonly softwareId: string | null
  readonly softwareVersion: string | null
  readonly state: "pending" | "active" | "rejected" | "disabled"
  readonly stateChangedAt: string
  readonly tokenEndpointAuthMethod: "none" | "private_key_jwt"
}

export type OAuthClientSummary = {
  readonly clientId: string
  readonly firstParty: boolean
  readonly id: string
  readonly kind: "web" | "cli" | "mcp" | "ci"
  readonly name: string
  readonly registration: "first_party" | "pre_registered" | "cimd" | "dcr"
  readonly state: "pending" | "active" | "rejected" | "disabled"
}

export type ObservationCost = {
  readonly connectionMs: number
  readonly database: ({
    readonly allExecutionMs: number
    readonly atLeast: boolean
    readonly blocksHit: number
    readonly blocksRead: number
    readonly calls: number
    readonly elapsedMs: number
    readonly executionMs: number
    readonly since: string
    readonly state: "measured"
  }) | ({
    readonly state: "extension_missing"
  }) | ({
    readonly state: "extension_outdated"
  }) | ({
    readonly state: "not_permitted"
  })
  readonly observedAt: string
  readonly reasons: ReadonlyArray<"database_time" | "slow_sampler">
  readonly recent: ({
    readonly coveredMs: number
    readonly executionMs: number
  }) | null
  readonly samplers: ReadonlyArray<{
    readonly connections: number
    readonly longestMs: number | null
    readonly name: "health" | "statements" | "activity" | "storage" | "schema" | "advisors"
    readonly runs: number
    readonly slow: boolean
    readonly totalMs: number
    readonly typicalMs: number | null
  }>
  readonly source: string
  readonly targetId: string
  readonly verdict: "light" | "noticeable" | "not_measured"
  readonly window: {
    readonly from: string
    readonly to: string
  }
}

export type OfflineDrillRecordRequest = {
  readonly durationSeconds: number
  readonly notes: string
  readonly outcome: "passed" | "failed"
  readonly repositoryId: string
  readonly restoredAt: string
  readonly runbookDigest: string
}

export type Operation = {
  readonly actor: Actor
  readonly applyOutcome: ApplyOutcome
  readonly approval?: OperationApproval
  readonly approvalUrl: string | null
  readonly blockedBy?: OperationBlockedBy
  readonly clientId?: string | null
  readonly createdAt: string
  readonly errorCode: string | null
  readonly failure?: OperationFailure
  readonly id: string
  readonly kind: "installation.get" | "credential.current.get" | "migration.validate" | "installation.health.get" | "product.list" | "product.get" | "environment.list" | "project.list" | "project.get" | "target.list" | "target.get" | "target.health.get" | "target.finding.list" | "schema.overview.get" | "schema.object.get" | "schema.search" | "schema.fingerprint.get" | "schema.diff" | "query.run" | "query.explain" | "query.cancel" | "migration.lint" | "migration.status.get" | "migration.get" | "migration.stream.get" | "migration.bundle.get" | "migration.import.report.get" | "migration.import.scratch_check" | "session.list" | "lock.list" | "pg_setting.list" | "pg_role.list" | "database_access.get" | "query_stats.list" | "table_stats.list" | "advisor.run" | "server.list" | "server.get" | "cluster.list" | "cluster.get" | "registry.cluster.retirement.get" | "registry.server.retirement.get" | "node.list" | "node.get" | "backup.list" | "audit.search" | "plan.get" | "operation.get" | "operation.list" | "plan.list" | "drift.check" | "migration.plan" | "migration.rollback.plan" | "migration.bundle.ingest" | "migration.bundle.discard" | "migration.import.analyze" | "migration.baseline.plan" | "drift.accept.plan" | "operation.force_release.plan" | "migration.revisions.purge.plan" | "migration.resume.plan" | "migration.import.decide" | "ledger.reconcile.plan" | "connections.terminate.plan" | "node.plan" | "restore.plan" | "plan.withdraw" | "operation.cancel" | "operation.retry_verification" | "approval.approve" | "approval.reject" | "approval.approve_batch" | "breakglass.activate" | "plan.apply" | "target.register" | "target.suspend" | "target.resume" | "target.decommission" | "target.identity.stamp" | "ledger.initialize" | "credential.rotate" | "migration.apply" | "migration.verify" | "migration.rollback" | "migration.baseline" | "migration.import.replay" | "migration.resume" | "migration.give_up" | "migration.rebaseline" | "ledger.reconcile" | "drift.accept" | "operation.force_release" | "migration.revisions.purge" | "connections.cancel" | "connections.terminate" | "postgres.config.apply" | "postgres.reload" | "postgres.restart" | "postgres.tls.rotate" | "postgres.roles.apply" | "postgres.extensions.apply" | "postgres.hba.apply" | "packages.apply_update" | "backup.run" | "backup.verify" | "restore.execute" | "node.enroll" | "node.revoke" | "node.decommission" | "node.enroll.plan" | "node.revoke.plan" | "node.config.update.plan" | "node.agent.update.plan" | "node.decommission.plan" | "credential.rotate.plan" | "node.inspect" | "node.enrollment_token.list" | "node.enrollment_token.reveal" | "node.agent.update" | "node.config.update" | "access.role_binding.create" | "access.role_binding.delete" | "access.policy_settings.update" | "auth.login" | "auth.enrollment" | "me.get" | "auth.session.list" | "auth.factor.list" | "auth.logout" | "auth.reauth" | "auth.session.revoke" | "auth.passkey.add" | "auth.passkey.remove" | "auth.password.change" | "auth.totp.replace" | "auth.recovery_codes.regenerate" | "step_up.request" | "step_up.get" | "step_up.cancel" | "step_up.confirm" | "identity.list" | "identity.get" | "role.list" | "role.get" | "role_binding.list" | "access_review.list" | "policy_settings.get" | "approval.list" | "approval.impact" | "authorization_window.create" | "authorization_window.list" | "authorization_window.revoke" | "authorization_window.preview" | "access.identity.invite" | "access.invitation.reissue" | "access.identity.disable" | "access.identity.responsibilities.get" | "access.identity.enable" | "access.identity.erase" | "access.role_binding.create.plan" | "access.role_binding.delete.plan" | "access.policy_settings.update.plan" | "access.identity.enable.plan" | "access.identity.erase.plan" | "endpoint.list" | "database.list" | "credential.list" | "cluster.bootstrap_sql.get" | "registry.product.create.plan" | "registry.environment.create.plan" | "registry.environment.update.plan" | "registry.project.create.plan" | "registry.project.update.plan" | "registry.server.create.plan" | "registry.server.retire.plan" | "registry.cluster.retire.plan" | "registry.cluster.adopt_agent.plan" | "registry.cluster.register.plan" | "registry.cluster.confirm.plan" | "registry.endpoint.add.plan" | "registry.endpoint.retire.plan" | "registry.database.register.plan" | "target.register.plan" | "target.suspend.plan" | "target.resume.plan" | "target.decommission.plan" | "registry.product.create" | "registry.environment.create" | "registry.environment.update" | "registry.project.create" | "registry.project.update" | "registry.server.create" | "registry.server.retire" | "registry.cluster.retire" | "registry.cluster.adopt_agent" | "registry.cluster.register" | "registry.cluster.confirm" | "registry.endpoint.add" | "registry.endpoint.retire" | "registry.database.register" | "registry.database.retire.plan" | "registry.database.retire" | "registry.cluster.declare_tier.plan" | "registry.cluster.declare_memory_limit.plan" | "project.execution_roles.get" | "registry.execution_role_binding.set.plan" | "registry.execution_role_binding.set" | "registry.execution_role_exception.declare.plan" | "registry.execution_role_exception.declare" | "registry.execution_role_exception.revoke.plan" | "registry.execution_role_exception.revoke" | "registry.cluster.declare_memory_limit" | "registry.cluster.declare_tier" | "registry.credential.submit" | "oauth.metadata.get" | "oauth.authorize" | "oauth.token" | "oauth.revoke" | "oauth.register" | "oauth.device_authorization" | "oauth.consent.get" | "oauth.consent" | "oauth.grant.list_own" | "oauth.grant.revoke_own" | "oauth.client.list" | "oauth.client.get" | "oauth.client.register_cimd" | "oauth.client.refresh_metadata" | "oauth.client.approve" | "oauth.client.reject" | "oauth.client.disable" | "oauth.grant.list" | "oauth.grant.revoke" | "service_account.list" | "service_account.get" | "service_account.create" | "service_account.responsible.change" | "service_account.client.register" | "service_account.client.keys.replace" | "service_account.grant.create" | "api_key.list" | "api_key.create" | "api_key.revoke" | "target.health.history.get" | "node.job.list" | "node.certificate.list" | "audit.chain.get" | "fleet.get" | "finding.list" | "sql.classify" | "statement.raw.get" | "breakglass.list" | "breakglass.review" | "breakglass.revoke_own" | "breakglass.revoke" | "breakglass.read" | "me.breakglass.list" | "me.breakglass.availability" | "me.notifications.list" | "me.notifications.acknowledge" | "notify.channel.create.plan" | "notify.channel.change.plan" | "notify.channel.list" | "notify.channel.create" | "notify.channel.change" | "query.history.list" | "saved_query.list" | "saved_query.get" | "saved_query.create" | "saved_query.update" | "saved_query.delete" | "me.profile.update" | "me.avatar.set" | "me.avatar.delete" | "identity.avatar.get" | "audit.export" | "postgres.roles.verifier.plan" | "postgres.roles.verifier.set" | "backup.overview" | "backup.repository.list" | "backup.policy.get" | "backup.run.list" | "restore.list" | "restore.preview" | "restore.runbook.get" | "cluster.finding.list" | "finding.summary" | "backup.repository.adopt.plan" | "backup.repository.adopt" | "backup.repository.ownership.plan" | "backup.repository.ownership" | "backup.repository.retire.plan" | "backup.repository.retire" | "backup.repository.attest_offline_key.plan" | "backup.repository.attest_offline_key" | "backup.repository.record_check.plan" | "backup.repository.record_check" | "backup.policy.set.plan" | "backup.policy.set" | "backup.catalog.refresh" | "backup.run.plan" | "restore.drill.plan" | "restore.drill" | "restore.discard.plan" | "restore.discard" | "restore.drill.offline.record"
  readonly lastEventId?: string
  readonly migrations?: readonly MigrationProgress[]
  readonly nextAction?: OperationNextAction
  readonly observedAt?: string
  readonly planId: string | null
  readonly resolution?: Resolution
  readonly state: OperationState
  readonly steps: ReadonlyArray<{
    readonly finishedAt: string | null
    readonly index: number
    readonly name: string
    readonly startedAt: string | null
    readonly state: "pending" | "running" | "succeeded" | "failed" | "skipped"
  }>
  readonly subject: SubjectRef
  readonly updatedAt: string
  readonly verificationOutcome: VerificationOutcome
  readonly verifications?: ReadonlyArray<{
    readonly engine: {
      readonly acceptedThrough?: {
        readonly last: string
        readonly migrations: number
      }
      readonly checks: number
      readonly excused?: number
      readonly failed: number
      readonly failures?: readonly VerificationFailure[]
      readonly failuresTotal?: number
      readonly firstFailure: ({
        readonly detail: string | null
        readonly name: string
      }) | null
      readonly status: "passed" | "failed" | "partial" | "error" | "skipped"
    }
    readonly fingerprint: string
    readonly finishedAt: string
    readonly migrationId: string
    readonly operationId: string
    readonly runtime: {
      readonly acceptedThrough?: {
        readonly last: string
        readonly migrations: number
      }
      readonly checks: number
      readonly excused?: number
      readonly failed: number
      readonly failures?: readonly VerificationFailure[]
      readonly failuresTotal?: number
      readonly firstFailure: ({
        readonly detail: string | null
        readonly name: string
      }) | null
      readonly status: "passed" | "failed" | "partial" | "error" | "skipped"
    }
    readonly startedAt: string
    readonly status: "passed" | "failed" | "partial" | "error"
    readonly structural: {
      readonly acceptedThrough?: {
        readonly last: string
        readonly migrations: number
      }
      readonly checks: number
      readonly excused?: number
      readonly failed: number
      readonly failures?: readonly VerificationFailure[]
      readonly failuresTotal?: number
      readonly firstFailure: ({
        readonly detail: string | null
        readonly name: string
      }) | null
      readonly status: "passed" | "failed" | "partial" | "error" | "skipped"
    }
    readonly verificationId: string
  }>
  readonly waitingFor: ({
    readonly operationId: string
  }) | null
}

export type OperationApproval = {
  readonly decisions?: ReadonlyArray<{
    readonly approverIdentityId: string
    readonly approverLabel: string
    readonly approverName: string | null
    readonly decidedAt: string
    readonly decision: "approved" | "rejected"
  }>
  readonly expiresAt: string | null
  readonly given: number
  readonly outcome: "pending" | "approved" | "rejected" | "expired" | "withdrawn"
  readonly reason?: string | null
  readonly required: number
}

export type OperationBlockedBy = {
  readonly actor: "person" | "operator"
  readonly operationId: string
  readonly state: "needs_attention" | "needs_reconciliation"
}

export type OperationFailure = {
  readonly changedBindings?: readonly string[]
  readonly code: string
  readonly message: string
  readonly reason?: string
  readonly remediation?: string
}

export type OperationNextAction = "none" | "wait" | "approve" | "inspect" | "resume" | "forward_fix" | "replan"

export type OperationRead = {
  readonly actor: Actor
  readonly applyOutcome: ApplyOutcome
  readonly approval?: OperationApproval
  readonly approvalUrl: string | null
  readonly blockedBy?: OperationBlockedBy
  readonly clientId?: string | null
  readonly createdAt: string
  readonly errorCode: string | null
  readonly failure?: OperationFailure
  readonly id: string
  readonly kind: "installation.get" | "credential.current.get" | "migration.validate" | "installation.health.get" | "product.list" | "product.get" | "environment.list" | "project.list" | "project.get" | "target.list" | "target.get" | "target.health.get" | "target.finding.list" | "schema.overview.get" | "schema.object.get" | "schema.search" | "schema.fingerprint.get" | "schema.diff" | "query.run" | "query.explain" | "query.cancel" | "migration.lint" | "migration.status.get" | "migration.get" | "migration.stream.get" | "migration.bundle.get" | "migration.import.report.get" | "migration.import.scratch_check" | "session.list" | "lock.list" | "pg_setting.list" | "pg_role.list" | "database_access.get" | "query_stats.list" | "table_stats.list" | "advisor.run" | "server.list" | "server.get" | "cluster.list" | "cluster.get" | "registry.cluster.retirement.get" | "registry.server.retirement.get" | "node.list" | "node.get" | "backup.list" | "audit.search" | "plan.get" | "operation.get" | "operation.list" | "plan.list" | "drift.check" | "migration.plan" | "migration.rollback.plan" | "migration.bundle.ingest" | "migration.bundle.discard" | "migration.import.analyze" | "migration.baseline.plan" | "drift.accept.plan" | "operation.force_release.plan" | "migration.revisions.purge.plan" | "migration.resume.plan" | "migration.import.decide" | "ledger.reconcile.plan" | "connections.terminate.plan" | "node.plan" | "restore.plan" | "plan.withdraw" | "operation.cancel" | "operation.retry_verification" | "approval.approve" | "approval.reject" | "approval.approve_batch" | "breakglass.activate" | "plan.apply" | "target.register" | "target.suspend" | "target.resume" | "target.decommission" | "target.identity.stamp" | "ledger.initialize" | "credential.rotate" | "migration.apply" | "migration.verify" | "migration.rollback" | "migration.baseline" | "migration.import.replay" | "migration.resume" | "migration.give_up" | "migration.rebaseline" | "ledger.reconcile" | "drift.accept" | "operation.force_release" | "migration.revisions.purge" | "connections.cancel" | "connections.terminate" | "postgres.config.apply" | "postgres.reload" | "postgres.restart" | "postgres.tls.rotate" | "postgres.roles.apply" | "postgres.extensions.apply" | "postgres.hba.apply" | "packages.apply_update" | "backup.run" | "backup.verify" | "restore.execute" | "node.enroll" | "node.revoke" | "node.decommission" | "node.enroll.plan" | "node.revoke.plan" | "node.config.update.plan" | "node.agent.update.plan" | "node.decommission.plan" | "credential.rotate.plan" | "node.inspect" | "node.enrollment_token.list" | "node.enrollment_token.reveal" | "node.agent.update" | "node.config.update" | "access.role_binding.create" | "access.role_binding.delete" | "access.policy_settings.update" | "auth.login" | "auth.enrollment" | "me.get" | "auth.session.list" | "auth.factor.list" | "auth.logout" | "auth.reauth" | "auth.session.revoke" | "auth.passkey.add" | "auth.passkey.remove" | "auth.password.change" | "auth.totp.replace" | "auth.recovery_codes.regenerate" | "step_up.request" | "step_up.get" | "step_up.cancel" | "step_up.confirm" | "identity.list" | "identity.get" | "role.list" | "role.get" | "role_binding.list" | "access_review.list" | "policy_settings.get" | "approval.list" | "approval.impact" | "authorization_window.create" | "authorization_window.list" | "authorization_window.revoke" | "authorization_window.preview" | "access.identity.invite" | "access.invitation.reissue" | "access.identity.disable" | "access.identity.responsibilities.get" | "access.identity.enable" | "access.identity.erase" | "access.role_binding.create.plan" | "access.role_binding.delete.plan" | "access.policy_settings.update.plan" | "access.identity.enable.plan" | "access.identity.erase.plan" | "endpoint.list" | "database.list" | "credential.list" | "cluster.bootstrap_sql.get" | "registry.product.create.plan" | "registry.environment.create.plan" | "registry.environment.update.plan" | "registry.project.create.plan" | "registry.project.update.plan" | "registry.server.create.plan" | "registry.server.retire.plan" | "registry.cluster.retire.plan" | "registry.cluster.adopt_agent.plan" | "registry.cluster.register.plan" | "registry.cluster.confirm.plan" | "registry.endpoint.add.plan" | "registry.endpoint.retire.plan" | "registry.database.register.plan" | "target.register.plan" | "target.suspend.plan" | "target.resume.plan" | "target.decommission.plan" | "registry.product.create" | "registry.environment.create" | "registry.environment.update" | "registry.project.create" | "registry.project.update" | "registry.server.create" | "registry.server.retire" | "registry.cluster.retire" | "registry.cluster.adopt_agent" | "registry.cluster.register" | "registry.cluster.confirm" | "registry.endpoint.add" | "registry.endpoint.retire" | "registry.database.register" | "registry.database.retire.plan" | "registry.database.retire" | "registry.cluster.declare_tier.plan" | "registry.cluster.declare_memory_limit.plan" | "project.execution_roles.get" | "registry.execution_role_binding.set.plan" | "registry.execution_role_binding.set" | "registry.execution_role_exception.declare.plan" | "registry.execution_role_exception.declare" | "registry.execution_role_exception.revoke.plan" | "registry.execution_role_exception.revoke" | "registry.cluster.declare_memory_limit" | "registry.cluster.declare_tier" | "registry.credential.submit" | "oauth.metadata.get" | "oauth.authorize" | "oauth.token" | "oauth.revoke" | "oauth.register" | "oauth.device_authorization" | "oauth.consent.get" | "oauth.consent" | "oauth.grant.list_own" | "oauth.grant.revoke_own" | "oauth.client.list" | "oauth.client.get" | "oauth.client.register_cimd" | "oauth.client.refresh_metadata" | "oauth.client.approve" | "oauth.client.reject" | "oauth.client.disable" | "oauth.grant.list" | "oauth.grant.revoke" | "service_account.list" | "service_account.get" | "service_account.create" | "service_account.responsible.change" | "service_account.client.register" | "service_account.client.keys.replace" | "service_account.grant.create" | "api_key.list" | "api_key.create" | "api_key.revoke" | "target.health.history.get" | "node.job.list" | "node.certificate.list" | "audit.chain.get" | "fleet.get" | "finding.list" | "sql.classify" | "statement.raw.get" | "breakglass.list" | "breakglass.review" | "breakglass.revoke_own" | "breakglass.revoke" | "breakglass.read" | "me.breakglass.list" | "me.breakglass.availability" | "me.notifications.list" | "me.notifications.acknowledge" | "notify.channel.create.plan" | "notify.channel.change.plan" | "notify.channel.list" | "notify.channel.create" | "notify.channel.change" | "query.history.list" | "saved_query.list" | "saved_query.get" | "saved_query.create" | "saved_query.update" | "saved_query.delete" | "me.profile.update" | "me.avatar.set" | "me.avatar.delete" | "identity.avatar.get" | "audit.export" | "postgres.roles.verifier.plan" | "postgres.roles.verifier.set" | "backup.overview" | "backup.repository.list" | "backup.policy.get" | "backup.run.list" | "restore.list" | "restore.preview" | "restore.runbook.get" | "cluster.finding.list" | "finding.summary" | "backup.repository.adopt.plan" | "backup.repository.adopt" | "backup.repository.ownership.plan" | "backup.repository.ownership" | "backup.repository.retire.plan" | "backup.repository.retire" | "backup.repository.attest_offline_key.plan" | "backup.repository.attest_offline_key" | "backup.repository.record_check.plan" | "backup.repository.record_check" | "backup.policy.set.plan" | "backup.policy.set" | "backup.catalog.refresh" | "backup.run.plan" | "restore.drill.plan" | "restore.drill" | "restore.discard.plan" | "restore.discard" | "restore.drill.offline.record"
  readonly lastEventId?: string
  readonly migrations?: readonly MigrationProgress[]
  readonly nextAction?: OperationNextAction
  readonly observedAt?: string
  readonly planId: string | null
  readonly resolution?: Resolution
  readonly retryable?: boolean
  readonly state: OperationState
  readonly steps: ReadonlyArray<{
    readonly finishedAt: string | null
    readonly index: number
    readonly name: string
    readonly startedAt: string | null
    readonly state: "pending" | "running" | "succeeded" | "failed" | "skipped"
  }>
  readonly subject: SubjectRef
  readonly updatedAt: string
  readonly verificationOutcome: VerificationOutcome
  readonly verifications?: ReadonlyArray<{
    readonly engine: {
      readonly acceptedThrough?: {
        readonly last: string
        readonly migrations: number
      }
      readonly checks: number
      readonly excused?: number
      readonly failed: number
      readonly failures?: readonly VerificationFailure[]
      readonly failuresTotal?: number
      readonly firstFailure: ({
        readonly detail: string | null
        readonly name: string
      }) | null
      readonly status: "passed" | "failed" | "partial" | "error" | "skipped"
    }
    readonly fingerprint: string
    readonly finishedAt: string
    readonly migrationId: string
    readonly operationId: string
    readonly runtime: {
      readonly acceptedThrough?: {
        readonly last: string
        readonly migrations: number
      }
      readonly checks: number
      readonly excused?: number
      readonly failed: number
      readonly failures?: readonly VerificationFailure[]
      readonly failuresTotal?: number
      readonly firstFailure: ({
        readonly detail: string | null
        readonly name: string
      }) | null
      readonly status: "passed" | "failed" | "partial" | "error" | "skipped"
    }
    readonly startedAt: string
    readonly status: "passed" | "failed" | "partial" | "error"
    readonly structural: {
      readonly acceptedThrough?: {
        readonly last: string
        readonly migrations: number
      }
      readonly checks: number
      readonly excused?: number
      readonly failed: number
      readonly failures?: readonly VerificationFailure[]
      readonly failuresTotal?: number
      readonly firstFailure: ({
        readonly detail: string | null
        readonly name: string
      }) | null
      readonly status: "passed" | "failed" | "partial" | "error" | "skipped"
    }
    readonly verificationId: string
  }>
  readonly waitingFor: ({
    readonly operationId: string
  }) | null
}

export type OperationState = "awaiting_approval" | "queued" | "running" | "verifying" | "needs_reconciliation" | "needs_attention" | "succeeded" | "failed" | "verification_failed" | "canceled"

export type PgRole = {
  readonly bypassRls: boolean
  readonly connectionLimit: number
  readonly createDb: boolean
  readonly createRole: boolean
  readonly inherit: boolean
  readonly login: boolean
  readonly memberOf: ReadonlyArray<{
    readonly admin: boolean
    readonly role: string
  }>
  readonly name: string
  readonly predefined: boolean
  readonly replication: boolean
  readonly superuser: boolean
  readonly validUntil: string | null
}

export type PgRoleList = {
  readonly cap: number
  readonly observedAt: string
  readonly roles: readonly PgRole[]
  readonly source: string
  readonly targetId: string
  readonly truncated: boolean
}

export type PgSetting = {
  readonly bootValue: string | null
  readonly category: string
  readonly context: string
  readonly name: string
  readonly pendingRestart: boolean
  readonly resetValue: string | null
  readonly source: string
  readonly unit: string | null
  readonly value: string | null
  readonly withheld: boolean
}

export type PgSettingList = {
  readonly cap: number
  readonly observedAt: string
  readonly settings: readonly PgSetting[]
  readonly source: string
  readonly targetId: string
  readonly truncated: boolean
}

export type PlanBreakGlass = {
  readonly approvable: boolean
  readonly expiresAt: string
  readonly grantId: string
  readonly state: BreakGlassGrantState
}

export type PlanRead = {
  readonly actor: Actor
  readonly approval?: OperationApproval
  readonly approvals: {
    readonly given: number
    readonly required: number
  }
  readonly breakGlass?: PlanBreakGlass
  readonly change?: {
    readonly analysis: JsonValue
    readonly content: JsonValue
  }
  readonly class: "read" | "low" | "standard" | "high" | "critical"
  readonly clientId: string | null
  readonly confirmation?: ConfirmationRequirements
  readonly contentChecksum: string
  readonly createdAt: string
  readonly decision: "allow" | "require" | "deny"
  readonly expiresAt: string
  readonly id: string
  readonly kind: "installation.get" | "credential.current.get" | "migration.validate" | "installation.health.get" | "product.list" | "product.get" | "environment.list" | "project.list" | "project.get" | "target.list" | "target.get" | "target.health.get" | "target.finding.list" | "schema.overview.get" | "schema.object.get" | "schema.search" | "schema.fingerprint.get" | "schema.diff" | "query.run" | "query.explain" | "query.cancel" | "migration.lint" | "migration.status.get" | "migration.get" | "migration.stream.get" | "migration.bundle.get" | "migration.import.report.get" | "migration.import.scratch_check" | "session.list" | "lock.list" | "pg_setting.list" | "pg_role.list" | "database_access.get" | "query_stats.list" | "table_stats.list" | "advisor.run" | "server.list" | "server.get" | "cluster.list" | "cluster.get" | "registry.cluster.retirement.get" | "registry.server.retirement.get" | "node.list" | "node.get" | "backup.list" | "audit.search" | "plan.get" | "operation.get" | "operation.list" | "plan.list" | "drift.check" | "migration.plan" | "migration.rollback.plan" | "migration.bundle.ingest" | "migration.bundle.discard" | "migration.import.analyze" | "migration.baseline.plan" | "drift.accept.plan" | "operation.force_release.plan" | "migration.revisions.purge.plan" | "migration.resume.plan" | "migration.import.decide" | "ledger.reconcile.plan" | "connections.terminate.plan" | "node.plan" | "restore.plan" | "plan.withdraw" | "operation.cancel" | "operation.retry_verification" | "approval.approve" | "approval.reject" | "approval.approve_batch" | "breakglass.activate" | "plan.apply" | "target.register" | "target.suspend" | "target.resume" | "target.decommission" | "target.identity.stamp" | "ledger.initialize" | "credential.rotate" | "migration.apply" | "migration.verify" | "migration.rollback" | "migration.baseline" | "migration.import.replay" | "migration.resume" | "migration.give_up" | "migration.rebaseline" | "ledger.reconcile" | "drift.accept" | "operation.force_release" | "migration.revisions.purge" | "connections.cancel" | "connections.terminate" | "postgres.config.apply" | "postgres.reload" | "postgres.restart" | "postgres.tls.rotate" | "postgres.roles.apply" | "postgres.extensions.apply" | "postgres.hba.apply" | "packages.apply_update" | "backup.run" | "backup.verify" | "restore.execute" | "node.enroll" | "node.revoke" | "node.decommission" | "node.enroll.plan" | "node.revoke.plan" | "node.config.update.plan" | "node.agent.update.plan" | "node.decommission.plan" | "credential.rotate.plan" | "node.inspect" | "node.enrollment_token.list" | "node.enrollment_token.reveal" | "node.agent.update" | "node.config.update" | "access.role_binding.create" | "access.role_binding.delete" | "access.policy_settings.update" | "auth.login" | "auth.enrollment" | "me.get" | "auth.session.list" | "auth.factor.list" | "auth.logout" | "auth.reauth" | "auth.session.revoke" | "auth.passkey.add" | "auth.passkey.remove" | "auth.password.change" | "auth.totp.replace" | "auth.recovery_codes.regenerate" | "step_up.request" | "step_up.get" | "step_up.cancel" | "step_up.confirm" | "identity.list" | "identity.get" | "role.list" | "role.get" | "role_binding.list" | "access_review.list" | "policy_settings.get" | "approval.list" | "approval.impact" | "authorization_window.create" | "authorization_window.list" | "authorization_window.revoke" | "authorization_window.preview" | "access.identity.invite" | "access.invitation.reissue" | "access.identity.disable" | "access.identity.responsibilities.get" | "access.identity.enable" | "access.identity.erase" | "access.role_binding.create.plan" | "access.role_binding.delete.plan" | "access.policy_settings.update.plan" | "access.identity.enable.plan" | "access.identity.erase.plan" | "endpoint.list" | "database.list" | "credential.list" | "cluster.bootstrap_sql.get" | "registry.product.create.plan" | "registry.environment.create.plan" | "registry.environment.update.plan" | "registry.project.create.plan" | "registry.project.update.plan" | "registry.server.create.plan" | "registry.server.retire.plan" | "registry.cluster.retire.plan" | "registry.cluster.adopt_agent.plan" | "registry.cluster.register.plan" | "registry.cluster.confirm.plan" | "registry.endpoint.add.plan" | "registry.endpoint.retire.plan" | "registry.database.register.plan" | "target.register.plan" | "target.suspend.plan" | "target.resume.plan" | "target.decommission.plan" | "registry.product.create" | "registry.environment.create" | "registry.environment.update" | "registry.project.create" | "registry.project.update" | "registry.server.create" | "registry.server.retire" | "registry.cluster.retire" | "registry.cluster.adopt_agent" | "registry.cluster.register" | "registry.cluster.confirm" | "registry.endpoint.add" | "registry.endpoint.retire" | "registry.database.register" | "registry.database.retire.plan" | "registry.database.retire" | "registry.cluster.declare_tier.plan" | "registry.cluster.declare_memory_limit.plan" | "project.execution_roles.get" | "registry.execution_role_binding.set.plan" | "registry.execution_role_binding.set" | "registry.execution_role_exception.declare.plan" | "registry.execution_role_exception.declare" | "registry.execution_role_exception.revoke.plan" | "registry.execution_role_exception.revoke" | "registry.cluster.declare_memory_limit" | "registry.cluster.declare_tier" | "registry.credential.submit" | "oauth.metadata.get" | "oauth.authorize" | "oauth.token" | "oauth.revoke" | "oauth.register" | "oauth.device_authorization" | "oauth.consent.get" | "oauth.consent" | "oauth.grant.list_own" | "oauth.grant.revoke_own" | "oauth.client.list" | "oauth.client.get" | "oauth.client.register_cimd" | "oauth.client.refresh_metadata" | "oauth.client.approve" | "oauth.client.reject" | "oauth.client.disable" | "oauth.grant.list" | "oauth.grant.revoke" | "service_account.list" | "service_account.get" | "service_account.create" | "service_account.responsible.change" | "service_account.client.register" | "service_account.client.keys.replace" | "service_account.grant.create" | "api_key.list" | "api_key.create" | "api_key.revoke" | "target.health.history.get" | "node.job.list" | "node.certificate.list" | "audit.chain.get" | "fleet.get" | "finding.list" | "sql.classify" | "statement.raw.get" | "breakglass.list" | "breakglass.review" | "breakglass.revoke_own" | "breakglass.revoke" | "breakglass.read" | "me.breakglass.list" | "me.breakglass.availability" | "me.notifications.list" | "me.notifications.acknowledge" | "notify.channel.create.plan" | "notify.channel.change.plan" | "notify.channel.list" | "notify.channel.create" | "notify.channel.change" | "query.history.list" | "saved_query.list" | "saved_query.get" | "saved_query.create" | "saved_query.update" | "saved_query.delete" | "me.profile.update" | "me.avatar.set" | "me.avatar.delete" | "identity.avatar.get" | "audit.export" | "postgres.roles.verifier.plan" | "postgres.roles.verifier.set" | "backup.overview" | "backup.repository.list" | "backup.policy.get" | "backup.run.list" | "restore.list" | "restore.preview" | "restore.runbook.get" | "cluster.finding.list" | "finding.summary" | "backup.repository.adopt.plan" | "backup.repository.adopt" | "backup.repository.ownership.plan" | "backup.repository.ownership" | "backup.repository.retire.plan" | "backup.repository.retire" | "backup.repository.attest_offline_key.plan" | "backup.repository.attest_offline_key" | "backup.repository.record_check.plan" | "backup.repository.record_check" | "backup.policy.set.plan" | "backup.policy.set" | "backup.catalog.refresh" | "backup.run.plan" | "restore.drill.plan" | "restore.drill" | "restore.discard.plan" | "restore.discard" | "restore.drill.offline.record"
  readonly kindVersion: number
  readonly operationId?: string | null
  readonly overriddenRules: readonly string[]
  readonly planHash: string
  readonly policyRules?: readonly PolicyRuleResult[]
  readonly requirements: readonly PolicyRequirement[]
  readonly state: PlanState
  readonly subject: SubjectRef
}

export type PlanSetImpact = {
  readonly actors: ReadonlyArray<{
    readonly actor: Actor
    readonly clientId: string | null
    readonly count: number
  }>
  readonly alike: {
    readonly ok: boolean
    readonly reasons: ReadonlyArray<"critical_plan" | "kind_families_differ" | "classes_differ" | "tiers_differ" | "not_awaiting_approval" | "too_many" | "policy_change">
  }
  readonly classes: {
    readonly [key: string]: number
  }
  readonly clusters: readonly string[]
  readonly count: number
  readonly destructive: {
    readonly no: number
    readonly unknown: number
    readonly yes: number
  }
  readonly digest: string
  readonly evidence: {
    readonly [key: string]: number
  }
  readonly items: readonly PlanSetItem[]
  readonly kinds: ReadonlyArray<{
    readonly count: number
    readonly kind: "installation.get" | "credential.current.get" | "migration.validate" | "installation.health.get" | "product.list" | "product.get" | "environment.list" | "project.list" | "project.get" | "target.list" | "target.get" | "target.health.get" | "target.finding.list" | "schema.overview.get" | "schema.object.get" | "schema.search" | "schema.fingerprint.get" | "schema.diff" | "query.run" | "query.explain" | "query.cancel" | "migration.lint" | "migration.status.get" | "migration.get" | "migration.stream.get" | "migration.bundle.get" | "migration.import.report.get" | "migration.import.scratch_check" | "session.list" | "lock.list" | "pg_setting.list" | "pg_role.list" | "database_access.get" | "query_stats.list" | "table_stats.list" | "advisor.run" | "server.list" | "server.get" | "cluster.list" | "cluster.get" | "registry.cluster.retirement.get" | "registry.server.retirement.get" | "node.list" | "node.get" | "backup.list" | "audit.search" | "plan.get" | "operation.get" | "operation.list" | "plan.list" | "drift.check" | "migration.plan" | "migration.rollback.plan" | "migration.bundle.ingest" | "migration.bundle.discard" | "migration.import.analyze" | "migration.baseline.plan" | "drift.accept.plan" | "operation.force_release.plan" | "migration.revisions.purge.plan" | "migration.resume.plan" | "migration.import.decide" | "ledger.reconcile.plan" | "connections.terminate.plan" | "node.plan" | "restore.plan" | "plan.withdraw" | "operation.cancel" | "operation.retry_verification" | "approval.approve" | "approval.reject" | "approval.approve_batch" | "breakglass.activate" | "plan.apply" | "target.register" | "target.suspend" | "target.resume" | "target.decommission" | "target.identity.stamp" | "ledger.initialize" | "credential.rotate" | "migration.apply" | "migration.verify" | "migration.rollback" | "migration.baseline" | "migration.import.replay" | "migration.resume" | "migration.give_up" | "migration.rebaseline" | "ledger.reconcile" | "drift.accept" | "operation.force_release" | "migration.revisions.purge" | "connections.cancel" | "connections.terminate" | "postgres.config.apply" | "postgres.reload" | "postgres.restart" | "postgres.tls.rotate" | "postgres.roles.apply" | "postgres.extensions.apply" | "postgres.hba.apply" | "packages.apply_update" | "backup.run" | "backup.verify" | "restore.execute" | "node.enroll" | "node.revoke" | "node.decommission" | "node.enroll.plan" | "node.revoke.plan" | "node.config.update.plan" | "node.agent.update.plan" | "node.decommission.plan" | "credential.rotate.plan" | "node.inspect" | "node.enrollment_token.list" | "node.enrollment_token.reveal" | "node.agent.update" | "node.config.update" | "access.role_binding.create" | "access.role_binding.delete" | "access.policy_settings.update" | "auth.login" | "auth.enrollment" | "me.get" | "auth.session.list" | "auth.factor.list" | "auth.logout" | "auth.reauth" | "auth.session.revoke" | "auth.passkey.add" | "auth.passkey.remove" | "auth.password.change" | "auth.totp.replace" | "auth.recovery_codes.regenerate" | "step_up.request" | "step_up.get" | "step_up.cancel" | "step_up.confirm" | "identity.list" | "identity.get" | "role.list" | "role.get" | "role_binding.list" | "access_review.list" | "policy_settings.get" | "approval.list" | "approval.impact" | "authorization_window.create" | "authorization_window.list" | "authorization_window.revoke" | "authorization_window.preview" | "access.identity.invite" | "access.invitation.reissue" | "access.identity.disable" | "access.identity.responsibilities.get" | "access.identity.enable" | "access.identity.erase" | "access.role_binding.create.plan" | "access.role_binding.delete.plan" | "access.policy_settings.update.plan" | "access.identity.enable.plan" | "access.identity.erase.plan" | "endpoint.list" | "database.list" | "credential.list" | "cluster.bootstrap_sql.get" | "registry.product.create.plan" | "registry.environment.create.plan" | "registry.environment.update.plan" | "registry.project.create.plan" | "registry.project.update.plan" | "registry.server.create.plan" | "registry.server.retire.plan" | "registry.cluster.retire.plan" | "registry.cluster.adopt_agent.plan" | "registry.cluster.register.plan" | "registry.cluster.confirm.plan" | "registry.endpoint.add.plan" | "registry.endpoint.retire.plan" | "registry.database.register.plan" | "target.register.plan" | "target.suspend.plan" | "target.resume.plan" | "target.decommission.plan" | "registry.product.create" | "registry.environment.create" | "registry.environment.update" | "registry.project.create" | "registry.project.update" | "registry.server.create" | "registry.server.retire" | "registry.cluster.retire" | "registry.cluster.adopt_agent" | "registry.cluster.register" | "registry.cluster.confirm" | "registry.endpoint.add" | "registry.endpoint.retire" | "registry.database.register" | "registry.database.retire.plan" | "registry.database.retire" | "registry.cluster.declare_tier.plan" | "registry.cluster.declare_memory_limit.plan" | "project.execution_roles.get" | "registry.execution_role_binding.set.plan" | "registry.execution_role_binding.set" | "registry.execution_role_exception.declare.plan" | "registry.execution_role_exception.declare" | "registry.execution_role_exception.revoke.plan" | "registry.execution_role_exception.revoke" | "registry.cluster.declare_memory_limit" | "registry.cluster.declare_tier" | "registry.credential.submit" | "oauth.metadata.get" | "oauth.authorize" | "oauth.token" | "oauth.revoke" | "oauth.register" | "oauth.device_authorization" | "oauth.consent.get" | "oauth.consent" | "oauth.grant.list_own" | "oauth.grant.revoke_own" | "oauth.client.list" | "oauth.client.get" | "oauth.client.register_cimd" | "oauth.client.refresh_metadata" | "oauth.client.approve" | "oauth.client.reject" | "oauth.client.disable" | "oauth.grant.list" | "oauth.grant.revoke" | "service_account.list" | "service_account.get" | "service_account.create" | "service_account.responsible.change" | "service_account.client.register" | "service_account.client.keys.replace" | "service_account.grant.create" | "api_key.list" | "api_key.create" | "api_key.revoke" | "target.health.history.get" | "node.job.list" | "node.certificate.list" | "audit.chain.get" | "fleet.get" | "finding.list" | "sql.classify" | "statement.raw.get" | "breakglass.list" | "breakglass.review" | "breakglass.revoke_own" | "breakglass.revoke" | "breakglass.read" | "me.breakglass.list" | "me.breakglass.availability" | "me.notifications.list" | "me.notifications.acknowledge" | "notify.channel.create.plan" | "notify.channel.change.plan" | "notify.channel.list" | "notify.channel.create" | "notify.channel.change" | "query.history.list" | "saved_query.list" | "saved_query.get" | "saved_query.create" | "saved_query.update" | "saved_query.delete" | "me.profile.update" | "me.avatar.set" | "me.avatar.delete" | "identity.avatar.get" | "audit.export" | "postgres.roles.verifier.plan" | "postgres.roles.verifier.set" | "backup.overview" | "backup.repository.list" | "backup.policy.get" | "backup.run.list" | "restore.list" | "restore.preview" | "restore.runbook.get" | "cluster.finding.list" | "finding.summary" | "backup.repository.adopt.plan" | "backup.repository.adopt" | "backup.repository.ownership.plan" | "backup.repository.ownership" | "backup.repository.retire.plan" | "backup.repository.retire" | "backup.repository.attest_offline_key.plan" | "backup.repository.attest_offline_key" | "backup.repository.record_check.plan" | "backup.repository.record_check" | "backup.policy.set.plan" | "backup.policy.set" | "backup.catalog.refresh" | "backup.run.plan" | "restore.drill.plan" | "restore.drill" | "restore.discard.plan" | "restore.discard" | "restore.drill.offline.record"
  }>
  readonly lockSeverities: {
    readonly [key: string]: number
  }
  readonly nodes: readonly string[]
  readonly targets: ReadonlyArray<{
    readonly id: string
    readonly path: string | null
  }>
  readonly tiers: {
    readonly nonprod: number
    readonly prod: number
    readonly unknown: number
  }
}

export type PlanSetItem = {
  readonly actor: Actor
  readonly class: "read" | "low" | "standard" | "high" | "critical"
  readonly clientId: string | null
  readonly clusterId: string | null
  readonly destructive: unknown
  readonly evidence: string | null
  readonly kind: "installation.get" | "credential.current.get" | "migration.validate" | "installation.health.get" | "product.list" | "product.get" | "environment.list" | "project.list" | "project.get" | "target.list" | "target.get" | "target.health.get" | "target.finding.list" | "schema.overview.get" | "schema.object.get" | "schema.search" | "schema.fingerprint.get" | "schema.diff" | "query.run" | "query.explain" | "query.cancel" | "migration.lint" | "migration.status.get" | "migration.get" | "migration.stream.get" | "migration.bundle.get" | "migration.import.report.get" | "migration.import.scratch_check" | "session.list" | "lock.list" | "pg_setting.list" | "pg_role.list" | "database_access.get" | "query_stats.list" | "table_stats.list" | "advisor.run" | "server.list" | "server.get" | "cluster.list" | "cluster.get" | "registry.cluster.retirement.get" | "registry.server.retirement.get" | "node.list" | "node.get" | "backup.list" | "audit.search" | "plan.get" | "operation.get" | "operation.list" | "plan.list" | "drift.check" | "migration.plan" | "migration.rollback.plan" | "migration.bundle.ingest" | "migration.bundle.discard" | "migration.import.analyze" | "migration.baseline.plan" | "drift.accept.plan" | "operation.force_release.plan" | "migration.revisions.purge.plan" | "migration.resume.plan" | "migration.import.decide" | "ledger.reconcile.plan" | "connections.terminate.plan" | "node.plan" | "restore.plan" | "plan.withdraw" | "operation.cancel" | "operation.retry_verification" | "approval.approve" | "approval.reject" | "approval.approve_batch" | "breakglass.activate" | "plan.apply" | "target.register" | "target.suspend" | "target.resume" | "target.decommission" | "target.identity.stamp" | "ledger.initialize" | "credential.rotate" | "migration.apply" | "migration.verify" | "migration.rollback" | "migration.baseline" | "migration.import.replay" | "migration.resume" | "migration.give_up" | "migration.rebaseline" | "ledger.reconcile" | "drift.accept" | "operation.force_release" | "migration.revisions.purge" | "connections.cancel" | "connections.terminate" | "postgres.config.apply" | "postgres.reload" | "postgres.restart" | "postgres.tls.rotate" | "postgres.roles.apply" | "postgres.extensions.apply" | "postgres.hba.apply" | "packages.apply_update" | "backup.run" | "backup.verify" | "restore.execute" | "node.enroll" | "node.revoke" | "node.decommission" | "node.enroll.plan" | "node.revoke.plan" | "node.config.update.plan" | "node.agent.update.plan" | "node.decommission.plan" | "credential.rotate.plan" | "node.inspect" | "node.enrollment_token.list" | "node.enrollment_token.reveal" | "node.agent.update" | "node.config.update" | "access.role_binding.create" | "access.role_binding.delete" | "access.policy_settings.update" | "auth.login" | "auth.enrollment" | "me.get" | "auth.session.list" | "auth.factor.list" | "auth.logout" | "auth.reauth" | "auth.session.revoke" | "auth.passkey.add" | "auth.passkey.remove" | "auth.password.change" | "auth.totp.replace" | "auth.recovery_codes.regenerate" | "step_up.request" | "step_up.get" | "step_up.cancel" | "step_up.confirm" | "identity.list" | "identity.get" | "role.list" | "role.get" | "role_binding.list" | "access_review.list" | "policy_settings.get" | "approval.list" | "approval.impact" | "authorization_window.create" | "authorization_window.list" | "authorization_window.revoke" | "authorization_window.preview" | "access.identity.invite" | "access.invitation.reissue" | "access.identity.disable" | "access.identity.responsibilities.get" | "access.identity.enable" | "access.identity.erase" | "access.role_binding.create.plan" | "access.role_binding.delete.plan" | "access.policy_settings.update.plan" | "access.identity.enable.plan" | "access.identity.erase.plan" | "endpoint.list" | "database.list" | "credential.list" | "cluster.bootstrap_sql.get" | "registry.product.create.plan" | "registry.environment.create.plan" | "registry.environment.update.plan" | "registry.project.create.plan" | "registry.project.update.plan" | "registry.server.create.plan" | "registry.server.retire.plan" | "registry.cluster.retire.plan" | "registry.cluster.adopt_agent.plan" | "registry.cluster.register.plan" | "registry.cluster.confirm.plan" | "registry.endpoint.add.plan" | "registry.endpoint.retire.plan" | "registry.database.register.plan" | "target.register.plan" | "target.suspend.plan" | "target.resume.plan" | "target.decommission.plan" | "registry.product.create" | "registry.environment.create" | "registry.environment.update" | "registry.project.create" | "registry.project.update" | "registry.server.create" | "registry.server.retire" | "registry.cluster.retire" | "registry.cluster.adopt_agent" | "registry.cluster.register" | "registry.cluster.confirm" | "registry.endpoint.add" | "registry.endpoint.retire" | "registry.database.register" | "registry.database.retire.plan" | "registry.database.retire" | "registry.cluster.declare_tier.plan" | "registry.cluster.declare_memory_limit.plan" | "project.execution_roles.get" | "registry.execution_role_binding.set.plan" | "registry.execution_role_binding.set" | "registry.execution_role_exception.declare.plan" | "registry.execution_role_exception.declare" | "registry.execution_role_exception.revoke.plan" | "registry.execution_role_exception.revoke" | "registry.cluster.declare_memory_limit" | "registry.cluster.declare_tier" | "registry.credential.submit" | "oauth.metadata.get" | "oauth.authorize" | "oauth.token" | "oauth.revoke" | "oauth.register" | "oauth.device_authorization" | "oauth.consent.get" | "oauth.consent" | "oauth.grant.list_own" | "oauth.grant.revoke_own" | "oauth.client.list" | "oauth.client.get" | "oauth.client.register_cimd" | "oauth.client.refresh_metadata" | "oauth.client.approve" | "oauth.client.reject" | "oauth.client.disable" | "oauth.grant.list" | "oauth.grant.revoke" | "service_account.list" | "service_account.get" | "service_account.create" | "service_account.responsible.change" | "service_account.client.register" | "service_account.client.keys.replace" | "service_account.grant.create" | "api_key.list" | "api_key.create" | "api_key.revoke" | "target.health.history.get" | "node.job.list" | "node.certificate.list" | "audit.chain.get" | "fleet.get" | "finding.list" | "sql.classify" | "statement.raw.get" | "breakglass.list" | "breakglass.review" | "breakglass.revoke_own" | "breakglass.revoke" | "breakglass.read" | "me.breakglass.list" | "me.breakglass.availability" | "me.notifications.list" | "me.notifications.acknowledge" | "notify.channel.create.plan" | "notify.channel.change.plan" | "notify.channel.list" | "notify.channel.create" | "notify.channel.change" | "query.history.list" | "saved_query.list" | "saved_query.get" | "saved_query.create" | "saved_query.update" | "saved_query.delete" | "me.profile.update" | "me.avatar.set" | "me.avatar.delete" | "identity.avatar.get" | "audit.export" | "postgres.roles.verifier.plan" | "postgres.roles.verifier.set" | "backup.overview" | "backup.repository.list" | "backup.policy.get" | "backup.run.list" | "restore.list" | "restore.preview" | "restore.runbook.get" | "cluster.finding.list" | "finding.summary" | "backup.repository.adopt.plan" | "backup.repository.adopt" | "backup.repository.ownership.plan" | "backup.repository.ownership" | "backup.repository.retire.plan" | "backup.repository.retire" | "backup.repository.attest_offline_key.plan" | "backup.repository.attest_offline_key" | "backup.repository.record_check.plan" | "backup.repository.record_check" | "backup.policy.set.plan" | "backup.policy.set" | "backup.catalog.refresh" | "backup.run.plan" | "restore.drill.plan" | "restore.drill" | "restore.discard.plan" | "restore.discard" | "restore.drill.offline.record"
  readonly lockSeverity: "none" | "low" | "medium" | "high" | "critical" | "unknown" | null
  readonly nodeId: string | null
  readonly operationId: string | null
  readonly planHash: string
  readonly planId: string
  readonly requiredApprovals: number
  readonly state?: PlanState
  readonly summary?: PlanSummary
  readonly targetId: string | null
  readonly targetPath: string | null
  readonly tier: "prod" | "nonprod" | null
}

export type PlanState = "active" | "consumed" | "expired" | "invalidated" | "denied" | "withdrawn"

export type PlanSummary = {
  readonly facts: ReadonlyArray<{
    readonly data: boolean
    readonly label: string
    readonly name: string
    readonly value: string
  }>
  readonly sentence: string
}

export type PlanView = {
  readonly actor: Actor
  readonly approvals: {
    readonly given: number
    readonly required: number
  }
  readonly breakGlass?: PlanBreakGlass
  readonly change?: {
    readonly analysis: JsonValue
    readonly content: JsonValue
  }
  readonly class: "read" | "low" | "standard" | "high" | "critical"
  readonly clientId: string | null
  readonly contentChecksum: string
  readonly createdAt: string
  readonly decision: "allow" | "require" | "deny"
  readonly expiresAt: string
  readonly id: string
  readonly kind: "installation.get" | "credential.current.get" | "migration.validate" | "installation.health.get" | "product.list" | "product.get" | "environment.list" | "project.list" | "project.get" | "target.list" | "target.get" | "target.health.get" | "target.finding.list" | "schema.overview.get" | "schema.object.get" | "schema.search" | "schema.fingerprint.get" | "schema.diff" | "query.run" | "query.explain" | "query.cancel" | "migration.lint" | "migration.status.get" | "migration.get" | "migration.stream.get" | "migration.bundle.get" | "migration.import.report.get" | "migration.import.scratch_check" | "session.list" | "lock.list" | "pg_setting.list" | "pg_role.list" | "database_access.get" | "query_stats.list" | "table_stats.list" | "advisor.run" | "server.list" | "server.get" | "cluster.list" | "cluster.get" | "registry.cluster.retirement.get" | "registry.server.retirement.get" | "node.list" | "node.get" | "backup.list" | "audit.search" | "plan.get" | "operation.get" | "operation.list" | "plan.list" | "drift.check" | "migration.plan" | "migration.rollback.plan" | "migration.bundle.ingest" | "migration.bundle.discard" | "migration.import.analyze" | "migration.baseline.plan" | "drift.accept.plan" | "operation.force_release.plan" | "migration.revisions.purge.plan" | "migration.resume.plan" | "migration.import.decide" | "ledger.reconcile.plan" | "connections.terminate.plan" | "node.plan" | "restore.plan" | "plan.withdraw" | "operation.cancel" | "operation.retry_verification" | "approval.approve" | "approval.reject" | "approval.approve_batch" | "breakglass.activate" | "plan.apply" | "target.register" | "target.suspend" | "target.resume" | "target.decommission" | "target.identity.stamp" | "ledger.initialize" | "credential.rotate" | "migration.apply" | "migration.verify" | "migration.rollback" | "migration.baseline" | "migration.import.replay" | "migration.resume" | "migration.give_up" | "migration.rebaseline" | "ledger.reconcile" | "drift.accept" | "operation.force_release" | "migration.revisions.purge" | "connections.cancel" | "connections.terminate" | "postgres.config.apply" | "postgres.reload" | "postgres.restart" | "postgres.tls.rotate" | "postgres.roles.apply" | "postgres.extensions.apply" | "postgres.hba.apply" | "packages.apply_update" | "backup.run" | "backup.verify" | "restore.execute" | "node.enroll" | "node.revoke" | "node.decommission" | "node.enroll.plan" | "node.revoke.plan" | "node.config.update.plan" | "node.agent.update.plan" | "node.decommission.plan" | "credential.rotate.plan" | "node.inspect" | "node.enrollment_token.list" | "node.enrollment_token.reveal" | "node.agent.update" | "node.config.update" | "access.role_binding.create" | "access.role_binding.delete" | "access.policy_settings.update" | "auth.login" | "auth.enrollment" | "me.get" | "auth.session.list" | "auth.factor.list" | "auth.logout" | "auth.reauth" | "auth.session.revoke" | "auth.passkey.add" | "auth.passkey.remove" | "auth.password.change" | "auth.totp.replace" | "auth.recovery_codes.regenerate" | "step_up.request" | "step_up.get" | "step_up.cancel" | "step_up.confirm" | "identity.list" | "identity.get" | "role.list" | "role.get" | "role_binding.list" | "access_review.list" | "policy_settings.get" | "approval.list" | "approval.impact" | "authorization_window.create" | "authorization_window.list" | "authorization_window.revoke" | "authorization_window.preview" | "access.identity.invite" | "access.invitation.reissue" | "access.identity.disable" | "access.identity.responsibilities.get" | "access.identity.enable" | "access.identity.erase" | "access.role_binding.create.plan" | "access.role_binding.delete.plan" | "access.policy_settings.update.plan" | "access.identity.enable.plan" | "access.identity.erase.plan" | "endpoint.list" | "database.list" | "credential.list" | "cluster.bootstrap_sql.get" | "registry.product.create.plan" | "registry.environment.create.plan" | "registry.environment.update.plan" | "registry.project.create.plan" | "registry.project.update.plan" | "registry.server.create.plan" | "registry.server.retire.plan" | "registry.cluster.retire.plan" | "registry.cluster.adopt_agent.plan" | "registry.cluster.register.plan" | "registry.cluster.confirm.plan" | "registry.endpoint.add.plan" | "registry.endpoint.retire.plan" | "registry.database.register.plan" | "target.register.plan" | "target.suspend.plan" | "target.resume.plan" | "target.decommission.plan" | "registry.product.create" | "registry.environment.create" | "registry.environment.update" | "registry.project.create" | "registry.project.update" | "registry.server.create" | "registry.server.retire" | "registry.cluster.retire" | "registry.cluster.adopt_agent" | "registry.cluster.register" | "registry.cluster.confirm" | "registry.endpoint.add" | "registry.endpoint.retire" | "registry.database.register" | "registry.database.retire.plan" | "registry.database.retire" | "registry.cluster.declare_tier.plan" | "registry.cluster.declare_memory_limit.plan" | "project.execution_roles.get" | "registry.execution_role_binding.set.plan" | "registry.execution_role_binding.set" | "registry.execution_role_exception.declare.plan" | "registry.execution_role_exception.declare" | "registry.execution_role_exception.revoke.plan" | "registry.execution_role_exception.revoke" | "registry.cluster.declare_memory_limit" | "registry.cluster.declare_tier" | "registry.credential.submit" | "oauth.metadata.get" | "oauth.authorize" | "oauth.token" | "oauth.revoke" | "oauth.register" | "oauth.device_authorization" | "oauth.consent.get" | "oauth.consent" | "oauth.grant.list_own" | "oauth.grant.revoke_own" | "oauth.client.list" | "oauth.client.get" | "oauth.client.register_cimd" | "oauth.client.refresh_metadata" | "oauth.client.approve" | "oauth.client.reject" | "oauth.client.disable" | "oauth.grant.list" | "oauth.grant.revoke" | "service_account.list" | "service_account.get" | "service_account.create" | "service_account.responsible.change" | "service_account.client.register" | "service_account.client.keys.replace" | "service_account.grant.create" | "api_key.list" | "api_key.create" | "api_key.revoke" | "target.health.history.get" | "node.job.list" | "node.certificate.list" | "audit.chain.get" | "fleet.get" | "finding.list" | "sql.classify" | "statement.raw.get" | "breakglass.list" | "breakglass.review" | "breakglass.revoke_own" | "breakglass.revoke" | "breakglass.read" | "me.breakglass.list" | "me.breakglass.availability" | "me.notifications.list" | "me.notifications.acknowledge" | "notify.channel.create.plan" | "notify.channel.change.plan" | "notify.channel.list" | "notify.channel.create" | "notify.channel.change" | "query.history.list" | "saved_query.list" | "saved_query.get" | "saved_query.create" | "saved_query.update" | "saved_query.delete" | "me.profile.update" | "me.avatar.set" | "me.avatar.delete" | "identity.avatar.get" | "audit.export" | "postgres.roles.verifier.plan" | "postgres.roles.verifier.set" | "backup.overview" | "backup.repository.list" | "backup.policy.get" | "backup.run.list" | "restore.list" | "restore.preview" | "restore.runbook.get" | "cluster.finding.list" | "finding.summary" | "backup.repository.adopt.plan" | "backup.repository.adopt" | "backup.repository.ownership.plan" | "backup.repository.ownership" | "backup.repository.retire.plan" | "backup.repository.retire" | "backup.repository.attest_offline_key.plan" | "backup.repository.attest_offline_key" | "backup.repository.record_check.plan" | "backup.repository.record_check" | "backup.policy.set.plan" | "backup.policy.set" | "backup.catalog.refresh" | "backup.run.plan" | "restore.drill.plan" | "restore.drill" | "restore.discard.plan" | "restore.discard" | "restore.drill.offline.record"
  readonly kindVersion: number
  readonly overriddenRules: readonly string[]
  readonly planHash: string
  readonly policyRules?: readonly PolicyRuleResult[]
  readonly requirements: readonly PolicyRequirement[]
  readonly state: PlanState
  readonly subject: SubjectRef
}

export type PolicyRequirement = ({
  readonly count: number
  readonly kind: "approval"
  readonly permission: "plans.approve"
}) | ({
  readonly kind: "reauth"
  readonly withinSeconds: number
}) | ({
  readonly kind: "backup"
  readonly newerThan: string
  readonly verified: true
}) | ({
  readonly kind: "maintenance_window"
  readonly windowId: string
}) | ({
  readonly kind: "break_glass"
  readonly rules: readonly string[]
})

export type PolicyRule = {
  readonly appliesTo: readonly string[]
  readonly defaults: {
    readonly [key: string]: JsonValue
  }
  readonly description: string
  readonly id: string
  readonly settings: ReadonlyArray<{
    readonly createdAt: string
    readonly operationId: string | null
    readonly params: {
      readonly [key: string]: JsonValue
    }
    readonly revision: number
    readonly scopeId: string
    readonly scopeKind: "installation" | "product" | "project" | "environment" | "target"
  }>
  readonly severity: "deny" | "require" | "warn"
  readonly takesTargetSettings?: boolean
  readonly version: number
}

export type PolicyRuleResult = {
  readonly id: string
  readonly message: string
  readonly overridableByBreakGlass: boolean
  readonly remediation?: string
  readonly result: "pass" | "fail" | "not_applicable" | "unknown"
  readonly severity: "deny" | "require" | "warn"
}

export type PolicySettings = {
  readonly approvals?: ApprovalRules
  readonly rules: readonly PolicyRule[]
}

export type ProbeResult = {
  readonly durationMs: number | null
  readonly endpoint: {
    readonly id: string | null
    readonly kind: "private" | "public" | "local_socket" | "pooler"
    readonly label: string
    readonly verified: boolean
  }
  readonly errorClass: string | null
  readonly observedAt: string
  readonly outcome: "ok" | "failed" | "timeout"
  readonly probe: "simple" | "extended" | "identity" | "activity" | "settings"
  readonly tls: "verified" | "failed" | "not_reached"
}

export type Problem = {
  readonly code: string
  readonly details?: {
    readonly [key: string]: unknown
  }
  readonly message: string
  readonly operationId?: string
  readonly planId?: string
  readonly remediation?: string
  readonly requestId: string
  readonly resolution?: Resolution
  readonly retryable: boolean
  readonly status: number
  readonly title: string
  readonly type: string
}

export type Product = {
  readonly displayName: string
  readonly id: string
  readonly slug: string
}

export type ProductCreateRequest = {
  readonly displayName: string
  readonly slug: string
}

export type Profile = {
  readonly avatar: AvatarRef | null
  readonly displayName: unknown & unknown | null
  readonly identityId: string
  readonly revision: number
  readonly updatedAt: string | null
}

export type ProfileUpdateRequest = {
  readonly displayName: unknown & unknown | null
  readonly revision: number
}

export type Project = {
  readonly displayName: string
  readonly evidenceOverride: {
    readonly [key: string]: "none"
  }
  readonly id: string
  readonly managedScope: ManagedScope
  readonly path: string
  readonly productId: string
  readonly revision: number
  readonly slug: string
}

export type ProjectChangeRequest = {
  readonly displayName?: string
  readonly evidenceOverride?: {
    readonly [key: string]: "none"
  }
  readonly executionRoles?: {
    readonly [key: string]: string
  }
  readonly managedScope?: ManagedScopeRequest
  readonly trustedExtensions?: readonly string[]
}

export type ProjectCreateRequest = {
  readonly displayName: string
  readonly evidenceOverride?: {
    readonly [key: string]: "none"
  }
  readonly managedScope?: ManagedScopeRequest
  readonly product: string
  readonly slug: string
}

export type ProjectExecutionRoles = {
  readonly defaults: {
    readonly [key: string]: string
  }
  readonly environments: ReadonlyArray<{
    readonly bindings: {
      readonly [key: string]: string
    }
    readonly effective: {
      readonly [key: string]: string
    }
    readonly environmentId: string
    readonly slug: string
    readonly tier: "prod" | "nonprod"
  }>
  readonly exceptions: readonly ExecutionRoleException[]
  readonly projectId: string
}

export type ProjectInvariants = {
  readonly grantRequired?: readonly string[]
  readonly rowSecurityRequired?: readonly string[]
}

export type ProjectLint = {
  readonly forbiddenFunctions?: readonly string[]
  readonly forbiddenSchemas?: readonly string[]
  readonly rules?: {
    readonly [key: string]: "error" | "warn" | "info" | "off"
  }
  readonly sizeThreshold?: {
    readonly bytes?: number
    readonly rows?: number
  }
}

export type PublicJwk = ({
  readonly alg?: "ES256" | "ES384" | "EdDSA" | "PS256" | "RS256"
  readonly crv: "P-256" | "P-384"
  readonly kid: string
  readonly kty: "EC"
  readonly use?: "sig"
  readonly x: string
  readonly y: string
}) | ({
  readonly alg?: "ES256" | "ES384" | "EdDSA" | "PS256" | "RS256"
  readonly crv: "Ed25519"
  readonly kid: string
  readonly kty: "OKP"
  readonly use?: "sig"
  readonly x: string
}) | ({
  readonly alg?: "ES256" | "ES384" | "EdDSA" | "PS256" | "RS256"
  readonly e: string
  readonly kid: string
  readonly kty: "RSA"
  readonly n: string
  readonly use?: "sig"
})

export type PublicJwks = {
  readonly keys: readonly PublicJwk[]
}

export type QueryCancelResult = {
  readonly outcome: "canceled" | "finished"
  readonly queryId: string
}

export type QueryHistory = {
  readonly items: readonly QueryHistoryEntry[]
  readonly nextCursor: string | null
  readonly source: "audit"
}

export type QueryHistoryEntry = {
  readonly callerClass: "human" | "agent"
  readonly client: "web" | "rest" | "mcp" | "cli" | "ci"
  readonly durationMs: number | null
  readonly errorCode: string | null
  readonly kind: "query" | "explain"
  readonly occurredAt: string
  readonly outcome: "succeeded" | "failed"
  readonly queryId: string
  readonly rows: number | null
  readonly statement: string
  readonly statementDigest: string
  readonly truncated: unknown
}

export type QueryRequest = {
  readonly maxRows?: number
  readonly params?: readonly unknown[]
  readonly queryId?: string
  readonly sql: string
}

export type QueryResult = {
  readonly columns: ReadonlyArray<{
    readonly masked: boolean
    readonly name: string
    readonly type: string
  }>
  readonly durationMs: number
  readonly queryId: string
  readonly rlsRelations: readonly string[]
  readonly rowCount: number
  readonly rows: ReadonlyArray<readonly JsonValue[]>
  readonly statementDigest: string
  readonly truncated: boolean
  readonly truncation: ({
    readonly cap: number
    readonly reason: "rows" | "bytes"
  }) | null
  readonly warnings?: ReadonlyArray<"target_memory_unlimited">
}

export type QueryStats = {
  readonly observedAt: string
  readonly sampling?: StatementSampling
  readonly source: string
  readonly statements: ReadonlyArray<{
    readonly calls: number
    readonly database?: string
    readonly digest: string
    readonly meanTimeMs: number
    readonly normalizedText: string
    readonly queryId?: string
    readonly regression?: StatementRegression
    readonly role?: string
    readonly rows: number
    readonly sharedBlocksHit: number
    readonly sharedBlocksRead: number
    readonly textRedacted?: boolean
    readonly totalTimeMs: number
  }>
  readonly targetId: string
  readonly truncated: boolean
  readonly window: {
    readonly from: string
    readonly to: string
  }
}

export type RawStatement = {
  readonly digest: string
  readonly observedAt: string
  readonly origin: ({
    readonly backendStart: string
    readonly pid: number
    readonly queryStart: string | null
    readonly view: "pg_stat_activity"
  }) | ({
    readonly calls: number
    readonly meanExecTimeMs: number
    readonly rows: number
    readonly totalExecTimeMs: number
    readonly view: "pg_stat_statements"
  })
  readonly redaction: {
    readonly mode: "literal" | "summary" | "unparseable"
    readonly removed: number
  }
  readonly source: "live"
  readonly targetId: string
  readonly text: string
  readonly truncated: boolean
  readonly "x-untrusted"?: true
}

export type RelationAccess = {
  readonly children: {
    readonly items: ReadonlyArray<{
      readonly kind: "table" | "partitioned_table" | "foreign_table" | "view" | "materialized_view"
      readonly name: string
      readonly readers: {
        readonly names: readonly string[]
        readonly total: number
      }
      readonly rowSecurity: boolean
      readonly schema: string
      readonly writers: {
        readonly names: readonly string[]
        readonly total: number
      }
    }>
    readonly total: number
  }
  readonly database: string
  readonly functions: {
    readonly items: ReadonlyArray<{
      readonly arguments: string
      readonly callers: {
        readonly names: readonly string[]
        readonly total: number
      }
      readonly everyRole: boolean
      readonly name: string
      readonly owner: string
      readonly schema: string
      readonly trigger: boolean
    }>
    readonly total: number
  }
  readonly limits: readonly DbAccessLimit[]
  readonly observedAt: string
  readonly parents: {
    readonly items: ReadonlyArray<{
      readonly kind: "table" | "partitioned_table" | "foreign_table" | "view" | "materialized_view"
      readonly name: string
      readonly readers: {
        readonly names: readonly string[]
        readonly total: number
      }
      readonly rowSecurity: boolean
      readonly schema: string
      readonly writers: {
        readonly names: readonly string[]
        readonly total: number
      }
    }>
    readonly total: number
  }
  readonly relation: {
    readonly forced: boolean
    readonly kind: "table" | "partitioned_table" | "foreign_table" | "view" | "materialized_view"
    readonly name: string
    readonly owner: string
    readonly rowSecurity: boolean
    readonly schema: string
    readonly schemaOwner: string
  }
  readonly roles: {
    readonly items: ReadonlyArray<{
      readonly asItself: DbAccessReach | null
      readonly bySwitching: {
        readonly items: readonly DbAccessBySwitch[]
        readonly total: number
      }
      readonly login: boolean
      readonly role: string
      readonly usableByName: boolean
    }>
    readonly total: number
  }
  readonly schemasNotCovered: readonly string[]
  readonly sharesChildren: {
    readonly items: ReadonlyArray<{
      readonly kind: "table" | "partitioned_table" | "foreign_table" | "view" | "materialized_view"
      readonly name: string
      readonly readers: {
        readonly names: readonly string[]
        readonly total: number
      }
      readonly rowSecurity: boolean
      readonly schema: string
      readonly writers: {
        readonly names: readonly string[]
        readonly total: number
      }
    }>
    readonly total: number
  }
  readonly source: string
  readonly targetId: string
  readonly views: {
    readonly items: ReadonlyArray<{
      readonly kind: "table" | "partitioned_table" | "foreign_table" | "view" | "materialized_view"
      readonly name: string
      readonly on: {
        readonly kind: "table" | "partitioned_table" | "foreign_table" | "view" | "materialized_view"
        readonly name: string
        readonly schema: string
      }
      readonly readers: {
        readonly names: readonly string[]
        readonly total: number
      }
      readonly rightsOf: string | null
      readonly rows: "not_applicable" | "off" | "bypassed" | "policies" | null
      readonly runsAs: "owner" | "caller" | "copy"
      readonly schema: string
      readonly through: ReadonlyArray<{
        readonly kind: "table" | "partitioned_table" | "foreign_table" | "view" | "materialized_view"
        readonly name: string
        readonly schema: string
      }>
      readonly writers: {
        readonly names: readonly string[]
        readonly total: number
      }
    }>
    readonly total: number
  }
}

export type RelationPrivilege = "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "TRUNCATE" | "REFERENCES" | "TRIGGER" | "MAINTAIN"

export type RepositoryOwnership = "external" | "adopted_observed" | "adopted_runs" | "owned"

export type Resolution = {
  readonly kind: ResolutionKind
  readonly pollAfterSeconds?: number
  readonly reason?: string
}

export type ResolutionKind = "retry" | "wait" | "replan" | "fix_input" | "ask_human" | "ask_admin" | "none"

export type Responsibilities = {
  readonly credentials: ReadonlyArray<{
    readonly expiresAt: string | null
    readonly id: string
    readonly kind: "api_key" | "machine_grant" | "client_keys"
    readonly label: string | null
    readonly serviceAccountId: string
    readonly serviceAccountLabel: string
    readonly serviceAccountName: string | null
  }>
  readonly identityId: string
  readonly observedAt: string
  readonly serviceAccounts: ReadonlyArray<{
    readonly activeGrants: number
    readonly activeKeys: number
    readonly displayName: string | null
    readonly id: string
    readonly label: string
    readonly lastUsedAt: string | null
  }>
}

export type Restore = {
  readonly checks: readonly RestoreCheck[]
  readonly clusterId: string
  readonly counts?: RestoreCounts | null
  readonly createdAt: string
  readonly destination: {
    readonly kind: "scratch" | "new_cluster"
    readonly nodeId: string
    readonly port: number | null
    readonly runId: string | null
  }
  readonly finishedAt: string | null
  readonly id: string
  readonly operationId: string | null
  readonly phases: ReadonlyArray<{
    readonly finishedAt: string | null
    readonly name: "prepare" | "restore" | "recover" | "verify" | "discard"
    readonly outcome: "pending" | "running" | "passed" | "failed" | "skipped"
    readonly startedAt: string | null
  }>
  readonly planId: string
  readonly purpose: RestorePurpose
  readonly source: {
    readonly backupId: string | null
    readonly pointInTime: string | null
    readonly repositoryId: string
    readonly timeline: number | null
    readonly walFrom: string | null
    readonly walTo: string | null
  }
  readonly state: RestoreState
  readonly targetId: string | null
}

export type RestoreCheck = {
  readonly check: "recovery_target_reached" | "probe_simple" | "probe_extended" | "amcheck" | "fingerprint" | "ledger_head" | "row_counts" | "census" | "databases_present"
  readonly detail: string | null
  readonly outcome: "passed" | "failed" | "not_run" | "error"
}

export type RestoreCounts = {
  readonly databases: ReadonlyArray<{
    readonly emptyTables: number
    readonly grants: number
    readonly name: string
    readonly policies: number
    readonly rows: number
    readonly tables: number
  }>
  readonly roles: number
  readonly rows: number
  readonly tables: number
}

export type RestoreList = {
  readonly clusterId: string
  readonly nextCursor: string | null
  readonly observedAt: string
  readonly restores: readonly Restore[]
  readonly source: "control_store"
}

export type RestorePlanRequest = {
  readonly destination: {
    readonly kind: "new_cluster"
    readonly nodeId: string
  }
  readonly purpose: "recovery"
  readonly reason: string
  readonly repositoryId: string
  readonly source: RestoreSourceRequest
}

export type RestorePreview = {
  readonly archive: {
    readonly checkedAt: string | null
    readonly continuous: unknown
    readonly failing: unknown
    readonly lastCopyAt: string | null
    readonly listedAt: string | null
  }
  readonly backup: {
    readonly finishedAt: string
    readonly id: string
    readonly sizeBytes: number | null
    readonly verification: "pending" | "passed" | "failed"
  }
  readonly calculatedAt: string
  readonly clusterId: string
  readonly duration: ({
    readonly drillAt: string | null
    readonly seconds: number
  }) | null
  readonly missing: {
    readonly seconds: number
    readonly uncertaintySeconds: number | null
  }
  readonly notKnown: readonly string[]
  readonly otherDatabases: number
  readonly reaches: {
    readonly at: string
    readonly basis: string
    readonly bound: string
  }
  readonly recorded: {
    readonly changes: {
      readonly items: ReadonlyArray<{
        readonly at: string
        readonly kind: string
        readonly operationId: string
        readonly outcome: string
      }>
      readonly total: number
    }
    readonly migrations: {
      readonly items: ReadonlyArray<{
        readonly at: string
        readonly change: "applied" | "reverted"
        readonly migrationId: string
        readonly name: string
      }>
      readonly observedAt: string | null
      readonly total: number
    }
    readonly otherMigrations: {
      readonly total: number
      readonly unread: number
    }
    readonly since: string
  }
  readonly repositoryId: string
  readonly targetId: string
  readonly window: ({
    readonly from: string
    readonly to: string
  }) | null
}

export type RestorePurpose = "drill" | "recovery" | "clone"

export type RestoreRunbook = {
  readonly clusterId: string
  readonly digest: string
  readonly filename: string
  readonly generatedAt: string
  readonly placeholders: ReadonlyArray<{
    readonly meaning: string
    readonly name: string
  }>
  readonly repositoryId: string
  readonly repositoryRevision: number
  readonly script: string
}

export type RestoreSourceRequest = ({
  readonly backupId: string
}) | ({
  readonly pointInTime: string
}) | ({
  readonly latest: true
})

export type RestoreState = "planned" | "preparing" | "restoring" | "recovering" | "verifying" | "ready" | "failed" | "discarded" | "promoted" | "needs_attention"

export type RetirementDependency = {
  readonly id: string
  readonly kind: RetirementDependencyKind
  readonly label: string | null
  readonly state: string
  readonly targetId: string | null
}

export type RetirementDependencyKind = "cluster" | "node" | "enrollment_token" | "node_job" | "database" | "endpoint" | "credential" | "operation"

export type RetirementGroup = {
  readonly items: readonly RetirementDependency[]
  readonly kind: RetirementDependencyKind
  readonly total: number
}

export type RetirementPreflight = {
  readonly blockers: readonly RetirementGroup[]
  readonly kept: {
    readonly retiredChildren: number
  }
  readonly observedAt: string
  readonly providers: ReadonlyArray<{
    readonly dependencies?: readonly BackupDependency[]
    readonly provider: "backups"
    readonly state: "not_installed" | "none" | "blocking" | "unknown"
  }>
  readonly retiredWith: readonly RetirementGroup[]
  readonly source: "live"
  readonly subject: {
    readonly id: string
    readonly kind: "server" | "cluster"
    readonly state: string
  }
  readonly verdict: "can_plan" | "blocked" | "retired"
}

export type ReviewSource = {
  readonly bytes: number
  readonly file: "up.sql" | "verify.sql" | "down.sql"
  readonly migrationId: string
  readonly revision: number
  readonly text: string
  readonly truncated: boolean
}

export type RevokeRequest = {
  readonly reason?: string
}

export type RevokeResult = {
  readonly revoked: boolean
}

export type Role = {
  readonly builtIn: true
  readonly id: RoleId
  readonly intendedFor: string
  readonly permissions: ReadonlyArray<"targets.read" | "schema.read" | "schema.manage" | "diagnostics.read" | "diagnostics.read_sensitive" | "data.read" | "data.read_sensitive" | "migrations.read" | "migrations.plan" | "migrations.apply" | "migrations.import" | "connections.operate" | "backups.read" | "backups.run" | "restore.plan" | "restore.execute" | "nodes.read" | "nodes.plan" | "nodes.operate" | "plans.approve" | "operations.recover" | "breakglass.activate" | "audit.read" | "registry.manage" | "access.read" | "access.manage" | "policy.manage">
  readonly title: string
}

export type RoleAccess = {
  readonly database: string
  readonly functions: {
    readonly items: ReadonlyArray<{
      readonly arguments: string
      readonly bySwitchingTo: string | null
      readonly name: string
      readonly owner: string
      readonly ownerStandouts: ReadonlyArray<"superuser" | "runs_server_programs" | "writes_server_files" | "reads_server_files" | "replication" | "bypass_rls" | "owns_tables_with_policies" | "writes_all_data" | "reads_all_data" | "reads_query_texts">
      readonly schema: string
      readonly schemaUsage: boolean
      readonly trigger: boolean
    }>
    readonly total: number
  }
  readonly limits: readonly DbAccessLimit[]
  readonly newTables: ReadonlyArray<{
    readonly createdBy: string
    readonly privileges: readonly RelationPrivilege[]
    readonly schema: string | null
  }>
  readonly observedAt: string
  readonly relations: {
    readonly items: ReadonlyArray<{
      readonly asItself: DbAccessReach | null
      readonly bySwitching: {
        readonly items: readonly DbAccessBySwitch[]
        readonly total: number
      }
      readonly kind: "table" | "partitioned_table" | "foreign_table" | "view" | "materialized_view"
      readonly leadsPast: {
        readonly items: ReadonlyArray<{
          readonly name: string
          readonly schema: string
        }>
        readonly total: number
      }
      readonly name: string
      readonly schema: string
      readonly usableByName: boolean
    }>
    readonly total: number
  }
  readonly role: DbAccessRole
  readonly schemasNotCovered: readonly string[]
  readonly source: string
  readonly targetId: string
}

export type RoleBinding = {
  readonly createdAt: string
  readonly createdByOperationId: string | null
  readonly endReason?: "operation" | "identity_erased" | "expired" | null
  readonly expiresAt?: string | null
  readonly id: string
  readonly identityId: string
  readonly revokedAt: string | null
  readonly roleId: RoleId
  readonly scope: BindingScope
  readonly scopeName?: string | null
  readonly state: "active" | "revoked"
}

export type RoleId = "owner" | "admin" | "operator" | "developer" | "viewer" | "auditor"

export type RoleLimits = {
  readonly clusterId: string
  readonly history: {
    readonly from: string | null
    readonly incompleteSamples: number
    readonly samples: number
    readonly sampling: HistorySampling
  }
  readonly managementMode: "agent" | "external"
  readonly observedAt: string
  readonly roles: ReadonlyArray<{
    readonly connectionLimit: number
    readonly connectionLimitProposal: ({
      readonly rollbackSql: string
      readonly sql: string
      readonly value: string
    }) | null
    readonly connectionsHereNow: number
    readonly connectionsNow: number
    readonly idleTransactionProposal: ({
      readonly rollbackSql: string
      readonly sql: string
      readonly value: string
    }) | null
    readonly idleTransactions: number
    readonly name: string
    readonly peak: ({
      readonly at: string
      readonly connections: number
    }) | null
    readonly timeouts: ReadonlyArray<{
      readonly name: "statement_timeout" | "lock_timeout" | "idle_in_transaction_session_timeout" | "idle_session_timeout" | "transaction_timeout"
      readonly setFor: "role_in_database" | "role" | "database" | "all_roles"
      readonly value: string
    }>
    readonly verdict: "set_limit" | "raise_limit" | "limit_nearly_used" | "limit_fits" | "superuser" | "own_role" | "replication" | "login_blocked" | "not_enough_samples" | "applications_truncated" | "used_elsewhere" | "never_seen" | "close_to_server_limit"
  }>
  readonly server: {
    readonly connectionsNow: number
    readonly maxConnections: number
    readonly usableConnections: number
  }
  readonly source: string
  readonly targetId: string
  readonly truncated: boolean
}

export type RoleVerifierSubmission = {
  readonly role: string
  readonly verifier: string
}

export type SavedQuery = {
  readonly createdAt: string
  readonly id: string
  readonly name: string
  readonly ownedByCaller: boolean
  readonly ownerIdentityId: string
  readonly revision: number
  readonly scope: SavedQueryScope
  readonly sql: string
  readonly sqlDigest: string
  readonly updatedAt: string
  readonly visibility: SavedQueryVisibility
}

export type SavedQueryCreateRequest = {
  readonly name: string
  readonly scope: SavedQueryScopeRequest
  readonly sql: string
  readonly visibility?: SavedQueryVisibility
}

export type SavedQueryDeleted = {
  readonly deleted: true
  readonly id: string
}

export type SavedQueryList = {
  readonly items: readonly SavedQuery[]
  readonly nextCursor: string | null
}

export type SavedQueryScope = ({
  readonly kind: "project"
  readonly projectId: string
}) | ({
  readonly kind: "target"
  readonly targetId: string
})

export type SavedQueryScopeRequest = ({
  readonly kind: "project"
  readonly projectId: string
}) | ({
  readonly kind: "target"
  readonly target: string
})

export type SavedQueryUpdateRequest = {
  readonly name: string
  readonly revision: number
  readonly sql: string
  readonly visibility: SavedQueryVisibility
}

export type SavedQueryVisibility = "personal" | "project"

export type SchemaDiff = {
  readonly comparable: boolean
  readonly groups: ReadonlyArray<{
    readonly added: readonly SchemaObjectRef[]
    readonly changed: ReadonlyArray<{
      readonly attributes: readonly string[]
      readonly ref: SchemaObjectRef
    }>
    readonly objectClass: string
    readonly removed: readonly SchemaObjectRef[]
  }>
  readonly left: {
    readonly fingerprint: string
  }
  readonly right: {
    readonly fingerprint: string
  }
  readonly securityRelevant: readonly SchemaObjectRef[]
  readonly totals: {
    readonly added: number
    readonly changed: number
    readonly matched: number
    readonly removed: number
    readonly securityRelevant: number
  }
  readonly truncated: boolean
}

export type SchemaDiffRequest = {
  readonly left: SchemaSide
  readonly right: SchemaSide
}

export type SchemaFingerprintResult = {
  readonly canonicalizer: string
  readonly complete: boolean
  readonly documentDigest: string
  readonly entries: number
  readonly fingerprint: string
  readonly observedAt: string
  readonly pgMajor: number
  readonly snapshotId: string
  readonly source: string
  readonly targetId: string
  readonly visibility: VisibilityReport
}

export type SchemaObject = {
  readonly columns: (ReadonlyArray<{
    readonly default: string | null
    readonly generated: string | null
    readonly identity: "always" | "by_default" | null
    readonly name: string
    readonly nullable: boolean
    readonly type: string
  }>) | null
  readonly comment: string | null
  readonly constraints: (ReadonlyArray<{
    readonly definition: string
    readonly name: string
    readonly type: "primary_key" | "foreign_key" | "unique" | "check" | "exclusion" | "not_null"
    readonly validated: boolean
  }>) | null
  readonly definition: string | null
  readonly grants: (ReadonlyArray<{
    readonly grantee: string
    readonly privileges: readonly string[]
  }>) | null
  readonly indexes: (ReadonlyArray<{
    readonly definition: string
    readonly name: string
    readonly unique: boolean
    readonly valid: boolean
  }>) | null
  readonly observedAt: string
  readonly owner: string
  readonly policies: (ReadonlyArray<{
    readonly command: "all" | "select" | "insert" | "update" | "delete"
    readonly name: string
    readonly permissive: boolean
    readonly roles: readonly string[]
    readonly using: string | null
    readonly withCheck: string | null
  }>) | null
  readonly ref: SchemaObjectRef
  readonly rowLevelSecurity: ({
    readonly enabled: boolean
    readonly forced: boolean
  }) | null
  readonly sizeBytes: number | null
  readonly source: string
}

export type SchemaObjectList = {
  readonly complete: boolean
  readonly fingerprint: string
  readonly items: readonly SchemaObjectRef[]
  readonly nextCursor: string | null
  readonly observedAt: string
  readonly source: string
  readonly total: number
}

export type SchemaObjectRef = {
  readonly key: readonly string[]
  readonly kind: string
  readonly name: string
  readonly parent: string | null
  readonly schema: string
  readonly signature: string | null
}

export type SchemaOverview = {
  readonly complete: boolean
  readonly fingerprint: string | null
  readonly observedAt: string
  readonly pgMajor: number | null
  readonly schemas: ReadonlyArray<{
    readonly managed: boolean
    readonly name: string
    readonly objectCounts: {
      readonly [key: string]: number
    }
  }>
  readonly source: string
  readonly targetId: string
  readonly visibility: VisibilityReport
}

export type SchemaSide = ({
  readonly target: string
}) | ({
  readonly fingerprint: string
})

export type ScratchCheck = {
  readonly checkedAt: string
  readonly checks: ReadonlyArray<{
    readonly check: "scratch_usable" | "identity" | "empty" | "extensions" | "outside_scope" | "execution_role" | "legacy_references"
    readonly detail: string | null
    readonly items: readonly string[]
    readonly status: "pass" | "fail" | "unknown"
    readonly truncated: boolean
  }>
  readonly copySchemas?: readonly string[]
  readonly ready: boolean
  readonly scratchTargetId: string | null
  readonly targetId: string
}

export type ScratchCheckRequest = {
  readonly files: readonly LegacyFile[]
  readonly notApplicable?: readonly string[]
  readonly role?: string
  readonly scratchTarget: string
}

export type Server = {
  readonly derivedTier: "prod" | "nonprod" | null
  readonly displayName: string
  readonly id: string
  readonly location: string | null
  readonly observedFacts: ({
    readonly cpus: number
    readonly kernel: string
    readonly memoryBytes: number
    readonly os: string
    readonly reportedAt: string
  }) | null
  readonly provider: ServerProvider
  readonly retiredAt: string | null
  readonly state: "active" | "retired"
}

export type ServerCreateRequest = {
  readonly displayName: string
  readonly location?: string
  readonly provider: ServerProvider
  readonly providerRef?: string
}

export type ServerProvider = "hetzner_cloud" | "hetzner_robot" | "other" | "unknown" | "aws" | "google_cloud" | "azure" | "oracle_cloud" | "ibm_cloud" | "alibaba_cloud" | "digitalocean" | "akamai_linode" | "vultr" | "upcloud" | "scaleway" | "exoscale" | "stackit" | "ovhcloud" | "ionos" | "netcup" | "contabo" | "on_premises"

export type ServerRetireRequest = {
  readonly reason?: string
}

export type ServiceAccount = {
  readonly apiKeys: readonly ApiKey[]
  readonly client: OAuthClient | null
  readonly createdAt: string
  readonly createdBy: string
  readonly displayName: string | null
  readonly grants: readonly Grant[]
  readonly id: string
  readonly label: string
  readonly responsibleIdentityId: string
  readonly responsibleSince?: string
  readonly responsibleState?: "invited" | "active" | "disabled" | "erased"
  readonly state: "invited" | "active" | "disabled" | "erased"
  readonly undecidedCredentialsOf?: readonly string[]
}

export type ServiceAccountCreateRequest = {
  readonly displayName: string
  readonly responsibleIdentityId?: string
}

export type ServiceAccountResponsibleRequest = {
  readonly reason?: string
  readonly responsibleIdentityId: string
}

export type ServiceClientKeysRequest = {
  readonly jwks: PublicJwks
}

export type Session = {
  readonly applicationName: string
  readonly backendStart: string
  readonly exponetdbOperationId: string | null
  readonly pid: number
  readonly queryAgeMs: number | null
  readonly queryStart: string | null
  readonly role: string
  readonly state: string
  readonly stateAgeMs: number | null
  readonly statement: ({
    readonly digest: string | null
    readonly redacted: string
    readonly truncated: boolean
  }) | null
  readonly transactionAgeMs: number | null
  readonly waitEvent: ({
    readonly event: string
    readonly type: string
  }) | null
}

export type SessionList = {
  readonly cap: number
  readonly observedAt: string
  readonly sessions: readonly Session[]
  readonly source: string
  readonly targetId: string
  readonly truncated: boolean
}

export type SessionRevokeResult = {
  readonly revoked: number
}

export type SqlClassification = {
  readonly bytes: number
  readonly computedAt: string
  readonly grammar: string
  readonly parseError: ({
    readonly position: SqlPosition | null
    readonly reason: "syntax" | "parser_limit" | "nul" | "too_large" | "empty"
  }) | null
  readonly postgresMajor: 16 | 17 | 18
  readonly readOnlyPath: {
    readonly admitted: boolean
    readonly refusal: SqlReadRefusal | null
  }
  readonly source: "parser"
  readonly statementCount: number
  readonly statements: ReadonlyArray<{
    readonly classes: ReadonlyArray<"read_only" | "write" | "destructive" | "rewrite" | "non_transactional" | "security">
    readonly end: SqlPosition
    readonly index: number
    readonly kind: string
    readonly label: string
    readonly migrationRefusal: string | null
    readonly procedural: boolean
    readonly readOnlyPath: boolean
    readonly readOnlyRefusal: SqlReadRefusal | null
    readonly start: SqlPosition
  }>
  readonly status: "parsed" | "empty" | "parse_error"
}

export type SqlClassificationRequest = {
  readonly postgresMajor?: 16 | 17 | 18
  readonly sql: string
}

export type SqlPosition = {
  readonly column: number
  readonly line: number
  readonly offset: number
}

export type SqlReadRefusal = {
  readonly code: "QUERY_NOT_READ_ONLY" | "QUERY_CONSTRUCT_UNSUPPORTED" | "QUERY_PARSE_ERROR"
  readonly reason: string
}

export type StatementAdvice = {
  readonly digest: string
  readonly measured: ({
    readonly calls: number
    readonly from: string
    readonly meanTimeMs: number
    readonly pagesPerCall: number
    readonly rowsPerCall: number
    readonly to: string
    readonly totalTimeMs: number
  }) | null
  readonly notes: ReadonlyArray<{
    readonly code: "little_time" | "not_run_recently" | "text_unavailable" | "statement_unsupported" | "table_unresolved" | "small_table" | "reads_little" | "reads_most_rows" | "index_exists" | "partial_index" | "value_converted" | "no_usable_condition" | "or_condition" | "row_security" | "too_much"
    readonly message: string
    readonly object: string | null
  }>
  readonly observedAt: string
  readonly proposals: ReadonlyArray<{
    readonly confidence: "likely" | "possible"
    readonly evidence: {
      readonly [key: string]: string | number | boolean | null
    }
    readonly message: string
    readonly object: string | null
    readonly price: readonly string[]
    readonly remediation: string
    readonly rollbackSql: string | null
    readonly rule: "missing_index" | "expression_index" | "stale_statistics" | "dead_rows" | "function_on_column" | "pattern_search" | "large_offset" | "many_rows" | "many_calls"
    readonly sql: string | null
  }>
  readonly queryId: string
  readonly source: string
  readonly targetId: string
}

export type StatementHistory = {
  readonly bucketSeconds: number
  readonly database: string | null
  readonly digest: string
  readonly migrations: (ReadonlyArray<{
    readonly appliedAt: string
    readonly migrationId: string
    readonly name: string
  }>) | null
  readonly migrationsState: "listed" | "ledger_unknown" | "not_permitted"
  readonly migrationsTruncated: boolean
  readonly normalizedText: string
  readonly observedAt: string
  readonly points: ReadonlyArray<{
    readonly calls: number | null
    readonly from: string
    readonly meanTimeMs: number | null
    readonly rows: number | null
    readonly sharedBlocksHit: number | null
    readonly sharedBlocksRead: number | null
    readonly state: "measured" | "not_recorded" | "no_sample"
    readonly to: string
    readonly totalTimeMs: number | null
  }>
  readonly queryId: string
  readonly range: "24h" | "7d" | "30d" | "1y"
  readonly regression: StatementRegression
  readonly resets: ReadonlyArray<{
    readonly at: string
    readonly kind: "stats_reset" | "server_restart"
  }>
  readonly resetsTruncated: boolean
  readonly roles: readonly string[]
  readonly rolesTruncated: boolean
  readonly sampling: {
    readonly lastErrorCode: string | null
    readonly lastSampleAt: string | null
    readonly state: "active" | "extension_missing" | "not_sampled_yet" | "failing" | "not_permitted"
  }
  readonly source: string
  readonly targetId: string
  readonly textRedacted: boolean
  readonly total: {
    readonly calls: number | null
    readonly meanTimeMs: number | null
    readonly totalTimeMs: number | null
  }
  readonly window: {
    readonly from: string
    readonly to: string
  }
}

export type StatementRegression = {
  readonly factor: number | null
  readonly meanTimeMs24h: number | null
  readonly meanTimeMs7d: number | null
  readonly migrationsBetween: number | null
  readonly minCalls: number
  readonly state: "regressed" | "none" | "insufficient_data"
  readonly thresholdFactor: number
}

export type StatementSampling = {
  readonly gaps: ReadonlyArray<{
    readonly from: string
    readonly to: string
  }>
  readonly intervalSeconds: number
  readonly lastErrorCode: string | null
  readonly lastSampleAt: string | null
  readonly resets: ReadonlyArray<{
    readonly at: string
    readonly kind: "stats_reset" | "server_restart" | "entries_deallocated"
  }>
  readonly state: "active" | "extension_missing" | "not_sampled_yet" | "failing" | "not_permitted"
}

export type StepUp = {
  readonly action: string
  readonly activation?: ({
    readonly basedOnPlanId?: string | null
    readonly degraded: boolean
    readonly durationMinutes: number
    readonly incidentRef: string | null
    readonly maxUses: number
    readonly reasonLength: number
    readonly rules: readonly string[]
    readonly targets: ReadonlyArray<{
      readonly path: string
      readonly targetId: string
      readonly tier: "prod" | "nonprod"
    }>
  }) | null
  readonly bindingDigest: string
  readonly clientName: string | null
  readonly expiresAt: string
  readonly id: string
  readonly planHash: string | null
  readonly plans?: PlanSetImpact | null
  readonly receiptExpiresAt: string | null
  readonly state: "pending" | "confirmed" | "redeemed" | "expired" | "refused" | "canceled"
  readonly userCode: string | null
  readonly verificationUri: string
}

export type StepUpConfirmRequest = {
  readonly userCode: string
}

export type StepUpRequest = {
  readonly action: string
  readonly activation?: BreakGlassActivationBinding
  readonly planId?: string
  readonly plans?: ReadonlyArray<{
    readonly planHash: string
    readonly planId: string
  }>
  readonly tokenId?: string
}

export type StorageHistory = {
  readonly indexes: ReadonlyArray<{
    readonly current: boolean
    readonly enforces: boolean
    readonly firstBytes: number
    readonly firstDay: string
    readonly index: string
    readonly lastDay: string
    readonly schema: string
    readonly sizeBytes: number
    readonly table: string
    readonly unusedSince: string | null
    readonly use: "read" | "unread" | "not_known"
  }>
  readonly indexesTruncated: boolean
  readonly measuredTruncated: boolean
  readonly observedAt: string
  readonly points: ReadonlyArray<{
    readonly databaseBytes: number | null
    readonly day: string
    readonly state: "measured" | "no_sample"
  }>
  readonly range: "30d" | "90d" | "1y"
  readonly sampling: HistorySampling
  readonly source: string
  readonly tables: ReadonlyArray<{
    readonly autoanalyzes: number | null
    readonly autovacuums: number | null
    readonly current: boolean
    readonly deadRows: number
    readonly firstBytes: number
    readonly firstDay: string
    readonly indexBytes: number
    readonly indexScans: number | null
    readonly lastBytes: number
    readonly lastDay: string
    readonly lastVacuumAt: string | null
    readonly liveRows: number
    readonly schema: string
    readonly sequentialScans: number | null
    readonly sizeBytes: number
    readonly table: string
    readonly vacuums: number | null
  }>
  readonly tablesTruncated: boolean
  readonly targetId: string
  readonly unusedIndexes: {
    readonly afterDays: number
    readonly bytes: number | null
    readonly count: number | null
  }
  readonly window: {
    readonly from: string
    readonly to: string
  }
}

export type StorageProvider = "hetzner_object_storage" | "cloudflare_r2" | "s3_compatible" | "posix"

export type SubjectRef = {
  readonly clusterId: string | null
  readonly nodeId: string | null
  readonly targetId: string | null
  readonly targetPath: string | null
  readonly tier: "prod" | "nonprod" | null
}

export type TableHistory = {
  readonly indexes: ReadonlyArray<{
    readonly enforces: boolean
    readonly index: string
    readonly sizes: ReadonlyArray<number | null>
  }>
  readonly indexesTruncated: boolean
  readonly observedAt: string
  readonly points: ReadonlyArray<{
    readonly autoanalyzes: number | null
    readonly autovacuums: number | null
    readonly day: string
    readonly deadRows: number | null
    readonly indexBytes: number | null
    readonly indexScans: number | null
    readonly lastVacuumAt: string | null
    readonly liveRows: number | null
    readonly sequentialScans: number | null
    readonly sizeBytes: number | null
    readonly state: "measured" | "no_sample"
    readonly vacuums: number | null
  }>
  readonly range: "30d" | "90d" | "1y"
  readonly sampling: HistorySampling
  readonly schema: string
  readonly source: string
  readonly table: string
  readonly targetId: string
  readonly window: {
    readonly from: string
    readonly to: string
  }
}

export type TableStats = {
  readonly estimateMethod?: "heuristic_page_estimate"
  readonly indexes: ReadonlyArray<{
    readonly duplicateOf: string | null
    readonly name: string
    readonly primary?: boolean
    readonly scans: number
    readonly schema: string
    readonly sizeBytes: number
    readonly table: string
    readonly unique?: boolean
    readonly valid: boolean
  }>
  readonly observedAt: string
  readonly source: string
  readonly statsSince?: string | null
  readonly tables: ReadonlyArray<{
    readonly bloatEstimateBytes: number | null
    readonly deadTuples: number
    readonly indexScans: number
    readonly indexSizeBytes: number
    readonly lastAnalyzeAt: string | null
    readonly lastAutoanalyzeAt: string | null
    readonly lastAutovacuumAt: string | null
    readonly lastVacuumAt: string | null
    readonly liveTuples: number
    readonly name: string
    readonly schema: string
    readonly sequentialScans: number
    readonly sizeBytes: number
    readonly xidAge: number
  }>
  readonly targetId: string
  readonly truncated: boolean
}

export type Target = {
  readonly environment: {
    readonly slug: string
    readonly tier: "prod" | "nonprod"
  }
  readonly environmentId: string
  readonly generation: number
  readonly health: HealthSummary | null
  readonly id: string
  readonly ledger: ({
    readonly appliedCount: number
    readonly lastAppliedAt: string | null
    readonly ledgerStateHash: string | null
    readonly observedAt: string
    readonly source: string
  }) | null
  readonly mode: TargetMode
  readonly openFindingCount: number
  readonly path: string
  readonly placement: ({
    readonly clusterId: string
    readonly clusterName: string
    readonly generation: number
    readonly managementMode: "agent" | "external"
    readonly postgresVersion: string | null
    readonly serverName: string | null
    readonly since: string
  }) | null
  readonly productId: string
  readonly projectId: string
  readonly state: TargetState
  readonly tier: "prod" | "nonprod"
}

export type TargetCapacity = {
  readonly clientBackends: number
  readonly observedAt: string
  readonly source: string
  readonly usableSlots: number
}

export type TargetHealth = {
  readonly backups: ({
    readonly observedAt: string
    readonly source: string
    readonly state: BackupHealthState
  }) | null
  readonly conditions: readonly HealthCondition[]
  readonly lifecycle: TargetState
  readonly node: ({
    readonly nodeId: string
    readonly observedAt: string
    readonly source: string
    readonly state: NodeHealthState
  }) | null
  readonly observedAt: string
  readonly probes: readonly ProbeResult[]
  readonly source: string
  readonly state: TargetHealthState
  readonly targetId: string
  readonly unknownBecause: string | null
}

export type TargetHealthHistory = {
  readonly bucketSeconds: number
  readonly buckets: readonly HealthHistoryBucket[]
  readonly firstSampleAt: string | null
  readonly from: string
  readonly gapThresholdSeconds: number
  readonly gaps: readonly HealthHistoryGap[]
  readonly gapsTruncated: boolean
  readonly observedAt: string
  readonly samplePeriodSeconds: number
  readonly source: string
  readonly targetId: string
  readonly to: string
}

export type TargetHealthMissing = {
  readonly backups?: "not_placed" | "not_permitted" | "read_failed" | "no_repository"
  readonly node?: "not_placed" | "external" | "no_node" | "not_permitted" | "read_failed"
}

export type TargetHealthState = "healthy" | "degraded" | "unhealthy" | "unreachable" | "unknown" | "suspended"

export type TargetHealthView = TargetHealth & {
  readonly capacity?: TargetCapacity
  readonly missing?: TargetHealthMissing
}

export type TargetMode = "managed" | "observed"

export type TargetRegisterRequest = {
  readonly databaseId: string
  readonly environmentId: string
  readonly mode?: TargetMode
  readonly projectId: string
}

export type TargetRestriction = ({
  readonly kind: "all"
}) | ({
  readonly kind: "list"
  readonly targetIds: readonly string[]
})

export type TargetState = "registered" | "active" | "suspended" | "decommissioned"

export type TargetStateChangeRequest = {
  readonly reason: string
}

export type TargetSummary = {
  readonly environmentId: string
  readonly generation: number
  readonly health: HealthSummary | null
  readonly id: string
  readonly path: string
  readonly productId: string
  readonly projectId: string
  readonly state: TargetState
  readonly tier: "prod" | "nonprod"
}

export type VerificationFailure = {
  readonly excused: boolean
  readonly failed: readonly string[]
  readonly file: string | null
  readonly kind: string
  readonly object: string
  readonly statement: number | null
}

export type VerificationOutcome = "not_applicable" | "pending" | "passed" | "failed" | "partial" | "error"

export type VerificationStatus = "pending" | "passed" | "failed" | "partial" | "error"

export type VisibilityReport = {
  readonly complete: boolean
  readonly gapCount: number
  readonly gaps: ReadonlyArray<{
    readonly attribute: string
    readonly key: readonly string[]
    readonly objectClass: string
    readonly reason: string
  }>
  readonly missingSchemas: readonly string[]
}

export type WalCoverage = {
  readonly from: {
    readonly at: string | null
    readonly lsn: string
  }
  readonly gapCount?: number
  readonly gaps: ReadonlyArray<{
    readonly fromLsn: string
    readonly toLsn: string
  }>
  readonly observedAt: string
  readonly repositoryId: string
  readonly timeline: number
  readonly to: {
    readonly at: string | null
    readonly lsn: string
  }
}

export type WebSession = {
  readonly assurance: "full" | "recovery"
  readonly clientKind: "web"
  readonly createdAt: string
  readonly current: boolean
  readonly device: string
  readonly expiresAt: string
  readonly id: string
  readonly idleExpiresAt: string
  readonly lastSeenAt: string
  readonly reauthAt: string | null
}

export type __schema0 = string | number | boolean | null | readonly __schema0[] | ({
  readonly [key: string]: __schema0
})

/** Every `/api/v1` operation: path parameters, query, body and success response. */
export interface Operations {
  acknowledgeMyNotification: {
    readonly params: { readonly notification: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Notification
  }
  activateBreakGlass: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: BreakGlassActivateRequest
    readonly response: BreakGlassGrant
  }
  activateBreakGlassOnTargets: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: BreakGlassActivationRequest
    readonly response: BreakGlassActivation
  }
  applyPlan: {
    readonly params: { readonly planId: string }
    readonly query: Record<string, never>
    readonly body: {
      readonly selfApprove?: {
        readonly acknowledgeSelfApproval: true
        readonly planHash: string
      }
    }
    readonly response: Operation
  }
  approvalImpact: {
    readonly params: Record<string, never>
    readonly query: { readonly operations: string }
    readonly body: never
    readonly response: PlanSetImpact
  }
  approveOAuthClient: {
    readonly params: { readonly oauthClientId: string }
    readonly query: Record<string, never>
    readonly body: ClientApprovalRequest
    readonly response: OAuthClient
  }
  approveOperation: {
    readonly params: { readonly operationId: string }
    readonly query: Record<string, never>
    readonly body: {
      readonly acknowledgeSelfApproval?: true
      readonly planHash: string
    }
    readonly response: Approval
  }
  approveOperationBatch: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: {
      readonly acknowledgeActors?: true
      readonly acknowledgeSelfApproval?: true
      readonly digest: string
      readonly items: ReadonlyArray<{
        readonly operationId: string
        readonly planHash: string
      }>
    }
    readonly response: ApprovalBatchResult
  }
  cancelOperation: {
    readonly params: { readonly operationId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: Operation
  }
  cancelQuery: {
    readonly params: { readonly queryId: string; readonly target: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: QueryCancelResult
  }
  cancelSessionQuery: {
    readonly params: { readonly pid: number; readonly target: string }
    readonly query: Record<string, never>
    readonly body: ConnectionCancelRequest
    readonly response: Operation
  }
  cancelStepUp: {
    readonly params: { readonly stepUpId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: StepUp
  }
  changeServiceAccountResponsible: {
    readonly params: { readonly identityId: string }
    readonly query: Record<string, never>
    readonly body: ServiceAccountResponsibleRequest
    readonly response: ServiceAccount
  }
  checkScratchTarget: {
    readonly params: { readonly target: string }
    readonly query: { readonly role?: string; readonly scratchTarget: string }
    readonly body: never
    readonly response: ScratchCheck
  }
  checkScratchTargetForFiles: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: ScratchCheckRequest
    readonly response: ScratchCheck
  }
  classifySql: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: SqlClassificationRequest
    readonly response: SqlClassification
  }
  confirmStepUp: {
    readonly params: { readonly stepUpId: string }
    readonly query: Record<string, never>
    readonly body: StepUpConfirmRequest
    readonly response: StepUp
  }
  createApiKey: {
    readonly params: { readonly identityId: string }
    readonly query: Record<string, never>
    readonly body: ApiKeyCreateRequest
    readonly response: ApiKeyCreated
  }
  createAuthorizationWindow: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: {
      readonly digest: string
      readonly minutes?: number
      readonly plans: ReadonlyArray<{
        readonly planHash: string
        readonly planId: string
      }>
    }
    readonly response: AuthorizationWindow
  }
  createDatabaseAccessComparison: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: DatabaseAccessComparisonRequest
    readonly response: DatabaseAccessComparison
  }
  createMachineGrant: {
    readonly params: { readonly identityId: string }
    readonly query: Record<string, never>
    readonly body: MachineGrantRequest
    readonly response: Grant
  }
  createSavedQuery: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: SavedQueryCreateRequest
    readonly response: SavedQuery
  }
  createSchemaDiff: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: SchemaDiffRequest
    readonly response: SchemaDiff
  }
  createServiceAccount: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: ServiceAccountCreateRequest
    readonly response: ServiceAccount
  }
  decideImportItem: {
    readonly params: { readonly importReportId: string; readonly itemId: string; readonly target: string }
    readonly query: Record<string, never>
    readonly body: ImportDecisionRequest
    readonly response: ImportReport
  }
  deleteMyAvatar: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Profile
  }
  deleteSavedQuery: {
    readonly params: { readonly savedQueryId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: SavedQueryDeleted
  }
  disableIdentity: {
    readonly params: { readonly identityId: string }
    readonly query: Record<string, never>
    readonly body: {
      readonly credentials?: ReadonlyArray<{
        readonly action: "end" | "keep"
        readonly id: string
      }>
      readonly endEverything?: true
      readonly reason?: string
      readonly serviceAccounts?: ReadonlyArray<({
        readonly action: "end"
        readonly serviceAccountId: string
      }) | ({
        readonly action: "transfer"
        readonly responsibleIdentityId: string
        readonly serviceAccountId: string
      })>
    }
    readonly response: Identity
  }
  disableOAuthClient: {
    readonly params: { readonly oauthClientId: string }
    readonly query: Record<string, never>
    readonly body: ClientDecisionReason
    readonly response: OAuthClient
  }
  discardBundle: {
    readonly params: { readonly migrationId: string; readonly projectId: string }
    readonly query: Record<string, never>
    readonly body: MigrationBundleDiscardRequest
    readonly response: MigrationBundleDiscardResult
  }
  explainQuery: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: ExplainRequest
    readonly response: ExplainResult
  }
  exportAuditEvents: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly from?: string; readonly limit?: number; readonly to?: string }
    readonly body: never
    readonly response: void
  }
  getActivityHistory: {
    readonly params: { readonly target: string }
    readonly query: { readonly range?: "24h" | "7d" | "30d" | "90d" }
    readonly body: never
    readonly response: ActivityHistory
  }
  getAuditChain: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: AuditChain
  }
  getBackupOverview: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number; readonly state?: "protected" | "at_risk" | "unprotected" | "unproven" | "unknown" }
    readonly body: never
    readonly response: BackupOverview
  }
  getBackupPolicy: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: BackupPolicyView
  }
  getBreakGlassGrant: {
    readonly params: { readonly grant: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: BreakGlassGrantDetail
  }
  getBundle: {
    readonly params: { readonly migrationId: string; readonly projectId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: MigrationBundle
  }
  getBundleFile: {
    readonly params: { readonly file: "migration.yaml" | "up.sql" | "verify.sql" | "down.sql"; readonly migrationId: string; readonly projectId: string; readonly revision: number }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: MigrationBundleFile
  }
  getCluster: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Cluster
  }
  getClusterBootstrapSql: {
    readonly params: { readonly clusterId: string }
    readonly query: { readonly database?: readonly string[]; readonly environment?: string; readonly ledgers?: ReadonlyArray<"supabase" | "drizzle" | "applied_migrations">; readonly project?: string; readonly roles?: "all" | "observer" }
    readonly body: never
    readonly response: ClusterBootstrapSql
  }
  getClusterRetirement: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: RetirementPreflight
  }
  getCurrentCredential: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: CallerCredential
  }
  getDatabaseAccess: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: DatabaseAccess
  }
  getFindingSummary: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: FindingSummary
  }
  getFleet: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Fleet
  }
  getIdentity: {
    readonly params: { readonly identityId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Identity
  }
  getIdentityAvatar: {
    readonly params: { readonly identityId: string }
    readonly query: { readonly v: string }
    readonly body: never
    readonly response: void
  }
  getIdentityResponsibilities: {
    readonly params: { readonly identityId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Responsibilities
  }
  getImportReport: {
    readonly params: { readonly importReportId: string; readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: ImportReport
  }
  getInstallation: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Installation
  }
  getInstallationHealth: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: InstallationHealth
  }
  getLockGraph: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: LockGraph
  }
  getMe: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Me
  }
  getMigrationStream: {
    readonly params: { readonly projectId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: MigrationStream
  }
  getMyBreakGlassAvailability: {
    readonly params: Record<string, never>
    readonly query: { readonly plan?: string; readonly target?: string }
    readonly body: never
    readonly response: BreakGlassAvailability
  }
  getNode: {
    readonly params: { readonly nodeId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: NodeStatus
  }
  getOAuthClient: {
    readonly params: { readonly oauthClientId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: OAuthClient
  }
  getObservationCost: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: ObservationCost
  }
  getOperation: {
    readonly params: { readonly operationId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: OperationRead
  }
  getPlan: {
    readonly params: { readonly planId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: PlanRead
  }
  getPolicySettings: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: PolicySettings
  }
  getProduct: {
    readonly params: { readonly productId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Product
  }
  getProject: {
    readonly params: { readonly projectId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Project
  }
  getProjectExecutionRoles: {
    readonly params: { readonly projectId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: ProjectExecutionRoles
  }
  getQueryStats: {
    readonly params: { readonly target: string }
    readonly query: { readonly from?: string; readonly limit?: number; readonly order?: "total_time" | "mean_time" | "calls" | "io"; readonly to?: string }
    readonly body: never
    readonly response: QueryStats
  }
  getRawStatement: {
    readonly params: { readonly digest: string }
    readonly query: { readonly backendStart?: string; readonly pid?: number; readonly target: string }
    readonly body: never
    readonly response: RawStatement
  }
  getRelationAccess: {
    readonly params: { readonly qualifiedName: string; readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: RelationAccess
  }
  getRestoreRunbook: {
    readonly params: { readonly clusterId: string }
    readonly query: { readonly repository: string }
    readonly body: never
    readonly response: RestoreRunbook
  }
  getRole: {
    readonly params: { readonly roleId: RoleId }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Role
  }
  getRoleAccess: {
    readonly params: { readonly role: string; readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: RoleAccess
  }
  getRoleLimits: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: RoleLimits
  }
  getSavedQuery: {
    readonly params: { readonly savedQueryId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: SavedQuery
  }
  getSchemaFingerprint: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: SchemaFingerprintResult
  }
  getSchemaObject: {
    readonly params: { readonly kind: string; readonly qualifiedName: string; readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: SchemaObject
  }
  getSchemaOverview: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: SchemaOverview
  }
  getServer: {
    readonly params: { readonly serverId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Server
  }
  getServerRetirement: {
    readonly params: { readonly serverId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: RetirementPreflight
  }
  getServiceAccount: {
    readonly params: { readonly identityId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: ServiceAccount
  }
  getStatementAdvice: {
    readonly params: { readonly pgQueryId: string; readonly target: string }
    readonly query: { readonly role?: string }
    readonly body: never
    readonly response: StatementAdvice
  }
  getStatementHistory: {
    readonly params: { readonly pgQueryId: string; readonly target: string }
    readonly query: { readonly range?: "24h" | "7d" | "30d" | "1y"; readonly role?: string }
    readonly body: never
    readonly response: StatementHistory
  }
  getStepUp: {
    readonly params: { readonly stepUpId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: StepUp
  }
  getStorageHistory: {
    readonly params: { readonly target: string }
    readonly query: { readonly range?: "30d" | "90d" | "1y" }
    readonly body: never
    readonly response: StorageHistory
  }
  getTableHistory: {
    readonly params: { readonly target: string }
    readonly query: { readonly range?: "30d" | "90d" | "1y"; readonly schema: string; readonly table: string }
    readonly body: never
    readonly response: TableHistory
  }
  getTableStats: {
    readonly params: { readonly target: string }
    readonly query: { readonly limit?: number; readonly schema?: string }
    readonly body: never
    readonly response: TableStats
  }
  getTarget: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Target
  }
  getTargetHealth: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: TargetHealthView
  }
  getTargetHealthHistory: {
    readonly params: { readonly target: string }
    readonly query: { readonly from?: string; readonly to?: string }
    readonly body: never
    readonly response: TargetHealthHistory
  }
  getTargetMigration: {
    readonly params: { readonly migrationId: string; readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: MigrationDetail
  }
  getTargetMigrations: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: MigrationStatus
  }
  ingestBundles: {
    readonly params: { readonly projectId: string }
    readonly query: Record<string, never>
    readonly body: MigrationBundleIngestRequest
    readonly response: MigrationBundleIngestResult
  }
  inspectNode: {
    readonly params: { readonly nodeId: string }
    readonly query: Record<string, never>
    readonly body: NodeInspectionRequest
    readonly response: Operation
  }
  inviteIdentity: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: {
      readonly displayName?: string
      readonly email: string
    }
    readonly response: Invitation
  }
  lintMigrations: {
    readonly params: { readonly projectId: string }
    readonly query: Record<string, never>
    readonly body: MigrationLintRequest
    readonly response: MigrationLintResult
  }
  listAccessReview: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number; readonly reach?: "production" | "all" }
    readonly body: never
    readonly response: AccessReview
  }
  listApiKeys: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number; readonly serviceAccount?: string }
    readonly body: never
    readonly response: {
      readonly items: readonly ApiKey[]
      readonly nextCursor: string | null
    }
  }
  listApprovals: {
    readonly params: Record<string, never>
    readonly query: { readonly state?: "pending" }
    readonly body: never
    readonly response: {
      readonly items: readonly ApprovalQueueItem[]
    }
  }
  listAuthorizationWindows: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: {
      readonly items: readonly AuthorizationWindow[]
    }
  }
  listBackupRepositories: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: BackupRepositoryList
  }
  listBackupRuns: {
    readonly params: { readonly clusterId: string }
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: EngineRunList
  }
  listBreakGlassGrants: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number; readonly review?: "open" | "done"; readonly reviewState?: "pending" | "due" | "overdue" | "done"; readonly state?: BreakGlassGrantState; readonly target?: string }
    readonly body: never
    readonly response: BreakGlassGrantList
  }
  listBundles: {
    readonly params: { readonly projectId: string }
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: {
      readonly items: readonly MigrationBundleSummary[]
      readonly nextCursor: string | null
    }
  }
  listClusterBackups: {
    readonly params: { readonly clusterId: string }
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: BackupCatalog
  }
  listClusterCredentials: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: {
      readonly handOver?: CredentialHandOver
      readonly items: readonly CredentialView[]
      readonly truncated: boolean
    }
  }
  listClusterDatabases: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: {
      readonly items: readonly DatabaseView[]
      readonly truncated: boolean
    }
  }
  listClusterEndpoints: {
    readonly params: { readonly clusterId: string }
    readonly query: { readonly state?: "active" | "retired" }
    readonly body: never
    readonly response: {
      readonly items: readonly EndpointView[]
      readonly truncated: boolean
    }
  }
  listClusterFindings: {
    readonly params: { readonly clusterId: string }
    readonly query: { readonly cursor?: string; readonly limit?: number; readonly state?: "open" | "resolved" | "all" }
    readonly body: never
    readonly response: {
      readonly items: readonly Finding[]
      readonly nextCursor: string | null
    }
  }
  listClusters: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: {
      readonly items: readonly Cluster[]
      readonly nextCursor: string | null
    }
  }
  listDriftChecks: {
    readonly params: { readonly target: string }
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: {
      readonly items: readonly DriftCheckSummary[]
      readonly nextCursor: string | null
    }
  }
  listDrills: {
    readonly params: { readonly clusterId: string }
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: DrillList
  }
  listEnrollmentTokens: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: EnrollmentTokenStatusList
  }
  listFindings: {
    readonly params: Record<string, never>
    readonly query: { readonly code?: string; readonly cursor?: string; readonly kind?: "drift" | "health" | "advisor" | "statements"; readonly limit?: number; readonly severity?: "info" | "warning" | "critical"; readonly state?: "open" | "resolved" | "all"; readonly target?: string }
    readonly body: never
    readonly response: {
      readonly items: readonly FleetFinding[]
      readonly nextCursor: string | null
    }
  }
  listGrants: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly identity?: string; readonly limit?: number; readonly state?: GrantState }
    readonly body: never
    readonly response: {
      readonly items: readonly Grant[]
      readonly nextCursor: string | null
    }
  }
  listIdentities: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number; readonly state?: IdentityState }
    readonly body: never
    readonly response: {
      readonly items: readonly Identity[]
      readonly nextCursor: string | null
    }
  }
  listMyBreakGlassGrants: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number; readonly state?: BreakGlassGrantState }
    readonly body: never
    readonly response: BreakGlassGrantList
  }
  listMyFactors: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: {
      readonly items: readonly AuthFactor[]
    }
  }
  listMyGrants: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: {
      readonly items: readonly Grant[]
    }
  }
  listMyNotifications: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number; readonly state?: "unacknowledged" | "all" }
    readonly body: never
    readonly response: NotificationList
  }
  listMySessions: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: {
      readonly items: readonly WebSession[]
    }
  }
  listNodeCertificates: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: NodeCertificates
  }
  listNodeJobs: {
    readonly params: { readonly nodeId: string }
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: NodeJobList
  }
  listNodeObservations: {
    readonly params: { readonly nodeId: string }
    readonly query: { readonly capability?: InspectableCapability; readonly clusterId?: string }
    readonly body: never
    readonly response: NodeObservationList
  }
  listNodes: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: {
      readonly items: readonly Node[]
      readonly nextCursor: string | null
    }
  }
  listNotificationChannels: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: NotificationChannelList
  }
  listOAuthClients: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number; readonly state?: "pending" | "active" | "rejected" | "disabled" }
    readonly body: never
    readonly response: {
      readonly items: readonly OAuthClient[]
      readonly nextCursor: string | null
    }
  }
  listOperations: {
    readonly params: Record<string, never>
    readonly query: { readonly actor?: "self" | "any"; readonly client?: string; readonly cursor?: string; readonly kind?: string; readonly limit?: number; readonly planId?: string; readonly routine?: "exclude"; readonly state?: OperationState; readonly target?: string }
    readonly body: never
    readonly response: {
      readonly items: readonly OperationRead[]
      readonly nextCursor: string | null
    }
  }
  listPlans: {
    readonly params: Record<string, never>
    readonly query: { readonly actor?: "self" | "any"; readonly client?: string; readonly cursor?: string; readonly kind?: string; readonly limit?: number; readonly state?: PlanState; readonly target?: string }
    readonly body: never
    readonly response: {
      readonly items: readonly PlanRead[]
      readonly nextCursor: string | null
    }
  }
  listProductEnvironments: {
    readonly params: { readonly productId: string }
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: {
      readonly items: readonly Environment[]
      readonly nextCursor: string | null
    }
  }
  listProducts: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: {
      readonly items: readonly Product[]
      readonly nextCursor: string | null
    }
  }
  listProjects: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number; readonly product?: string }
    readonly body: never
    readonly response: {
      readonly items: readonly Project[]
      readonly nextCursor: string | null
    }
  }
  listQueryHistory: {
    readonly params: { readonly target: string }
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: QueryHistory
  }
  listRestores: {
    readonly params: { readonly clusterId: string }
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: RestoreList
  }
  listRoleBindings: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly identity?: string; readonly limit?: number; readonly state?: "active" | "revoked" }
    readonly body: never
    readonly response: {
      readonly items: readonly RoleBinding[]
      readonly nextCursor: string | null
    }
  }
  listRoles: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: {
      readonly items: readonly Role[]
    }
  }
  listSavedQueries: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number; readonly target?: string }
    readonly body: never
    readonly response: SavedQueryList
  }
  listSchemaObjects: {
    readonly params: { readonly target: string }
    readonly query: { readonly cursor?: string; readonly kinds?: readonly string[]; readonly limit?: number; readonly parent?: string; readonly q?: string; readonly schema?: string }
    readonly body: never
    readonly response: SchemaObjectList
  }
  listServers: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly limit?: number }
    readonly body: never
    readonly response: {
      readonly items: readonly Server[]
      readonly nextCursor: string | null
    }
  }
  listServiceAccounts: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly leftBehind?: "only"; readonly limit?: number }
    readonly body: never
    readonly response: {
      readonly items: readonly ServiceAccount[]
      readonly nextCursor: string | null
    }
  }
  listSessions: {
    readonly params: { readonly target: string }
    readonly query: { readonly application?: string; readonly limit?: number; readonly minAgeSeconds?: number; readonly state?: string }
    readonly body: never
    readonly response: SessionList
  }
  listTargetFindings: {
    readonly params: { readonly target: string }
    readonly query: { readonly cursor?: string; readonly includeResolved?: boolean; readonly kind?: "drift" | "health"; readonly limit?: number; readonly severity?: "info" | "warning" | "critical" }
    readonly body: never
    readonly response: {
      readonly items: readonly Finding[]
      readonly nextCursor: string | null
    }
  }
  listTargetRoles: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: PgRoleList
  }
  listTargetSettings: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: PgSettingList
  }
  listTargets: {
    readonly params: Record<string, never>
    readonly query: { readonly cursor?: string; readonly environment?: string; readonly limit?: number; readonly product?: string; readonly project?: string; readonly state?: TargetState; readonly tier?: "prod" | "nonprod" }
    readonly body: never
    readonly response: {
      readonly items: readonly TargetSummary[]
      readonly nextCursor: string | null
    }
  }
  planBackupPolicy: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: BackupPolicyBody
    readonly response: PlanView
  }
  planBackupRepositoryAdoption: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: BackupRepositoryAdoptRequest
    readonly response: PlanView
  }
  planBackupRepositoryCheck: {
    readonly params: { readonly repositoryId: string }
    readonly query: Record<string, never>
    readonly body: BackupRepositoryCheckRequest
    readonly response: PlanView
  }
  planBackupRepositoryOfflineKeyAttestation: {
    readonly params: { readonly repositoryId: string }
    readonly query: Record<string, never>
    readonly body: BackupRepositoryOfflineKeyAttestRequest
    readonly response: PlanView
  }
  planBackupRepositoryOwnership: {
    readonly params: { readonly repositoryId: string }
    readonly query: Record<string, never>
    readonly body: BackupRepositoryOwnershipRequest
    readonly response: PlanView
  }
  planBackupRepositoryRetirement: {
    readonly params: { readonly repositoryId: string }
    readonly query: Record<string, never>
    readonly body: BackupRepositoryRetireRequest
    readonly response: PlanView
  }
  planBackupRun: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: {
      readonly kind: "full" | "differential" | "incremental" | "logical"
      readonly repositoryId: string
    }
    readonly response: PlanView
  }
  planBaseline: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: BaselinePlanRequest
    readonly response: PlanView
  }
  planClusterAgentAdoption: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: ClusterAgentAdoptionRequest
    readonly response: PlanView
  }
  planClusterConfirmation: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: ClusterConfirmRequest
    readonly response: PlanView
  }
  planClusterDeclaredTier: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: ClusterDeclaredTierRequest
    readonly response: PlanView
  }
  planClusterMemoryLimit: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: ClusterMemoryLimitRequest
    readonly response: PlanView
  }
  planClusterRegistration: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: ClusterRegisterRequest
    readonly response: PlanView
  }
  planClusterRetirement: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: ClusterRetireRequest
    readonly response: PlanView
  }
  planCredentialRotation: {
    readonly params: { readonly clusterId: string; readonly role: AccessRole }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: PlanView
  }
  planDatabaseRegistration: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: DatabaseRegisterRequest
    readonly response: PlanView
  }
  planDatabaseRetirement: {
    readonly params: { readonly clusterId: string; readonly databaseId: string }
    readonly query: Record<string, never>
    readonly body: DatabaseRetireRequest
    readonly response: PlanView
  }
  planDriftAcceptance: {
    readonly params: { readonly finding: string }
    readonly query: Record<string, never>
    readonly body: DriftAcceptRequest
    readonly response: PlanView
  }
  planDrill: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: DrillPlanRequest
    readonly response: PlanView
  }
  planEndpoint: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: EndpointRequest
    readonly response: PlanView
  }
  planEndpointRetirement: {
    readonly params: { readonly clusterId: string; readonly endpointId: string }
    readonly query: Record<string, never>
    readonly body: EndpointRetireRequest
    readonly response: PlanView
  }
  planEnvironment: {
    readonly params: { readonly productId: string }
    readonly query: Record<string, never>
    readonly body: EnvironmentCreateRequest
    readonly response: PlanView
  }
  planEnvironmentChange: {
    readonly params: { readonly environmentId: string; readonly productId: string }
    readonly query: Record<string, never>
    readonly body: EnvironmentChangeRequest
    readonly response: PlanView
  }
  planExecutionRoleBindings: {
    readonly params: { readonly environmentId: string; readonly projectId: string }
    readonly query: Record<string, never>
    readonly body: ExecutionRoleBindingsRequest
    readonly response: PlanView
  }
  planExecutionRoleException: {
    readonly params: { readonly environmentId: string; readonly projectId: string }
    readonly query: Record<string, never>
    readonly body: ExecutionRoleExceptionDeclareRequest
    readonly response: PlanView
  }
  planExecutionRoleExceptionRevocation: {
    readonly params: { readonly exceptionId: string; readonly projectId: string }
    readonly query: Record<string, never>
    readonly body: ExecutionRoleExceptionRevokeRequest
    readonly response: PlanView
  }
  planForceRelease: {
    readonly params: { readonly operationId: string }
    readonly query: Record<string, never>
    readonly body: {
      readonly outcome: "applied" | "not_applied" | "unknown"
      readonly reason: string
    }
    readonly response: PlanView
  }
  planIdentityEnable: {
    readonly params: { readonly identityId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: PlanView
  }
  planIdentityErasure: {
    readonly params: { readonly identityId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: PlanView
  }
  planImportAnalysis: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: ImportAnalysisRequest
    readonly response: PlanView
  }
  planLedgerReconcile: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: LedgerReconcileRequest
    readonly response: PlanView
  }
  planMigrationResume: {
    readonly params: { readonly migrationId: string; readonly target: string }
    readonly query: Record<string, never>
    readonly body: MigrationResumeRequest
    readonly response: PlanView
  }
  planMigrationRollback: {
    readonly params: { readonly migrationId: string; readonly target: string }
    readonly query: Record<string, never>
    readonly body: MigrationRollbackRequest
    readonly response: PlanView
  }
  planMigrations: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: MigrationPlanRequest
    readonly response: PlanView
  }
  planNodeAgentUpdate: {
    readonly params: { readonly nodeId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: PlanView
  }
  planNodeConfigUpdate: {
    readonly params: { readonly nodeId: string }
    readonly query: Record<string, never>
    readonly body: NodeConfigUpdateRequest
    readonly response: PlanView
  }
  planNodeDecommissioning: {
    readonly params: { readonly nodeId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: PlanView
  }
  planNodeEnrollment: {
    readonly params: { readonly serverId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: PlanView
  }
  planNodeOperation: {
    readonly params: { readonly nodeId: string }
    readonly query: Record<string, never>
    readonly body: NodePlanRequest
    readonly response: PlanView
  }
  planNodeRevocation: {
    readonly params: { readonly nodeId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: PlanView
  }
  planNotificationChannel: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: NotificationChannelCreateRequest
    readonly response: PlanView
  }
  planNotificationChannelChange: {
    readonly params: { readonly channel: string }
    readonly query: Record<string, never>
    readonly body: NotificationChannelChangeRequest
    readonly response: PlanView
  }
  planPolicySettings: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: {
      readonly params: {
        readonly [key: string]: JsonValue
      }
      readonly ruleId: string
      readonly scopeId: string
      readonly scopeKind: "installation" | "product" | "project" | "environment" | "target"
    }
    readonly response: PlanView
  }
  planProduct: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: ProductCreateRequest
    readonly response: PlanView
  }
  planProject: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: ProjectCreateRequest
    readonly response: PlanView
  }
  planProjectChange: {
    readonly params: { readonly projectId: string }
    readonly query: Record<string, never>
    readonly body: ProjectChangeRequest
    readonly response: PlanView
  }
  planRestore: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: RestorePlanRequest
    readonly response: PlanView
  }
  planRestoreDiscard: {
    readonly params: { readonly clusterId: string; readonly restoreId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: PlanView
  }
  planRevisionPurge: {
    readonly params: { readonly projectId: string }
    readonly query: Record<string, never>
    readonly body: {
      readonly reason: string
    }
    readonly response: PlanView
  }
  planRoleBinding: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: {
      readonly identityId: string
      readonly purpose?: "incident"
      readonly reason?: string
      readonly roleId: RoleId
      readonly scope: BindingScope
      readonly validForMinutes?: number
    }
    readonly response: PlanView
  }
  planRoleBindingRemoval: {
    readonly params: { readonly bindingId: string }
    readonly query: Record<string, never>
    readonly body: never
    readonly response: PlanView
  }
  planServer: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: ServerCreateRequest
    readonly response: PlanView
  }
  planServerRetirement: {
    readonly params: { readonly serverId: string }
    readonly query: Record<string, never>
    readonly body: ServerRetireRequest
    readonly response: PlanView
  }
  planSessionTermination: {
    readonly params: { readonly pid: number; readonly target: string }
    readonly query: Record<string, never>
    readonly body: ConnectionTerminateRequest
    readonly response: PlanView
  }
  planTargetDecommission: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: TargetStateChangeRequest
    readonly response: PlanView
  }
  planTargetRegistration: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: TargetRegisterRequest
    readonly response: PlanView
  }
  planTargetResumption: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: TargetStateChangeRequest
    readonly response: PlanView
  }
  planTargetSuspension: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: TargetStateChangeRequest
    readonly response: PlanView
  }
  previewAuthorizationWindow: {
    readonly params: Record<string, never>
    readonly query: { readonly plans: string }
    readonly body: never
    readonly response: PlanSetImpact
  }
  previewRestore: {
    readonly params: { readonly target: string }
    readonly query: { readonly at?: string; readonly backup?: string; readonly repository: string }
    readonly body: never
    readonly response: RestorePreview
  }
  recordOfflineDrill: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: OfflineDrillRecordRequest
    readonly response: Drill
  }
  refreshBackupCatalog: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: Operation
  }
  refreshOAuthClientMetadata: {
    readonly params: { readonly oauthClientId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: OAuthClient
  }
  registerCimdClient: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: CimdClientRequest
    readonly response: OAuthClient
  }
  registerServiceAccountClient: {
    readonly params: { readonly identityId: string }
    readonly query: Record<string, never>
    readonly body: ServiceClientKeysRequest
    readonly response: OAuthClient
  }
  reissueInvitation: {
    readonly params: { readonly identityId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: Invitation
  }
  rejectOAuthClient: {
    readonly params: { readonly oauthClientId: string }
    readonly query: Record<string, never>
    readonly body: ClientDecisionReason
    readonly response: OAuthClient
  }
  rejectOperation: {
    readonly params: { readonly operationId: string }
    readonly query: Record<string, never>
    readonly body: ApprovalRejectRequest
    readonly response: Approval
  }
  replaceServiceAccountClientKeys: {
    readonly params: { readonly identityId: string }
    readonly query: Record<string, never>
    readonly body: ServiceClientKeysRequest
    readonly response: OAuthClient
  }
  requestStepUp: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: StepUpRequest
    readonly response: StepUp
  }
  retryOperationVerification: {
    readonly params: { readonly operationId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: Operation
  }
  revealEnrollmentToken: {
    readonly params: { readonly tokenId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: EnrollmentTokenReveal
  }
  reviewBreakGlassGrant: {
    readonly params: { readonly grant: string }
    readonly query: Record<string, never>
    readonly body: BreakGlassReviewRequest
    readonly response: BreakGlassGrantRecord
  }
  revokeAllBreakGlassGrants: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: BreakGlassRevokeAllRequest
    readonly response: BreakGlassRevokeAllResult
  }
  revokeApiKey: {
    readonly params: { readonly keyId: string }
    readonly query: Record<string, never>
    readonly body: RevokeRequest
    readonly response: RevokeResult
  }
  revokeAuthorizationWindow: {
    readonly params: { readonly windowId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: AuthorizationWindow
  }
  revokeBreakGlassGrant: {
    readonly params: { readonly grant: string }
    readonly query: Record<string, never>
    readonly body: BreakGlassRevokeRequest
    readonly response: BreakGlassGrantRecord
  }
  revokeGrant: {
    readonly params: { readonly grantId: string }
    readonly query: Record<string, never>
    readonly body: RevokeRequest
    readonly response: RevokeResult
  }
  revokeMyBreakGlassGrant: {
    readonly params: { readonly grant: string }
    readonly query: Record<string, never>
    readonly body: BreakGlassRevokeRequest
    readonly response: BreakGlassGrantRecord
  }
  revokeMyGrant: {
    readonly params: { readonly grantId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: RevokeResult
  }
  revokeMyOtherSessions: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: SessionRevokeResult
  }
  revokeMySession: {
    readonly params: { readonly sessionId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: SessionRevokeResult
  }
  runAdvisors: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: AdvisorRunRequest
    readonly response: AdvisorRun
  }
  runDriftCheck: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: DriftCheck
  }
  runQuery: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: QueryRequest
    readonly response: QueryResult
  }
  searchAuditEvents: {
    readonly params: Record<string, never>
    readonly query: { readonly action?: string; readonly actor?: "self" | "any"; readonly client?: string; readonly cursor?: string; readonly from?: string; readonly grant?: string; readonly identity?: string; readonly limit?: number; readonly result?: "succeeded" | "failed" | "denied"; readonly target?: string; readonly to?: string }
    readonly body: never
    readonly response: {
      readonly items: readonly AuditEvent[]
      readonly nextCursor: string | null
    }
  }
  searchSchema: {
    readonly params: { readonly target: string }
    readonly query: { readonly cursor?: string; readonly kinds?: readonly string[]; readonly limit?: number; readonly q: string }
    readonly body: never
    readonly response: {
      readonly items: readonly SchemaObjectRef[]
      readonly nextCursor: string | null
    }
  }
  setMyAvatar: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: never
    readonly response: Profile
  }
  submitClusterCredential: {
    readonly params: { readonly clusterId: string; readonly role: AccessRole }
    readonly query: Record<string, never>
    readonly body: CredentialSubmission
    readonly response: CredentialView
  }
  submitRoleVerifier: {
    readonly params: { readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: RoleVerifierSubmission
    readonly response: PlanView
  }
  updateMyProfile: {
    readonly params: Record<string, never>
    readonly query: Record<string, never>
    readonly body: ProfileUpdateRequest
    readonly response: Profile
  }
  updateSavedQuery: {
    readonly params: { readonly savedQueryId: string }
    readonly query: Record<string, never>
    readonly body: SavedQueryUpdateRequest
    readonly response: SavedQuery
  }
  validateMigrations: {
    readonly params: { readonly target: string }
    readonly query: Record<string, never>
    readonly body: MigrationValidateRequest
    readonly response: MigrationValidation
  }
  verifyBackup: {
    readonly params: { readonly backupId: string; readonly clusterId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: Operation
  }
  verifyMigration: {
    readonly params: { readonly migrationId: string; readonly target: string }
    readonly query: Record<string, never>
    readonly body: MigrationVerifyRequest
    readonly response: Operation
  }
  withdrawPlan: {
    readonly params: { readonly planId: string }
    readonly query: Record<string, never>
    readonly body: Record<string, never>
    readonly response: PlanView
  }
}

/** The operations at runtime: method, path template, success status, wave, action and body shape. */
export const OPERATIONS = {
  acknowledgeMyNotification: { method: "POST", path: "/me/notifications/{notification}/acknowledge", status: 200, wave: "M-BG", action: "me.notifications.acknowledge", shape: "object" },
  activateBreakGlass: { method: "POST", path: "/targets/{target}/break-glass-grants", status: 201, wave: "6", action: "breakglass.activate", shape: "object" },
  activateBreakGlassOnTargets: { method: "POST", path: "/break-glass-activations", status: 201, wave: "6", action: "breakglass.activate", shape: "object" },
  applyPlan: { method: "POST", path: "/plans/{planId}/apply", status: 202, wave: "2", action: "plan.apply", shape: "object" },
  approvalImpact: { method: "GET", path: "/approvals/impact", status: 200, wave: "3A", action: "approval.impact", shape: "object" },
  approveOAuthClient: { method: "POST", path: "/oauth-clients/{oauthClientId}/approve", status: 200, wave: "3B", action: "oauth.client.approve", shape: "object" },
  approveOperation: { method: "POST", path: "/approvals/{operationId}/approve", status: 200, wave: "3A", action: "approval.approve", shape: "object" },
  approveOperationBatch: { method: "POST", path: "/approvals/batch-approve", status: 200, wave: "3A", action: "approval.approve_batch", shape: "object" },
  cancelOperation: { method: "POST", path: "/operations/{operationId}/cancel", status: 200, wave: "6", action: "operation.cancel", shape: "object" },
  cancelQuery: { method: "POST", path: "/targets/{target}/queries/{queryId}/cancel", status: 200, wave: "7", action: "query.cancel", shape: "object" },
  cancelSessionQuery: { method: "POST", path: "/targets/{target}/sessions/{pid}/cancel", status: 202, wave: "9", action: "connections.cancel", shape: "object" },
  cancelStepUp: { method: "POST", path: "/step-ups/{stepUpId}/cancel", status: 200, wave: "6", action: "step_up.cancel", shape: "object" },
  changeServiceAccountResponsible: { method: "POST", path: "/service-accounts/{identityId}/responsible", status: 200, wave: "3B", action: "service_account.responsible.change", shape: "object" },
  checkScratchTarget: { method: "GET", path: "/targets/{target}/migrations/scratch-check", status: 200, wave: "9", action: "migration.import.scratch_check", shape: "object" },
  checkScratchTargetForFiles: { method: "POST", path: "/targets/{target}/migrations/scratch-check", status: 200, wave: "9", action: "migration.import.scratch_check", shape: "object" },
  classifySql: { method: "POST", path: "/sql/classifications", status: 200, wave: "8", action: "sql.classify", shape: "object" },
  confirmStepUp: { method: "POST", path: "/step-ups/{stepUpId}/confirm", status: 200, wave: "6", action: "step_up.confirm", shape: "object" },
  createApiKey: { method: "POST", path: "/service-accounts/{identityId}/api-keys", status: 201, wave: "3B", action: "api_key.create", shape: "object" },
  createAuthorizationWindow: { method: "POST", path: "/authorization-windows", status: 201, wave: "3A", action: "authorization_window.create", shape: "object" },
  createDatabaseAccessComparison: { method: "POST", path: "/access-comparisons", status: 200, wave: "M", action: "database_access.get", shape: "object" },
  createMachineGrant: { method: "POST", path: "/service-accounts/{identityId}/grants", status: 201, wave: "3B", action: "service_account.grant.create", shape: "object" },
  createSavedQuery: { method: "POST", path: "/saved-queries", status: 201, wave: "8", action: "saved_query.create", shape: "object" },
  createSchemaDiff: { method: "POST", path: "/schema-diffs", status: 200, wave: "4", action: "schema.diff", shape: "object" },
  createServiceAccount: { method: "POST", path: "/service-accounts", status: 201, wave: "3B", action: "service_account.create", shape: "object" },
  decideImportItem: { method: "POST", path: "/targets/{target}/import-reports/{importReportId}/items/{itemId}/decision", status: 200, wave: "6", action: "migration.import.decide", shape: "object" },
  deleteMyAvatar: { method: "DELETE", path: "/me/avatar", status: 200, wave: "8", action: "me.avatar.delete", shape: "object" },
  deleteSavedQuery: { method: "DELETE", path: "/saved-queries/{savedQueryId}", status: 200, wave: "8", action: "saved_query.delete", shape: "object" },
  disableIdentity: { method: "POST", path: "/identities/{identityId}/disable", status: 200, wave: "3A", action: "access.identity.disable", shape: "object" },
  disableOAuthClient: { method: "POST", path: "/oauth-clients/{oauthClientId}/disable", status: 200, wave: "3B", action: "oauth.client.disable", shape: "object" },
  discardBundle: { method: "POST", path: "/projects/{projectId}/bundles/{migrationId}/discard", status: 200, wave: "M", action: "migration.bundle.discard", shape: "object" },
  explainQuery: { method: "POST", path: "/targets/{target}/explain", status: 200, wave: "7", action: "query.explain", shape: "object" },
  exportAuditEvents: { method: "GET", path: "/audit-events/export", status: 200, wave: "8", action: "audit.export", shape: "none" },
  getActivityHistory: { method: "GET", path: "/targets/{target}/activity-history", status: 200, wave: "4", action: "session.list", shape: "object" },
  getAuditChain: { method: "GET", path: "/audit-events/chain", status: 200, wave: "8", action: "audit.chain.get", shape: "object" },
  getBackupOverview: { method: "GET", path: "/backups/overview", status: 200, wave: "9", action: "backup.overview", shape: "object" },
  getBackupPolicy: { method: "GET", path: "/clusters/{clusterId}/backup-policy", status: 200, wave: "9", action: "backup.policy.get", shape: "object" },
  getBreakGlassGrant: { method: "GET", path: "/break-glass-grants/{grant}", status: 200, wave: "M-BG", action: "breakglass.read", shape: "object" },
  getBundle: { method: "GET", path: "/projects/{projectId}/bundles/{migrationId}", status: 200, wave: "6", action: "migration.bundle.get", shape: "object" },
  getBundleFile: { method: "GET", path: "/projects/{projectId}/bundles/{migrationId}/revisions/{revision}/files/{file}", status: 200, wave: "6", action: "migration.bundle.get", shape: "object" },
  getCluster: { method: "GET", path: "/clusters/{clusterId}", status: 200, wave: "4", action: "cluster.get", shape: "object" },
  getClusterBootstrapSql: { method: "GET", path: "/clusters/{clusterId}/bootstrap-sql", status: 200, wave: "4", action: "cluster.bootstrap_sql.get", shape: "object" },
  getClusterRetirement: { method: "GET", path: "/clusters/{clusterId}/retirement", status: 200, wave: "9", action: "registry.cluster.retirement.get", shape: "object" },
  getCurrentCredential: { method: "GET", path: "/me/credential", status: 200, wave: "M", action: "credential.current.get", shape: "object" },
  getDatabaseAccess: { method: "GET", path: "/targets/{target}/access", status: 200, wave: "M", action: "database_access.get", shape: "object" },
  getFindingSummary: { method: "GET", path: "/findings/summary", status: 200, wave: "9", action: "finding.summary", shape: "object" },
  getFleet: { method: "GET", path: "/fleet", status: 200, wave: "8", action: "fleet.get", shape: "object" },
  getIdentity: { method: "GET", path: "/identities/{identityId}", status: 200, wave: "3A", action: "identity.get", shape: "object" },
  getIdentityAvatar: { method: "GET", path: "/identities/{identityId}/avatar", status: 200, wave: "8", action: "identity.avatar.get", shape: "none" },
  getIdentityResponsibilities: { method: "GET", path: "/identities/{identityId}/responsibilities", status: 200, wave: "3A", action: "access.identity.responsibilities.get", shape: "object" },
  getImportReport: { method: "GET", path: "/targets/{target}/import-reports/{importReportId}", status: 200, wave: "6", action: "migration.import.report.get", shape: "object" },
  getInstallation: { method: "GET", path: "/installation", status: 200, wave: "2", action: "installation.get", shape: "object" },
  getInstallationHealth: { method: "GET", path: "/installation/health", status: 200, wave: "2", action: "installation.health.get", shape: "object" },
  getLockGraph: { method: "GET", path: "/targets/{target}/locks", status: 200, wave: "4", action: "lock.list", shape: "object" },
  getMe: { method: "GET", path: "/me", status: 200, wave: "3A", action: "me.get", shape: "object" },
  getMigrationStream: { method: "GET", path: "/projects/{projectId}/migrations", status: 200, wave: "6", action: "migration.stream.get", shape: "object" },
  getMyBreakGlassAvailability: { method: "GET", path: "/me/break-glass-availability", status: 200, wave: "M-BG", action: "me.breakglass.availability", shape: "object" },
  getNode: { method: "GET", path: "/nodes/{nodeId}", status: 200, wave: "5", action: "node.get", shape: "object" },
  getOAuthClient: { method: "GET", path: "/oauth-clients/{oauthClientId}", status: 200, wave: "3B", action: "oauth.client.get", shape: "object" },
  getObservationCost: { method: "GET", path: "/targets/{target}/observation-cost", status: 200, wave: "9", action: "query_stats.list", shape: "object" },
  getOperation: { method: "GET", path: "/operations/{operationId}", status: 200, wave: "2", action: "operation.get", shape: "object" },
  getPlan: { method: "GET", path: "/plans/{planId}", status: 200, wave: "2", action: "plan.get", shape: "object" },
  getPolicySettings: { method: "GET", path: "/policy-settings", status: 200, wave: "3A", action: "policy_settings.get", shape: "object" },
  getProduct: { method: "GET", path: "/products/{productId}", status: 200, wave: "4", action: "product.get", shape: "object" },
  getProject: { method: "GET", path: "/projects/{projectId}", status: 200, wave: "4", action: "project.get", shape: "object" },
  getProjectExecutionRoles: { method: "GET", path: "/projects/{projectId}/execution-roles", status: 200, wave: "9", action: "project.execution_roles.get", shape: "object" },
  getQueryStats: { method: "GET", path: "/targets/{target}/query-stats", status: 200, wave: "9", action: "query_stats.list", shape: "object" },
  getRawStatement: { method: "GET", path: "/statements/{digest}/raw", status: 200, wave: "8", action: "statement.raw.get", shape: "object" },
  getRelationAccess: { method: "GET", path: "/targets/{target}/access/relations/{qualifiedName}", status: 200, wave: "M", action: "database_access.get", shape: "object" },
  getRestoreRunbook: { method: "GET", path: "/clusters/{clusterId}/restore-runbook", status: 200, wave: "9", action: "restore.runbook.get", shape: "object" },
  getRole: { method: "GET", path: "/roles/{roleId}", status: 200, wave: "3A", action: "role.get", shape: "object" },
  getRoleAccess: { method: "GET", path: "/targets/{target}/access/roles/{role}", status: 200, wave: "M", action: "database_access.get", shape: "object" },
  getRoleLimits: { method: "GET", path: "/targets/{target}/role-limits", status: 200, wave: "M", action: "pg_role.list", shape: "object" },
  getSavedQuery: { method: "GET", path: "/saved-queries/{savedQueryId}", status: 200, wave: "8", action: "saved_query.get", shape: "object" },
  getSchemaFingerprint: { method: "GET", path: "/targets/{target}/schema/fingerprint", status: 200, wave: "4", action: "schema.fingerprint.get", shape: "object" },
  getSchemaObject: { method: "GET", path: "/targets/{target}/schema/objects/{kind}/{qualifiedName}", status: 200, wave: "4", action: "schema.object.get", shape: "object" },
  getSchemaOverview: { method: "GET", path: "/targets/{target}/schema", status: 200, wave: "4", action: "schema.overview.get", shape: "object" },
  getServer: { method: "GET", path: "/servers/{serverId}", status: 200, wave: "4", action: "server.get", shape: "object" },
  getServerRetirement: { method: "GET", path: "/servers/{serverId}/retirement", status: 200, wave: "9", action: "registry.server.retirement.get", shape: "object" },
  getServiceAccount: { method: "GET", path: "/service-accounts/{identityId}", status: 200, wave: "3B", action: "service_account.get", shape: "object" },
  getStatementAdvice: { method: "GET", path: "/targets/{target}/query-stats/{pgQueryId}/advice", status: 200, wave: "9", action: "query_stats.list", shape: "object" },
  getStatementHistory: { method: "GET", path: "/targets/{target}/query-stats/{pgQueryId}/history", status: 200, wave: "9", action: "query_stats.list", shape: "object" },
  getStepUp: { method: "GET", path: "/step-ups/{stepUpId}", status: 200, wave: "6", action: "step_up.get", shape: "object" },
  getStorageHistory: { method: "GET", path: "/targets/{target}/storage-history", status: 200, wave: "9", action: "table_stats.list", shape: "object" },
  getTableHistory: { method: "GET", path: "/targets/{target}/storage-history/table", status: 200, wave: "9", action: "table_stats.list", shape: "object" },
  getTableStats: { method: "GET", path: "/targets/{target}/table-stats", status: 200, wave: "9", action: "table_stats.list", shape: "object" },
  getTarget: { method: "GET", path: "/targets/{target}", status: 200, wave: "4", action: "target.get", shape: "object" },
  getTargetHealth: { method: "GET", path: "/targets/{target}/health", status: 200, wave: "4", action: "target.health.get", shape: "object" },
  getTargetHealthHistory: { method: "GET", path: "/targets/{target}/health/history", status: 200, wave: "8", action: "target.health.history.get", shape: "object" },
  getTargetMigration: { method: "GET", path: "/targets/{target}/migrations/{migrationId}", status: 200, wave: "6", action: "migration.get", shape: "object" },
  getTargetMigrations: { method: "GET", path: "/targets/{target}/migrations", status: 200, wave: "6", action: "migration.status.get", shape: "object" },
  ingestBundles: { method: "POST", path: "/projects/{projectId}/bundles", status: 200, wave: "6", action: "migration.bundle.ingest", shape: "object" },
  inspectNode: { method: "POST", path: "/nodes/{nodeId}/inspections", status: 202, wave: "5", action: "node.inspect", shape: "object" },
  inviteIdentity: { method: "POST", path: "/identities", status: 201, wave: "3A", action: "access.identity.invite", shape: "object" },
  lintMigrations: { method: "POST", path: "/projects/{projectId}/migrations/lint", status: 200, wave: "6", action: "migration.lint", shape: "object" },
  listAccessReview: { method: "GET", path: "/access-review", status: 200, wave: "M", action: "access_review.list", shape: "paged" },
  listApiKeys: { method: "GET", path: "/api-keys", status: 200, wave: "3B", action: "api_key.list", shape: "paged" },
  listApprovals: { method: "GET", path: "/approvals", status: 200, wave: "3A", action: "approval.list", shape: "object" },
  listAuthorizationWindows: { method: "GET", path: "/authorization-windows", status: 200, wave: "3A", action: "authorization_window.list", shape: "object" },
  listBackupRepositories: { method: "GET", path: "/clusters/{clusterId}/backup-repositories", status: 200, wave: "9", action: "backup.repository.list", shape: "object" },
  listBackupRuns: { method: "GET", path: "/clusters/{clusterId}/backup-runs", status: 200, wave: "9", action: "backup.run.list", shape: "object" },
  listBreakGlassGrants: { method: "GET", path: "/break-glass-grants", status: 200, wave: "8", action: "breakglass.list", shape: "paged" },
  listBundles: { method: "GET", path: "/projects/{projectId}/bundles", status: 200, wave: "6", action: "migration.bundle.get", shape: "paged" },
  listClusterBackups: { method: "GET", path: "/clusters/{clusterId}/backups", status: 200, wave: "9", action: "backup.list", shape: "object" },
  listClusterCredentials: { method: "GET", path: "/clusters/{clusterId}/credentials", status: 200, wave: "4", action: "credential.list", shape: "object" },
  listClusterDatabases: { method: "GET", path: "/clusters/{clusterId}/databases", status: 200, wave: "4", action: "database.list", shape: "object" },
  listClusterEndpoints: { method: "GET", path: "/clusters/{clusterId}/endpoints", status: 200, wave: "4", action: "endpoint.list", shape: "object" },
  listClusterFindings: { method: "GET", path: "/clusters/{clusterId}/findings", status: 200, wave: "9", action: "cluster.finding.list", shape: "paged" },
  listClusters: { method: "GET", path: "/clusters", status: 200, wave: "4", action: "cluster.list", shape: "paged" },
  listDriftChecks: { method: "GET", path: "/targets/{target}/drift-checks", status: 200, wave: "4", action: "target.finding.list", shape: "paged" },
  listDrills: { method: "GET", path: "/clusters/{clusterId}/drills", status: 200, wave: "9", action: "restore.list", shape: "object" },
  listEnrollmentTokens: { method: "GET", path: "/enrollment-tokens", status: 200, wave: "M", action: "node.enrollment_token.list", shape: "object" },
  listFindings: { method: "GET", path: "/findings", status: 200, wave: "8", action: "finding.list", shape: "paged" },
  listGrants: { method: "GET", path: "/grants", status: 200, wave: "3B", action: "oauth.grant.list", shape: "paged" },
  listIdentities: { method: "GET", path: "/identities", status: 200, wave: "3A", action: "identity.list", shape: "paged" },
  listMyBreakGlassGrants: { method: "GET", path: "/me/break-glass-grants", status: 200, wave: "M-BG", action: "me.breakglass.list", shape: "paged" },
  listMyFactors: { method: "GET", path: "/me/factors", status: 200, wave: "3A", action: "auth.factor.list", shape: "object" },
  listMyGrants: { method: "GET", path: "/me/grants", status: 200, wave: "3B", action: "oauth.grant.list_own", shape: "object" },
  listMyNotifications: { method: "GET", path: "/me/notifications", status: 200, wave: "M-BG", action: "me.notifications.list", shape: "paged" },
  listMySessions: { method: "GET", path: "/me/sessions", status: 200, wave: "3A", action: "auth.session.list", shape: "object" },
  listNodeCertificates: { method: "GET", path: "/nodes/certificates", status: 200, wave: "8", action: "node.certificate.list", shape: "object" },
  listNodeJobs: { method: "GET", path: "/nodes/{nodeId}/jobs", status: 200, wave: "8", action: "node.job.list", shape: "paged" },
  listNodeObservations: { method: "GET", path: "/nodes/{nodeId}/observations", status: 200, wave: "5", action: "node.get", shape: "object" },
  listNodes: { method: "GET", path: "/nodes", status: 200, wave: "5", action: "node.list", shape: "paged" },
  listNotificationChannels: { method: "GET", path: "/notification-channels", status: 200, wave: "M-BG", action: "notify.channel.list", shape: "object" },
  listOAuthClients: { method: "GET", path: "/oauth-clients", status: 200, wave: "3B", action: "oauth.client.list", shape: "paged" },
  listOperations: { method: "GET", path: "/operations", status: 200, wave: "2", action: "operation.list", shape: "paged" },
  listPlans: { method: "GET", path: "/plans", status: 200, wave: "6", action: "plan.list", shape: "paged" },
  listProductEnvironments: { method: "GET", path: "/products/{productId}/environments", status: 200, wave: "4", action: "environment.list", shape: "paged" },
  listProducts: { method: "GET", path: "/products", status: 200, wave: "4", action: "product.list", shape: "paged" },
  listProjects: { method: "GET", path: "/projects", status: 200, wave: "4", action: "project.list", shape: "paged" },
  listQueryHistory: { method: "GET", path: "/targets/{target}/queries/history", status: 200, wave: "8", action: "query.history.list", shape: "paged" },
  listRestores: { method: "GET", path: "/clusters/{clusterId}/restores", status: 200, wave: "9", action: "restore.list", shape: "object" },
  listRoleBindings: { method: "GET", path: "/role-bindings", status: 200, wave: "3A", action: "role_binding.list", shape: "paged" },
  listRoles: { method: "GET", path: "/roles", status: 200, wave: "3A", action: "role.list", shape: "object" },
  listSavedQueries: { method: "GET", path: "/saved-queries", status: 200, wave: "8", action: "saved_query.list", shape: "paged" },
  listSchemaObjects: { method: "GET", path: "/targets/{target}/schema/objects", status: 200, wave: "4", action: "schema.search", shape: "paged" },
  listServers: { method: "GET", path: "/servers", status: 200, wave: "4", action: "server.list", shape: "paged" },
  listServiceAccounts: { method: "GET", path: "/service-accounts", status: 200, wave: "3B", action: "service_account.list", shape: "paged" },
  listSessions: { method: "GET", path: "/targets/{target}/sessions", status: 200, wave: "4", action: "session.list", shape: "object" },
  listTargetFindings: { method: "GET", path: "/targets/{target}/findings", status: 200, wave: "4", action: "target.finding.list", shape: "paged" },
  listTargetRoles: { method: "GET", path: "/targets/{target}/roles", status: 200, wave: "M", action: "pg_role.list", shape: "object" },
  listTargetSettings: { method: "GET", path: "/targets/{target}/settings", status: 200, wave: "M", action: "pg_setting.list", shape: "object" },
  listTargets: { method: "GET", path: "/targets", status: 200, wave: "4", action: "target.list", shape: "paged" },
  planBackupPolicy: { method: "POST", path: "/clusters/{clusterId}/backup-policy", status: 201, wave: "9", action: "backup.policy.set.plan", shape: "object" },
  planBackupRepositoryAdoption: { method: "POST", path: "/clusters/{clusterId}/backup-repositories", status: 201, wave: "9", action: "backup.repository.adopt.plan", shape: "object" },
  planBackupRepositoryCheck: { method: "POST", path: "/backup-repositories/{repositoryId}/checks", status: 201, wave: "9", action: "backup.repository.record_check.plan", shape: "object" },
  planBackupRepositoryOfflineKeyAttestation: { method: "POST", path: "/backup-repositories/{repositoryId}/offline-key-attestation", status: 201, wave: "9", action: "backup.repository.attest_offline_key.plan", shape: "object" },
  planBackupRepositoryOwnership: { method: "POST", path: "/backup-repositories/{repositoryId}/ownership", status: 201, wave: "9", action: "backup.repository.ownership.plan", shape: "object" },
  planBackupRepositoryRetirement: { method: "POST", path: "/backup-repositories/{repositoryId}/retire", status: 201, wave: "9", action: "backup.repository.retire.plan", shape: "object" },
  planBackupRun: { method: "POST", path: "/clusters/{clusterId}/backup-runs", status: 201, wave: "9", action: "backup.run.plan", shape: "object" },
  planBaseline: { method: "POST", path: "/targets/{target}/migrations/baseline-plans", status: 201, wave: "6", action: "migration.baseline.plan", shape: "object" },
  planClusterAgentAdoption: { method: "POST", path: "/clusters/{clusterId}/agent-adoption", status: 201, wave: "9", action: "registry.cluster.adopt_agent.plan", shape: "object" },
  planClusterConfirmation: { method: "POST", path: "/clusters/{clusterId}/confirm", status: 201, wave: "4", action: "registry.cluster.confirm.plan", shape: "object" },
  planClusterDeclaredTier: { method: "POST", path: "/clusters/{clusterId}/declared-tier", status: 201, wave: "8", action: "registry.cluster.declare_tier.plan", shape: "object" },
  planClusterMemoryLimit: { method: "POST", path: "/clusters/{clusterId}/memory-limit", status: 201, wave: "9", action: "registry.cluster.declare_memory_limit.plan", shape: "object" },
  planClusterRegistration: { method: "POST", path: "/clusters", status: 201, wave: "4", action: "registry.cluster.register.plan", shape: "object" },
  planClusterRetirement: { method: "POST", path: "/clusters/{clusterId}/retire", status: 201, wave: "9", action: "registry.cluster.retire.plan", shape: "object" },
  planCredentialRotation: { method: "POST", path: "/clusters/{clusterId}/credentials/{role}/rotate", status: 201, wave: "5", action: "credential.rotate.plan", shape: "object" },
  planDatabaseRegistration: { method: "POST", path: "/clusters/{clusterId}/databases", status: 201, wave: "4", action: "registry.database.register.plan", shape: "object" },
  planDatabaseRetirement: { method: "POST", path: "/clusters/{clusterId}/databases/{databaseId}/retire", status: 201, wave: "9", action: "registry.database.retire.plan", shape: "object" },
  planDriftAcceptance: { method: "POST", path: "/findings/{finding}/accept", status: 201, wave: "8", action: "drift.accept.plan", shape: "object" },
  planDrill: { method: "POST", path: "/clusters/{clusterId}/drills", status: 201, wave: "9", action: "restore.drill.plan", shape: "object" },
  planEndpoint: { method: "POST", path: "/clusters/{clusterId}/endpoints", status: 201, wave: "4", action: "registry.endpoint.add.plan", shape: "object" },
  planEndpointRetirement: { method: "POST", path: "/clusters/{clusterId}/endpoints/{endpointId}/retire", status: 201, wave: "4", action: "registry.endpoint.retire.plan", shape: "object" },
  planEnvironment: { method: "POST", path: "/products/{productId}/environments", status: 201, wave: "4", action: "registry.environment.create.plan", shape: "object" },
  planEnvironmentChange: { method: "POST", path: "/products/{productId}/environments/{environmentId}/change-plans", status: 201, wave: "4", action: "registry.environment.update.plan", shape: "object" },
  planExecutionRoleBindings: { method: "POST", path: "/projects/{projectId}/environments/{environmentId}/execution-role-plans", status: 201, wave: "9", action: "registry.execution_role_binding.set.plan", shape: "object" },
  planExecutionRoleException: { method: "POST", path: "/projects/{projectId}/environments/{environmentId}/execution-role-exceptions", status: 201, wave: "9", action: "registry.execution_role_exception.declare.plan", shape: "object" },
  planExecutionRoleExceptionRevocation: { method: "POST", path: "/projects/{projectId}/execution-role-exceptions/{exceptionId}/revoke-plans", status: 201, wave: "9", action: "registry.execution_role_exception.revoke.plan", shape: "object" },
  planForceRelease: { method: "POST", path: "/operations/{operationId}/force-release", status: 201, wave: "9", action: "operation.force_release.plan", shape: "object" },
  planIdentityEnable: { method: "POST", path: "/identities/{identityId}/enable-plans", status: 201, wave: "3A", action: "access.identity.enable.plan", shape: "object" },
  planIdentityErasure: { method: "POST", path: "/identities/{identityId}/erasure-plans", status: 201, wave: "3A", action: "access.identity.erase.plan", shape: "object" },
  planImportAnalysis: { method: "POST", path: "/targets/{target}/migrations/import-analyses", status: 201, wave: "6", action: "migration.import.analyze", shape: "object" },
  planLedgerReconcile: { method: "POST", path: "/targets/{target}/ledger/reconcile-plans", status: 201, wave: "6", action: "ledger.reconcile.plan", shape: "object" },
  planMigrationResume: { method: "POST", path: "/targets/{target}/migrations/{migrationId}/resume-plans", status: 201, wave: "6", action: "migration.resume.plan", shape: "object" },
  planMigrationRollback: { method: "POST", path: "/targets/{target}/migrations/{migrationId}/rollback-plans", status: 201, wave: "6", action: "migration.rollback.plan", shape: "object" },
  planMigrations: { method: "POST", path: "/targets/{target}/migrations/plans", status: 201, wave: "6", action: "migration.plan", shape: "object" },
  planNodeAgentUpdate: { method: "POST", path: "/nodes/{nodeId}/agent-updates", status: 201, wave: "5", action: "node.agent.update.plan", shape: "object" },
  planNodeConfigUpdate: { method: "POST", path: "/nodes/{nodeId}/config-updates", status: 201, wave: "5", action: "node.config.update.plan", shape: "object" },
  planNodeDecommissioning: { method: "POST", path: "/nodes/{nodeId}/decommission", status: 201, wave: "5", action: "node.decommission.plan", shape: "object" },
  planNodeEnrollment: { method: "POST", path: "/servers/{serverId}/nodes/enroll", status: 201, wave: "5", action: "node.enroll.plan", shape: "object" },
  planNodeOperation: { method: "POST", path: "/nodes/{nodeId}/plans", status: 201, wave: "5", action: "node.plan", shape: "object" },
  planNodeRevocation: { method: "POST", path: "/nodes/{nodeId}/revoke", status: 201, wave: "5", action: "node.revoke.plan", shape: "object" },
  planNotificationChannel: { method: "POST", path: "/notification-channels", status: 201, wave: "M-BG", action: "notify.channel.create.plan", shape: "object" },
  planNotificationChannelChange: { method: "POST", path: "/notification-channels/{channel}/change-plans", status: 201, wave: "M-BG", action: "notify.channel.change.plan", shape: "object" },
  planPolicySettings: { method: "POST", path: "/policy-settings/plans", status: 201, wave: "3A", action: "access.policy_settings.update.plan", shape: "object" },
  planProduct: { method: "POST", path: "/products", status: 201, wave: "4", action: "registry.product.create.plan", shape: "object" },
  planProject: { method: "POST", path: "/projects", status: 201, wave: "4", action: "registry.project.create.plan", shape: "object" },
  planProjectChange: { method: "POST", path: "/projects/{projectId}/change-plans", status: 201, wave: "4", action: "registry.project.update.plan", shape: "object" },
  planRestore: { method: "POST", path: "/targets/{target}/restore-plans", status: 201, wave: "9", action: "restore.plan", shape: "object" },
  planRestoreDiscard: { method: "POST", path: "/clusters/{clusterId}/restores/{restoreId}/discard", status: 201, wave: "9", action: "restore.discard.plan", shape: "object" },
  planRevisionPurge: { method: "POST", path: "/projects/{projectId}/bundle-revisions/purge", status: 201, wave: "9", action: "migration.revisions.purge.plan", shape: "object" },
  planRoleBinding: { method: "POST", path: "/role-bindings", status: 201, wave: "3A", action: "access.role_binding.create.plan", shape: "object" },
  planRoleBindingRemoval: { method: "DELETE", path: "/role-bindings/{bindingId}", status: 201, wave: "3A", action: "access.role_binding.delete.plan", shape: "object" },
  planServer: { method: "POST", path: "/servers", status: 201, wave: "4", action: "registry.server.create.plan", shape: "object" },
  planServerRetirement: { method: "POST", path: "/servers/{serverId}/retire", status: 201, wave: "9", action: "registry.server.retire.plan", shape: "object" },
  planSessionTermination: { method: "POST", path: "/targets/{target}/sessions/{pid}/terminate", status: 201, wave: "9", action: "connections.terminate.plan", shape: "object" },
  planTargetDecommission: { method: "POST", path: "/targets/{target}/decommission", status: 201, wave: "4", action: "target.decommission.plan", shape: "object" },
  planTargetRegistration: { method: "POST", path: "/targets", status: 201, wave: "4", action: "target.register.plan", shape: "object" },
  planTargetResumption: { method: "POST", path: "/targets/{target}/resume", status: 201, wave: "4", action: "target.resume.plan", shape: "object" },
  planTargetSuspension: { method: "POST", path: "/targets/{target}/suspend", status: 201, wave: "4", action: "target.suspend.plan", shape: "object" },
  previewAuthorizationWindow: { method: "GET", path: "/authorization-windows/preview", status: 200, wave: "3A", action: "authorization_window.preview", shape: "object" },
  previewRestore: { method: "GET", path: "/targets/{target}/restore-preview", status: 200, wave: "9", action: "restore.preview", shape: "object" },
  recordOfflineDrill: { method: "POST", path: "/clusters/{clusterId}/drills/offline", status: 201, wave: "9", action: "restore.drill.offline.record", shape: "object" },
  refreshBackupCatalog: { method: "POST", path: "/clusters/{clusterId}/backups/refresh", status: 202, wave: "9", action: "backup.catalog.refresh", shape: "object" },
  refreshOAuthClientMetadata: { method: "POST", path: "/oauth-clients/{oauthClientId}/refresh-metadata", status: 200, wave: "3B", action: "oauth.client.refresh_metadata", shape: "object" },
  registerCimdClient: { method: "POST", path: "/oauth-clients/cimd", status: 201, wave: "3B", action: "oauth.client.register_cimd", shape: "object" },
  registerServiceAccountClient: { method: "POST", path: "/service-accounts/{identityId}/oauth-client", status: 201, wave: "3B", action: "service_account.client.register", shape: "object" },
  reissueInvitation: { method: "POST", path: "/identities/{identityId}/invitation", status: 200, wave: "3A", action: "access.invitation.reissue", shape: "object" },
  rejectOAuthClient: { method: "POST", path: "/oauth-clients/{oauthClientId}/reject", status: 200, wave: "3B", action: "oauth.client.reject", shape: "object" },
  rejectOperation: { method: "POST", path: "/approvals/{operationId}/reject", status: 200, wave: "3A", action: "approval.reject", shape: "object" },
  replaceServiceAccountClientKeys: { method: "POST", path: "/service-accounts/{identityId}/oauth-client/keys", status: 200, wave: "3B", action: "service_account.client.keys.replace", shape: "object" },
  requestStepUp: { method: "POST", path: "/step-ups", status: 201, wave: "6", action: "step_up.request", shape: "object" },
  retryOperationVerification: { method: "POST", path: "/operations/{operationId}/retry-verification", status: 202, wave: "6", action: "operation.retry_verification", shape: "object" },
  revealEnrollmentToken: { method: "POST", path: "/enrollment-tokens/{tokenId}/reveal", status: 200, wave: "5", action: "node.enrollment_token.reveal", shape: "object" },
  reviewBreakGlassGrant: { method: "POST", path: "/break-glass-grants/{grant}/review", status: 200, wave: "8", action: "breakglass.review", shape: "object" },
  revokeAllBreakGlassGrants: { method: "POST", path: "/break-glass-grants/revoke-all", status: 200, wave: "M-BG", action: "breakglass.revoke", shape: "object" },
  revokeApiKey: { method: "POST", path: "/api-keys/{keyId}/revoke", status: 200, wave: "3B", action: "api_key.revoke", shape: "object" },
  revokeAuthorizationWindow: { method: "POST", path: "/authorization-windows/{windowId}/revoke", status: 200, wave: "3A", action: "authorization_window.revoke", shape: "object" },
  revokeBreakGlassGrant: { method: "POST", path: "/break-glass-grants/{grant}/revoke", status: 200, wave: "M-BG", action: "breakglass.revoke", shape: "object" },
  revokeGrant: { method: "POST", path: "/grants/{grantId}/revoke", status: 200, wave: "3B", action: "oauth.grant.revoke", shape: "object" },
  revokeMyBreakGlassGrant: { method: "POST", path: "/me/break-glass-grants/{grant}/revoke", status: 200, wave: "M-BG", action: "breakglass.revoke_own", shape: "object" },
  revokeMyGrant: { method: "POST", path: "/me/grants/{grantId}/revoke", status: 200, wave: "3B", action: "oauth.grant.revoke_own", shape: "object" },
  revokeMyOtherSessions: { method: "POST", path: "/me/sessions/revoke-others", status: 200, wave: "3A", action: "auth.session.revoke", shape: "object" },
  revokeMySession: { method: "POST", path: "/me/sessions/{sessionId}/revoke", status: 200, wave: "3A", action: "auth.session.revoke", shape: "object" },
  runAdvisors: { method: "POST", path: "/targets/{target}/advisor-runs", status: 200, wave: "9", action: "advisor.run", shape: "object" },
  runDriftCheck: { method: "POST", path: "/targets/{target}/drift-checks", status: 201, wave: "4", action: "drift.check", shape: "object" },
  runQuery: { method: "POST", path: "/targets/{target}/queries", status: 200, wave: "7", action: "query.run", shape: "object" },
  searchAuditEvents: { method: "GET", path: "/audit-events", status: 200, wave: "2", action: "audit.search", shape: "paged" },
  searchSchema: { method: "GET", path: "/targets/{target}/schema/search", status: 200, wave: "4", action: "schema.search", shape: "paged" },
  setMyAvatar: { method: "PUT", path: "/me/avatar", status: 200, wave: "8", action: "me.avatar.set", shape: "object" },
  submitClusterCredential: { method: "POST", path: "/clusters/{clusterId}/credentials/{role}", status: 202, wave: "4", action: "registry.credential.submit", shape: "object" },
  submitRoleVerifier: { method: "POST", path: "/clusters/{clusterId}/role-verifiers", status: 201, wave: "8", action: "postgres.roles.verifier.plan", shape: "object" },
  updateMyProfile: { method: "PUT", path: "/me/profile", status: 200, wave: "8", action: "me.profile.update", shape: "object" },
  updateSavedQuery: { method: "PUT", path: "/saved-queries/{savedQueryId}", status: 200, wave: "8", action: "saved_query.update", shape: "object" },
  validateMigrations: { method: "POST", path: "/targets/{target}/migrations/validate", status: 200, wave: "M", action: "migration.validate", shape: "object" },
  verifyBackup: { method: "POST", path: "/clusters/{clusterId}/backups/{backupId}/verify", status: 202, wave: "9", action: "backup.verify", shape: "object" },
  verifyMigration: { method: "POST", path: "/targets/{target}/migrations/{migrationId}/verifications", status: 202, wave: "6", action: "migration.verify", shape: "object" },
  withdrawPlan: { method: "POST", path: "/plans/{planId}/withdraw", status: 200, wave: "2", action: "plan.withdraw", shape: "object" },
} as const

export type OperationId = keyof Operations
