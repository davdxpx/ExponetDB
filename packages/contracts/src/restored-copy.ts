/**
 * What a person does with the stopped copy a recovery leaves behind. An incident is no time to
 * look for this, so the Web App, the CLI and the MCP answer of `restore_plan` say the same words
 * (the Web App keeps its own message keys; a test compares them). The commands are in RB-08 §3.1.1.
 */
export const RESTORED_COPY_STEPS = [
  'Restore to a time just before the damage: the latest point holds the damage too. A recovery leaves a stopped copy on the node. Leave the running database as it is: what was written since then exists only there.',
  'A person starts the copy on its server with the commands of the runbook RB-08, section 3.1 step 6 (exponetdb-docs/12-operations/backup-runbooks.md). Without their settings, jobs and subscriptions stored in the copy can reach the systems of the running database.',
  'Take out only the tables that lost rows, with named columns. Think of tables that were emptied along with them (TRUNCATE ... CASCADE).',
  'Bring the rows into the running database in one transaction (RB-08, section 3.1.1): load them into a temporary table, lock the real one, insert only rows whose key is not there, keep their numbers, then move the sequence behind the highest number. Look at the rows before you commit: rows deleted on purpose since then come back too.',
  'If counting began again, new rows can have the numbers of lost ones. Those lost rows are not inserted: list them, and a person decides about each.',
  'ExponetDB has no operation for these steps yet, and none that brings back one database alone (planned, ADR-0046). Switching to the whole copy takes every database of the cluster back, so do it only when single tables are not enough.',
  'Discard the copy when nobody needs it any more.',
] as const

/** Why a recovery cannot be applied yet, and what a person can do until then. */
export const RECOVERY_NOT_ACTIVATED =
  'Recoveries are not activated on this installation, so a person cannot apply one here yet. An administrator activates them with EXPONETDB_RESTORE_EXECUTION=all. If it cannot wait, a person uses the offline script of the repository, which needs no activation: exponetdb restore runbook <cluster> --repository <id> --out recover.sh. Run it with RESTORE_TYPE=time and RESTORE_TARGET set to a time just before the damage; without them it goes to the end and brings the damage along. It leaves a running server in a new directory and prints how to connect to it.'

/** The same in the space of a plan's explanation, whose reason holds at most 512 characters. */
export const RECOVERY_NOT_ACTIVATED_SHORT =
  'Recoveries are not activated here (EXPONETDB_RESTORE_EXECUTION=all). The offline script needs no activation: exponetdb restore runbook <cluster> --repository <id> --out recover.sh, run with RESTORE_TYPE=time and RESTORE_TARGET just before the damage.'

/** Whether the stored analysis of a recovery plan says that its apply is refused here. */
export function recoveryNotActivated(kind: unknown, analysis: unknown): boolean {
  if (kind !== 'restore.execute' || typeof analysis !== 'object' || analysis === null) return false
  const activation = 'activation' in analysis ? analysis.activation : undefined
  return typeof activation === 'string' && activation !== 'activated'
}
