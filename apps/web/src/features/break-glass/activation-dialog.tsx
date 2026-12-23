import { AlertTriangle } from '@exponetdb/icons'
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogTitle,
  Input,
  Label,
  Textarea,
} from '@exponetdb/ui'
import { formatUtc, isProductionTier, matchesExpectedText, TierChip } from '@exponetdb/ui-patterns'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useId, useRef, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { ApiError } from '../../lib/api/errors.ts'
import { withReauth } from '../../lib/api/reauth.ts'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { Field, NativeSelect } from '../access/fields.tsx'
import { targetsQuery } from '../settings/keys.ts'
import { type Activation, type Availability, availabilityQuery, breakGlassKeys } from './keys.ts'
import {
  availabilityStatus,
  capsFor,
  choosableRules,
  defaultDuration,
  durationOptions,
  highestRisk,
  incidentProblem,
  MAX_TARGETS,
  objectionMinutes,
  REASON_MAX,
  REASON_MIN,
  type RefusalView,
  reasonProblem,
  refusalOfError,
  riskLabel,
  ruleProtects,
  usesProblem,
  waitsUntil,
} from './model.ts'
import { RefusalList } from './refusals.tsx'

/**
 * The activation dialog of break-glass v2 (break-glass.md §8.9 (1); decisions
 * D-1, D-2, D-5). It opens from a denied plan, a target page or
 * `/settings/break-glass?target=…&plan=…` and reads the availability for the
 * person on that plan or target first: a dialog never offers what the
 * server would refuse. The form asks, in this order: the targets (1 to 5),
 * the rules (preselected from the plan; risk tier and what each protects),
 * an optional incident reference, the reason (never prefilled: not from the
 * plan, not from an agent), the duration and uses within the tier's caps,
 * the notification state with the degraded-mode acknowledgement when no
 * external channel is enabled, and the typed target path for production.
 * Submitting sends one activation; the server asks for a fresh passkey or
 * authenticator proof (the re-authentication dialog), and a refusal is shown
 * with its code and what to do. Nothing is activated before the proof.
 */
export interface ActivationDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  /**
   * The availability read: a denied plan of the person (with the plan's target to fall back to
   * when the plan is not theirs), or a target (id or path).
   */
  readonly subject:
    | { readonly plan: string; readonly target?: string | undefined }
    | { readonly target: string }
  /** After the activation: re-plan the denied plan under the new grant. */
  readonly onReplan?: ((grantId: string) => Promise<void>) | undefined
  /** After the activation: open a grant's page. */
  readonly onOpenGrant?: ((grantId: string) => void) | undefined
}

