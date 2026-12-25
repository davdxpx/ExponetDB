/**
 * Messages of the Wave 9 pages (`src/features/wave9/`): advisors, backups of a
 * target, the global backups page, the overview's backup slot, the target
 * overview's backup fact and the session actions of Connections. The
 * Performance pages have theirs in `performance.ts`.
 * Words for states never claim more than the server said: unknown and
 * unproven are said as such, an attestation is called one.
 */
export const wave9Messages = {
  'wave9.action.notPermitted': 'You do not have the permission for this ({permission}).',
  'wave9.action.followOperation': 'Follow the operation',
  'wave9.list.more': 'More items exist than this page shows',
  'wave9.list.loadMore': 'Load more',

  // ----- advisors -----
  'wave9.advisors.description':
    'Live, read-only checks of the target, each with a remediation. Nothing here changes the target.',
  'wave9.advisors.run.title': 'Run advisors',
  'wave9.advisors.categories': 'Categories',
  'wave9.advisors.category.security': 'Security',
  'wave9.advisors.category.performance': 'Performance',
  'wave9.advisors.category.operations': 'Operations',
  'wave9.advisors.category.changeSafety': 'Change safety',
  'wave9.advisors.run': 'Run advisors',
  'wave9.advisors.run.none': 'Choose at least one category.',
  'wave9.advisors.run.readOnly': 'Advisors only read the target.',
  'wave9.advisors.notRun': 'No advisors ran on this page yet.',
  'wave9.advisors.what': 'Advisor results',
  'wave9.advisors.ranAt': 'Ran',
  'wave9.advisors.catalogVersion': '(rule catalog version {version})',
  'wave9.advisors.noResults': 'Every rule that ran passed.',
  'wave9.advisors.noResultsSkipped':
    'No rule that ran reported anything. Some rules did not run; see below.',
  'wave9.advisors.results': 'Advisor results',
  'wave9.advisors.column.level': 'Level',
  'wave9.advisors.column.rule': 'Rule',
  'wave9.advisors.column.object': 'Object',
  'wave9.advisors.column.message': 'Finding',
  'wave9.advisors.column.remediation': 'Remediation',
  'wave9.advisors.column.finding': 'Finding',
  'wave9.advisors.column.seen': 'Seen',
  'wave9.advisors.noObject': 'No object',
  'wave9.advisors.draft': 'A fix can be drafted as a migration for review.',
  'wave9.advisors.draft.link': 'Go to migrations',
  'wave9.advisors.recorded': 'Recorded as a finding.',
  'wave9.advisors.openFindings': 'Open in findings',
  'wave9.advisors.skipped': 'Rules that did not run',
  'wave9.advisors.skipped.note': 'A rule that did not run is not a pass.',
  'wave9.advisors.skip.needsNode': 'Needs a node agent on the host',
  'wave9.advisors.skip.version': 'Not supported on this PostgreSQL version',
  'wave9.advisors.skip.notPermitted': 'The observer role may not read what it needs',
  'wave9.advisors.skip.timeout': 'Timed out',
  'wave9.advisors.skip.error': 'Failed with an error',
  'wave9.advisors.skip.statsWindowShort': 'The statistics cover too short a time for this rule',
  'wave9.advisors.open.title': 'Open advisor findings',
  'wave9.advisors.open.description':
    'What earlier advisor runs recorded and is still open, newest first.',
  'wave9.advisors.open.what': 'Advisor findings',
  'wave9.advisors.open.empty': 'No advisor finding is open for this target.',
  'wave9.advisors.lastSeen': 'Last seen',
  'wave9.advisors.occurrences': 'Recorded {count, plural, one {# time} other {# times}}',
  'wave9.protection.state': 'State',
  'wave9.protection.state.protected': 'Protected',
  'wave9.protection.state.atRisk': 'At risk',
  'wave9.protection.state.unprotected': 'Unprotected',
  'wave9.protection.state.unproven': 'Unproven',
  'wave9.protection.state.unknown': 'Unknown',
  'wave9.protection.reasons': 'Why it is not protected',
  'wave9.protection.unproven': 'Not proven yet',
  'wave9.protection.unproven.item': 'Not proven yet:',
  'wave9.protection.rpo': 'Recovery point',
  'wave9.protection.rpo.unknown': 'Not measured',
  'wave9.protection.rpo.uncertainty': '(± {value})',
  'wave9.protection.rpo.uncertaintyUnknown': '(uncertainty unknown)',
  'wave9.protection.rpo.basis.wal': 'Measured from the latest archived WAL.',
  'wave9.protection.rpo.basis.backup': 'Measured from the newest verified off-host backup.',
  'wave9.protection.rpo.basis.none': 'Nothing to measure it from.',
  'wave9.protection.rpo.within': 'Within the objective.',
  'wave9.protection.rpo.above': 'Above the objective.',
  'wave9.protection.objective': 'Objective {value}.',
  'wave9.protection.objective.none': 'No objective set.',
  'wave9.protection.rto': 'Recovery time',
  'wave9.protection.rto.unknown': 'Not measured: no counted drill passed',
  'wave9.protection.rto.fromDrill':
    'The restore alone, not a whole outage, in the drill that passed',
  'wave9.protection.pitr': 'Point-in-time window',
  'wave9.protection.pitr.noneCounts': 'None that counts as protection',
  'wave9.protection.pitr.restorable':
    'Restorable all the same, by repository, as last listed. Only a complete, recent list of a copy away from the database server counts.',
  'wave9.protection.pitr.byRepository': 'What a recovery can reach, by repository, as last listed.',
  'wave9.protection.pitr.none':
    'None proven: a checked backup, unbroken WAL after it or the time of the newest WAL is missing. Refreshing the list records that time.',
  'wave9.protection.lastVerified': 'Last physical backup checked',
  'wave9.protection.lastVerified.none': 'None checked',
  'wave9.protection.lastVerified.noneCounts': 'None that counts',
  'wave9.protection.drill': 'Restore drills',
  'wave9.protection.drill.passed': 'Passed within the cadence',
  'wave9.protection.drill.overdue': 'Overdue',
  'wave9.protection.drill.cadenceMissing': 'Passed, no cadence set',
  'wave9.protection.drill.failed': 'The last drill failed',
  'wave9.protection.drill.never': 'No counted drill passed',
  'wave9.protection.drill.lastPassed': 'Last passed',
  'wave9.protection.drill.cadence': 'Cadence {days} days',
  'wave9.reason.noRepository': 'No backup repository is registered.',
  'wave9.reason.repositoryUnreadable': 'A repository could not be read.',
  'wave9.reason.catalogStale': 'The catalog mirror is out of date.',
  'wave9.reason.checkedNotOffHost':
    'The files of a backup were checked and passed. It does not count: its repository is a directory on a server and can be lost with it. Add a repository at a storage provider.',
  'wave9.reason.checkedLogicalOnly':
    'The files of a logical backup were checked and passed. It does not count: it may hold only some of the databases. Check a physical backup too.',
  'wave9.reason.checkedBeforeTimelineChange':
    'The files of a backup were checked and passed. It does not count: it is older than the last promotion or switch of the server, or comes from the former one, or its place in the history is not known. Take a full backup now and check it.',
  'wave9.reason.drillBeforeTimelineChange':
    'The last restore drill used a backup from before the last promotion or switch of the server. Run one with a new backup.',
  'wave9.reason.checkedNotListed':
    'The files of a backup were checked and passed. It does not count: the engine no longer lists it.',
  'wave9.reason.checkedCatalogStale':
    'The files of a backup were checked and passed. It does not count: the list of its repository is out of date. Refresh the catalog.',
  'wave9.reason.noVerifiedBackup': 'No checked backup counts for the protection.',
  'wave9.reason.walArchiveFailing': 'WAL archiving is failing.',
  'wave9.reason.walArchiveStalled':
    'WAL archiving stands still: files wait, and none was archived for at least 10 minutes. Check the archive command on the server.',
  'wave9.reason.walArchiveUnknown': 'It is not known whether WAL is being archived right now.',
  'wave9.reason.walGap':
    'The archived WAL has a gap that cuts off a backup in the list. Take a full backup now.',
  'wave9.reason.walContinuityUnproven':
    'No archived WAL is missing by name, but nothing read all of it. The check of a backup reads only the WAL that backup needs.',
  'wave9.reason.rpoAboveObjective': 'The recovery point is above its objective.',
  'wave9.reason.rpoUnknown': 'The recovery point could not be measured.',
  'wave9.reason.drillNever': 'No restore drill has run.',
  'wave9.reason.drillNotCounted':
    'No restore drill counted the restored data yet. Run a new drill.',
  'wave9.reason.drillOverdue': 'The restore drill is overdue.',
  'wave9.reason.drillCadenceMissing':
    'No backup policy says how often a restore drill is due. Set a policy with a drill cadence.',
  'wave9.reason.drillFailed': 'The last restore drill failed.',
  'wave9.reason.lockNotProven':
    'Nobody recorded in the last year that the provider refuses to delete a backup.',
  'wave9.reason.lockIneffective': 'The server can delete or overwrite the backups: no lock holds.',
  'wave9.reason.subkeyCheckMissing':
    'Nobody recorded the check of the encryption sub-keys (pgBackRest before 2.59.3).',
  'wave9.reason.subkeysWeak':
    'An encryption sub-key is weak or could not be checked. Make a new repository and a full backup into it.',
  'wave9.reason.offlineKeyUnconfirmed': 'Nobody confirmed an offline copy of the key.',
  'wave9.reason.engineAdvisory': 'The backup engine has an advisory.',
  'wave9.reason.notOffHost': 'No copy is off the host.',
  'wave9.wal.none': 'No archived WAL is recorded.',
  'wave9.wal.range': 'Timeline {timeline}: {from} to {to} in {repository}.',
  'wave9.wal.observed': 'Observed',
  'wave9.wal.gaps': '{count} gaps: {list}. Recovery cannot cross a gap.',
  'wave9.wal.gapsNewest': '{count} gaps, the newest {shown}: {list}. Recovery cannot cross a gap.',
  'wave9.wal.badLsn': 'Unreadable position',
  'wave9.preview.title': 'What would be missing',
  'wave9.preview.planned': 'Measured when this plan was made. The span keeps growing.',
  'wave9.preview.reaches': 'The copy reaches',
  'wave9.preview.bound.exact': 'The time you chose. A recovery that cannot reach it fails.',
  'wave9.preview.bound.lastKnown':
    'The end of the archive. The time is that of the last WAL copy the node reported: the data can be older, and the repository can hold later WAL.',
  'wave9.preview.bound.atLeast':
    'The end of the backup. How far the archive leads beyond it is not measured.',
  'wave9.preview.missing': 'Written since then',
  'wave9.preview.missing.note':
    'Not in the copy. This is not the size of the damage: the running database still has it, except what was changed or deleted there.',
  'wave9.preview.missing.at': '{value}, and growing',
  'wave9.preview.missing.lastKnown': '{value} since the last known copy, and growing',
  'wave9.preview.missing.atMost': 'At most {value}, and growing',
  'wave9.preview.calculated': 'Calculated',
  'wave9.preview.clock': 'The clocks differ by up to {value}.',
  'wave9.preview.clock.unknown': 'The clock difference is not measured.',
  'wave9.preview.lastCopy': 'Last known copy to this repository',
  'wave9.preview.lastCopy.note':
    'If the running cluster is lost, this repository cannot bring back what it does not hold by then.',
  'wave9.preview.lastCopy.unknown': 'Unknown: the last archived WAL has no measured time',
  'wave9.preview.archiveRead': 'Archive listed',
  'wave9.preview.archiveFailing': 'Archiving was failing when the node last checked:',
  'wave9.preview.archiveUnknown': 'Whether archiving works is not known.',
  'wave9.preview.fromBackup': 'Built from the backup that finished',
  'wave9.preview.others.unread': 'The migration lists of {count} of them were never read.',
  'wave9.preview.unverified':
    'The files of this backup are not checked yet. A recovery from it is denied until they are.',
  'wave9.preview.window': 'Times you can choose',
  'wave9.preview.window.none': 'None proven',
  'wave9.preview.others': 'Other databases of the cluster',
  'wave9.preview.others.count': '{count} registered',
  'wave9.preview.others.note':
    'The whole cluster goes back to the same point, also databases ExponetDB does not know. Migrations recorded in them since then: {count}.',
  'wave9.preview.duration': 'How long it took last time',
  'wave9.preview.recorded': 'Changed through ExponetDB after that time',
  'wave9.preview.recorded.maybe':
    'Changed through ExponetDB since the backup; the copy may hold some of it',
  'wave9.preview.recorded.none': 'Nothing recorded.',
  'wave9.preview.recorded.more': '{count} older entries are not listed.',
  'wave9.preview.migration.applied': 'Migration applied:',
  'wave9.preview.migration.reverted': 'Migration reverted:',
  'wave9.preview.change.password': 'Password of a role changed',
  'wave9.preview.change.roles': 'Roles changed',
  'wave9.preview.change.extensions': 'Extensions changed',
  'wave9.preview.change.unsure': '(not certain that it took effect)',
  'wave9.preview.ledger.read': 'Migration list of the database read',
  'wave9.preview.ledger.never': 'The migration list of the database was never read.',
  'wave9.preview.notKnown': 'Not known',
  'wave9.preview.notKnown.rows':
    'Which rows were added, changed or deleted since then. ExponetDB reads no data.',
  'wave9.preview.notKnown.outside':
    'Anything done without ExponetDB: tables, extensions, roles or databases created or removed.',
  'wave9.preview.notKnown.backlog':
    'Whether archiving was behind. Then the archive ends earlier than the time its newest file was copied.',
  'wave9.preview.notKnown.archiveEnd':
    'When the newest archived WAL was copied. Refresh the catalog to measure it.',
  'wave9.preview.notKnown.gap':
    'How far the copy gets: WAL is missing after the backup began. If the backup itself needs it, no copy can be made.',
  'wave9.preview.notKnown.gaps':
    'Whether WAL is missing after the backup: the node could not list it.',
  'wave9.preview.notKnown.otherLedgers':
    'The migrations of other databases of the cluster whose migration list was never read.',
  'wave9.preview.unreadable':
    'The preview stored in this plan cannot be read. Make a new plan to see it.',
  'wave9.preview.untouched':
    'The running database is not touched. The span is lost only if the copy is used in its place.',
  'wave9.preview.notActivated':
    'Recoveries are not activated on this installation, so a person cannot apply one here yet. An administrator activates them with EXPONETDB_RESTORE_EXECUTION=all. If it cannot wait, a person uses the offline script of the repository, which needs no activation: exponetdb restore runbook <cluster> --repository <id> --out recover.sh. Run it with RESTORE_TYPE=time and RESTORE_TARGET set to a time just before the damage; without them it goes to the end and brings the damage along. It leaves a running server in a new directory and prints how to connect to it.',
  'wave9.copy.title': 'After the recovery: bring lost rows back',
  'wave9.copy.step.1':
    'Restore to a time just before the damage: the latest point holds the damage too. A recovery leaves a stopped copy on the node. Leave the running database as it is: what was written since then exists only there.',
  'wave9.copy.step.2':
    'A person starts the copy on its server with the commands of the runbook RB-08, section 3.1 step 6 (exponetdb-docs/12-operations/backup-runbooks.md). Without their settings, jobs and subscriptions stored in the copy can reach the systems of the running database.',
  'wave9.copy.step.3':
    'Take out only the tables that lost rows, with named columns. Think of tables that were emptied along with them (TRUNCATE ... CASCADE).',
  'wave9.copy.step.4':
    'Bring the rows into the running database in one transaction (RB-08, section 3.1.1): load them into a temporary table, lock the real one, insert only rows whose key is not there, keep their numbers, then move the sequence behind the highest number. Look at the rows before you commit: rows deleted on purpose since then come back too.',
  'wave9.copy.step.5':
    'If counting began again, new rows can have the numbers of lost ones. Those lost rows are not inserted: list them, and a person decides about each.',
  'wave9.copy.step.6':
    'ExponetDB has no operation for these steps yet, and none that brings back one database alone (planned, ADR-0046). Switching to the whole copy takes every database of the cluster back, so do it only when single tables are not enough.',
  'wave9.copy.step.7': 'Discard the copy when nobody needs it any more.',
  'wave9.lock.proven': 'Lock proven',
  'wave9.lock.unproven': 'Lock not proven',
  'wave9.lock.unsupported': 'No lock support',
  'wave9.lock.unknown': 'Lock unknown',
  'wave9.ownership.external': 'External: known, not read',
  'wave9.ownership.adoptedObserved': 'Adopted: observed only',
  'wave9.ownership.adoptedRuns': 'Adopted: may start runs',
  'wave9.ownership.owned': 'Owned by ExponetDB',
  'wave9.provider.hetzner': 'Hetzner Object Storage',
  'wave9.provider.r2': 'Cloudflare R2',
  'wave9.provider.s3': 'S3-compatible',
  'wave9.provider.posix': 'Directory on a host (not off-host)',
  'wave9.layer.l1': 'Physical (L1)',
  'wave9.layer.l2': 'Logical (L2)',
  'wave9.layer.l3': 'Off-provider copy (L3)',
  'wave9.advisory.none': 'No advisory',
  'wave9.advisory.belowFloor': 'Older than the pinned floor',
  'wave9.advisory.subkey': 'Subkey check missing',
  'wave9.advisory.unknown': 'Version not observed',

  // ----- global backups, overview slot, target fact -----
  'wave9.global.title': 'Backups',
  'wave9.global.description': 'Backup protection across all clusters you may read.',
  'wave9.global.what': 'Backup protection',
  'wave9.global.filters': 'Backup filters',
  'wave9.global.filter.state': 'Protection',
  'wave9.global.filter.any': 'Any state',
  'wave9.global.counts': 'Clusters by protection state',
  'wave9.global.empty': 'No cluster is visible to you.',
  'wave9.global.emptyFiltered': 'No cluster is in the state {state}.',
  'wave9.global.caption': 'Clusters and their protection',
  'wave9.global.column.cluster': 'Cluster',
  'wave9.global.column.protection': 'Protection',
  'wave9.global.repositories': '{count} repositories',
  'wave9.fact.noPlacement': 'No cluster recorded',
  'wave9.fact.reading': 'Reading',
  'wave9.fact.failed': 'Could not read ({code})',
  'wave9.fact.notPermitted': 'Not shown to you (needs backups.read)',
  'wave9.fact.stale': '(out of date)',

  // ----- session actions (Connections) -----
  'wave9.session.title': 'Cancel or terminate this session',
  'wave9.session.cancel': 'Cancel query',
  'wave9.session.terminate': 'Terminate session',
  'wave9.session.noQuery': 'This session runs no query right now.',
  'wave9.session.own': 'This is a session of ExponetDB itself, which it never ends from here.',
  'wave9.session.claimed':
    'This session is named like one of ExponetDB, and ExponetDB never ends such a session.',
  'wave9.session.cancel.title': 'Cancel the query of PID {pid}',
  'wave9.session.cancel.body':
    'Cancels the running query only while it is the same query you saw. The session stays open.',
  'wave9.session.cancel.action': 'Cancel query',
  'wave9.session.dismiss': 'Dismiss',
  'wave9.session.cancelStarted': 'Cancel requested for PID {pid}.',
  'wave9.session.terminate.title': 'Terminate PID {pid}',
  'wave9.session.terminate.body':
    'Creates a plan that ends the session when it is applied, if the condition still holds then. Its open transaction is rolled back.',
  'wave9.session.terminate.submit': 'Create plan',
  'wave9.session.condition': 'Terminate only while it is',
  'wave9.session.condition.stalled': 'Stalled waiting for the client (60 s or more)',
  'wave9.session.condition.idle': 'Idle in a transaction (60 s or more)',
  'wave9.session.condition.long': 'Running a query for 5 minutes or more',
  'wave9.session.condition.any': 'In any state',
  'wave9.session.reason': 'Reason (optional)',
} as const
