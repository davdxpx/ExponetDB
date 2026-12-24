import type { ResponseOf } from '../../lib/api/client.ts'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import type { PolicyRule } from './keys.ts'

/**
 * The policy settings as the page shows them (policy-engine.md §5): for one
 * rule, the latest revision per scope and the parameters in effect at the
 * installation (the defaults, overridden per parameter by the latest
 * installation revision). The `data.read` rule's modes and column patterns
 * are checked here the way the rule checks them (`validDataReadParams`), so
 * a person learns a mistake before a plan is made; the server checks again.
 */
export type Setting = PolicyRule['settings'][number]
type Json = PolicyRule['defaults'][string]

export const DATA_READ_RULE = 'data.read'
export const DATA_READ_MODES = [
  'by_tier',
  'enabled',
  'agents_restricted',
  'humans_only',
  'disabled',
] as const
export type DataReadMode = (typeof DATA_READ_MODES)[number]

export function isDataReadMode(value: unknown): value is DataReadMode {
  return typeof value === 'string' && (DATA_READ_MODES as readonly string[]).includes(value)
}

const PART = '[A-Za-z_*][A-Za-z0-9_$*]{0,62}'
export const SENSITIVE_COLUMN = new RegExp(`^${PART}\\.${PART}\\.${PART}$`)
export const SENSITIVE_COLUMNS_MAX = 256

/** The latest revision of each scope, installation first, then targets by id. */
export function latestSettings(rule: PolicyRule): Setting[] {
  const latest = new Map<string, Setting>()
  for (const setting of rule.settings) {
    const key = `${setting.scopeKind}:${setting.scopeId}`
    const seen = latest.get(key)
    if (seen === undefined || setting.revision > seen.revision) latest.set(key, setting)
  }
  return [...latest.values()].sort((a, b) =>
    a.scopeKind === b.scopeKind
      ? a.scopeId.localeCompare(b.scopeId)
      : a.scopeKind === 'installation'
        ? -1
        : b.scopeKind === 'installation'
          ? 1
          : a.scopeKind.localeCompare(b.scopeKind),
  )
}

/** Whether a stored setting changes nothing: that of one target, for a rule not decided per target. */
export const withoutEffect = (rule: PolicyRule, setting: Setting): boolean =>
  rule.takesTargetSettings === false && setting.scopeKind === 'target'

/** Whether a setting that has an effect was stored for the rule. */
export const isChanged = (rule: PolicyRule): boolean =>
  latestSettings(rule).some((setting) => !withoutEffect(rule, setting))

export type ApprovalRequirement = NonNullable<
  ResponseOf<'getPolicySettings'>['approvals']
>['requirements'][number]

/** What the server says a rule asks for; nothing from a server that does not say it. */
export const requirementOf = (
  requirements: readonly ApprovalRequirement[] | undefined,
  rule: PolicyRule,
): ApprovalRequirement | undefined => requirements?.find((entry) => entry.ruleId === rule.id)

/**
 * How many people have to approve because of a rule, at the installation; `undefined` for a rule
 * that has nothing to do with approvals. 0 never means "none needed", see `refusesAll`.
 */
export function approvalNeed(
  rule: PolicyRule,
  requirement: ApprovalRequirement | undefined,
): number | undefined {
  if (requirement === undefined) return undefined
  return requirement.approvals > 0 || Object.hasOwn(rule.defaults, 'approvals')
    ? requirement.approvals
    : undefined
}

