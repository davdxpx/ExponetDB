import type {
  DatabaseAccessComparison,
  DbAccessHeld,
  DbAccessPastState,
  DbAccessSide,
} from '@exponetdb/sdk/operations'
import { Button } from '@exponetdb/ui'
import { ObservedTime, UntrustedName, useLinkComponent } from '@exponetdb/ui-patterns'
import { createContext, Fragment, type ReactNode, useContext, useMemo, useState } from 'react'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { withNodes } from '../../lib/i18n/with-nodes.tsx'
import { targetHref } from '../../shell/navigation.ts'
import { splitTargetPath } from '../target/params.ts'
import { Section } from '../target-ops/section.tsx'
import {
  inside,
  LIMIT_KEYS,
  Lines,
  Listed,
  More,
  type NameList,
  type RelationName,
  relationKey,
  STANDOUT_KEYS,
  shownRelation,
} from './parts.tsx'
import { relationSuffix, roleSuffix } from './search.ts'

/**
 * What differs between the databases of two environments. Each side stands under the name of its
 * environment, never under "left" or "more": which of the two is right is not known here.
 */
type D = DatabaseAccessComparison
type RoleItem = D['roles']['items'][number]
type RightsItem = D['rights']['items'][number]
type RelationItem = D['relations']['items'][number]
type FunctionItem = D['functions']['items'][number]
type FunctionSide = NonNullable<FunctionItem['left']>
type SideName = 'left' | 'right'

interface Place {
  readonly slug: string
  readonly path: string
}
interface Sides {
  readonly left: Place
  readonly right: Place
}

const SidesContext = createContext<Sides | undefined>(undefined)

export function SidesProvider({
  left,
  right,
  children,
}: Sides & { readonly children: ReactNode }): ReactNode {
  const sides = useMemo(() => ({ left, right }), [left, right])
  return <SidesContext value={sides}>{children}</SidesContext>
}

export function useSides(): Sides {
  const sides = useContext(SidesContext)
  if (sides === undefined) throw new Error('useSides outside of SidesProvider')
  return sides
}

/** How many entries of a list are drawn at first. */
const SHOWN = 20

/** A name that leads to the access page of the environment it is from. */
function Name({
  side,
  suffix,
  name,
}: {
  readonly side: SideName
  readonly suffix: string
  readonly name: string
}): ReactNode {
  const Link = useLinkComponent()
  const route = splitTargetPath(useSides()[side].path)
  const shown = <UntrustedName name={name} mono expandable={false} />
  return route === undefined ? (
    shown
  ) : (
    <Link href={targetHref(route, suffix)} className="text-primary underline focus-ring">
      {shown}
    </Link>
  )
}

const Role = ({ side, name }: { readonly side: SideName; readonly name: string }): ReactNode => (
  <Name side={side} suffix={roleSuffix(name)} name={name} />
)

const Relation = ({
  side,
  relation,
}: {
  readonly side: SideName
  readonly relation: RelationName
}): ReactNode => (
  <Name side={side} suffix={relationSuffix(relation)} name={shownRelation(relation)} />
)

/** A role of both environments; under two names it shows both. */
function Pair({ role }: { readonly role: RoleItem['role'] }): ReactNode {
  return role.left === role.right ? (
    <Role side="left" name={role.left} />
  ) : (
    <>
      <Role side="left" name={role.left} /> / <Role side="right" name={role.right} />
    </>
  )
}

/** Nodes of a list that the server may have cut; what is left out is counted. */
function Cut({
  total,
  children,
}: {
  readonly total: number
  readonly children: readonly ReactNode[]
}): ReactNode {
  return (
    <>
      <Listed>{children}</Listed>
      {total > children.length
        ? ` ${inside(t('dbAccess.names.more', { count: total - children.length }))}`
        : null}
    </>
  )
}

const RoleNames = ({ side, list }: { readonly side: SideName; readonly list: NameList }) => (
  <Cut total={list.total}>
    {list.names.map((name) => (
      <Role key={name} side={side} name={name} />
    ))}
  </Cut>
)

const plain = (names: readonly string[]): ReactNode => (
  <Listed>
    {names.map((name) => (
      <UntrustedName key={name} name={name} mono expandable={false} />
    ))}
  </Listed>
)

