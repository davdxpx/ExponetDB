import { Button, Input } from '@exponetdb/ui'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useId, useRef, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { usePlanAction } from '../../lib/api/plan-action.ts'
import { t } from '../../lib/i18n/i18n.ts'
import {
  type BindingTerms,
  BindingTermsFields,
  incidentProblem,
  NO_TERMS,
  termsBody,
} from './binding-terms.tsx'
import { Field, NativeSelect } from './fields.tsx'
import { rolesQuery } from './people-keys.ts'
import {
  isRoleId,
  isScopeKind,
  ROLE_IDS,
  type RoleId,
  roleLabel,
  SCOPE_KINDS,
  type ScopeKind,
  scopeKindLabel,
  scopePrefix,
  toBindingScope,
} from './people-model.ts'
import { CoverageNote, ScopePicker } from './scope-picker.tsx'
import type { StatusLine } from './status.tsx'

/**
 * Binds a role to a person at a scope (`POST /role-bindings`): the answer is a
 * plan with the before, the after and the risk, and the page opens its review
 * page. Nothing changes until the plan is approved and applied there. The role
 * is shown with the catalog's own description of what it is for. The scope is
 * chosen by name from the registry (a product, a project, an environment, a
 * target) with a note on whether it covers production, or typed as its ID;
 * either way the value is the ID, checked for its kind's prefix and shape
 * only. The server checks that it exists and whether the person may grant the
 * role there.
 */
export function BindingForm({
  identityId,
  line,
}: {
  readonly identityId: string
  readonly line: StatusLine
}): ReactNode {
  const { client } = useApi()
  const createPlan = usePlanAction()
  const id = useId()
  const [role, setRole] = useState<RoleId>('viewer')
  const [kind, setKind] = useState<ScopeKind>('global')
  const [scopeId, setScopeId] = useState('')
  const [error, setError] = useState<string | undefined>()
  const [terms, setTerms] = useState<BindingTerms>(NO_TERMS)
  const [termsError, setTermsError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const scope = toBindingScope(kind, scopeId)
    if (scope === undefined) {
      setError(
        kind === 'global'
          ? undefined
          : t('people.binding.scopeId.invalid', { prefix: scopePrefix(kind) }),
      )
      return
    }
    setError(undefined)
    const problem = incidentProblem(terms, role, kind)
    setTermsError(problem)
    if (problem !== undefined) return
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    line.clear()
    try {
      await createPlan(() =>
        client.operation('planRoleBinding', {
          body: {
            identityId,
            roleId: role,
            scope,
            ...(role === 'owner' ? {} : termsBody(terms)),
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

  return (
    <form
      className="binding-form flex flex-col gap-3"
      noValidate
      onSubmit={submit}
      aria-label={t('people.binding.form')}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Field id={`${id}-role`} label={t('people.binding.role')}>
            <NativeSelect
              id={`${id}-role`}
              value={role}
              aria-describedby={`${id}-role-about`}
              options={ROLE_IDS.map((value) => ({ value, label: roleLabel(value) }))}
              onChange={(event) => {
                const next = event.target.value
                if (!isRoleId(next)) return
                setRole(next)
                // REV-ACC R-6: the owner role takes no terms; none stay behind to block the form.
                if (next === 'owner') {
                  setTerms(NO_TERMS)
                  setTermsError(undefined)
                }
              }}
            />
          </Field>
          <RoleDescription role={role} id={`${id}-role-about`} />
        </div>
        <Field id={`${id}-scope`} label={t('people.binding.scope')}>
          <NativeSelect
            id={`${id}-scope`}
            value={kind}
            options={SCOPE_KINDS.map((value) => ({ value, label: scopeKindLabel(value) }))}
            onChange={(event) => {
              if (isScopeKind(event.target.value)) {
                setKind(event.target.value)
                // An ID belongs to one kind: a choice made for another kind is not carried over.
                setScopeId('')
                setError(undefined)
              }
            }}
          />
        </Field>
      </div>
      {kind === 'global' ? (
        <CoverageNote coverage="production" hasId />
      ) : (
        <div className="flex flex-col gap-3">
          <ScopePicker kind={kind} value={scopeId} onChange={setScopeId} idBase={id} />
          <Field
            id={`${id}-scope-id`}
            label={t('people.binding.scopeId', { kind: scopeKindLabel(kind) })}
            description={t('people.binding.scopeId.hint', { prefix: scopePrefix(kind) })}
            error={error}
          >
            <Input
              id={`${id}-scope-id`}
              autoComplete="off"
              spellCheck={false}
              maxLength={64}
              className="font-mono"
              value={scopeId}
              aria-invalid={error !== undefined}
              aria-describedby={`${id}-scope-id-description`}
              onChange={(event) => setScopeId(event.target.value)}
            />
          </Field>
        </div>
      )}
      <BindingTermsFields
        idBase={id}
        role={role}
        terms={terms}
        problem={termsError}
        onChange={(next) => {
          setTerms(next)
          setTermsError(undefined)
        }}
      />
      {termsError === undefined ||
      termsError === t('access.terms.incident.reason.missing') ? null : (
        // The reason field shows its own problem; every other one is named here, never silent.
        <p role="alert" className="text-xs text-destructive" data-slot="binding-terms-problem">
          {termsError}
        </p>
      )}
      <div>
        <Button type="submit" variant="default" size="small" loading={busy}>
          {t('people.binding.submit')}
        </Button>
      </div>
    </form>
  )
}

/**
 * What the role catalog says the role is for, under the role select. The
 * catalog is the server's; a read that fails says so and never leaves the
 * line blank as if the role had no purpose.
 */
function RoleDescription({ role, id }: { readonly role: RoleId; readonly id: string }): ReactNode {
  const { client } = useApi()
  const roles = useQuery(rolesQuery(client))
  const page = roles.data
  if (page === undefined) {
    return roles.isError ? (
      <p id={id} role="status" className="text-xs text-foreground-lighter">
        {t('people.binding.role.failed')}
      </p>
    ) : (
      <p id={id} className="sr-only">
        {t('people.binding.role.loading')}
      </p>
    )
  }
  const found = page.items.find((entry) => entry.id === role)
  return (
    <div className="flex flex-col gap-1">
      <p id={id} className="text-xs text-foreground-lighter">
        {found === undefined ? t('people.binding.role.unlisted') : found.intendedFor}
      </p>
      {found === undefined ? null : (
        // What the role allows, from the server's catalog (round 2, N-1): the plan names it too.
        <details className="text-xs" data-slot="binding-role-allows">
          <summary className="cursor-pointer text-foreground-light">
            {t('access.binding.allows', { count: String(found.permissions.length) })}
          </summary>
          <ul
            className="mt-1 flex flex-wrap gap-1.5"
            aria-label={t('access.binding.allows.list', { role: found.title })}
          >
            {found.permissions.map((permission) => (
              <li key={permission}>
                <code className="rounded bg-surface-200 px-1 font-mono">{permission}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
