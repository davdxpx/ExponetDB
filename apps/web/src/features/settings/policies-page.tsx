import {
  Button,
  Input,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
} from '@exponetdb/ui'
import { readableValue, TierChip, UntrustedText } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useId, useRef, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { usePlanAction } from '../../lib/api/plan-action.ts'
import { describeError, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsForAll } from '../../lib/session/holds-at.ts'
import { Field, NativeSelect } from '../access/fields.tsx'
import { ListView } from '../access/list-view.tsx'
import { type StatusLine, StatusLines, useStatusLine } from '../access/status.tsx'
import { isTargetId } from '../target-ops/ids.ts'
import { ApprovalRulesSection } from './approval-rules.tsx'
import {
  type PolicyRule,
  policiesQuery,
  SETTINGS_PAGE_LIMIT,
  type TargetItem,
  targetsQuery,
} from './keys.ts'
import {
  columnsOf,
  DATA_READ_MODES,
  DATA_READ_RULE,
  type DataReadMode,
  installationParams,
  isDataReadMode,
  latestSettings,
  modeByTier,
  modeLabel,
  modeText,
  parseColumns,
  refusesAll,
  requirementOf,
  targetParams,
} from './policy-model.ts'
import { PolicyRules } from './policy-rules.tsx'
import { SettingsFrame } from './settings-frame.tsx'

/**
 * `/settings/policies`: the policy rules with their defaults and configured
 * revisions (`GET /policy-settings`), and changes as plans
 * (`POST /policy-settings/plans`, `policy.manage`; the review page opens and
 * shows whether the change lowers safety, which only an owner may plan). Who
 * approves comes first, then who reads rows (OD-13), then every rule in plain
 * words. Parameters are shown as text; nothing in them is interpreted.
 */
export function PoliciesPage(): ReactNode {
  const { client } = useApi()
  const me = useMe()
  const canManage = holdsForAll(me, 'policy.manage')
  const line = useStatusLine()
  const policies = useQuery(policiesQuery(client))
  const readable = toReadable(policies)
  return (
    <SettingsFrame
      title={t('settings.policies.title')}
      description={t('settings.policies.description')}
    >
      <StatusLines line={line} />
      {canManage ? null : (
        <p className="text-sm text-foreground-light">{t('settings.policies.manage.missing')}</p>
      )}
      <ListView
        readable={readable}
        error={policies.error}
        what={t('settings.policies.what')}
        permission="access.read"
        isEmpty={(value) => value.rules.length === 0}
        emptyTitle={t('settings.policies.empty.title')}
        emptyDescription={t('settings.policies.empty.body')}
        onRetry={() => void policies.refetch()}
        busy={policies.isFetching}
      >
        {(value) => {
          const dataRead = value.rules.find((rule) => rule.id === DATA_READ_RULE)
          return (
            <div className="flex flex-col gap-10">
              {value.approvals === undefined ? null : (
                <ApprovalRulesSection
                  approvals={value.approvals}
                  refusing={
                    value.rules.filter((rule) =>
                      refusesAll(rule, requirementOf(value.approvals?.requirements, rule)),
                    ).length
                  }
                  line={line}
                  canManage={canManage}
                />
              )}
              {dataRead === undefined ? (
                <p className="text-sm text-foreground-light">
                  {t('settings.policies.dataRead.missing')}
                </p>
              ) : (
                <DataReadSection rule={dataRead} line={line} canManage={canManage} />
              )}
              <PolicyRules
                rules={value.rules}
                requirements={value.approvals?.requirements}
                line={line}
                canManage={canManage}
              />
            </div>
          )
        }}
      </ListView>
    </SettingsFrame>
  )
}

function modeOf(params: Readonly<Record<string, unknown>>): DataReadMode | undefined {
  const mode = params['mode']
  return isDataReadMode(mode) ? mode : undefined
}

