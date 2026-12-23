import { AlertTriangle, Check, CircleHelp, Lock, type LucideIcon, X } from '@exponetdb/icons'
import { cn } from '@exponetdb/ui'
import { type HeadingLevel, UntrustedText } from '@exponetdb/ui-patterns'
import { type ReactNode, useId } from 'react'

import { formatSeconds, knownNumber, knownText, plural } from './format.ts'
import { PlanBlock } from './plan-frame.tsx'
import { INLINE_ICON, keyedBy, Marked, Note, NotKnown, Words } from './shared.tsx'

/** A requirement of the decision (`PolicyRequirement`, by `kind`). */
export interface PolicyRequirementView {
  /** `approval`, `reauth`, `backup`, `maintenance_window`, `break_glass`. */
  readonly kind: string
  /** `approval`: how many approvals. */
  readonly count?: number | null
  /** `approval`: the permission an approver needs (`plans.approve`). */
  readonly permission?: string | null
  /** `reauth`: how fresh the re-authentication must be. */
  readonly withinSeconds?: number | null
  /** `backup`: an ISO 8601 duration the backup must be newer than. */
  readonly newerThan?: string | null
  /** `maintenance_window`: the window. */
  readonly windowId?: string | null
  /** `break_glass`: the rules a grant must name. */
  readonly rules?: readonly string[] | null
}

/** A rule that applies to the plan or could not be checked (`PolicyRuleResult`). */
export interface PolicyRuleView {
  readonly id: string
  /** `deny`, `require`, `warn`. */
  readonly severity: string | null
  /** `pass`, `fail`, `not_applicable`, `unknown`. */
  readonly result: string | null
  /** Catalog text of the rule; may name objects, so it is shown as untrusted text. */
  readonly message: string | null
  readonly remediation?: string | null
  readonly overridableByBreakGlass?: boolean | null
}

export interface PolicyDecisionBlockProps {
  /** `PlanView.decision`: `allow`, `require`, `deny`. */
  readonly decision: string | null
  /** `PlanView.requirements`. */
  readonly requirements: readonly PolicyRequirementView[] | null
  /** `PlanView.policyRules`: the rules that failed, warned or were unknown; `null` when not given. */
  readonly rules: readonly PolicyRuleView[] | null
  /** `PlanView.overriddenRules`: rules a break-glass grant overrode. */
  readonly overriddenRules?: readonly string[] | null
  readonly headingLevel?: HeadingLevel
}

const DECISIONS: Readonly<
  Record<string, { readonly label: string; readonly meaning: string; readonly icon: LucideIcon }>
> = {
  allow: { label: 'Allow', meaning: 'The policy allows this plan.', icon: Check },
  require: {
    label: 'Allow with requirements',
    meaning: 'The policy allows this plan once every requirement below is met.',
    icon: Lock,
  },
  deny: { label: 'Deny', meaning: 'The policy denies this plan. It cannot be applied.', icon: X },
}

/** What the rule does to the plan, as long as it applies: a rule that asks for more is no failure. */
const EFFECTS: Readonly<Record<string, string>> = {
  deny: 'Does not allow this plan',
  require: 'Asks for more before it runs',
  warn: 'Warns, but does not stop it',
}

/** The same for a rule that an emergency (break-glass) grant switched off for this plan. */
const OVERRIDDEN: Readonly<Record<string, string>> = {
  deny: 'Would not allow this plan, but is overridden by emergency access',
  require: 'Would ask for more, but is overridden by emergency access',
}

function DecisionValue({ decision }: { readonly decision: string | null }): ReactNode {
  const known = knownText(decision)
  if (known === undefined) {
    return (
      <p className="text-sm">
        The decision is <NotKnown />.
      </p>
    )
  }
  const text = Object.hasOwn(DECISIONS, known) ? DECISIONS[known] : undefined
  if (text === undefined) {
    return (
      <Words className="text-sm">
        <CircleHelp aria-hidden="true" className={INLINE_ICON} />
        <Marked text={known} mono />
        <span className="text-foreground-light">(not a known decision)</span>
      </Words>
    )
  }
  const Icon = text.icon
  return (
    <p className="text-sm">
      <Words>
        <strong
          data-decision={known}
          className={cn('font-medium', known === 'deny' && 'text-destructive')}
        >
          <Icon aria-hidden="true" className={cn(INLINE_ICON, 'mr-1')} />
          {text.label}
        </strong>
        <span className="text-foreground-light">{text.meaning}</span>
      </Words>
    </p>
  )
}

function RuleList({ rules }: { readonly rules: readonly string[] }): ReactNode {
  return (
    <Words>
      {keyedBy(rules, (rule) => rule).map(({ item: rule, key }, index) => (
        <Marked key={key} text={index < rules.length - 1 ? `${rule},` : rule} mono />
      ))}
    </Words>
  )
}