const within = (value: unknown, most: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= most

/** Whether a rule that asks for a fresh confirmation is set to a time it cannot use. */
const badReauth = (rule: PolicyRule, params: Readonly<Record<string, Json>>): boolean =>
  Object.hasOwn(rule.defaults, 'reauthWithinSeconds') && !within(params['reauthWithinSeconds'], 900)

/**
 * Whether a rule refuses everything it covers at the installation, because it is set to a number
 * of approvals (0 among them) or to a time it cannot use: the policy engine denies a `require`
 * rule that names nothing to do (`packages/policy/src/engine.ts`).
 */
export const refusesAll = (
  rule: PolicyRule,
  requirement: ApprovalRequirement | undefined,
): boolean => approvalNeed(rule, requirement) === 0 || badReauth(rule, installationParams(rule))

/** The same at one target with a setting of its own. */
export function refusesAllAt(rule: PolicyRule, setting: Setting): boolean {
  if (setting.scopeKind !== 'target' || withoutEffect(rule, setting)) return false
  const params = targetParams(rule, setting.scopeId)
  return (
    (Object.hasOwn(rule.defaults, 'approvals') && !within(params['approvals'], 10)) ||
    badReauth(rule, params)
  )
}

/** The areas of the rule list, in its order. */
export const RULE_AREAS = [
  'migrations',
  'servers',
  'backups',
  'access',
  'breakGlass',
  'other',
] as const
export type RuleArea = (typeof RULE_AREAS)[number]

const AREA_OF: Readonly<Record<string, RuleArea>> = {
  migration: 'migrations',
  drift: 'migrations',
  target: 'servers',
  registry: 'servers',
  node: 'servers',
  connections: 'servers',
  data: 'servers',
  backup: 'backups',
  restore: 'backups',
  access: 'access',
  approval: 'access',
  authorization: 'access',
  breakglass: 'breakGlass',
}

/** The area of a rule by the first part of its id; `other` for one this Web App does not know. */
export function areaOf(id: string): RuleArea {
  const [prefix = ''] = id.split('.')
  return Object.hasOwn(AREA_OF, prefix) ? (AREA_OF[prefix] as RuleArea) : 'other'
}

const AREA_LABEL: Readonly<Record<RuleArea, MessageKey>> = {
  migrations: 'settings.policies.area.migrations',
  servers: 'settings.policies.area.servers',
  backups: 'settings.policies.area.backups',
  access: 'settings.policies.area.access',
  breakGlass: 'settings.policies.area.breakGlass',
  other: 'settings.policies.area.other',
}

export function areaLabel(area: RuleArea): string {
  return t(AREA_LABEL[area])
}

/** The parameters in effect at the installation: defaults, then the latest installation revision. */
export function installationParams(rule: PolicyRule): Readonly<Record<string, Json>> {
  const installation = latestSettings(rule).find((setting) => setting.scopeKind === 'installation')
  return { ...rule.defaults, ...(installation?.params ?? {}) }
}

/** The parameters in effect at one target: the installation's, then the target's own revision. */
export function targetParams(rule: PolicyRule, targetId: string): Readonly<Record<string, Json>> {
  const own = latestSettings(rule).find(
    (setting) => setting.scopeKind === 'target' && setting.scopeId === targetId,
  )
  return { ...installationParams(rule), ...(own?.params ?? {}) }
}

const MODE_TEXT: Readonly<Record<DataReadMode, MessageKey>> = {
  by_tier: 'settings.policies.dataRead.mode.by_tier',
  enabled: 'settings.policies.dataRead.mode.enabled',
  agents_restricted: 'settings.policies.dataRead.mode.agents_restricted',
  humans_only: 'settings.policies.dataRead.mode.humans_only',
  disabled: 'settings.policies.dataRead.mode.disabled',
}

const MODE_LABEL: Readonly<Record<DataReadMode, MessageKey>> = {
  by_tier: 'settings.policies.dataRead.label.by_tier',
  enabled: 'settings.policies.dataRead.label.enabled',
  agents_restricted: 'settings.policies.dataRead.label.agents_restricted',
  humans_only: 'settings.policies.dataRead.label.humans_only',
  disabled: 'settings.policies.dataRead.label.disabled',
}

export function modeLabel(mode: DataReadMode): string {
  return t(MODE_LABEL[mode])
}

export function modeText(mode: DataReadMode): string {
  return t(MODE_TEXT[mode])
}

/** Who reads rows on each tier under a mode: [production, non-production]. */
export function modeByTier(mode: DataReadMode): {
  readonly prod: string
  readonly nonprod: string
} {
  switch (mode) {
    case 'by_tier':
      return {
        prod: t('settings.policies.dataRead.who.people'),
        nonprod: t('settings.policies.dataRead.who.all'),
      }
    case 'enabled':
      return {
        prod: t('settings.policies.dataRead.who.all'),
        nonprod: t('settings.policies.dataRead.who.all'),
      }
    case 'agents_restricted':
      return {
        prod: t('settings.policies.dataRead.who.agentsRestricted'),
        nonprod: t('settings.policies.dataRead.who.agentsRestricted'),
      }
    case 'humans_only':
      return {
        prod: t('settings.policies.dataRead.who.people'),
        nonprod: t('settings.policies.dataRead.who.people'),
      }
    case 'disabled':
      return {
        prod: t('settings.policies.dataRead.who.nobody'),
        nonprod: t('settings.policies.dataRead.who.nobody'),
      }
  }
}

/** The column patterns of a text area (one per line), or the first line that does not fit. */
export function parseColumns(
  text: string,
):
  | { readonly ok: true; readonly columns: string[] }
  | { readonly ok: false; readonly line: string } {
  const columns = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const bad = columns.find((column) => !SENSITIVE_COLUMN.test(column))
  if (bad !== undefined) return { ok: false, line: bad }
  if (columns.length > SENSITIVE_COLUMNS_MAX) return { ok: false, line: String(columns.length) }
  return { ok: true, columns: [...new Set(columns)] }
}

/** The column patterns of a parameter value as lines (anything else as nothing). */
export function columnsOf(value: Json | undefined): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

/** A JSON object typed by a person for a rule's parameters, or undefined when it is not one. */
export function parseParams(text: string): Record<string, Json> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const keys = Object.keys(parsed)
  if (keys.some((key) => !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key))) return undefined
  return parsed as Record<string, Json>
}

export function severityLabel(severity: PolicyRule['severity']): string {
  switch (severity) {
    case 'deny':
      return t('settings.policies.severity.deny')
    case 'require':
      return t('settings.policies.severity.require')
    case 'warn':
      return t('settings.policies.severity.warn')
  }
}
