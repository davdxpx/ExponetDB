import type { RoleAccess } from '@exponetdb/sdk/operations'
import { UntrustedName } from '@exponetdb/ui-patterns'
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
  matches,
  missingOf,
  NameHeading,
  Names,
  OLD_AFTER_MS,
  ReadLine,
  RelationLink,
  RoleLink,
  Rows,
  STANDOUT_KEYS,
  StandoutLine,
} from './parts.tsx'
import { roleAccessQuery } from './queries.ts'

/** How many tables and views are drawn at once; the filter finds the others. */
const ROWS = 100

/** One role: what stands out, the ways past policies, then every table and why it reaches it. */
export function OneRole({ role }: { readonly role: string }): ReactNode {
  const { client } = useApi()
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
            <PastPolicies items={access.relations.items} />
            <Section title={t('dbAccess.role.facts')}>
              <RoleFacts role={access.role} />
            </Section>
            <Relations relations={access.relations} />
            <Functions functions={access.functions} />
            <NewTables newTables={access.newTables} />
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

/** The ways around the policies of a table: the most important lines of the answer, never cut. */
function PastPolicies({ items }: { readonly items: readonly Relation[] }): ReactNode {
  const around = items.filter((r) => r.leadsPast.items.length > 0)
  if (around.length === 0) return null
  return (
    <Section
      title={t('dbAccess.role.past.title')}
      description={t('dbAccess.role.past.description')}
    >
      <ul data-list="past" className="flex list-disc flex-col gap-1 pl-5 text-sm">
        {around.map((r) => (
          <li key={`${r.schema}.${r.name}`}>
            {withNodes(t('dbAccess.role.past.line'), {
              relation: <RelationLink relation={r} />,
              tables: (
                <>
                  <Listed>
                    {r.leadsPast.items.map((l) => (
                      <RelationLink key={`${l.schema}.${l.name}`} relation={l} />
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
        [t('dbAccess.role.login'), yesNo(role.login)],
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

function Relations({ relations }: { readonly relations: RoleAccess['relations'] }): ReactNode {
  const [typed, setTyped] = useState('')
  const found = relations.items.filter((r) => matches(`${r.schema}.${r.name}`, typed))
  const drawn = found.slice(0, ROWS)
  // The answer itself can be cut: what the filter cannot find is counted too.
  const hidden = relations.total > relations.items.length
  return (
    <Section
      title={t('dbAccess.role.tables.title')}
      description={t('dbAccess.role.tables.description')}
    >
      {relations.items.length === 0 ? (
        <EmptyList title={t('dbAccess.role.tables.none')} name="relations" />
      ) : (
        <>
          <FilterField label={t('dbAccess.role.tables.filter')} value={typed} onChange={setTyped} />
          {found.length === 0 ? (
            <EmptyList
              title={t('dbAccess.role.tables.noMatch')}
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
  const key = `${r.schema}.${r.name}`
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
            key={`${f.schema}.${f.name}(${f.arguments})/${f.bySwitchingTo ?? ''}`}
            cells={[
              <UntrustedName
                key="name"
                name={`${f.schema}.${f.name}(${f.arguments})`}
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
      <Shown shown={functions.items.length} count={functions.total} />
    </Section>
  )
}

function Shown({ shown, count }: { readonly shown: number; readonly count: number }): ReactNode {
  return count > shown ? (
    <p className="text-sm text-foreground-light">
      {t('dbAccess.relation.shown', { shown, count })}
    </p>
  ) : null
}

function NewTables({ newTables }: { readonly newTables: RoleAccess['newTables'] }): ReactNode {
  if (newTables.length === 0) return null
  return (
    <Section
      title={t('dbAccess.role.newTables.title')}
      description={t('dbAccess.role.newTables.description')}
    >
      <ul data-list="new-tables" className="flex list-disc flex-col gap-1 pl-5 text-sm">
        {newTables.map((n) => (
          <li key={`${n.createdBy}/${n.schema ?? ''}`}>
            {withNodes(t('dbAccess.role.newTables.line'), {
              privileges: n.privileges.join(', '),
              role: <RoleLink name={n.createdBy} />,
              schema:
                n.schema === null ? (
                  inside(t('dbAccess.role.newTables.anySchema'))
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
