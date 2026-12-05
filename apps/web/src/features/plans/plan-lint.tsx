import type { PlanView } from '@exponetdb/sdk/operations'
import { UntrustedName, UntrustedText } from '@exponetdb/ui-patterns'
import { type ReactNode, useId } from 'react'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'

/**
 * The lint findings of a migration plan (UXT-1 F-02): a policy that refuses
 * "blocking findings" says "fix the findings shown in the plan", so the plan
 * page shows them, per migration in plan order: whether the finding blocks,
 * its level, the rule, where it is (file, line) and the server's message and
 * remediation as untrusted text. Read from the plan's stored analysis
 * (`change.analysis.perMigration[].lint`); a plan whose analysis has no lint
 * list says it is not known. Pure reading of the plan; unit-tested.
 */
export interface LintFindingView {
  readonly migrationId: string
  readonly name: string | null
  readonly rule: string
  readonly level: string
  readonly blocking: boolean
  /** A production plan of the same bundle would refuse it (MIG D-MIG-1); `null` when not sent. */
  readonly blocksProduction: boolean | null
  /** The configured level when the plan's tier raised it to `error`. */
  readonly escalatedFrom: string | null
  readonly message: string
  readonly file: string | null
  readonly statementIndex: number | null
  readonly line: number | null
  readonly column: number | null
  readonly code: string | null
  readonly remediation: string | null
}

const int = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null

type Json = Readonly<Record<string, unknown>>
const obj = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {}
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/** The findings of a migration plan, or `undefined` when the plan holds no lint lists (not known). */
export function lintFindingsOf(plan: PlanView): readonly LintFindingView[] | undefined {
  if (!plan.kind.startsWith('migration.') || plan.change === undefined) return undefined
  const names = new Map<string, string>()
  const items = obj(plan.change.content)['migrations']
  for (const item of Array.isArray(items) ? items : []) {
    const id = text(obj(item)['migrationId'])
    const name = text(obj(item)['name'])
    if (id !== null && name !== null) names.set(id, name)
  }
  const per = obj(plan.change.analysis)['perMigration']
  if (!Array.isArray(per)) return undefined
  let known = false
  const findings: LintFindingView[] = []
  for (const migration of per) {
    const id = text(obj(migration)['migrationId']) ?? ''
    const lint = obj(migration)['lint']
    if (!Array.isArray(lint)) continue
    known = true
    for (const entry of lint) {
      const e = obj(entry)
      const rule = text(e['rule'])
      if (rule === null) continue
      findings.push({
        migrationId: id,
        name: names.get(id) ?? null,
        rule,
        level: text(e['level']) ?? 'unknown',
        blocking: e['blocking'] === true,
        blocksProduction: typeof e['blocksProduction'] === 'boolean' ? e['blocksProduction'] : null,
        escalatedFrom: text(e['escalatedFrom']),
        message: text(e['message']) ?? '',
        file: text(e['file']),
        statementIndex: int(e['statementIndex']),
        line: int(e['line']),
        column: int(e['column']),
        code: text(e['code']),
        remediation: text(e['remediation']),
      })
    }
  }
  if (!known) return undefined
  // Blocking findings first, then those that will block production, then the server's order.
  const weight = (f: LintFindingView) => (f.blocking ? 2 : f.blocksProduction === true ? 1 : 0)
  return [...findings].sort((a, b) => weight(b) - weight(a))
}

/** The level word, or the server's own text for a level this page has no word for. */
function levelText(level: string): string {
  return LEVEL[level] === undefined ? level : t(LEVEL[level] as MessageKey)
}

/** Where a finding is: file, statement, line and column, as far as the server sent them. */
function placeOf(finding: LintFindingView): string {
  const parts: string[] = []
  if (finding.statementIndex !== null) {
    parts.push(t('planLint.statement', { index: finding.statementIndex + 1 }))
  }
  if (finding.line !== null) {
    parts.push(
      finding.column === null
        ? t('planLint.lineOnly', { line: finding.line })
        : t('planLint.lineColumn', { line: finding.line, column: finding.column }),
    )
  }
  return parts.join(' · ')
}

const LEVEL: Readonly<Record<string, MessageKey>> = {
  error: 'planLint.level.error',
  warn: 'planLint.level.warn',
  info: 'planLint.level.info',
}

export function PlanLintBlock({ plan }: { readonly plan: PlanView }): ReactNode {
  const id = useId()
  const findings = lintFindingsOf(plan)
  if (findings === undefined) return null
  const blocking = findings.filter((f) => f.blocking).length
  const laterBlocking = findings.filter((f) => !f.blocking && f.blocksProduction === true).length
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2" data-plan-block="lint">
      <h3 id={id} className="m-0 text-base font-medium">
        {t('planLint.title')}
      </h3>
      <p className="m-0 text-sm text-foreground-light" role="status">
        {findings.length === 0
          ? t('planLint.none')
          : t('planLint.count', { count: findings.length, blocking })}
        {laterBlocking === 0 ? null : (
          <> {t('planLint.productionCount', { count: laterBlocking })}</>
        )}
      </p>
      {findings.length === 0 ? null : (
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {findings.map((finding, index) => (
            <li
              // A finding has no identity of its own; the order is the server's (blocking first).
              // biome-ignore lint/suspicious/noArrayIndexKey: the list is drawn from one plan read
              key={index}
              className="flex min-w-0 flex-col gap-1 text-sm"
              data-finding={finding.rule}
              data-blocking={finding.blocking ? 'true' : 'false'}
              data-blocks-production={
                finding.blocksProduction === null ? undefined : String(finding.blocksProduction)
              }
            >
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span className={finding.blocking ? 'font-medium text-destructive' : 'font-medium'}>
                  {finding.blocking ? t('planLint.blocks') : t('planLint.doesNotBlock')}
                </span>
                {!finding.blocking && finding.blocksProduction === true ? (
                  <span className="font-medium text-warning-600" data-will-block-production="">
                    {t('planLint.willBlockProduction')}
                  </span>
                ) : null}
                <span>
                  {levelText(finding.level)}
                  {finding.escalatedFrom === null || finding.escalatedFrom === finding.level
                    ? null
                    : ` ${t('planLint.escalatedFrom', { level: levelText(finding.escalatedFrom) })}`}
                </span>
                <UntrustedName name={finding.rule} mono label={t('planLint.rule')} />
                {finding.code === null ? null : (
                  <UntrustedName name={finding.code} mono label={t('planLint.code')} />
                )}
              </span>
              <span className="text-xs text-foreground-light">
                {finding.name === null ? (
                  <span className="font-mono">{finding.migrationId}</span>
                ) : (
                  <UntrustedName name={finding.name} label={t('planLint.migration')} />
                )}
                {finding.file === null ? null : (
                  <>
                    {' '}
                    <span className="font-mono">{finding.file}</span>
                  </>
                )}
                {placeOf(finding) === '' ? null : <> · {placeOf(finding)}</>}
              </span>
              <UntrustedText text={finding.message} maxLines={4} label={t('planLint.message')} />
              {finding.remediation === null ? null : (
                <span className="text-xs">
                  <span className="font-medium">{t('planLint.remediation')} </span>
                  <UntrustedText text={finding.remediation} maxLines={3} />
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
