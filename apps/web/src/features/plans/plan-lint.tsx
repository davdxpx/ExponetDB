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
  readonly message: string
  readonly file: string | null
  readonly line: number | null
  readonly remediation: string | null
}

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
        message: text(e['message']) ?? '',
        file: text(e['file']),
        line: typeof e['line'] === 'number' ? e['line'] : null,
        remediation: text(e['remediation']),
      })
    }
  }
  if (!known) return undefined
  // Blocking findings first, then by the server's order.
  return [...findings].sort((a, b) => Number(b.blocking) - Number(a.blocking))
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
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2" data-plan-block="lint">
      <h3 id={id} className="m-0 text-base font-medium">
        {t('planLint.title')}
      </h3>
      <p className="m-0 text-sm text-foreground-light" role="status">
        {findings.length === 0
          ? t('planLint.none')
          : t('planLint.count', { count: findings.length, blocking })}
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
            >
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span className={finding.blocking ? 'font-medium text-destructive' : 'font-medium'}>
                  {finding.blocking ? t('planLint.blocks') : t('planLint.doesNotBlock')}
                </span>
                <span>
                  {LEVEL[finding.level] === undefined
                    ? finding.level
                    : t(LEVEL[finding.level] as MessageKey)}
                </span>
                <UntrustedName name={finding.rule} mono label={t('planLint.rule')} />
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
                    {finding.line === null ? null : t('planLint.line', { line: finding.line })}
                  </>
                )}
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
