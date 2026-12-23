import type { DatabaseAccess, DbAccessRole } from '@exponetdb/sdk/operations'
import { Button, Input } from '@exponetdb/ui'
import { useLinkComponent, useNavigate, useResolvedNow } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { withNodes } from '../../lib/i18n/with-nodes.tsx'
import { nounPhrase } from '../target/phrases.ts'
import { EmptyList } from '../target-ops/empty-list.tsx'
import { useTargetHref, useTargetPath } from '../target-ops/links.ts'
import { ReadSection } from '../target-ops/read-section.tsx'
import { Section } from '../target-ops/section.tsx'
import {
  FilterField,
  Grid,
  Limits,
  Line,
  More,
  matches,
  missingOf,
  Names,
  OLD_AFTER_MS,
  ReadLine,
  RoleLink,
  StandoutLine,
} from './parts.tsx'
import { databaseAccessQuery } from './queries.ts'
import { typedRelationSuffix } from './search.ts'

/** How many roles are named in the answer at first, and how many rows a table draws at once. */
const NAMED = 20
const ROWS = 100

/** Every role of the database: the answer first, then what is not known, then the list. */
export function AllRoles(): ReactNode {
  const { client } = useApi()
  // An open page asks nothing by itself: the clock is what tells it that its answer grew old.
  useResolvedNow()
  const query = useQuery(databaseAccessQuery(client, useTargetPath()))
  return (
    <ReadSection
      query={query}
      what={nounPhrase('dbAccess.what.all')}
      permission="diagnostics.read, schema.read"
      staleAfterMs={OLD_AFTER_MS}
      missing={missingOf}
      ready={(access) => (
        <div className="flex min-w-0 flex-col gap-8">
          <Answer access={access} busy={query.isFetching} onRead={() => void query.refetch()} />
          <Limits answer={access} />
          <Lookup />
          <CompareLink />
          <Roles roles={access.roles} checkedAt={access.observedAt} />
        </div>
      )}
    />
  )
}

/** Who gets past the ordinary checks: rights that stand out, one step from them, and other ways. */
function Answer({
  access,
  busy,
  onRead,
}: {
  readonly access: DatabaseAccess
  readonly busy: boolean
  readonly onRead: () => void
}): ReactNode {
  // The person's own roles first: those of ExponetDB are there in every database it manages.
  const out = access.roles
    .filter((r) => r.standouts.length > 0)
    .sort((a, b) => Number(a.usedByExponetdb) - Number(b.usedByExponetdb))
  const near = access.roles.filter(
    (r) => r.standouts.length === 0 && r.oneStepFromStandingOut.total > 0,
  )
  const around = access.roles.filter(
    (r) => r.standouts.length === 0 && r.readsPastPoliciesElsewhere > 0,
  )
  const changing = access.roles
    .filter((r) => r.standouts.length === 0 && r.changes > 0)
    .sort((a, b) => b.changes - a.changes)
  return (
    <>
      <Section
        title={
          out.length === 0
            ? t('dbAccess.answer.none')
            : t('dbAccess.answer.some', { count: out.length })
        }
        description={t('dbAccess.answer.counts', {
          roles: access.roles.length,
          relations: access.relations,
          held: access.tablesWithRowSecurity,
        })}
      >
        <NamedRoles
          name="standouts"
          roles={out}
          line={(role) => (
            <ul className="flex flex-col gap-1">
              {role.standouts.map((s) => (
                <li key={`${s.kind}/${s.bySwitchingTo ?? ''}`}>
                  <StandoutLine standout={s} />
                </li>
              ))}
              {role.readsPastPoliciesElsewhere === 0 ? null : (
                <li>
                  <ElsewhereLine role={role} />
                </li>
              )}
              {role.changes === 0 || role.standouts.some((s) => s.kind === 'superuser') ? null : (
                <li>
                  <ChangesLine role={role} relations={access.relations} />
                </li>
              )}
              <NearLine role={role} />
            </ul>
          )}
        />
        <NamedRoles
          name="near"
          roles={near}
          line={(role) => (
            <ul>
              <NearLine role={role} />
            </ul>
          )}
        />
        <ReadLine answer={access} busy={busy} onRead={onRead} />
      </Section>
      {around.length === 0 ? null : (
        <Section
          title={t('dbAccess.standouts.elsewhere.title')}
          description={t('dbAccess.standouts.elsewhere.description')}
        >
          <NamedRoles
            name="elsewhere"
            roles={around}
            line={(role) => <ElsewhereLine role={role} />}
          />
        </Section>
      )}
      {changing.length === 0 ? null : (
        <Section
          title={t('dbAccess.changes.title')}
          description={t('dbAccess.changes.description')}
        >
          <NamedRoles
            name="changes"
            roles={changing}
            line={(role) => <ChangesLine role={role} relations={access.relations} />}
          />
        </Section>
      )}
    </>
  )
}

function ElsewhereLine({ role }: { readonly role: DbAccessRole }): ReactNode {
  return t('dbAccess.standouts.elsewhere.line', { count: role.readsPastPoliciesElsewhere })
}

function ChangesLine({
  role,
  relations,
}: {
  readonly role: DbAccessRole
  readonly relations: number
}): ReactNode {
  return t('dbAccess.changes.line', { changes: role.changes, count: relations })
}

