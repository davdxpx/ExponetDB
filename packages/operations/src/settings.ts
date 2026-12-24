import type { Queryable, Row } from '@exponetdb/control-store'
import { isJsonObject, parseJson } from '@exponetdb/kernel'
import { SCOPE_KINDS, type SettingRow, type SubjectScope } from '@exponetdb/policy'

/**
 * Reads the policy settings rows that apply to a subject from
 * `policy.rule_settings` ([policy-engine.md §5.2](../../../exponetdb-docs/02-control-plane/policy-engine.md#52-configuration-storage)).
 * The policy package resolves them; it never touches the Control Store.
 */
export async function readPolicySettings(
  q: Queryable,
  subject: SubjectScope,
): Promise<SettingRow[]> {
  const scopes: [string, string][] = [['installation', 'installation']]
  if (subject.productId !== undefined) {
    scopes.push(['product', subject.productId])
  }
  if (subject.projectId !== undefined) {
    scopes.push(['project', subject.projectId])
  }
  if (subject.environmentId !== undefined) {
    scopes.push(['environment', subject.environmentId])
  }
  if (subject.targetId !== undefined) {
    scopes.push(['target', subject.targetId])
  }
  const { rows } = await q.query(
    'operations.policy_settings.read',
    `SELECT s.scope_kind, s.scope_id, s.rule_id, s.revision, s.params::text AS params
       FROM policy.rule_settings s
       JOIN unnest($1::text[], $2::text[]) AS w(kind, id) ON w.kind = s.scope_kind AND w.id = s.scope_id
      ORDER BY s.rule_id, s.scope_kind, s.revision`,
    [scopes.map(([k]) => k), scopes.map(([, id]) => id)],
  )
  return rows.flatMap(settingFromRow)
}

function settingFromRow(row: Row): SettingRow[] {
  const kind = SCOPE_KINDS.find((k) => k === row.text('scope_kind'))
  const params = parseJson(row.text('params'))
  if (kind === undefined || !params.ok || !isJsonObject(params.value)) return []
  return [
    {
      scopeKind: kind,
      scopeId: row.text('scope_id'),
      ruleId: row.text('rule_id'),
      revision: row.int('revision'),
      params: params.value,
    },
  ]
}

export interface RecordedSetting extends SettingRow {
  readonly createdAt: string
  readonly operationId: string | null
}

/**
 * The settings of every scope, for a person to read: all revisions of the installation, and of any
 * other scope the latest. A decision uses {@link readPolicySettings}, which reads the scopes of its
 * subject only: a rule about people and access has no target and never reads one's setting.
 */
export async function readRecordedSettings(q: Queryable): Promise<RecordedSetting[]> {
  const { rows } = await q.query(
    'operations.policy_settings.read_all',
    `SELECT s.scope_kind, s.scope_id, s.rule_id, s.revision, s.params::text AS params, s.operation_id,
            to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
       FROM policy.rule_settings s
      WHERE s.scope_kind = 'installation'
         OR s.revision = (SELECT max(l.revision) FROM policy.rule_settings l
                           WHERE l.scope_kind = s.scope_kind AND l.scope_id = s.scope_id
                             AND l.rule_id = s.rule_id)
      ORDER BY s.rule_id, s.scope_kind, s.scope_id, s.revision`,
  )
  return rows.flatMap((row) =>
    settingFromRow(row).map((setting) => ({
      ...setting,
      createdAt: row.text('created_at'),
      operationId: row.textOrNull('operation_id'),
    })),
  )
}
