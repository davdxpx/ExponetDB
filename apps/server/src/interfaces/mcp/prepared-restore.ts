import type { PlanView } from '@exponetdb/application'
import { RestorePreviewSchema } from '@exponetdb/contracts'
import * as z from 'zod'

const AnalysisSchema = z.object({
  activation: z.string(),
  preview: RestorePreviewSchema.optional(),
})

/**
 * A recovery plan as `restore_plan` answers it: what the copy would leave out, in the few facts an
 * agent passes on. The whole preview stays in the plan (`plan_get`). The policy denies every such
 * plan (`restore.human-only`); that is the tool's normal answer, not a refusal.
 */
export function preparedRestore(plan: PlanView) {
  // Absent when WAL after the backup is missing or could not be listed: no point is promised.
  const analysis = AnalysisSchema.parse(plan.change?.analysis)
  const { preview } = analysis
  return {
    planId: plan.id,
    deniedBy: (plan.policyRules ?? [])
      .filter((r) => r.severity === 'deny' && r.result !== 'pass')
      .map((r) => r.id),
    activated: analysis.activation === 'activated',
    leavesOut:
      preview === undefined
        ? null
        : {
            backupId: preview.backup.id,
            reachesAt: preview.reaches.at,
            bound: preview.reaches.bound,
            seconds: preview.missing.seconds,
            recordedSince: preview.recorded.since,
            recordedChanges:
              preview.recorded.migrations.total +
              preview.recorded.otherMigrations.total +
              preview.recorded.changes.total,
            notKnown: preview.notKnown,
          },
  }
}