/** The two sides of one fact: beside each other, on a phone below each other. */
function Both({
  label,
  left,
  right,
}: {
  readonly label?: ReactNode
  readonly left: ReactNode
  readonly right: ReactNode
}): ReactNode {
  const sides = useSides()
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {label === undefined ? null : <p className="font-medium">{label}</p>}
      <dl className="grid grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-2 sm:grid-cols-2">
        {(
          [
            ['left', left],
            ['right', right],
          ] as const
        ).map(([side, value]) => (
          <div key={side} className="min-w-0" data-side={side}>
            <dt className="font-mono text-foreground-light">{sides[side].slug}</dt>
            <dd className="min-w-0">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/** A list of differences: the first ones, then more on request, then what the answer left out. */
function Differences<T>({
  name,
  total,
  items,
  children,
}: {
  /** `data-list`, for tests that name the list. */
  readonly name: string
  readonly total: number
  readonly items: readonly T[]
  readonly children: (item: T) => ReactNode
}): ReactNode {
  const [limit, setLimit] = useState(SHOWN)
  const shown = Math.min(limit, items.length)
  return (
    <>
      <ul
        data-list={name}
        className="flex flex-col divide-y divide-border rounded-md border border-border text-sm"
      >
        {items.slice(0, shown).map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the order of one answer never changes
          <li key={index} className="flex min-w-0 flex-col gap-3 px-4 py-3">
            {children(item)}
          </li>
        ))}
      </ul>
      <More
        shown={shown}
        count={total}
        onMore={shown < items.length ? () => setLimit((n) => n + SHOWN * 5) : undefined}
      />
    </>
  )
}

/** The answer first: what one environment protects and the other does not, then how much differs. */
export function Answer({
  d,
  busy,
  onRead,
}: {
  readonly d: D
  readonly busy: boolean
  readonly onRead: () => void
}): ReactNode {
  const sides = useSides()
  const open = d.rowSecurityOnOneSide
  const past = d.pastPoliciesOnOneSide
  const oneSide =
    d.rolesOnOneSide.left.total +
    d.rolesOnOneSide.right.total +
    d.relationsOnOneSide.left.total +
    d.relationsOnOneSide.right.total
  const found = (
    [
      // Under a heading of its own, unless something weighs more.
      ['accessCompare.answer.past', open > 0 ? past : 0],
      ['accessCompare.answer.find.roles', d.roles.total],
      ['accessCompare.answer.find.rights', d.rights.total],
      ['accessCompare.answer.find.relations', d.relations.total],
      ['accessCompare.answer.find.functions', d.functions.total],
      ['accessCompare.answer.find.oneSide', oneSide],
    ] as const
  ).filter(([, count]) => count > 0)
  return (
    <Section
      title={
        d.same
          ? t('accessCompare.answer.same')
          : open > 0
            ? t('accessCompare.answer.open', { count: open })
            : past > 0
              ? t('accessCompare.answer.past', { count: past })
              : t('accessCompare.answer.noPast')
      }
      description={t('accessCompare.answer.counts', d.compared)}
    >
      {found.length === 0 ? null : (
        <ul data-list="found" className="flex list-disc flex-col gap-1 pl-5 text-sm">
          {found.map(([key, count]) => (
            <li key={key}>{t(key, { count })}</li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-foreground-light">
        {(['left', 'right'] as const).map((side) => (
          <span key={side}>
            {t('accessCompare.answer.read', { environment: sides[side].slug })}{' '}
            <ObservedTime observedAt={d[side].observedAt} />
          </span>
        ))}
        <Button type="button" variant="default" size="tiny" loading={busy} onClick={onRead}>
          {t('dbAccess.readAgain')}
        </Button>
      </div>
    </Section>
  )
}

const COMPARISON_LIMIT_KEYS = {
  ...LIMIT_KEYS,
  matched_by_name: 'accessCompare.limits.matched_by_name',
  ways_not_compared: 'accessCompare.limits.ways_not_compared',
  view_text_not_compared: 'accessCompare.limits.view_text_not_compared',
  versions_differ: 'accessCompare.limits.versions_differ',
} as const satisfies Readonly<Record<D['limits'][number], MessageKey>>

export function NotCompared({ d }: { readonly d: D }): ReactNode {
  const sides = useSides()
  return (
    <Section title={t('dbAccess.limits.title')} description={t('dbAccess.limits.description')}>
      <ul
        data-list="limits"
        className="flex list-disc flex-col gap-1 pl-5 text-sm text-foreground-light"
      >
        {d.limits.map((limit) => (
          <li key={limit}>
            {t(COMPARISON_LIMIT_KEYS[limit])}
            {limit === 'schemas_not_covered'
              ? (['left', 'right'] as const).map((side) =>
                  d[side].schemasNotCovered.length === 0 ? null : (
                    <span key={side} className="block">
                      {withNodes(
                        t('accessCompare.notCompared.schemas', { environment: sides[side].slug }),
                        { schemas: plain(d[side].schemasNotCovered) },
                      )}
                    </span>
                  ),
                )
              : null}
          </li>
        ))}
      </ul>
    </Section>
  )
}

const PAST_KEYS: Readonly<Record<DbAccessPastState, MessageKey>> = {
  directly: 'accessCompare.past.directly',
  elsewhere: 'accessCompare.past.elsewhere',
  held_by_policies: 'accessCompare.past.held_by_policies',
  not_read: 'accessCompare.past.not_read',
}

const yesNo = (value: boolean): string => (value ? t('dbAccess.yes') : t('dbAccess.no'))

export function ChangedRoles({ roles }: { readonly roles: D['roles'] }): ReactNode {
  if (roles.total === 0) return null
  return (
    <Section
      title={t('accessCompare.roles.title')}
      description={t('accessCompare.roles.description')}
    >
      <Differences name="roles" {...roles}>
        {(role) => <ChangedRole role={role} />}
      </Differences>
    </Section>
  )
}

function ChangedRole({ role }: { readonly role: RoleItem }): ReactNode {
  const { pastPolicies: past, newTables } = role
  const more = past.total - past.items.length
  const standouts = (side: SideName) =>
    role[side].standouts.length === 0 ? (
      t('accessCompare.roles.noStandouts')
    ) : (
      <Lines>
        {role[side].standouts.map((s) => (
          <Fragment key={s.kind}>
            {t(STANDOUT_KEYS[s.kind])}
            {s.bySwitchingTo === null ? null : (
              <>
                {', '}
                {withNodes(inside(t('dbAccess.standouts.after')), {
                  role: <Role side={side} name={s.bySwitchingTo} />,
                })}
              </>
            )}
          </Fragment>
        ))}
      </Lines>
    )
  const created = (side: SideName, list: RoleItem['newTables']['onlyLeft']) =>
    list.length === 0 ? (
      t('accessCompare.roles.nothingMore')
    ) : (
      <Lines>
        {list.map((n) =>
          withNodes(
            t('accessCompare.roles.newTablesLine', { privileges: n.privileges.join(', ') }),
            {
              role: <Role side={side} name={n.createdBy} />,
              schema:
                n.schema === null ? (
                  inside(t('dbAccess.role.newTables.otherSchema'))
                ) : (
                  <UntrustedName name={n.schema} mono expandable={false} />
                ),
            },
          ),
        )}
      </Lines>
    )
  return (
    <>
      <p className="font-medium">
        <Pair role={role.role} />
      </p>
      {past.items.map((table) => (
        <Both
          key={relationKey(table)}
          label={withNodes(t('accessCompare.roles.past'), {
            relation: <Relation side="left" relation={table} />,
          })}
          left={t(PAST_KEYS[table.left])}
          right={t(PAST_KEYS[table.right])}
        />
      ))}
      {more > 0 ? <p>{t('accessCompare.roles.pastMore', { count: more })}</p> : null}
      {role.differs.includes('standouts') ? (
        <Both
          label={t('dbAccess.standouts.title')}
          left={standouts('left')}
          right={standouts('right')}
        />
      ) : null}
      {(['login', 'connect'] as const).map((fact) =>
        role.differs.includes(fact) ? (
          <Both
            key={fact}
            label={t(`accessCompare.roles.${fact}`)}
            left={yesNo(role.left[fact])}
            right={yesNo(role.right[fact])}
          />
        ) : null,
      )}
      {(['canSwitchTo', 'canGrantItself', 'canSetPasswordOf'] as const).map((fact) =>
        role[fact].onlyLeft.total + role[fact].onlyRight.total === 0 ? null : (
          <Both
            key={fact}
            label={t(`accessCompare.roles.${fact}`)}
            left={<OnlyHere side="left" list={role[fact].onlyLeft} />}
            right={<OnlyHere side="right" list={role[fact].onlyRight} />}
          />
        ),
      )}
      {role.differs.includes('new_tables') ? (
        <Both
          label={t('accessCompare.roles.newTables')}
          left={created('left', newTables.onlyLeft)}
          right={created('right', newTables.onlyRight)}
        />
      ) : null}
    </>
  )
}

const OnlyHere = ({ side, list }: { readonly side: SideName; readonly list: NameList }) =>
  list.total === 0
    ? t('accessCompare.roles.nothingMore')
    : withNodes(t('accessCompare.roles.onlyHere'), { names: <RoleNames side={side} list={list} /> })

export function DifferentRights({ rights }: { readonly rights: D['rights'] }): ReactNode {
  if (rights.total === 0) return null
  return (
    <Section
      title={t('accessCompare.rights.title')}
      description={t('accessCompare.rights.description')}
    >
      <Differences name="rights" {...rights}>
        {(item) => <Rights item={item} />}
      </Differences>
    </Section>
  )
}

function Rights({ item }: { readonly item: RightsItem }): ReactNode {
  return (
    <>
      <p className="font-medium">
        {withNodes(t('accessCompare.rights.line'), {
          roles: (
            <Cut total={item.roles.total}>
              {item.roles.items.map((role) => (
                <Pair key={role.left} role={role} />
              ))}
            </Cut>
          ),
          relations: (
            <Cut total={item.relations.total}>
              {item.relations.items.map((r) => (
                <Relation key={relationKey(r)} side="left" relation={r} />
              ))}
            </Cut>
          ),
        })}
      </p>
      {item.onlyPolicies ? (
        <>
          <p>{t('accessCompare.rights.onlyPolicies')}</p>
          <div>
            <p className="text-foreground-light">{t('accessCompare.rights.both')}</p>
            <SideRights side="left" held={item.left} />
          </div>
        </>
      ) : (
        <Both
          left={<SideRights side="left" held={item.left} />}
          right={<SideRights side="right" held={item.right} />}
        />
      )}
    </>
  )
}

/** What the roles of an entry may do in one environment, in words. */
function SideRights({
  side,
  held,
}: {
  readonly side: SideName
  readonly held: DbAccessSide
}): ReactNode {
  const { asItself, bySwitching } = held
  if (asItself === null && bySwitching.total === 0) return t('accessCompare.rights.nothing')
  const more = bySwitching.total - bySwitching.items.length
  const words = (h: DbAccessHeld) => <HeldWords held={h} usable={held.usableByName} />
  return (
    <Lines>
      {[
        ...(asItself === null ? [] : [words(asItself)]),
        ...bySwitching.items.map((s) =>
          withNodes(t('accessCompare.rights.after'), {
            role: <Role side={side} name={s.role} />,
            held: words(s.held),
          }),
        ),
        ...(more > 0 ? [t('accessCompare.rights.more', { count: more })] : []),
      ]}
    </Lines>
  )
}

function HeldWords({
  held,
  usable,
}: {
  readonly held: DbAccessHeld
  readonly usable: boolean
}): ReactNode {
  const parts: ReactNode[] = [
    ...held.privileges,
    ...held.columnPrivileges.map((c) => (
      <Fragment key={c.privilege}>
        {c.privilege} ({plain(c.names)})
      </Fragment>
    )),
    ...(held.owner ? [inside(t('accessCompare.rights.owner'))] : []),
  ]
  return (
    <>
      <Listed>{parts}</Listed>
      {'; '}
      {inside(usable ? rowWords(held) : t('dbAccess.rows.notByName'))}
    </>
  )
}

function rowWords({ rows }: DbAccessHeld): string {
  switch (rows.state) {
    case 'not_applicable':
      return t('dbAccess.rows.not_applicable')
    case 'off':
      return t('dbAccess.rows.off')
    case 'bypassed':
      return t('accessCompare.rights.past')
    case 'policies':
      return rows.noRows.length === 0
        ? t('accessCompare.past.held_by_policies')
        : t('accessCompare.rights.noRow', { commands: rows.noRows.join(', ') })
  }
}

const POLICY_KEYS = {
  command: 'accessCompare.policy.command',
  permissive: 'accessCompare.policy.permissive',
  roles: 'accessCompare.policy.roles',
  text: 'accessCompare.policy.text',
} as const satisfies Readonly<
  Record<RelationItem['policies']['changed'][number]['differs'][number], MessageKey>
>

export function Protection({ relations }: { readonly relations: D['relations'] }): ReactNode {
  if (relations.total === 0) return null
  return (
    <Section
      title={t('accessCompare.relations.title')}
      description={t('accessCompare.relations.description')}
    >
      <Differences name="relations" {...relations}>
        {(relation) => <ProtectedRelation relation={relation} />}
      </Differences>
    </Section>
  )
}

function ProtectedRelation({ relation }: { readonly relation: RelationItem }): ReactNode {
  const { policies } = relation
  const value = (side: SideName, what: RelationItem['differs'][number]): ReactNode => {
    const s = relation[side]
    switch (what) {
      case 'kind':
        return t(`dbAccess.relation.kind.${s.kind}`)
      case 'owner':
        return <Role side={side} name={s.owner} />
      case 'schema_owner':
        return <Role side={side} name={s.schemaOwner} />
      case 'row_security':
        return s.rowSecurity ? t('dbAccess.relation.relativeOn') : t('dbAccess.relation.off')
      case 'forced':
        return yesNo(s.forced)
      case 'security_invoker':
        return yesNo(s.securityInvoker)
      case 'policies': {
        const only = side === 'left' ? policies.onlyLeft : policies.onlyRight
        return only.length === 0
          ? t('accessCompare.roles.nothingMore')
          : withNodes(t('accessCompare.relations.policiesOnly'), { names: plain(only) })
      }
    }
  }
  return (
    <>
      <p className="font-medium">
        <Relation side="left" relation={relation} />
      </p>
      {relation.differs.map((what) =>
        what === 'policies' ? (
          <Fragment key={what}>
            {policies.onlyLeft.length + policies.onlyRight.length === 0 ? null : (
              <Both left={value('left', what)} right={value('right', what)} />
            )}
            {policies.changed.map((p) => (
              <p key={p.name}>
                {withNodes(
                  t('accessCompare.relations.policy', {
                    parts: p.differs.map((part) => inside(t(POLICY_KEYS[part]))).join(', '),
                  }),
                  { name: <UntrustedName name={p.name} mono expandable={false} /> },
                )}
              </p>
            ))}
          </Fragment>
        ) : (
          <Both
            key={what}
            label={t(`accessCompare.relations.${what}`)}
            left={value('left', what)}
            right={value('right', what)}
          />
        ),
      )}
    </>
  )
}

export function Functions({ functions }: { readonly functions: D['functions'] }): ReactNode {
  if (functions.total === 0) return null
  const side = (name: SideName, f: FunctionSide | null) =>
    f === null ? (
      t('accessCompare.functions.missing')
    ) : (
      <Lines>
        {[
          withNodes(t('accessCompare.functions.runsAs'), {
            role: <Role side={name} name={f.owner} />,
          }),
          withNodes(t('accessCompare.functions.callers'), {
            roles: f.everyRole ? (
              inside(t('dbAccess.relation.functions.everyRole'))
            ) : f.callers.total === 0 ? (
              inside(t('dbAccess.names.none'))
            ) : (
              <RoleNames side={name} list={f.callers} />
            ),
          }),
        ]}
      </Lines>
    )
  return (
    <Section
      title={t('accessCompare.functions.title')}
      description={t('accessCompare.functions.description')}
    >
      <Differences name="functions" {...functions}>
        {(f) => (
          <Both
            label={
              <UntrustedName name={`${shownRelation(f)}(${f.arguments})`} mono expandable={false} />
            }
            left={side('left', f.left)}
            right={side('right', f.right)}
          />
        )}
      </Differences>
    </Section>
  )
}

export function OneSide({ d }: { readonly d: D }): ReactNode {
  const { rolesOnOneSide: roles, relationsOnOneSide: relations } = d
  const none = t('accessCompare.oneSide.none')
  const roleList = (side: SideName) =>
    roles[side].total === 0 ? (
      none
    ) : (
      <Cut total={roles[side].total}>
        {roles[side].items.map((r) => (
          <Fragment key={r.name}>
            <Role side={side} name={r.name} />
            {r.standouts.length === 0 ? null : ` (${inside(t('dbAccess.standouts.title'))})`}
          </Fragment>
        ))}
      </Cut>
    )
  const relationList = (side: SideName) =>
    relations[side].total === 0 ? (
      none
    ) : (
      <Cut total={relations[side].total}>
        {relations[side].items.map((r) => (
          <Relation key={relationKey(r)} side={side} relation={r} />
        ))}
      </Cut>
    )
  const some = (list: { left: { total: number }; right: { total: number } }) =>
    list.left.total + list.right.total > 0
  if (!some(roles) && !some(relations)) return null
  return (
    <Section
      title={t('accessCompare.oneSide.title')}
      description={t('accessCompare.oneSide.description')}
    >
      <div data-list="one-side" className="flex flex-col gap-4 text-sm">
        {some(roles) ? (
          <Both
            label={t('accessCompare.oneSide.roles')}
            left={roleList('left')}
            right={roleList('right')}
          />
        ) : null}
        {some(relations) ? (
          <Both
            label={t('accessCompare.oneSide.relations')}
            left={relationList('left')}
            right={relationList('right')}
          />
        ) : null}
      </div>
    </Section>
  )
}
