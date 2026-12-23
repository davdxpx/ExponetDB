import type { RelationAccess } from '@exponetdb/sdk/operations'
import { Button } from '@exponetdb/ui'
import { UntrustedName } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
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
  Grid,
  Held,
  inside,
  isPast,
  Limits,
  Line,
  Listed,
  missingOf,
  NameHeading,
  Names,
  OLD_AFTER_MS,
  ReadLine,
  RelationLink,
  RoleLink,
  Rows,
} from './parts.tsx'
import { relationAccessQuery } from './queries.ts'

const STEP = 50

const KIND_KEYS: Readonly<Record<RelationAccess['relation']['kind'], MessageKey>> = {
  table: 'dbAccess.relation.kind.table',
  partitioned_table: 'dbAccess.relation.kind.partitioned_table',
  foreign_table: 'dbAccess.relation.kind.foreign_table',
  view: 'dbAccess.relation.kind.view',
  materialized_view: 'dbAccess.relation.kind.materialized_view',
}

/** One table or view: who reaches it and why, then the other ways to the same rows. */
export function OneRelation({ name }: { readonly name: string }): ReactNode {
  const { client } = useApi()
  const query = useQuery(relationAccessQuery(client, useTargetPath(), name))
  const found = query.data?.relation
  return (
    <>
      <div className="flex min-w-0 flex-col gap-3">
        <BackToAll />
        <NameHeading
          text={t('dbAccess.relation.title')}
          placeholder="relation"
          name={found === undefined ? name : `${found.schema}.${found.name}`}
        />
      </div>
      <ReadSection
        query={query}
        what={nounPhrase('dbAccess.what.relation')}
        permission="diagnostics.read, schema.read"
        staleAfterMs={OLD_AFTER_MS}
        missing={missingOf}
        ready={(access) => (
          <div className="flex min-w-0 flex-col gap-8">
            <Section title={t('dbAccess.relation.facts')}>
              <RelationFacts relation={access.relation} />
              <ReadLine
                answer={access}
                busy={query.isFetching}
                onRead={() => void query.refetch()}
              />
            </Section>
            <Roles roles={access.roles} />
            <OtherWays access={access} />
            <Limits answer={access} />
          </div>
        )}
      />
    </>
  )
}

function RelationFacts({ relation }: { readonly relation: RelationAccess['relation'] }): ReactNode {
  return (
    <Facts
      label={t('dbAccess.relation.facts')}
      rows={[
        [t('dbAccess.relation.kind'), t(KIND_KEYS[relation.kind])],
        [t('dbAccess.relation.owner'), <RoleLink key="owner" name={relation.owner} />],
        [t('dbAccess.relation.schemaOwner'), <RoleLink key="schema" name={relation.schemaOwner} />],
        [
          t('dbAccess.relation.rowSecurity'),
          !relation.rowSecurity
            ? t('dbAccess.relation.off')
            : relation.forced
              ? t('dbAccess.relation.onForced')
              : t('dbAccess.relation.on'),
        ],
      ]}
    />
  )
}