export function ActivationDialog(props: ActivationDialogProps): ReactNode {
  const { client } = useApi()
  const [by, id] =
    'plan' in props.subject
      ? (['plan', props.subject.plan] as const)
      : (['target', props.subject.target] as const)
  const byPlan = useQuery({ ...availabilityQuery(client, by, id), enabled: props.open })
  // A plan that is not the person's (a colleague's link, an agent's plan) answers PLAN_NOT_FOUND:
  // the same link names its target, so the dialog asks about the target instead and says why.
  const fallback = 'plan' in props.subject ? props.subject.target : undefined
  const notMine =
    by === 'plan' &&
    fallback !== undefined &&
    byPlan.error instanceof ApiError &&
    byPlan.error.code === 'PLAN_NOT_FOUND'
  const byTarget = useQuery({
    ...availabilityQuery(client, 'target', fallback ?? ''),
    enabled: props.open && notMine,
  })
  const availability = notMine ? byTarget : byPlan
  const [done, setDone] = useState<{
    readonly activation: Activation
    readonly paths: ReadonlyMap<string, string>
  } | null>(null)
  const change = (open: boolean): void => {
    if (!open) setDone(null)
    props.onOpenChange(open)
  }
  return (
    <Dialog open={props.open} onOpenChange={change}>
      <DialogContent size="large" data-break-glass-dialog="">
        {done !== null ? (
          <Activated
            activation={done.activation}
            paths={done.paths}
            plan={by === 'plan' && !notMine}
            onReplan={props.onReplan}
            onOpenGrant={props.onOpenGrant}
            onClose={() => change(false)}
          />
        ) : availability.isPending ? (
          <Frame>
            <DialogSection>
              <p className="m-0 text-sm" role="status">
                {t('breakGlass.activate.loading')}
              </p>
            </DialogSection>
          </Frame>
        ) : availability.isError ? (
          <Frame>
            <DialogSection className="flex flex-col gap-3">
              <p className="m-0 text-sm text-destructive" role="alert">
                {t('breakGlass.panel.failed', { reason: describeError(availability.error) })}
              </p>
              <div>
                <Button type="button" variant="default" onClick={() => void availability.refetch()}>
                  {t('breakGlass.panel.retry')}
                </Button>
              </div>
            </DialogSection>
          </Frame>
        ) : (
          <ActivationForm
            availability={availability.data}
            planId={by === 'plan' && !notMine ? id : undefined}
            notMine={notMine}
            onCancel={() => change(false)}
            onActivated={(activation, paths) => setDone({ activation, paths })}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function Frame({ children }: { readonly children: ReactNode }): ReactNode {
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('breakGlass.activate.title')}</DialogTitle>
        <DialogDescription>{t('breakGlass.activate.description')}</DialogDescription>
      </DialogHeader>
      {children}
    </>
  )
}

interface ExtraTarget {
  readonly id: string
  readonly path: string
  readonly tier: string
}

function ActivationForm({
  availability: av,
  planId,
  notMine,
  onCancel,
  onActivated,
}: {
  readonly availability: Availability
  readonly planId: string | undefined
  /** The link named a plan that is not the person's: the target is asked about instead. */
  readonly notMine: boolean
  readonly onCancel: () => void
  readonly onActivated: (activation: Activation, paths: ReadonlyMap<string, string>) => void
}): ReactNode {
  const { client, confirmIdentity } = useApi()
  const queryClient = useQueryClient()
  const formId = useId()
  const status = availabilityStatus(av)
  const degraded = av.notification.enabledChannels === 0
  const rules = choosableRules(av)
  // Preselected only from a denied plan (its failed rules); from a target nothing is chosen for
  // the person: overriding more than needed raises the risk tier and the blast radius.
  const [chosen, setChosen] = useState<ReadonlySet<string>>(
    () => new Set(planId === undefined ? [] : rules.map((r) => r.id)),
  )
  const [extras, setExtras] = useState<readonly ExtraTarget[]>([])
  const [incident, setIncident] = useState('')
  const [reason, setReason] = useState('')
  const risk = highestRisk(rules.filter((r) => chosen.has(r.id)).map((r) => r.riskTier))
  const caps = capsFor(av, risk, degraded)
  const wait = objectionMinutes(av, risk)
  const [durationChoice, setDuration] = useState<string | undefined>()
  // A duration chosen under higher caps falls back to the default when the rules change.
  const duration =
    durationChoice !== undefined && Number(durationChoice) <= caps.maxMinutes
      ? durationChoice
      : String(defaultDuration(caps.maxMinutes))
  const [uses, setUses] = useState('1')
  const [acknowledged, setAcknowledged] = useState(false)
  // One typed path per production target: each is confirmed by name, none by another's.
  const [typed, setTyped] = useState<Readonly<Record<string, string>>>({})
  const [tried, setTried] = useState(false)
  const [pending, setPending] = useState(false)
  const [refusal, setRefusal] = useState<RefusalView | null>(null)
  const [failure, setFailure] = useState<string | undefined>()
  const inFlight = useRef(false)
  const targets = useQuery({ ...targetsQuery(client), enabled: status.kind === 'available' })

  if (status.kind !== 'available') {
    return (
      <Frame>
        <DialogSection className="flex flex-col gap-3">
          {status.kind === 'usable' ? (
            <p className="m-0 text-sm">
              {t('breakGlass.panel.usable', {
                grant: status.grantId,
                until: formatUtc(status.expiresAt) ?? status.expiresAt,
                uses:
                  status.usesLeft === null
                    ? t('breakGlass.panel.usesUnlimited')
                    : t('breakGlass.panel.usesLeft', { n: status.usesLeft }),
              })}
            </p>
          ) : status.kind === 'waiting' ? (
            <p className="m-0 text-sm" data-waiting="">
              {t('breakGlass.panel.waiting', {
                grant: status.grantId,
                opens: formatUtc(status.opensAt) ?? status.opensAt,
              })}
            </p>
          ) : (
            <>
              <p className="m-0 text-sm font-medium">
                {t('breakGlass.activate.unavailable', { target: av.target.path })}
              </p>
              {status.kind === 'unavailable' ? <RefusalList refusals={status.refusals} /> : null}
            </>
          )}
        </DialogSection>
        <DialogFooter>
          <Button type="button" variant="default" onClick={onCancel}>
            {t('breakGlass.activate.close')}
          </Button>
        </DialogFooter>
      </Frame>
    )
  }

  const allTargets = [
    { id: av.target.targetId, path: av.target.path, tier: av.target.tier },
    ...extras,
  ]
  const production = allTargets.filter((target) => isProductionTier(target.tier))
  const problems = {
    rules: chosen.size === 0 ? t('breakGlass.activate.rules.none') : undefined,
    incident: incidentProblem(incident),
    reason: reasonProblem(reason),
    uses: usesProblem(uses, caps.maxUses),
    ack: degraded && !acknowledged ? t('breakGlass.activate.channel.ackMissing') : undefined,
    typed: production.some((target) => !matchesExpectedText(typed[target.id] ?? '', target.path))
      ? t('breakGlass.activate.confirm.mismatch')
      : undefined,
  }
  const first = Object.values(problems).find((p) => p !== undefined)
  const shown = (problem: string | undefined): string | undefined => (tried ? problem : undefined)

  const candidates = (targets.data?.items ?? []).filter(
    (target) => !allTargets.some((chosenTarget) => chosenTarget.id === target.id),
  )

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setTried(true)
    if (first !== undefined || inFlight.current) return
    inFlight.current = true
    setPending(true)
    setRefusal(null)
    setFailure(undefined)
    // One key per submission, kept across the re-authentication repeat: a lost answer is replayed,
    // never a second activation (C-12).
    const idempotencyKey = crypto.randomUUID()
    // The body is fixed here: the proof is bound to exactly it (targets, rules, duration, uses,
    // incident, plan, mode and the reason by digest), and the repeat after the proof sends the
    // same object. A change in the form is a new submission and asks for a new proof.
    const targetIds = allTargets.map((target) => target.id)
    const request = {
      rules: rules.filter((r) => chosen.has(r.id)).map((r) => r.id),
      reason,
      durationMinutes: Number(duration),
      maxUses: Number(uses),
      ...(incident === '' ? {} : { incidentRef: incident }),
      ...(planId === undefined ? {} : { basedOnPlanId: planId }),
      ...(degraded ? { acknowledgeDegradedNotification: true } : {}),
    }
    try {
      const activation = await withReauth(
        client,
        confirmIdentity,
        () =>
          client.operation('activateBreakGlassOnTargets', {
            idempotencyKey,
            body: { targets: targetIds, ...request },
          }),
        { breakGlassActivation: { targets: targetIds, request } },
      )
      await queryClient.invalidateQueries({ queryKey: breakGlassKeys.all })
      onActivated(activation, new Map(allTargets.map((target) => [target.id, target.path])))
    } catch (error) {
      const known = refusalOfError(error)
      if (known === undefined) setFailure(describeError(error))
      else {
        setRefusal(known)
        setFailure(describeError(error))
      }
      void queryClient.invalidateQueries({ queryKey: breakGlassKeys.all })
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }

  return (
    <form noValidate onSubmit={(event) => void submit(event)}>
      <DialogHeader>
        <DialogTitle>{t('breakGlass.activate.title')}</DialogTitle>
        <DialogDescription>{t('breakGlass.activate.description')}</DialogDescription>
      </DialogHeader>
      <DialogSection className="flex max-h-[60vh] flex-col gap-5 overflow-y-auto">
        {notMine ? (
          <p className="m-0 text-sm" data-not-my-plan="">
            {t('breakGlass.activate.notMyPlan', { target: av.target.path })}
          </p>
        ) : null}
        {/* Targets */}
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="text-sm font-medium text-foreground">
            {t('breakGlass.activate.targets')}
          </legend>
          <p className="m-0 text-xs text-foreground-lighter">
            {t('breakGlass.activate.targets.hint', { max: MAX_TARGETS })}
          </p>
          <ul className="m-0 flex list-none flex-col gap-1 p-0" data-targets="">
            {allTargets.map((target, index) => (
              <li
                key={target.id}
                className="flex flex-wrap items-center gap-2 text-sm"
                data-target={target.id}
              >
                <code className="font-mono text-xs break-all">{target.path}</code>
                <TierChip tier={target.tier} />
                {index === 0 ? null : (
                  <Button
                    type="button"
                    variant="text"
                    size="tiny"
                    onClick={() => setExtras(extras.filter((extra) => extra.id !== target.id))}
                  >
                    {t('breakGlass.activate.targets.remove', { target: target.path })}
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {allTargets.length < MAX_TARGETS && candidates.length > 0 ? (
            <div className="max-w-sm">
              <Field id={`${formId}-add`} label={t('breakGlass.activate.targets.add')}>
                <NativeSelect
                  id={`${formId}-add`}
                  value=""
                  options={[
                    { value: '', label: t('breakGlass.activate.targets.addNone') },
                    ...candidates.map((target) => ({ value: target.id, label: target.path })),
                  ]}
                  onChange={(event) => {
                    const target = candidates.find((c) => c.id === event.target.value)
                    if (target !== undefined) {
                      setExtras([
                        ...extras,
                        { id: target.id, path: target.path, tier: target.tier },
                      ])
                    }
                  }}
                />
              </Field>
            </div>
          ) : null}
        </fieldset>

        {/* Rules */}
        <fieldset className="flex min-w-0 flex-col gap-2" aria-describedby={`${formId}-rules-hint`}>
          <legend className="text-sm font-medium text-foreground">
            {t('breakGlass.activate.rules')}
          </legend>
          <p id={`${formId}-rules-hint`} className="m-0 text-xs text-foreground-lighter">
            {t('breakGlass.activate.rules.hint')}
          </p>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {rules.map((rule) => {
              const boxId = `${formId}-rule-${rule.id}`
              return (
                <li
                  key={rule.id}
                  className="flex items-start gap-3 rounded-md border border-default p-3"
                  data-rule={rule.id}
                >
                  <Checkbox
                    id={boxId}
                    checked={chosen.has(rule.id)}
                    onCheckedChange={(checked) => {
                      const next = new Set(chosen)
                      if (checked === true) next.add(rule.id)
                      else next.delete(rule.id)
                      setChosen(next)
                    }}
                    aria-describedby={`${boxId}-protects`}
                  />
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <Label htmlFor={boxId} className="flex flex-wrap items-baseline gap-2">
                      <code className="font-mono text-xs">{rule.id}</code>
                      <span
                        className="text-xs text-foreground-light"
                        data-risk={rule.riskTier ?? undefined}
                      >
                        {riskLabel(rule.riskTier) ?? ''}
                      </span>
                    </Label>
                    <p id={`${boxId}-protects`} className="m-0 text-xs text-foreground-light">
                      {ruleProtects(rule.id)}
                    </p>
                  </div>
                </li>
              )
            })}
          </ul>
          {shown(problems.rules) === undefined ? null : (
            <p className="m-0 text-xs text-destructive" role="alert">
              {problems.rules}
            </p>
          )}
        </fieldset>

        <Field
          id={`${formId}-incident`}
          label={t('breakGlass.activate.incident')}
          description={t('breakGlass.activate.incident.hint')}
          error={shown(problems.incident)}
        >
          <Input
            id={`${formId}-incident`}
            value={incident}
            maxLength={64}
            autoComplete="off"
            aria-describedby={`${formId}-incident-description`}
            aria-invalid={shown(problems.incident) !== undefined}
            onChange={(event) => setIncident(event.target.value)}
          />
        </Field>

        <Field
          id={`${formId}-reason`}
          label={t('breakGlass.activate.reason')}
          description={t('breakGlass.activate.reason.hint')}
          error={shown(problems.reason)}
        >
          <Textarea
            id={`${formId}-reason`}
            rows={4}
            value={reason}
            maxLength={REASON_MAX}
            autoComplete="off"
            aria-describedby={`${formId}-reason-description ${formId}-reason-count`}
            aria-invalid={shown(problems.reason) !== undefined}
            onChange={(event) => setReason(event.target.value)}
          />
        </Field>
        <p id={`${formId}-reason-count`} className="-mt-3 m-0 text-xs text-foreground-lighter">
          {t('breakGlass.activate.reason.count', {
            count: reason.length,
            max: REASON_MAX,
            min: REASON_MIN,
          })}
        </p>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            id={`${formId}-duration`}
            label={t('breakGlass.activate.duration')}
            description={
              !caps.byTier && risk !== null && av.riskTier !== null && risk !== av.riskTier
                ? t('breakGlass.activate.duration.hintStrictest', { max: caps.maxMinutes })
                : t('breakGlass.activate.duration.hint', { max: caps.maxMinutes })
            }
          >
            <NativeSelect
              id={`${formId}-duration`}
              value={duration}
              aria-describedby={`${formId}-duration-description`}
              options={durationOptions(caps.maxMinutes).map((minutes) => ({
                value: String(minutes),
                label: t('breakGlass.activate.duration.option', { n: minutes }),
              }))}
              onChange={(event) => setDuration(event.target.value)}
            />
          </Field>
          <Field
            id={`${formId}-uses`}
            label={t('breakGlass.activate.uses')}
            description={t('breakGlass.activate.uses.hint', { max: caps.maxUses })}
            error={shown(problems.uses)}
          >
            <Input
              id={`${formId}-uses`}
              type="number"
              inputMode="numeric"
              min={1}
              max={caps.maxUses}
              value={uses}
              aria-describedby={`${formId}-uses-description`}
              aria-invalid={shown(problems.uses) !== undefined}
              onChange={(event) => setUses(event.target.value)}
            />
          </Field>
        </div>

        {/* Who is told */}
        <section
          className="flex flex-col gap-2 rounded-md border border-default bg-surface-100 p-3"
          aria-labelledby={`${formId}-channel`}
          data-notification={degraded ? 'degraded' : 'external'}
        >
          <h3 id={`${formId}-channel`} className="m-0 text-sm font-medium text-foreground">
            {t('breakGlass.activate.channel')}
          </h3>
          {degraded ? (
            <>
              <p className="m-0 flex gap-2 text-sm">
                <AlertTriangle
                  aria-hidden="true"
                  className="mt-0.5 size-4 shrink-0 text-warning-600"
                />
                <span>
                  {t('breakGlass.activate.channel.degraded', {
                    minutes: caps.maxMinutes,
                    uses: caps.maxUses,
                  })}
                </span>
              </p>
              <div className="flex items-start gap-3">
                <Checkbox
                  id={`${formId}-ack`}
                  checked={acknowledged}
                  onCheckedChange={(checked) => setAcknowledged(checked === true)}
                  aria-invalid={shown(problems.ack) !== undefined}
                />
                <Label htmlFor={`${formId}-ack`} className="text-sm font-normal">
                  {t('breakGlass.activate.channel.ack')}
                </Label>
              </div>
              {shown(problems.ack) === undefined ? null : (
                <p className="m-0 text-xs text-destructive" role="alert">
                  {problems.ack}
                </p>
              )}
            </>
          ) : (
            <p className="m-0 text-sm">
              {t('breakGlass.activate.channel.external', { n: av.notification.enabledChannels })}
            </p>
          )}
        </section>

        {production.map((target, index) => {
          const fieldId = `${formId}-typed-${index}`
          const wrong =
            tried && !matchesExpectedText(typed[target.id] ?? '', target.path)
              ? t('breakGlass.activate.confirm.mismatch')
              : undefined
          return (
            <Field
              key={target.id}
              id={fieldId}
              label={t('breakGlass.activate.confirm', { path: target.path })}
              description={t('breakGlass.activate.confirm.hint')}
              error={wrong}
            >
              <Input
                id={fieldId}
                data-typed-target={target.id}
                value={typed[target.id] ?? ''}
                autoComplete="off"
                spellCheck={false}
                aria-describedby={`${fieldId}-description`}
                aria-invalid={wrong !== undefined}
                onChange={(event) => setTyped({ ...typed, [target.id]: event.target.value })}
              />
            </Field>
          )
        })}

        {wait === undefined ? null : (
          <p
            className="m-0 rounded-md border border-warning-500 bg-warning/10 p-3 text-sm"
            data-objection-window=""
          >
            {t('breakGlass.activate.wait', { n: wait })}
          </p>
        )}

        <p className="m-0 text-xs text-foreground-light" data-risk-tier={risk ?? undefined}>
          {riskLabel(risk) === undefined ? null : `${riskLabel(risk)}. `}
          {t('breakGlass.activate.proof')}
        </p>

        {refusal === null ? null : (
          <div role="alert" className="flex flex-col gap-2" data-refusal={refusal.code}>
            <p className="m-0 text-sm font-medium text-destructive">
              {t('breakGlass.activate.refused')}
            </p>
            <RefusalList refusals={[refusal]} />
          </div>
        )}
        {failure === undefined || refusal !== null ? null : (
          <p role="alert" className="m-0 text-sm text-destructive" data-failure="">
            {failure}
          </p>
        )}
      </DialogSection>
      <DialogFooter>
        <Button type="button" variant="default" disabled={pending} onClick={onCancel}>
          {t('breakGlass.activate.cancel')}
        </Button>
        <Button type="submit" variant="danger" loading={pending}>
          {t('breakGlass.activate.submit')}
        </Button>
      </DialogFooter>
    </form>
  )
}

function Activated({
  activation,
  paths,
  plan,
  onReplan,
  onOpenGrant,
  onClose,
}: {
  readonly activation: Activation
  /** The paths of the targets the form named (the answer carries ids only). */
  readonly paths: ReadonlyMap<string, string>
  readonly plan: boolean
  readonly onReplan: ((grantId: string) => Promise<void>) | undefined
  readonly onOpenGrant: ((grantId: string) => void) | undefined
  readonly onClose: () => void
}): ReactNode {
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string | undefined>()
  const first = activation.grants[0]
  const until = first === undefined ? '' : (formatUtc(first.expiresAt) ?? first.expiresAt)
  // One activation has one objection window, so its grants wait together.
  const opensAt = first === undefined ? undefined : waitsUntil(first)
  const targetPaths = activation.grants
    .map((grant) => paths.get(grant.targetId) ?? grant.targetId)
    .join(', ')
  return (
    <div data-activated={activation.activationId}>
      <DialogHeader>
        <DialogTitle>
          {opensAt === undefined
            ? t('breakGlass.activate.done.title')
            : t('breakGlass.activate.done.titleWaiting')}
        </DialogTitle>
        <DialogDescription>
          {t(
            opensAt === undefined
              ? 'breakGlass.activate.done.body'
              : 'breakGlass.activate.done.bodyWaiting',
            {
              opens: opensAt === undefined ? '' : (formatUtc(opensAt) ?? opensAt),
              targets: targetPaths,
              until,
              uses:
                first?.maxUses === null || first === undefined
                  ? ''
                  : t('breakGlass.activate.done.uses', { n: first.maxUses }),
              inProduct: activation.notifications.inProduct,
              queued: activation.notifications.deliveriesQueued,
            },
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogSection className="flex flex-col gap-2">
        <p className="m-0 text-sm">
          {opensAt === undefined
            ? t('breakGlass.activate.done.next')
            : t('breakGlass.activate.done.nextWaiting')}
        </p>
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs">
          {activation.grants.map((grant) => (
            <li key={grant.grantId} className="flex flex-wrap gap-x-2">
              <code className="font-mono">{grant.grantId}</code>
              <span className="font-mono">{paths.get(grant.targetId) ?? grant.targetId}</span>
            </li>
          ))}
        </ul>
        {failure === undefined ? null : (
          <p role="alert" className="m-0 text-sm text-destructive">
            {failure}
          </p>
        )}
      </DialogSection>
      <DialogFooter>
        {first !== undefined && onOpenGrant !== undefined ? (
          <Button type="button" variant="default" onClick={() => onOpenGrant(first.grantId)}>
            {t('breakGlass.activate.done.view')}
          </Button>
        ) : (
          <Button type="button" variant="default" onClick={onClose}>
            {t('breakGlass.activate.close')}
          </Button>
        )}
        {plan && first !== undefined && opensAt === undefined && onReplan !== undefined ? (
          <Button
            type="button"
            variant="primary"
            loading={pending}
            onClick={() => {
              setPending(true)
              setFailure(undefined)
              onReplan(first.grantId)
                .then(onClose)
                .catch((error: unknown) => setFailure(describeError(error)))
                .finally(() => setPending(false))
            }}
          >
            {t('breakGlass.activate.done.replan')}
          </Button>
        ) : null}
      </DialogFooter>
    </div>
  )
}
