import type { PolicySettings } from '@exponetdb/sdk/operations'

/**
 * The data-read policy of a target as the policy settings list it (policy
 * rule `data.read`, ADR-0028): each parameter from the most specific setting
 * that names it (target, then environment, project, product, installation),
 * else the rule's default. This is a reading aid: the server decides at every read, and
 * a setting that does not parse is shown as unreadable, never as a mode.
 */
export type DataReadScope = 'target' | 'environment' | 'project' | 'product' | 'installation'

export interface DataReadModel {
  /** Where the mode comes from; `default` when no setting for the target names one. */
  readonly from: DataReadScope | 'default'
  readonly revision: number | null
  readonly mode: (typeof MODES)[number] | 'unreadable'
  readonly sensitiveColumns: readonly string[]
}

export interface TargetScopeIds {
  readonly target: string
  readonly environment: string
  readonly project: string
  readonly product: string
}

const MODES = ['by_tier', 'enabled', 'agents_restricted', 'humans_only', 'disabled'] as const
const WIDEST_FIRST: readonly DataReadScope[] = [
  'installation',
  'product',
  'project',
  'environment',
  'target',
]
type Setting = PolicySettings['rules'][number]['settings'][number]

function modeOf(value: unknown): (typeof MODES)[number] | undefined {
  return MODES.find((candidate) => candidate === value)
}

function columnsOf(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? (value as string[])
    : undefined
}

/** The data-read policy for a target, or `undefined` when the answer does not list the rule at all. */
export function dataReadOf(
  settings: PolicySettings,
  ids: TargetScopeIds,
): DataReadModel | undefined {
  const rule = settings.rules.find((candidate) => candidate.id === 'data.read')
  if (rule === undefined) return undefined
  // As the server resolves a rule: the defaults, then the latest setting of each scope from the
  // widest to the narrowest, parameter by parameter.
  const params: Record<string, unknown> = { ...rule.defaults }
  let from: DataReadModel['from'] = 'default'
  let revision: number | null = null
  for (const scope of WIDEST_FIRST) {
    const latest = rule.settings
      .filter(
        (s) => s.scopeKind === scope && (scope === 'installation' || ids[scope] === s.scopeId),
      )
      .reduce<Setting | undefined>(
        (seen, s) => (seen === undefined || s.revision > seen.revision ? s : seen),
        undefined,
      )
    if (latest === undefined) continue
    Object.assign(params, latest.params)
    if (Object.hasOwn(latest.params, 'mode')) {
      from = scope
      revision = latest.revision
    }
  }
  return {
    from,
    revision,
    mode: modeOf(params['mode']) ?? 'unreadable',
    sensitiveColumns: columnsOf(params['sensitiveColumns']) ?? [],
  }
}