function Roles({ roles }: { readonly roles: RelationAccess['roles'] }): ReactNode {
  const [limit, setLimit] = useState(STEP)
  const drawn = roles.items.slice(0, limit)
  return (
    <Section
      title={t('dbAccess.relation.roles.title')}
      description={t('dbAccess.relation.roles.description')}
    >
      {roles.items.length === 0 ? (
        <EmptyList title={t('dbAccess.relation.roles.none')} name="roles" />
      ) : (
        <ul
          data-roles="reach"
          className="flex flex-col divide-y divide-border rounded-md border border-border text-sm"
        >
          {drawn.map((r) => (
            <li
              key={r.role}
              className="grid grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]"
            >
              <div className="min-w-0">
                <RoleLink name={r.role} />
                {r.login ? null : (
                  <span className="block text-foreground-light">
                    {t('dbAccess.standouts.noLogin')}
                  </span>
                )}
              </div>
              <div className="flex min-w-0 flex-col gap-3">
                {acting(r).map(({ role, reach }) => (
                  <div key={role ?? ''} data-past={isPast(reach, r.usableByName) || undefined}>
                    <p className="mb-1 font-medium">
                      {role === null
                        ? t('dbAccess.as.itself')
                        : withNodes(t('dbAccess.as.after'), { role: <RoleLink name={role} /> })}
                    </p>
                    <Facts
                      label={r.role}
                      rows={[
                        [t('dbAccess.may'), <Held key="held" reach={reach} />],
                        [
                          t('dbAccess.rows'),
                          <Rows key="rows" reach={reach} usable={r.usableByName} />,
                        ],
                        [t('dbAccess.because'), <Because key="because" reach={reach} />],
                      ]}
                    />
                  </div>
                ))}
                {r.bySwitching.total > r.bySwitching.items.length ? (
                  <p className="text-foreground-light">
                    {t('dbAccess.as.more', {
                      count: r.bySwitching.total - r.bySwitching.items.length,
                    })}
                  </p>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {roles.total > drawn.length ? (
        <div className="flex flex-wrap items-center gap-3 text-sm text-foreground-light">
          <span>
            {t('dbAccess.relation.roles.shown', { shown: drawn.length, count: roles.total })}
          </span>
          {roles.items.length > drawn.length ? (
            <Button
              type="button"
              variant="default"
              size="tiny"
              onClick={() => setLimit((n) => n + STEP)}
            >
              {t('dbAccess.relation.roles.more')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </Section>
  )
}

function OtherWays({ access }: { readonly access: RelationAccess }): ReactNode {
  const { views, parents, sharesChildren, children, functions } = access
  const none =
    views.total + parents.total + sharesChildren.total + children.total + functions.total === 0
  return (
    <Section
      title={t('dbAccess.relation.ways.title')}
      description={t('dbAccess.relation.ways.description')}
    >
      {none ? (
        <EmptyList title={t('dbAccess.relation.ways.none')} name="ways" />
      ) : (
        <div className="flex min-w-0 flex-col gap-6">
          <Views views={views} />
          <Relatives title={t('dbAccess.relation.parents.title')} list={parents} />
          <Relatives title={t('dbAccess.relation.sharesChildren.title')} list={sharesChildren} />
          <Relatives title={t('dbAccess.relation.children.title')} list={children} />
          <Functions functions={functions} />
        </div>
      )}
    </Section>
  )
}

/** One kind of way with its own heading and, when the answer was cut, how many it holds. */
function Kind({
  title,
  head,
  list,
  children,
}: {
  readonly title: string
  readonly head: readonly string[]
  readonly list: { readonly total: number; readonly items: readonly unknown[] }
  readonly children: ReactNode
}): ReactNode {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h3 className="text-base">{title}</h3>
      <Grid caption={title} head={head}>
        {children}
      </Grid>
      {list.total > list.items.length ? (
        <p className="text-sm text-foreground-light">
          {t('dbAccess.relation.shown', { shown: list.items.length, count: list.total })}
        </p>
      ) : null}
    </div>
  )
}

type View = RelationAccess['views']['items'][number]

function RightsOf({ view }: { readonly view: View }): ReactNode {
  if (view.runsAs === 'caller') return t('dbAccess.relation.views.caller')
  const role = view.rightsOf === null ? '' : <RoleLink name={view.rightsOf} />
  return withNodes(
    view.runsAs === 'owner'
      ? t('dbAccess.relation.views.owner')
      : t('dbAccess.relation.views.copy'),
    { role },
  )
}

function policiesOf(view: View): string {
  if (view.runsAs === 'copy') return t('dbAccess.relation.views.copyRows')
  if (view.rows === null) return t('dbAccess.relation.views.callerRows')
  if (view.rows === 'bypassed') return t('dbAccess.relation.views.bypassed')
  return view.rows === 'policies'
    ? t('dbAccess.relation.views.policed')
    : t('dbAccess.relation.views.noneHere')
}

function Views({ views }: { readonly views: RelationAccess['views'] }): ReactNode {
  if (views.total === 0) return null
  return (
    <Kind
      title={t('dbAccess.relation.views.title')}
      list={views}
      head={[
        t('dbAccess.relation.views.view'),
        t('dbAccess.relation.views.reads'),
        t('dbAccess.relation.views.rights'),
        t('dbAccess.relation.views.policies'),
        t('dbAccess.relation.readers'),
        t('dbAccess.relation.writers'),
      ]}
    >
      {views.items.map((v, index) => (
        <Line
          // The same view can lead to the table by several ways.
          // biome-ignore lint/suspicious/noArrayIndexKey: one answer never changes its order
          key={index}
          cells={[
            <RelationLink key="view" relation={v} />,
            <span key="on">
              <RelationLink relation={v.on} />
              {v.through.length === 0 ? null : (
                <span className="block text-foreground-light">
                  {withNodes(t('dbAccess.relation.views.through'), {
                    views: (
                      <Listed>
                        {v.through.map((x) => (
                          <RelationLink key={`${x.schema}.${x.name}`} relation={x} />
                        ))}
                      </Listed>
                    ),
                  })}
                </span>
              )}
            </span>,
            <RightsOf key="rights" view={v} />,
            policiesOf(v),
            <Names key="readers" list={v.readers} />,
            <Names key="writers" list={v.writers} />,
          ]}
        />
      ))}
    </Kind>
  )
}

function Relatives({
  title,
  list,
}: {
  readonly title: string
  readonly list: RelationAccess['parents']
}): ReactNode {
  if (list.total === 0) return null
  return (
    <Kind
      title={title}
      list={list}
      head={[
        t('dbAccess.relation.relative'),
        t('dbAccess.relation.rowSecurity'),
        t('dbAccess.relation.readers'),
        t('dbAccess.relation.writers'),
      ]}
    >
      {list.items.map((p) => (
        <Line
          key={`${p.schema}.${p.name}`}
          cells={[
            <RelationLink key="name" relation={p} />,
            p.rowSecurity ? t('dbAccess.relation.relativeOn') : t('dbAccess.relation.off'),
            <Names key="readers" list={p.readers} />,
            <Names key="writers" list={p.writers} />,
          ]}
        />
      ))}
    </Kind>
  )
}

function Functions({ functions }: { readonly functions: RelationAccess['functions'] }): ReactNode {
  if (functions.total === 0) return null
  return (
    <Kind
      title={t('dbAccess.relation.functions.title')}
      list={functions}
      head={[
        t('dbAccess.role.functions.function'),
        t('dbAccess.role.functions.owner'),
        t('dbAccess.relation.functions.callers'),
      ]}
    >
      {functions.items.map((f) => (
        <Line
          key={`${f.schema}.${f.name}(${f.arguments})`}
          cells={[
            <span key="name">
              <UntrustedName
                name={`${f.schema}.${f.name}(${f.arguments})`}
                mono
                expandable={false}
              />
              {f.trigger ? `, ${inside(t('dbAccess.relation.functions.trigger'))}` : null}
            </span>,
            <RoleLink key="owner" name={f.owner} />,
            f.everyRole ? (
              t('dbAccess.relation.functions.everyRole')
            ) : (
              <Names key="callers" list={f.callers} />
            ),
          ]}
        />
      ))}
    </Kind>
  )
}
