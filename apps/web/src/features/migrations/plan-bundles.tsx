import { Button } from '@exponetdb/ui'
import { type ActionFailure, FailureReport, TierChip } from '@exponetdb/ui-patterns'
import { type ReactNode, useId, useRef, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { usePlanAction } from '../../lib/api/plan-action.ts'
import { t } from '../../lib/i18n/i18n.ts'
import { failureOf } from '../plans/failure.ts'
import { isTargetPath } from '../target/params.ts'
import {
  type EvidenceState,
  evidenceWarns,
  isMigrationId,
  PLAN_MIGRATION_CAP,
} from './bundle-model.ts'

/** The evidence of one bundle in words: a short sentence a person reads before planning. */
export function evidenceText(evidence: EvidenceState, destination: string): string | undefined {
  switch (evidence.kind) {
    case 'not_required':
      return undefined
    case 'no_environment':
      return t('promote.evidence.noEnvironment', { destination })
    case 'verified':
      return t('promote.evidence.verified', { from: evidence.from })
    case 'other_checksum':
      return t('promote.evidence.otherChecksum', { from: evidence.from, destination })
    case 'not_verified':
      return t('promote.evidence.notVerified', { from: evidence.from, destination })
    case 'not_known':
      return evidence.from === null
        ? t('promote.evidence.notKnownAnywhere', { destination })
        : t('promote.evidence.notKnown', { from: evidence.from, destination })
  }
}

/**
 * The evidence of one bundle for a production-tier destination, from the
 * Control Store mirror. A warning is a word and a sentence, never a color
 * alone; a non-production destination shows nothing (the rule does not apply).
 */
export function EvidenceNote({
  evidence,
  destination,
}: {
  readonly evidence: EvidenceState
  readonly destination: string
}): ReactNode {
  const text = evidenceText(evidence, destination)
  if (text === undefined) return null
  return (
    <span
      data-evidence={evidence.kind}
      className={evidenceWarns(evidence) ? 'text-warning-600' : 'text-foreground-light'}
    >
      {text}
    </span>
  )
}

/** One bundle the action plans: its id, its untrusted name and its evidence for the destination. */
export interface PlannedBundle {
  readonly migrationId: string
  readonly name: string
  readonly evidence: EvidenceState
}

export interface PlanBundlesActionProps {
  /** The destination target's path (`<product>/<project>/<environment>`). */
  readonly targetPath: string
  /** The destination environment's slug, named on the button ("Plan on production"). */
  readonly environment: string
  /** The destination's tier: anything but exactly `nonprod` gets the production cue. */
  readonly tier: string | null | undefined
  /** The bundles to plan; the server orders them by `dependsOn`. */
  readonly bundles: readonly PlannedBundle[]
}

/**
 * "Plan on <environment>": plans stored bundles by id on a target
 * (`POST /targets/{t}/migrations/plans` with `migrationIds`), through the
 * existing plan action (re-authentication when the server asks for it, then
 * the plan review page). Creating the plan changes nothing (approval-ux P5),
 * so no dialog comes first: the rows above already show, for a
 * production-tier destination, what the evidence environment's mirror says
 * about each bundle, and the action repeats how many lack verified evidence.
 * A bundle that is not verified there is still offered, because the server
 * decides and explains its refusal on the plan. A refusal is shown below the
 * action with its details. Nothing runs here: the plan is reviewed, approved
 * and applied on its own page.
 */
export function PlanBundlesAction({
  targetPath,
  environment,
  tier,
  bundles,
}: PlanBundlesActionProps): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const hintId = useId()
  const [pending, setPending] = useState(false)
  // A ref, not the state: two presses in one frame see the same stale state (REV-WEB1 P3).
  const inFlight = useRef(false)
  const [failure, setFailure] = useState<ActionFailure | undefined>(undefined)
  const production = tier !== 'nonprod'
  const valid = bundles.filter((bundle) => isMigrationId(bundle.migrationId))
  const tooMany = valid.length > PLAN_MIGRATION_CAP
  const unavailable = !isTargetPath(targetPath) || valid.length === 0 || tooMany
  const warnings = valid.filter((bundle) => evidenceWarns(bundle.evidence)).length
  const label = t('promote.plan.button', { environment })

  const plan = async (): Promise<void> => {
    if (inFlight.current || unavailable) return
    inFlight.current = true
    setPending(true)
    setFailure(undefined)
    try {
      await createPlan(() =>
        client.operation('planMigrations', {
          params: { target: targetPath },
          body: { migrationIds: valid.map((bundle) => bundle.migrationId) },
        }),
      )
    } catch (error) {
      setFailure(failureOf(error))
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }

  const hint = tooMany
    ? t('promote.plan.tooMany', { max: PLAN_MIGRATION_CAP })
    : valid.length === 0
      ? t('promote.plan.none')
      : t('promote.plan.count', { count: valid.length })

  return (
    <div className="flex flex-col gap-2" data-plan-action={environment}>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="small"
          disabled={unavailable}
          focusableWhenDisabled
          loading={pending}
          aria-describedby={hintId}
          onClick={() => void plan()}
        >
          {label}
        </Button>
        {production ? <TierChip tier="prod" name={environment} /> : null}
        <span id={hintId} className="text-xs text-foreground-light">
          {hint}
        </span>
      </div>
      {production && warnings > 0 && !unavailable ? (
        <p data-evidence-summary className="m-0 text-xs font-medium">
          {t('promote.plan.warnings', { count: warnings, environment })}
        </p>
      ) : null}
      {failure === undefined ? null : <FailureReport failure={failure} />}
    </div>
  )
}
