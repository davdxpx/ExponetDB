import type { RoleAccess } from '@exponetdb/sdk/operations'
import { UntrustedName, useResolvedNow } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { Fragment, type ReactNode, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { withNodes } from '../../lib/i18n/with-nodes.tsx'
import { nounPhrase } from '../target/phrases.ts'
import { EmptyList } from '../target-ops/empty-list.tsx'
import { useTargetPath } from '../target-ops/links.ts'
import { ReadSection } from '../target-ops/read-section.tsx'
import { Section } from '../target-ops/section.tsx'
import {
  acting,
  BackToAll,
  Because,
  Facts,
  FilterField,
  Grid,
  Held,
  inside,
  Limits,
  Line,
  Lines,
  Listed,
  More,
  matches,
  missingOf,
  NameHeading,
  Names,
  OLD_AFTER_MS,
  ReadLine,
  RelationLink,
  RoleLink,
  Rows,
  relationKey,
  STANDOUT_KEYS,
  StandoutLine,
  shownRelation,
} from './parts.tsx'
import { roleAccessQuery } from './queries.ts'

/** How many tables and views are drawn at once; the filter finds the others. */
const ROWS = 100

/** One role: what stands out, the ways past policies, then every table and why it reaches it. */
export function OneRole({ role }: { readonly role: string }): ReactNode {
  const { client } = useApi()
  // An open page asks nothing by itself: the clock is what tells it that its answer grew old.
  useResolvedNow()
  const query = useQuery(roleAccessQuery(client, useTargetPath(), role))
  return (
    <>
      <div className="flex min-w-0 flex-col gap-3">
        <BackToAll />
        <NameHeading text={t('dbAccess.role.title')} placeholder="role" name={role} />
      </div>
      <ReadSection
        query={query}
        what={nounPhrase('dbAccess.what.role')}
        permission="diagnostics.read, schema.read"
        staleAfterMs={OLD_AFTER_MS}
        missing={missingOf}
        ready={(access) => (
          <div className="flex min-w-0 flex-col gap-8">
            <StandsOut
              access={access}
              busy={query.isFetching}
              onRead={() => void query.refetch()}
            />
            <PastPolicies access={access} />
            <Section title={t('dbAccess.role.facts')}>
              <RoleFacts role={access.role} />
            </Section>
            <Relations relations={access.relations} checkedAt={access.observedAt} />
            <Functions functions={access.functions} />
            <NewTables access={access} />
            <Limits answer={access} />
          </div>
        )}
      />
    </>
  )
}

function StandsOut({
  access,
  busy,
  onRead,
}: {
  readonly access: RoleAccess
  readonly busy: boolean
  readonly onRead: () => void
}): ReactNode {
  const { standouts, oneStepFromStandingOut: near } = access.role
  return (
    <Section
      title={t('dbAccess.standouts.title')}
      description={t('dbAccess.standouts.description')}
    >
      {standouts.length === 0 && near.total === 0 ? (
        <p className="text-sm">{t('dbAccess.role.standouts.none')}</p>
      ) : (
        <ul data-roles="standouts" className="flex list-disc flex-col gap-1 pl-5 text-sm">
          {standouts.map((s) => (
            <li key={`${s.kind}/${s.bySwitchingTo ?? ''}`}>
              <StandoutLine standout={s} />
            </li>
          ))}
          {near.total === 0 ? null : (
            <li>{withNodes(t('dbAccess.standouts.oneStep'), { roles: <Names list={near} /> })}</li>
          )}
        </ul>
      )}
      <ReadLine answer={access} busy={busy} onRead={onRead} />
    </Section>
  )
}

type Relation = RoleAccess['relations']['items'][number]

/** The ways around the policies of a table. A view the role cannot name today is not one of them. */
function PastPolicies({ access }: { readonly access: RoleAccess }): ReactNode {
  const { total, items } = access.relations
  const around = items.filter((r) => r.usableByName && r.leadsPast.items.length > 0)
  const cut = total > items.length
  if (around.length === 0 && !(cut && access.role.readsPastPoliciesElsewhere > 0)) return null
  return (
    <Section
      title={t('dbAccess.role.past.title')}
      description={t('dbAccess.role.past.description')}
    >
      {around.length === 0 ? null : (
        <ul data-list="past" className="flex list-disc flex-col gap-1 pl-5 text-sm">
          {around.map((r) => (
            <li key={relationKey(r)}>
              {withNodes(t('dbAccess.role.past.line'), {
                relation: <RelationLink relation={r} />,
                tables: (
                  <>
                    <Listed>
                      {r.leadsPast.items.map((l) => (
                        <RelationLink key={relationKey(l)} relation={l} />
                      ))}
                    </Listed>
                    {r.leadsPast.total > r.leadsPast.items.length
                      ? ` ${inside(t('dbAccess.names.more', { count: r.leadsPast.total - r.leadsPast.items.length }))}`
                      : null}
                  </>
                ),
              })}
            </li>
          ))}
        </ul>
      )}
      {cut ? (
        <p className="text-sm text-foreground-light">
          {t('dbAccess.role.past.cut', { shown: items.length, count: total })}
        </p>
      ) : null}
    </Section>
  )
}

function RoleFacts({ role }: { readonly role: RoleAccess['role'] }): ReactNode {
  const yesNo = (value: boolean) => (value ? t('dbAccess.yes') : t('dbAccess.no'))
  const relations = (count: number) => t('dbAccess.role.relations', { count })
  return (
    <Facts
      label={t('dbAccess.role.facts')}
      rows={[
        [
          t('dbAccess.role.login'),
          role.usedByExponetdb
            ? `${yesNo(role.login)}, ${t('dbAccess.standouts.own')}`
            : yesNo(role.login),
        ],
        [t('dbAccess.role.connect'), yesNo(role.connect)],
        [t('dbAccess.role.canSwitchTo'), <Names key="switch" list={role.canSwitchTo} />],
        [t('dbAccess.role.canGrantItself'), <Names key="grant" list={role.canGrantItself} />],
        [t('dbAccess.role.canSetPasswordOf'), <Names key="set" list={role.canSetPasswordOf} />],
        [t('dbAccess.role.reads'), relations(role.reads)],
        [
          t('dbAccess.role.kept'),
          t('dbAccess.role.keptCounts', {
            direct: role.readsPastPolicies,
            other: role.readsPastPoliciesElsewhere,
          }),
        ],
        [t('dbAccess.role.changes'), relations(role.changes)],
      ]}
    />
  )
}

function Relations({
  relations,
  checkedAt,
}: {
  readonly relations: RoleAccess['relations']
  readonly checkedAt: string
}): ReactNode {
  const [typed, setTyped] = useState('')
  const found = relations.items.filter((r) =>
    [shownRelation(r), `${r.schema}.${r.name}`].some((name) => matches(name, typed)),
  )
  const drawn = found.slice(0, ROWS)
  // The answer itself can be cut: what the filter cannot find is counted too.
  const hidden = relations.total > relations.items.length
  return (
    <Section
      title={t('dbAccess.role.tables.title')}
      description={t('dbAccess.role.tables.description')}
    >
      {relations.items.length === 0 ? (
        <EmptyList title={t('dbAccess.role.tables.none')} checkedAt={checkedAt} name="relations" />
      ) : (
        <>
          <FilterField label={t('dbAccess.role.tables.filter')} value={typed} onChange={setTyped} />
          {found.length === 0 ? (
            <EmptyList
              title={t('dbAccess.role.tables.noMatch')}
              checkedAt={checkedAt}
              name="relations"
              onReset={() => setTyped('')}
            />
          ) : (
            <Grid
              caption={t('dbAccess.role.tables.caption')}
              head={[
                t('dbAccess.role.tables.relation'),
                t('dbAccess.role.tables.may'),
                t('dbAccess.role.tables.rows'),
                t('dbAccess.role.tables.because'),
              ]}
            >
              {drawn.flatMap((r) => relationLines(r))}
            </Grid>
          )}
          {found.length > drawn.length ? (
            <p className="text-sm text-foreground-light">
              {t('dbAccess.role.tables.shown', { shown: drawn.length, count: found.length })}
            </p>
          ) : null}
          {hidden ? (
            <p className="text-sm text-foreground-light">
              {t('dbAccess.role.tables.cut', {
                shown: relations.items.length,
                count: relations.total,
              })}
            </p>
          ) : null}
        </>
      )}
    </Section>
  )
}

/** One row as the role itself, one for each role it can take on that reaches further. */
function relationLines(r: Relation): ReactNode[] {
  const key = relationKey(r)
  const lines = acting(r).map(({ role, reach }, index, all) => (
    <Line
      key={`${key}/${role ?? ''}`}
      cells={[
        <div key="name" className="flex flex-col gap-1">
          <RelationLink relation={r} />
          <span className="text-foreground-light">
            {role === null
              ? t('dbAccess.as.itself')
              : withNodes(t('dbAccess.as.after'), { role: <RoleLink name={role} /> })}
          </span>
          {index === all.length - 1 && r.bySwitching.total > r.bySwitching.items.length ? (
            <span className="text-foreground-light">
              {t('dbAccess.as.more', { count: r.bySwitching.total - r.bySwitching.items.length })}
            </span>
          ) : null}
        </div>,
        <Held key="held" reach={reach} />,
        <Rows key="rows" reach={reach} usable={r.usableByName} />,
        <Because key="because" reach={reach} />,
      ]}
    />
  ))
  return lines
}

function Functions({ functions }: { readonly functions: RoleAccess['functions'] }): ReactNode {
  if (functions.total === 0) return null
  return (
    <Section
      title={t('dbAccess.role.functions.title')}
      description={t('dbAccess.role.functions.description')}
    >
      <Grid
        caption={t('dbAccess.role.functions.caption')}
        head={[
          t('dbAccess.role.functions.function'),
          t('dbAccess.role.functions.owner'),
          t('dbAccess.role.functions.can'),
          t('dbAccess.role.functions.ownerStandsOut'),
        ]}
      >
        {functions.items.map((f) => (
          <Line
            key={`${relationKey(f)}(${f.arguments})/${f.bySwitchingTo ?? ''}`}
            cells={[
              <UntrustedName
                key="name"
                name={`${shownRelation(f)}(${f.arguments})`}
                mono
                expandable={false}
              />,
              <RoleLink key="owner" name={f.owner} />,
              <span key="can">
                {f.trigger
                  ? t('dbAccess.role.functions.attach')
                  : f.schemaUsage
                    ? t('dbAccess.role.functions.call')
                    : t('dbAccess.role.functions.notByName')}
                {f.bySwitchingTo === null ? null : (
                  <>
                    {', '}
                    {withNodes(inside(t('dbAccess.standouts.after')), {
                      role: <RoleLink name={f.bySwitchingTo} />,
                    })}
                  </>
                )}
              </span>,
              f.ownerStandouts.length === 0 ? (
                t('dbAccess.role.functions.nothing')
              ) : (
                <Lines key="standouts">
                  {f.ownerStandouts.map((s) => (
                    <Fragment key={s}>{t(STANDOUT_KEYS[s])}</Fragment>
                  ))}
                </Lines>
              ),
            ]}
          />
        ))}
      </Grid>
      <More shown={functions.items.length} count={functions.total} />
    </Section>
  )
}

function NewTables({ access }: { readonly access: RoleAccess }): ReactNode {
  const { newTables } = access
  if (newTables.length === 0) return null
  // A line without a schema stands for every schema that has no line of its own.
  const anySchema = (createdBy: string) =>
    newTables.some((n) => n.createdBy === createdBy && n.schema !== null)
      ? t('dbAccess.role.newTables.otherSchema')
      : t('dbAccess.role.newTables.anySchema')
  return (
    <Section
      title={t('dbAccess.role.newTables.title')}
      description={t('dbAccess.role.newTables.description')}
    >
      <ul data-list="new-tables" className="flex list-disc flex-col gap-1 pl-5 text-sm">
        {newTables.map((n) => (
          <li key={JSON.stringify([n.createdBy, n.schema])}>
            {withNodes(t('dbAccess.role.newTables.line'), {
              privileges: n.privileges.join(', '),
              role: <RoleLink name={n.createdBy} />,
              schema:
                n.schema === null ? (
                  inside(anySchema(n.createdBy))
                ) : (
                  <UntrustedName name={n.schema} mono expandable={false} />
                ),
            })}
          </li>
        ))}
      </ul>
    </Section>
  )
}
