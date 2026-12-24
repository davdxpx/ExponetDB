import { ChevronRight, Search } from '@exponetdb/icons'
import { Badge, Button, Input, Textarea } from '@exponetdb/ui'
import { TimestampInfo, UntrustedText } from '@exponetdb/ui-patterns'
import { type FormEvent, type ReactNode, useId, useRef, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { usePlanAction } from '../../lib/api/plan-action.ts'
import { t } from '../../lib/i18n/i18n.ts'
import { Field } from '../access/fields.tsx'
import { NoMatch } from '../access/no-match.tsx'
import type { StatusLine } from '../access/status.tsx'
import { policyRuleWords } from '../plans/policy-rule-words.ts'
import type { PolicyRule } from './keys.ts'
import {
  type ApprovalRequirement,
  approvalNeed,
  areaLabel,
  areaOf,
  DATA_READ_RULE,
  installationParams,
  isChanged,
  latestSettings,
  parseParams,
  RULE_AREAS,
  refusesAll,
  refusesAllAt,
  requirementOf,
  severityLabel,
  withoutEffect,
} from './policy-model.ts'

type View = 'approval' | 'changed' | 'all'

interface Row {
  readonly rule: PolicyRule
  /** The rule in plain words; its own description when this Web App has none for it. */
  readonly words: string
  readonly requirement: ApprovalRequirement | undefined
}

/**
 * Every policy rule, by area and in plain words. The list opens with the rules that ask for an
 * approval, because that is what a person comes for; the counts beside the views say how many
 * more there are and whether any was changed. A row opens to all the server says about the rule:
 * its id, version, own description, defaults and settings. Rows out of view stay mounted, so that
 * what somebody typed into one is still there when it comes back.
 */
export function PolicyRules({
  rules,
  requirements,
  line,
  canManage,
}: {
  readonly rules: readonly PolicyRule[]
  /** Absent from a server that does not say which rules ask for an approval. */
  readonly requirements: readonly ApprovalRequirement[] | undefined
  readonly line: StatusLine
  readonly canManage: boolean
}): ReactNode {
  const ids = useId()
  const rows = rules.map(
    (rule): Row => ({
      rule,
      words: policyRuleWords(rule.id)?.wants ?? rule.description,
      requirement: requirementOf(requirements, rule),
    }),
  )
  const inView: Readonly<Record<View, readonly Row[]>> = {
    approval: rows.filter(
      ({ rule, requirement }) =>
        approvalNeed(rule, requirement) !== undefined || refusesAll(rule, requirement),
    ),
    changed: rows.filter((row) => isChanged(row.rule)),
    all: rows,
  }
  const [chosen, setChosen] = useState<View>('approval')
  const [text, setText] = useState('')
  // A view that holds nothing is not offered, and a rule can leave it while the page is open.
  const views = (['approval', 'changed', 'all'] as const).filter((each) => inView[each].length > 0)
  const view = views.includes(chosen) ? chosen : 'all'
  const field = useRef<HTMLInputElement>(null)
  const wanted = text.trim().toLowerCase()
  // A search looks through every rule: a rule out of view would look like one that does not exist.
  const shown =
    wanted === ''
      ? inView[view]
      : rows.filter(({ rule, words }) =>
          [rule.id, rule.description, words].some((each) => each.toLowerCase().includes(wanted)),
        )
  const viewLabel: Readonly<Record<View, string>> = {
    approval: t('settings.policies.view.approval'),
    changed: t('settings.policies.state.changed'),
    all: t('settings.policies.view.all'),
  }
  return (
    <section aria-labelledby="policy-rules-title" className="flex flex-col gap-4">
      <h2 id="policy-rules-title" className="text-base font-medium text-foreground">
        {t('settings.policies.rules')}
      </h2>
      <search className="flex flex-wrap items-center gap-2">
        {views.map((each) => (
          <Button
            key={each}
            type="button"
            size="small"
            variant={wanted === '' && view === each ? 'default' : 'outline'}
            aria-pressed={wanted === '' && view === each}
            onClick={() => {
              setChosen(each)
              setText('')
            }}
          >
            {viewLabel[each]}{' '}
            {each === 'changed' ? (
              <Badge variant="warning">{inView[each].length}</Badge>
            ) : (
              <span className="text-foreground-lighter tabular-nums">{inView[each].length}</span>
            )}
          </Button>
        ))}
        <div className="relative w-full sm:ml-auto sm:w-64">
          <label htmlFor={`${ids}-q`} className="sr-only">
            {t('settings.policies.search')}
          </label>
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-foreground-lighter"
          />
          <Input
            ref={field}
            id={`${ids}-q`}
            type="search"
            size="small"
            className="pl-7"
            autoComplete="off"
            maxLength={128}
            placeholder={t('settings.policies.search')}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </div>
      </search>
      <p role="status" className="text-xs text-foreground-lighter">
        {t('settings.policies.shown', { shown: shown.length, total: rows.length })}
      </p>
      <div id="policy-rules" className="flex flex-col gap-6">
        {shown.length === 0 ? (
          <NoMatch
            onReset={() => {
              setText('')
              // The button leaves with the message: the keyboard goes on in the search.
              field.current?.focus()
            }}
          />
        ) : null}
        {RULE_AREAS.map((area) => {
          const own = rows.filter(({ rule }) => areaOf(rule.id) === area)
          if (own.length === 0) return null
          return (
            <section
              key={area}
              aria-labelledby={`${ids}-${area}`}
              hidden={!own.some((row) => shown.includes(row))}
              className="flex flex-col gap-2 [&[hidden]]:hidden"
            >
              <h3 id={`${ids}-${area}`} className="text-sm text-foreground-light">
                {areaLabel(area)}
              </h3>
              <ul className="overflow-hidden rounded-lg border border-default bg-surface-100">
                {own.map((row) => (
                  <RuleRow
                    key={row.rule.id}
                    row={row}
                    hidden={!shown.includes(row)}
                    line={line}
                    canManage={canManage}
                  />
                ))}
              </ul>
            </section>
          )
        })}
      </div>
    </section>
  )
}

function RuleRow({
  row: { rule, words, requirement },
  hidden,
  line,
  canManage,
}: {
  readonly row: Row
  readonly hidden: boolean
  readonly line: StatusLine
  readonly canManage: boolean
}): ReactNode {
  const [open, setOpen] = useState(false)
  const formId = useId()
  const settings = latestSettings(rule)
  const changed = isChanged(rule)
  const need = approvalNeed(rule, requirement)
  const refuses = refusesAll(rule, requirement)
  const differ = requirement?.targetOverrides ?? 0
  return (
    <li
      data-rule={rule.id}
      data-state={changed ? 'changed' : 'default'}
      hidden={hidden}
      className="-mt-px border-t border-default"
    >
      <details className="group">
        <summary className="flex cursor-pointer list-none items-start gap-2 px-4 py-2.5 hover:bg-surface-200 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 [&::-webkit-details-marker]:hidden">
          <ChevronRight
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-foreground-lighter group-open:rotate-90"
          />
          <span className="flex min-w-0 grow items-start justify-between gap-3">
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm text-foreground wrap-anywhere">{words}</span>
              {differ === 0 ? null : (
                <span className="text-xs text-foreground-light">
                  {t('policies.approvals.required.overrides', { count: differ })}
                </span>
              )}
            </span>
            <span className="flex shrink-0 flex-col items-end gap-1.5 sm:flex-row sm:items-center">
              {changed ? (
                <Badge variant="warning">{t('settings.policies.state.changed')}</Badge>
              ) : null}
              {refuses ? (
                <Badge variant="warning">{t('policies.approvals.required.unusable')}</Badge>
              ) : need === undefined ? null : (
                <Badge>{t('policies.approvals.required.count', { count: need })}</Badge>
              )}
            </span>
          </span>
        </summary>
        <div className="flex flex-col gap-3 border-t border-default bg-background px-4 py-4 sm:pl-10">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <code className="font-mono text-xs text-foreground wrap-anywhere">{rule.id}</code>
            <Badge>{severityLabel(rule.severity)}</Badge>
            <span className="text-xs text-foreground-lighter">
              {t('settings.policies.version', { version: rule.version })}
            </span>
          </p>
          {words === rule.description ? null : (
            <p className="text-sm text-foreground-light wrap-anywhere">{rule.description}</p>
          )}
          <p className="text-xs text-foreground-lighter wrap-anywhere">
            {t('settings.policies.appliesTo', { kinds: rule.appliesTo.join(', ') })}
          </p>
          {refuses ? (
            <p className="text-sm text-foreground">
              {t('policies.approvals.required.unusable.why')}
            </p>
          ) : null}
          <div className="flex flex-col gap-1">
            <p className="text-xs font-medium text-foreground">{t('settings.policies.defaults')}</p>
            <UntrustedText
              text={JSON.stringify(rule.defaults)}
              mono
              maxLines={6}
              label={t('settings.policies.defaults')}
            />
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-xs font-medium text-foreground">{t('settings.policies.settings')}</p>
            {settings.length === 0 ? (
              <p className="text-sm text-foreground-lighter">
                {t('settings.policies.settings.none')}
              </p>
            ) : (
              <ul className="flex flex-col gap-2">
                {settings.map((setting) => (
                  <li
                    key={`${setting.scopeKind}:${setting.scopeId}`}
                    className="flex flex-col gap-0.5 text-sm"
                  >
                    <span className="flex flex-wrap items-baseline gap-x-2">
                      <code className="font-mono text-xs">
                        {setting.scopeKind === 'installation'
                          ? t('settings.policies.scope.installation')
                          : `${setting.scopeKind} ${setting.scopeId}`}
                      </code>
                      <span className="text-foreground-lighter">
                        {t('settings.policies.revision', { revision: setting.revision })}
                      </span>
                      <TimestampInfo timestamp={setting.createdAt} />
                      {withoutEffect(rule, setting) ? (
                        <Badge>{t('settings.policies.settings.noEffect')}</Badge>
                      ) : null}
                    </span>
                    {refusesAllAt(rule, setting) ? (
                      <span className="text-sm text-foreground">
                        {t('policies.approvals.required.unusable.why')}
                      </span>
                    ) : null}
                    {withoutEffect(rule, setting) ? (
                      <span className="text-xs text-foreground-light">
                        {t('settings.policies.settings.noEffect.why')}
                      </span>
                    ) : null}
                    <UntrustedText
                      text={JSON.stringify(setting.params)}
                      mono
                      maxLines={6}
                      label={t('settings.policies.settings')}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
          {rule.id === DATA_READ_RULE ? (
            <a href="#data-read-policy" className="self-start text-sm text-foreground underline">
              {t('settings.policies.dataRead.title')}
            </a>
          ) : canManage ? (
            <div className="flex flex-col gap-2">
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="tiny"
                  aria-expanded={open}
                  aria-controls={formId}
                  onClick={() => setOpen((value) => !value)}
                >
                  {open ? t('settings.policies.change.hide') : t('settings.policies.change')}
                </Button>
              </div>
              <div id={formId} hidden={!open}>
                {open ? <RuleForm rule={rule} line={line} /> : null}
              </div>
            </div>
          ) : null}
        </div>
      </details>
    </li>
  )
}

function RuleForm({
  rule,
  line,
}: {
  readonly rule: PolicyRule
  readonly line: StatusLine
}): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const id = useId()
  const [text, setText] = useState(JSON.stringify(installationParams(rule), null, 2))
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const params = parseParams(text)
    if (params === undefined) {
      setError(t('settings.policies.params.invalid'))
      return
    }
    setError(undefined)
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    line.clear()
    try {
      await createPlan(() =>
        client.operation('planPolicySettings', {
          body: { ruleId: rule.id, scopeKind: 'installation', scopeId: 'installation', params },
        }),
      )
    } catch (failure) {
      line.fail(failure)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <form className="rule-form flex flex-col gap-2" noValidate onSubmit={submit}>
      <Field
        id={`${id}-params`}
        label={t('settings.policies.params', { rule: rule.id })}
        description={t('settings.policies.params.hint')}
        error={error}
      >
        <Textarea
          id={`${id}-params`}
          rows={5}
          spellCheck={false}
          autoComplete="off"
          className="font-mono text-xs"
          value={text}
          aria-invalid={error !== undefined}
          aria-describedby={`${id}-params-description`}
          onChange={(event) => setText(event.target.value)}
        />
      </Field>
      <div>
        <Button type="submit" variant="default" size="small" loading={busy}>
          {t('settings.policies.plan')}
        </Button>
      </div>
    </form>
  )
}