function DataReadSection({
  rule,
  line,
  canManage,
}: {
  readonly rule: PolicyRule
  readonly line: StatusLine
  readonly canManage: boolean
}): ReactNode {
  const params = installationParams(rule)
  const mode = modeOf(params)
  const targetSettings = latestSettings(rule).filter((setting) => setting.scopeKind === 'target')
  const [open, setOpen] = useState(false)
  const formId = useId()
  return (
    <section
      id="data-read-policy"
      aria-labelledby="data-read-title"
      className="flex flex-col gap-4"
    >
      <h2 id="data-read-title" className="text-base font-medium text-foreground">
        {t('settings.policies.dataRead.title')}
      </h2>
      {mode === undefined ? (
        <p className="text-sm text-foreground" role="alert">
          {t('settings.policies.dataRead.invalid')}
        </p>
      ) : (
        <ModeTable mode={mode} />
      )}
      <p className="text-sm text-foreground-light">{t('settings.policies.dataRead.description')}</p>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-1">
          <h3 className="text-sm font-medium text-foreground">
            {t('settings.policies.dataRead.masked')}
          </h3>
          {columnsOf(params['sensitiveColumns']).length === 0 ? (
            <p className="text-sm text-foreground-lighter">
              {t('settings.policies.dataRead.masked.none')}
            </p>
          ) : (
            <UntrustedText
              text={columnsOf(params['sensitiveColumns']).join('\n')}
              mono
              maxLines={20}
              label={t('settings.policies.dataRead.masked')}
            />
          )}
        </div>
        <div className="flex flex-col gap-1">
          <h3 className="text-sm font-medium text-foreground">
            {t('settings.policies.dataRead.targets')}
          </h3>
          {targetSettings.length === 0 ? (
            <p className="text-sm text-foreground-lighter">
              {t('settings.policies.dataRead.targets.none')}
            </p>
          ) : (
            <ul className="flex flex-col gap-3 text-sm">
              {targetSettings.map((setting) => {
                const own = modeOf(setting.params)
                const masks = Object.hasOwn(setting.params, 'sensitiveColumns')
                const columns = columnsOf(setting.params['sensitiveColumns'])
                return (
                  <li key={setting.scopeId} className="flex flex-wrap items-baseline gap-x-2">
                    <code className="font-mono text-xs">{setting.scopeId}</code>
                    <span>
                      {own === undefined
                        ? t('settings.policies.dataRead.inherits')
                        : modeLabel(own)}
                    </span>
                    <span className="text-foreground-lighter">
                      {t('settings.policies.revision', { revision: setting.revision })}
                    </span>
                    {masks ? (
                      <div className="flex w-full min-w-0 flex-col gap-0.5 text-foreground-light">
                        <span>{t('settings.policies.dataRead.masked')}</span>
                        {columns.length === 0 ? (
                          <span>{t('settings.policies.dataRead.masked.none')}</span>
                        ) : (
                          <UntrustedText
                            text={columns.join('\n')}
                            mono
                            maxLines={6}
                            label={t('settings.policies.dataRead.masked')}
                          />
                        )}
                      </div>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>
      {canManage ? (
        <>
          <div>
            <Button
              type="button"
              variant="outline"
              size="small"
              aria-expanded={open}
              aria-controls={formId}
              onClick={() => setOpen((value) => !value)}
            >
              {open ? t('settings.policies.change.hide') : t('settings.policies.dataRead.change')}
            </Button>
          </div>
          <div id={formId} hidden={!open}>
            {open ? <DataReadForm rule={rule} line={line} /> : null}
          </div>
        </>
      ) : null}
    </section>
  )
}

function ModeTable({ mode }: { readonly mode: DataReadMode }): ReactNode {
  const who = modeByTier(mode)
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-foreground">
        {t('settings.policies.dataRead.current', { mode: modeLabel(mode) })}{' '}
        <span className="text-foreground-light">{modeText(mode)}</span>
      </p>
      <Table id="data-read-tiers">
        <TableCaption className="sr-only">{t('settings.policies.dataRead.caption')}</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">{t('settings.policies.dataRead.tier')}</TableHead>
            <TableHead scope="col">{t('settings.policies.dataRead.who')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow data-tier="prod">
            <TableCell>
              <TierChip tier="prod" />
            </TableCell>
            <TableCell>{who.prod}</TableCell>
          </TableRow>
          <TableRow data-tier="nonprod">
            <TableCell>
              <TierChip tier="nonprod" />
            </TableCell>
            <TableCell>{who.nonprod}</TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </div>
  )
}

function DataReadForm({
  rule,
  line,
}: {
  readonly rule: PolicyRule
  readonly line: StatusLine
}): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const id = useId()
  const targets = useQuery(targetsQuery(client))
  const targetList: readonly TargetItem[] = readableValue(toReadable(targets))?.items ?? []
  // The list holds the first page only; a target beyond it (or any target, when the read fails) is typed.
  const cut = targets.data !== undefined && targets.data.nextCursor !== null
  const initial = installationParams(rule)
  const [scope, setScope] = useState('installation')
  const [typed, setTyped] = useState('')
  // A typed ID is checked when the field is left or the form is sent, not on every key.
  const [typedChecked, setTypedChecked] = useState(false)
  const typedInvalid = typed.trim() !== '' && !isTargetId(typed.trim())
  const typedError = typedChecked && typedInvalid
  const [mode, setMode] = useState<DataReadMode>(modeOf(initial) ?? 'by_tier')
  const [columns, setColumns] = useState(columnsOf(initial['sensitiveColumns']).join('\n'))
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  const choose = (next: string): void => {
    setScope(next)
    const params = next === 'installation' ? installationParams(rule) : targetParams(rule, next)
    setMode(modeOf(params) ?? 'by_tier')
    setColumns(columnsOf(params['sensitiveColumns']).join('\n'))
  }

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (typedInvalid) {
      setTypedChecked(true)
      return
    }
    const parsed = parseColumns(columns)
    if (!parsed.ok) {
      setError(t('settings.policies.dataRead.columns.invalid', { line: parsed.line }))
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
          body: {
            ruleId: DATA_READ_RULE,
            scopeKind: scope === 'installation' ? 'installation' : 'target',
            scopeId: scope,
            params: { mode, sensitiveColumns: parsed.columns },
          },
        }),
      )
    } catch (failure) {
      line.fail(failure)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  const typeTarget = (value: string): void => {
    setTyped(value)
    const next = value.trim()
    if (isTargetId(next)) choose(next)
    // A plan is never made for an ID the field no longer shows.
    else if (scope === typed.trim()) choose('installation')
  }

  const chosenTarget = targetList.find((target) => target.id === scope)
  const unlisted = scope !== 'installation' && chosenTarget === undefined
  return (
    <form id="data-read-form" className="flex flex-col gap-3" noValidate onSubmit={submit}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field
          id={`${id}-scope`}
          label={t('settings.policies.scope')}
          description={
            targets.isError
              ? t('settings.policies.scope.targetsFailed', { reason: describeError(targets.error) })
              : cut
                ? t('settings.policies.scope.cut', { count: SETTINGS_PAGE_LIMIT })
                : t('settings.policies.scope.hint')
          }
        >
          <NativeSelect
            id={`${id}-scope`}
            value={scope}
            aria-describedby={`${id}-scope-description`}
            options={[
              { value: 'installation', label: t('settings.policies.scope.installation') },
              ...targetList.map((target) => ({
                value: target.id,
                label: t('settings.policies.scope.target', {
                  path: target.path,
                  tier:
                    target.tier === 'prod' ? t('settings.tier.prod') : t('settings.tier.nonprod'),
                }),
              })),
              ...(unlisted
                ? [{ value: scope, label: t('settings.policies.scope.typedOption', { id: scope }) }]
                : []),
            ]}
            onChange={(event) => {
              setTyped('')
              choose(event.target.value)
            }}
          />
        </Field>
        <Field
          id={`${id}-mode`}
          label={t('settings.policies.dataRead.modeLabel')}
          description={modeText(mode)}
        >
          <NativeSelect
            id={`${id}-mode`}
            value={mode}
            aria-describedby={`${id}-mode-description`}
            options={DATA_READ_MODES.map((value) => ({ value, label: modeLabel(value) }))}
            onChange={(event) => {
              if (isDataReadMode(event.target.value)) setMode(event.target.value)
            }}
          />
        </Field>
      </div>
      <Field
        id={`${id}-typed`}
        label={t('settings.policies.scope.typed')}
        description={t('settings.policies.scope.typed.hint')}
        error={typedError ? t('settings.policies.scope.typed.invalid') : undefined}
      >
        <Input
          id={`${id}-typed`}
          autoComplete="off"
          spellCheck={false}
          maxLength={40}
          className="max-w-sm font-mono"
          placeholder="tgt_…"
          value={typed}
          aria-invalid={typedError}
          aria-describedby={`${id}-typed-description${typedError ? ` ${id}-typed-error` : ''}`}
          onChange={(event) => {
            setTypedChecked(false)
            typeTarget(event.target.value)
          }}
          onBlur={() => setTypedChecked(true)}
        />
      </Field>
      {chosenTarget?.tier === 'prod' ? (
        <p className="flex items-center gap-2 text-sm text-foreground-light">
          <TierChip tier="prod" /> {t('settings.policies.dataRead.prodTarget')}
        </p>
      ) : unlisted ? (
        <p className="text-sm text-foreground-light">
          {t('settings.policies.dataRead.unknownTier')}
        </p>
      ) : null}
      <Field
        id={`${id}-columns`}
        label={t('settings.policies.dataRead.columns')}
        description={t('settings.policies.dataRead.columns.hint')}
        error={error}
      >
        <Textarea
          id={`${id}-columns`}
          rows={4}
          spellCheck={false}
          autoComplete="off"
          className="font-mono text-xs"
          value={columns}
          aria-invalid={error !== undefined}
          aria-describedby={`${id}-columns-description`}
          onChange={(event) => setColumns(event.target.value)}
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
