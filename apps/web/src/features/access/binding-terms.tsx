import { Checkbox, Label, Textarea } from '@exponetdb/ui'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { meaningfulText } from '../../lib/text/meaningful.ts'
import { Field, NativeSelect } from './fields.tsx'
import type { RoleId, ScopeKind } from './people-model.ts'

/**
 * The terms of a role binding (authorization.md §3.2): an optional end and the
 * incident preset. The server enforces every rule (the end's bounds, the
 * owner role without an end, the preset's target, role, 24 hours and reason);
 * this control only offers choices that can pass and says why the others
 * cannot.
 */
export interface BindingTerms {
  /** Minutes until the end; undefined: no end. */
  readonly validForMinutes: number | undefined
  readonly incident: boolean
  readonly reason: string
}

export const NO_TERMS: BindingTerms = { validForMinutes: undefined, incident: false, reason: '' }

const HOUR = 60
const DAY = 24 * HOUR
/** The ends offered (30 minutes is the server's minimum); the incident preset offers those up to 24 hours. */
const ENDS = [30, HOUR, 4 * HOUR, 8 * HOUR, DAY, 7 * DAY, 30 * DAY, 90 * DAY, 365 * DAY] as const
const INCIDENT_MAX = DAY
export const INCIDENT_ROLES: readonly RoleId[] = ['viewer', 'operator', 'developer']

function endLabel(minutes: number): string {
  if (minutes < HOUR) return t('access.terms.ends.minutes', { minutes: String(minutes) })
  if (minutes === HOUR) return t('access.terms.ends.hour')
  if (minutes < 2 * DAY) return t('access.terms.ends.hours', { hours: String(minutes / HOUR) })
  return t('access.terms.ends.days', { days: String(minutes / DAY) })
}

/** What blocks the incident preset for the chosen role and scope, or undefined. */
export function incidentProblem(terms: BindingTerms, role: RoleId, kind: ScopeKind) {
  if (!terms.incident) return undefined
  if (kind !== 'target') return t('access.terms.incident.target')
  if (!INCIDENT_ROLES.includes(role)) return t('access.terms.incident.role')
  if (meaningfulText(terms.reason) === undefined) return t('access.terms.incident.reason.missing')
  return undefined
}

/** The request members the terms add to `POST /role-bindings`. */
export function termsBody(terms: BindingTerms) {
  return {
    ...(terms.validForMinutes === undefined ? {} : { validForMinutes: terms.validForMinutes }),
    ...(terms.incident ? { purpose: 'incident' as const } : {}),
    ...(meaningfulText(terms.reason) === undefined
      ? {}
      : { reason: meaningfulText(terms.reason) as string }),
  }
}

export function BindingTermsFields({
  idBase,
  role,
  terms,
  onChange,
  problem,
}: {
  readonly idBase: string
  readonly role: RoleId
  readonly terms: BindingTerms
  readonly onChange: (terms: BindingTerms) => void
  readonly problem: string | undefined
}): ReactNode {
  if (role === 'owner') {
    return <p className="text-xs text-foreground-lighter">{t('access.terms.ends.ownerNever')}</p>
  }
  const ends = terms.incident ? ENDS.filter((m) => m <= INCIDENT_MAX) : ENDS
  return (
    <div className="flex flex-col gap-3" data-slot="binding-terms">
      <div className="flex items-start gap-2">
        <Checkbox
          id={`${idBase}-incident`}
          checked={terms.incident}
          onCheckedChange={(checked) => {
            const incident = checked === true
            const minutes = terms.validForMinutes
            onChange({
              ...terms,
              incident,
              // The preset always ends, within 24 hours.
              validForMinutes: incident
                ? minutes === undefined || minutes > INCIDENT_MAX
                  ? 4 * HOUR
                  : minutes
                : minutes,
            })
          }}
          aria-describedby={`${idBase}-incident-hint`}
        />
        <div className="flex flex-col gap-0.5">
          <Label htmlFor={`${idBase}-incident`}>{t('access.terms.incident')}</Label>
          <p id={`${idBase}-incident-hint`} className="text-xs text-foreground-lighter">
            {t('access.terms.incident.hint')}
          </p>
        </div>
      </div>
      <Field
        id={`${idBase}-ends`}
        label={t('access.terms.ends')}
        description={t('access.terms.ends.hint')}
      >
        <NativeSelect
          id={`${idBase}-ends`}
          value={terms.validForMinutes === undefined ? '' : String(terms.validForMinutes)}
          aria-describedby={`${idBase}-ends-description`}
          options={[
            ...(terms.incident ? [] : [{ value: '', label: t('access.terms.ends.never') }]),
            ...ends.map((m) => ({ value: String(m), label: endLabel(m) })),
          ]}
          onChange={(event) => {
            const value = event.target.value
            onChange({ ...terms, validForMinutes: value === '' ? undefined : Number(value) })
          }}
        />
      </Field>
      {terms.validForMinutes === undefined ? (
        <p className="text-xs text-foreground-lighter" data-slot="binding-no-end">
          {t('access.terms.noEnd.production')}
        </p>
      ) : null}
      {terms.incident ? (
        <Field
          id={`${idBase}-reason`}
          label={t('access.terms.incident.reason')}
          description={t('audit.reason.warning')}
          error={problem === t('access.terms.incident.reason.missing') ? problem : undefined}
        >
          <Textarea
            id={`${idBase}-reason`}
            rows={2}
            maxLength={500}
            value={terms.reason}
            aria-invalid={problem === t('access.terms.incident.reason.missing')}
            aria-describedby={`${idBase}-reason-description`}
            onChange={(event) => onChange({ ...terms, reason: event.target.value })}
          />
        </Field>
      ) : null}
    </div>
  )
}