function RequirementText({
  requirement,
}: {
  readonly requirement: PolicyRequirementView
}): ReactNode {
  switch (requirement.kind) {
    case 'approval': {
      const count = knownNumber(requirement.count)
      const permission = knownText(requirement.permission)
      return (
        <Words>
          {count === undefined ? (
            <span>
              Approvals (how many is <NotKnown />)
            </span>
          ) : (
            <span>{plural(count, 'approval')}</span>
          )}
          {permission === undefined ? <span>by an approver</span> : <span>by a person with</span>}
          {permission === undefined ? null : <Marked text={permission} mono />}
        </Words>
      )
    }
    case 'reauth': {
      const seconds = knownNumber(requirement.withinSeconds)
      return seconds === undefined ? (
        <span>
          A fresh re-authentication (within <NotKnown />)
        </span>
      ) : (
        <span>{`A fresh re-authentication within ${formatSeconds(seconds)}`}</span>
      )
    }
    case 'backup': {
      const newerThan = knownText(requirement.newerThan)
      return (
        <Words>
          <span>A verified backup newer than</span>
          {newerThan === undefined ? <NotKnown /> : <Marked text={newerThan} mono />}
        </Words>
      )
    }
    case 'maintenance_window': {
      const windowId = knownText(requirement.windowId)
      return (
        <Words>
          <span>Inside maintenance window</span>
          {windowId === undefined ? <NotKnown /> : <Marked text={windowId} mono />}
        </Words>
      )
    }
    case 'break_glass': {
      const rules = requirement.rules ?? null
      return (
        <Words>
          <span>A break-glass grant for the rules</span>
          {rules === null || rules.length === 0 ? <NotKnown /> : <RuleList rules={rules} />}
        </Words>
      )
    }
    default:
      return (
        <Words>
          <AlertTriangle aria-hidden="true" className={cn(INLINE_ICON, 'text-warning-600')} />
          <span>Requirement</span>
          <Marked text={requirement.kind} mono />
          <span className="text-foreground-light">
            (not known to this version of the Web App; nothing is offered until it is met)
          </span>
        </Words>
      )
  }
}

/** The effect of a rule; a severity or a result this version does not know is shown by its name. */
function RuleEffect({
  rule,
  overridden,
}: {
  readonly rule: PolicyRuleView
  readonly overridden: boolean
}): ReactNode {
  const severity = knownText(rule.severity)
  const effects = overridden ? { ...EFFECTS, ...OVERRIDDEN } : EFFECTS
  const effect =
    severity !== undefined && Object.hasOwn(effects, severity) ? effects[severity] : undefined
  const result = knownText(rule.result)
  return (
    <Words>
      {effect === undefined ? (
        <span>
          Its effect: {severity === undefined ? <NotKnown /> : <Marked text={severity} mono />}
        </span>
      ) : (
        <span className={cn(severity === 'deny' && !overridden && 'font-medium text-destructive')}>
          {effect}
        </span>
      )}
      {result === 'fail' || result === 'unknown' ? null : (
        <span>(result {result === undefined ? <NotKnown /> : <Marked text={result} mono />})</span>
      )}
      {rule.overridableByBreakGlass === true && !overridden ? (
        <span>(break-glass can override it)</span>
      ) : null}
    </Words>
  )
}

/** A rule in plain words: what it wants, and why it applies to a plan it applied to. */
export interface PolicyRuleWords {
  readonly wants: string
  readonly here: string
}

function RuleItem({
  rule,
  words,
  overridden,
}: {
  readonly overridden: boolean
  readonly rule: PolicyRuleView
  readonly words: PolicyRuleWords | undefined
}): ReactNode {
  // Some reads name a rule by its id alone; there is nothing more to say about it then.
  const nameOnly = rule.severity === null && rule.result === null && rule.message === null
  return (
    <li
      data-rule={rule.id}
      data-rule-result={rule.result ?? undefined}
      className="flex min-w-0 flex-col gap-1.5 rounded-md border border-default px-3 py-2"
    >
      {words === undefined ? null : (
        <p className="m-0" data-rule-words="">
          <span className="font-medium text-foreground">{words.wants}</span>
          {rule.result === 'fail' ? <> {words.here}</> : null}
        </p>
      )}
      {rule.result === 'unknown' ? (
        <p className="m-0">ExponetDB could not check this rule, so it counts as if it applied.</p>
      ) : null}
      {nameOnly ? (
        <span className="text-xs text-foreground-light">
          {overridden
            ? 'Overridden by emergency access'
            : 'Named for this plan. Whether it applied or could not be checked is not shown here.'}
        </span>
      ) : (
        <span className="text-xs text-foreground-light">
          <RuleEffect rule={rule} overridden={overridden} />
        </span>
      )}
      <div className="flex min-w-0 flex-col gap-0.5 text-xs text-foreground-light">
        <Words>
          <span>Rule</span>
          <Marked text={rule.id} mono />
        </Words>
        {nameOnly ? null : rule.message === null ? (
          <span>
            Its message is <NotKnown />.
          </span>
        ) : (
          <UntrustedText text={rule.message} label="rule message" />
        )}
      </div>
      {rule.remediation === undefined || rule.remediation === null ? null : (
        <div className="flex flex-col gap-0.5">
          <span className="text-xs text-foreground-lighter">What to do</span>
          <UntrustedText text={rule.remediation} label="remediation" />
        </div>
      )}
    </li>
  )
}