function NearLine({ role }: { readonly role: DbAccessRole }): ReactNode {
  if (role.oneStepFromStandingOut.total === 0) return null
  return (
    <li>
      {withNodes(t('dbAccess.standouts.oneStep'), {
        roles: <Names list={role.oneStepFromStandingOut} />,
      })}
    </li>
  )
}

function NamedRoles({
  name,
  roles,
  line,
}: {
  /** `data-roles`, for tests that name the list. */
  readonly name: string
  readonly roles: readonly DbAccessRole[]
  readonly line: (role: DbAccessRole) => ReactNode
}): ReactNode {
  const [limit, setLimit] = useState(NAMED)
  if (roles.length === 0) return null
  return (
    <>
      <ul
        data-roles={name}
        className="flex flex-col divide-y divide-border rounded-md border border-border text-sm"
      >
        {roles.slice(0, limit).map((role) => (
          <li
            key={role.name}
            className="grid grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-1 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]"
          >
            <div className="min-w-0">
              <RoleLink name={role.name} />
              {role.usedByExponetdb ? (
                <span className="block text-foreground-light">{t('dbAccess.standouts.own')}</span>
              ) : null}
              {role.login ? null : (
                <span className="block text-foreground-light">
                  {t('dbAccess.standouts.noLogin')}
                </span>
              )}
            </div>
            <div className="min-w-0">{line(role)}</div>
          </li>
        ))}
      </ul>
      <More
        shown={Math.min(limit, roles.length)}
        count={roles.length}
        onMore={() => setLimit((n) => n + NAMED * 5)}
      />
    </>
  )
}

function CompareLink(): ReactNode {
  const Link = useLinkComponent()
  const href = useTargetHref()
  return (
    <Section title={t('dbAccess.compare.title')} description={t('dbAccess.compare.description')}>
      <p className="text-sm">
        <Link href={href('/access/compare')} className="text-primary underline focus-ring">
          {t('dbAccess.compare.go')}
        </Link>
      </p>
    </Section>
  )
}

/** A name typed by a person: the server says whether it exists, the page only checks its form. */
function Lookup(): ReactNode {
  const id = useId()
  const navigate = useNavigate()
  const href = useTargetHref()
  const [name, setName] = useState('')
  const [invalid, setInvalid] = useState(false)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const typed = name.trim()
    if (!/^.+\..+$/.test(typed)) {
      setInvalid(true)
      return
    }
    navigate(href(typedRelationSuffix(typed)))
  }
  return (
    <Section title={t('dbAccess.lookup.title')} description={t('dbAccess.lookup.description')}>
      <form onSubmit={submit} noValidate className="flex max-w-lg flex-col gap-1">
        <label htmlFor={id} className="text-sm font-medium">
          {t('dbAccess.lookup.label')}
        </label>
        <div className="flex flex-wrap gap-2">
          <Input
            id={id}
            size="small"
            className="min-w-0 flex-1 basis-48"
            value={name}
            maxLength={2048}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={invalid}
            aria-describedby={`${id}-hint`}
            onChange={(event) => {
              setName(event.target.value)
              setInvalid(false)
            }}
          />
          <Button type="submit" variant="default" size="small">
            {t('dbAccess.lookup.go')}
          </Button>
        </div>
        <p
          id={`${id}-hint`}
          role={invalid ? 'alert' : undefined}
          className={invalid ? 'text-sm text-destructive' : 'text-sm text-foreground-light'}
        >
          {invalid ? t('dbAccess.lookup.invalid') : t('dbAccess.lookup.example')}
        </p>
      </form>
    </Section>
  )
}

function Roles({
  roles,
  checkedAt,
}: {
  readonly roles: readonly DbAccessRole[]
  readonly checkedAt: string
}): ReactNode {
  const [typed, setTyped] = useState('')
  const found = roles.filter((r) => matches(r.name, typed))
  return (
    <Section title={t('dbAccess.roles.title')} description={t('dbAccess.roles.description')}>
      {roles.length === 0 ? (
        <EmptyList title={t('dbAccess.roles.none')} checkedAt={checkedAt} name="roles" />
      ) : (
        <>
          <FilterField label={t('dbAccess.roles.filter')} value={typed} onChange={setTyped} />
          {found.length === 0 ? (
            <EmptyList
              title={t('dbAccess.roles.noMatch')}
              checkedAt={checkedAt}
              name="roles"
              onReset={() => setTyped('')}
            />
          ) : (
            <Grid
              caption={t('dbAccess.roles.caption')}
              head={[
                t('dbAccess.roles.role'),
                t('dbAccess.roles.login'),
                t('dbAccess.roles.reads'),
                t('dbAccess.roles.past'),
                t('dbAccess.roles.elsewhere'),
                t('dbAccess.roles.changes'),
              ]}
            >
              {found.slice(0, ROWS).map((r) => (
                <Line
                  key={r.name}
                  cells={[
                    <RoleLink key="name" name={r.name} />,
                    r.login ? t('dbAccess.yes') : t('dbAccess.no'),
                    r.reads,
                    r.readsPastPolicies,
                    r.readsPastPoliciesElsewhere,
                    r.changes,
                  ]}
                />
              ))}
            </Grid>
          )}
          {found.length > ROWS ? (
            <p className="text-sm text-foreground-light">
              {t('dbAccess.roles.shown', { shown: ROWS, count: found.length })}
            </p>
          ) : null}
        </>
      )}
    </Section>
  )
}