/** The rules a break-glass grant overrode, as a warning note; nothing for none. */
export function OverriddenRulesNote({
  rules,
}: {
  readonly rules: readonly string[] | null | undefined
}): ReactNode {
  if (rules === undefined || rules === null || rules.length === 0) return null
  return (
    <Note tone="warning">
      <Words>
        <strong className="font-medium">Overridden by break-glass:</strong>
        <RuleList rules={rules} />
      </Words>
    </Note>
  )
}

/** The requirements of a decision as a list; `aria-labelledby` names it. */
export function PolicyRequirementList({
  requirements,
  ...rest
}: {
  readonly requirements: readonly PolicyRequirementView[]
  readonly 'aria-labelledby'?: string
  readonly 'aria-label'?: string
}): ReactNode {
  return (
    <ul {...rest} className="flex flex-col gap-1 text-sm">
      {keyedBy(requirements, (r) => r.kind).map(({ item: requirement, key }) => (
        <li key={key} data-requirement={requirement.kind}>
          <RequirementText requirement={requirement} />
        </li>
      ))}
    </ul>
  )
}

/**
 * The rules that apply to the plan, warned or could not be evaluated: what each wants and why it
 * applies in plain words where the app has them (`wordsOf`), what it does to the plan, then its id
 * and its own message and remediation as untrusted text.
 */
export function PolicyRuleList({
  rules,
  wordsOf,
  overriddenRules = [],
  ...rest
}: {
  readonly rules: readonly PolicyRuleView[]
  /** The plain words of a rule id; `undefined` for a rule the app does not know. */
  readonly wordsOf?: ((id: string) => PolicyRuleWords | undefined) | undefined
  /** The rules a break-glass grant overrode: they apply, but no longer hold the plan back. */
  readonly overriddenRules?: readonly string[]
  readonly 'aria-labelledby'?: string
  readonly 'aria-label'?: string
}): ReactNode {
  return (
    <ul {...rest} className="flex flex-col gap-2 text-sm">
      {keyedBy(rules, (rule) => rule.id).map(({ item: rule, key }) => (
        <RuleItem
          key={key}
          rule={rule}
          words={wordsOf?.(rule.id)}
          overridden={overriddenRules.includes(rule.id)}
        />
      ))}
    </ul>
  )
}

/**
 * The policy decision the server recorded in the plan: allow, allow with
 * requirements, or deny; the requirements (approvals, re-authentication,
 * backup, maintenance window, break-glass); the rules that failed, warned or
 * could not be evaluated, with their ids; and the rules a break-glass grant
 * overrode. The block decides nothing (C-10).
 */
export function PolicyDecisionBlock({
  decision,
  requirements,
  rules,
  overriddenRules,
  headingLevel,
}: PolicyDecisionBlockProps): ReactNode {
  const requirementsId = useId()
  const rulesId = useId()
  return (
    <PlanBlock title="Policy decision" headingLevel={headingLevel} data-plan-block="policy">
      <DecisionValue decision={decision} />
      <OverriddenRulesNote rules={overriddenRules} />
      <div className="flex flex-col gap-1">
        <p id={requirementsId} className="text-xs text-foreground-lighter">
          Requirements
        </p>
        {requirements === null ? (
          <p className="text-sm">
            <NotKnown />
          </p>
        ) : requirements.length === 0 ? (
          <p className="text-sm">None</p>
        ) : (
          <PolicyRequirementList requirements={requirements} aria-labelledby={requirementsId} />
        )}
      </div>
      <div className="flex flex-col gap-1">
        <p id={rulesId} className="text-xs text-foreground-lighter">
          Rules that apply here
        </p>
        {rules === null ? (
          <p className="text-sm">
            <NotKnown />
          </p>
        ) : rules.length === 0 ? (
          <p className="text-sm">None</p>
        ) : (
          <PolicyRuleList
            overriddenRules={overriddenRules ?? []}
            rules={rules}
            aria-labelledby={rulesId}
          />
        )}
      </div>
    </PlanBlock>
  )
}
