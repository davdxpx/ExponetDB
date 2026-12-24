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
  ACTING,
  inside,
  LIMIT_KEYS,
  Lines,
  Listed,
  More,
  type NameList,
  type RelationName,
  relationKey,
  StandoutLine,
  shownRelation,
  WHOLE_NAME,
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
  const shown = <UntrustedName name={name} mono expandable={false} maxCodePoints={WHOLE_NAME} />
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

/** A name both environments have: it leads nowhere itself, because it would have to choose one. */
const plainName = (name: string): ReactNode => (
  <UntrustedName name={name} mono expandable={false} maxCodePoints={WHOLE_NAME} />
)

/** A role of both environments; under two names it shows both. */
function Pair({ role }: { readonly role: RoleItem['role'] }): ReactNode {
  return role.left === role.right ? (
    plainName(role.left)
  ) : (
    <>
      {plainName(role.left)} / {plainName(role.right)}
    </>
  )
}

/** What each environment says about one name, if the entry is about one. */
interface Leads {
  readonly left: string
  readonly right: string
}

const roleLeads = (role: RoleItem['role']): Leads => ({
  left: roleSuffix(role.left),
  right: roleSuffix(role.right),
})
const relationLeads = (relation: RelationName): Leads => ({
  left: relationSuffix(relation),
  right: relationSuffix(relation),
})

function SideHeading({
  side,
  leads,
}: {
  readonly side: SideName
  readonly leads: Leads | undefined
}): ReactNode {
  const Link = useLinkComponent()
  const place = useSides()[side]
  const route = splitTargetPath(place.path)
  return leads === undefined || route === undefined ? (
    place.slug
  ) : (
    <Link href={targetHref(route, leads[side])} className="text-primary underline focus-ring">
      {place.slug}
    </Link>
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
  leads,
  left,
  right,
}: {
  readonly label?: ReactNode
  /** What the name of each environment leads to. */
  readonly leads?: Leads | undefined
  readonly left: ReactNode
  readonly right: ReactNode
}): ReactNode {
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
            <dt className="font-mono text-foreground-light">
              <SideHeading side={side} leads={leads} />
            </dt>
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
        onMore={shown < items.length ? () => setLimit((n) => n + SHOWN * 2) : undefined}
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
  // What one environment does not protect and the other does weighs most, whichever it is.
  const weighs = (
    [
      ['accessCompare.answer.withoutRowSecurity', 'withoutRowSecurity'],
      ['accessCompare.answer.pastPolicies', 'pastPolicies'],
      ['accessCompare.answer.pastPoliciesAlone', 'pastPoliciesAlone'],
    ] as const
  ).flatMap(([key, count]) =>
    (['left', 'right'] as const).flatMap((side) =>
      d.weaker[side][count] === 0
        ? []
        : [
            t(key, {
              count: d.weaker[side][count],
              here: sides[side].slug,
              there: sides[side === 'left' ? 'right' : 'left'].slug,
            }),
          ],
    ),
  )
  const oneSide =
    d.rolesOnOneSide.left.total +
    d.rolesOnOneSide.right.total +
    d.schemasOnOneSide.left.total +
    d.schemasOnOneSide.right.total +
    d.relationsOnOneSide.left.total +
    d.relationsOnOneSide.right.total
  const found = (
    [
      ['accessCompare.answer.find.roles', d.roles.total],
      ['accessCompare.answer.find.schemas', d.schemas.total],
      ['accessCompare.answer.find.rights', d.rights.total],
      ['accessCompare.answer.find.relations', d.relations.total],
      ['accessCompare.answer.find.functions', d.functions.total],
      ['accessCompare.answer.find.oneSide', oneSide],
    ] as const
  ).flatMap(([key, count]) => (count > 0 ? [t(key, { count })] : []))
  const [first, ...others] = weighs
  const title = d.same
    ? t('accessCompare.answer.same')
    : (first ??
      (found.length === 0
        ? t('accessCompare.answer.incomplete')
        : t('accessCompare.answer.differs', { left: sides.left.slug, right: sides.right.slug })))
  const lines = [
    ...(['left', 'right'] as const).flatMap((side) =>
      d[side].complete ? [] : [t('accessCompare.answer.cut', { environment: sides[side].slug })],
    ),
    // Like a catalog that was cut, it can hide a difference: not left to the list at the end.
    ...(d.limits.includes('policy_texts_not_read') ? [t('accessCompare.answer.textsNotRead')] : []),
    ...others,
    ...found,
    ...(['left', 'right'] as const).flatMap((side) =>
      d[side].notCompared === 0
        ? []
        : [
            t('accessCompare.answer.notCompared', {
              count: d[side].notCompared,
              environment: sides[side].slug,
            }),
          ],
    ),
    ...(d.left.complete &&
    d.right.complete &&
    d.left.tablesWithRowSecurity + d.right.tablesWithRowSecurity === 0
      ? [t('accessCompare.answer.unprotected')]
      : []),
  ]
  return (
    <Section title={title} description={t('accessCompare.answer.counts', d.compared)}>
      {lines.length === 0 ? null : (
        <ul data-list="found" className="flex list-disc flex-col gap-1 pl-5 text-sm">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      <p className="m-0 text-sm text-foreground-light">
        <a href={`#${NOT_COMPARED}`} className="text-primary underline focus-ring">
          {t('accessCompare.answer.leavesOpen')}
        </a>
      </p>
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
  text_not_compared: 'accessCompare.limits.text_not_compared',
  policy_texts_not_read: 'accessCompare.limits.policy_texts_not_read',
  versions_differ: 'accessCompare.limits.versions_differ',
} as const satisfies Readonly<Record<D['limits'][number], MessageKey>>

/** Where the list of what is not compared stands, for the link in the answer. */
const NOT_COMPARED = 'not-compared'

/** What no comparison answers, at the end; what makes this one uncertain stands in the answer. */
export function NotCompared({ d }: { readonly d: D }): ReactNode {
  const sides = useSides()
  return (
    <Section
      id={NOT_COMPARED}
      title={t('dbAccess.limits.title')}
      description={t('dbAccess.limits.description')}
    >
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
          <StandoutLine
            key={s.kind}
            standout={s}
            role={(name) => <Role side={side} name={name} />}
          />
        ))}
      </Lines>
    )
  const created = (side: SideName, { total, items }: RoleItem['newTables']['onlyLeft']) =>
    total === 0 ? (
      t('accessCompare.roles.nothingMore')
    ) : (
      <>
        <Listed as="lines">
          {[
            ...items.map((n) =>
              withNodes(
                t('accessCompare.roles.newTablesLine', { privileges: n.privileges.join(', ') }),
                {
                  role: <Role side={side} name={n.createdBy} />,
                  schema:
                    n.schema !== null
                      ? plainName(n.schema)
                      : n.except.total === 0
                        ? inside(t('dbAccess.role.newTables.anySchema'))
                        : withNodes(inside(t('accessCompare.roles.newTablesExcept')), {
                            schemas: (
                              <Cut total={n.except.total}>{n.except.names.map(plainName)}</Cut>
                            ),
                          }),
                },
              ),
            ),
          ]}
        </Listed>
        {total > items.length ? (
          <span className="block">
            {t('accessCompare.roles.newTablesMore', { count: total - items.length })}
          </span>
        ) : null}
      </>
    )
  const leads = roleLeads(role.role)
  return (
    <>
      <p className="font-medium">
        <Pair role={role.role} />
      </p>
      <Listed as="blocks">
        {past.items.map((table) => (
          <Both
            key={relationKey(table)}
            label={withNodes(t('accessCompare.roles.past'), {
              relation: plainName(shownRelation(table)),
            })}
            leads={leads}
            left={t(PAST_KEYS[table.left])}
            right={t(PAST_KEYS[table.right])}
          />
        ))}
      </Listed>
      {more > 0 ? <p>{t('accessCompare.roles.pastMore', { count: more })}</p> : null}
      {role.differs.includes('standouts') ? (
        <Both
          label={t('dbAccess.standouts.title')}
          leads={leads}
          left={standouts('left')}
          right={standouts('right')}
        />
      ) : null}
      {(
        [
          ['login', 'login'],
          ['connect', 'connect'],
          ['createsRoles', 'creates_roles'],
        ] as const
      ).map(([fact, differs]) =>
        role.differs.includes(differs) ? (
          <Both
            key={fact}
            label={t(`accessCompare.roles.${fact}`)}
            leads={leads}
            left={yesNo(role.left[fact])}
            right={yesNo(role.right[fact])}
          />
        ) : null,
      )}
      {(
        [
          'canSwitchTo',
          'usesRightsOf',
          'usesRightsAfterSwitching',
          'canGrant',
          'canSetPasswordOf',
        ] as const
      ).map((fact) =>
        role[fact].onlyLeft.total + role[fact].onlyRight.total === 0 ? null : (
          <Both
            key={fact}
            label={t(`accessCompare.roles.${fact}`)}
            leads={leads}
            left={<OnlyHere side="left" list={role[fact].onlyLeft} />}
            right={<OnlyHere side="right" list={role[fact].onlyRight} />}
          />
        ),
      )}
      {role.differs.includes('new_tables') ? (
        <Both
          label={t('accessCompare.roles.newTables')}
          leads={leads}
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

/** Whether the answer says the same of both sides. */
const alike = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right)

/**
 * Two sides with the same words still differ: beyond the first names (`cut`), or because a role of
 * that name is paired with one of another name.
 */
const SameWords = ({ cut }: { readonly cut: boolean }): ReactNode => (
  <p>{cut ? t('accessCompare.notShown') : t('accessCompare.sameNames')}</p>
)

function Rights({ item }: { readonly item: RightsItem }): ReactNode {
  const [table] = item.relations.items
  const [role] = item.roles.items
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
                <Fragment key={relationKey(r)}>{plainName(shownRelation(r))}</Fragment>
              ))}
            </Cut>
          ),
        })}
      </p>
      {item.onlyPolicies ? <p>{t('accessCompare.rights.onlyPolicies')}</p> : null}
      {item.onlyPolicies && alike(item.left, item.right) ? (
        <div>
          <p className="text-foreground-light">{t('accessCompare.rights.both')}</p>
          <SideRights side="left" held={item.left} />
        </div>
      ) : (
        <>
          <Both
            leads={
              item.relations.total === 1 && table !== undefined
                ? relationLeads(table)
                : item.roles.total === 1 && role !== undefined
                  ? roleLeads(role)
                  : undefined
            }
            left={<SideRights side="left" held={item.left} />}
            right={<SideRights side="right" held={item.right} />}
          />
          {alike(item.left, item.right) ? (
            <SameWords cut={item.left.bySwitching.total > item.left.bySwitching.items.length} />
          ) : null}
        </>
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
    <>
      <Listed as="lines" first={ACTING}>
        {[
          ...(asItself === null ? [] : [words(asItself)]),
          ...bySwitching.items.map((s) =>
            withNodes(t('accessCompare.rights.after'), {
              role: <Role side={side} name={s.role} />,
              held: words(s.held),
            }),
          ),
        ]}
      </Listed>
      {more > 0 ? (
        <span className="block">{t('accessCompare.rights.more', { count: more })}</span>
      ) : null}
    </>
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
      {inside(rowWords(held))}
      {!usable
        ? `; ${inside(t('dbAccess.rows.notByName'))}`
        : held.schemaUsage
          ? null
          : `; ${inside(t('dbAccess.rows.together'))}`}
    </>
  )
}

/** The commands a row policy can hold back; it never applies to the other privileges. */
const POLICED: readonly string[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE']

function rowWords({ rows, privileges, columnPrivileges, owner }: DbAccessHeld): string {
  switch (rows.state) {
    case 'not_applicable':
      return t('dbAccess.rows.not_applicable')
    case 'off':
      return t('dbAccess.rows.off')
    case 'bypassed':
      return t('accessCompare.rights.past')
    case 'policies': {
      const all = [...new Set([...privileges, ...columnPrivileges.map((c) => c.privilege)])]
      const free = all.filter((p) => !POLICED.includes(p))
      const parts = [
        ...(free.length === all.length ? [] : [t('accessCompare.past.held_by_policies')]),
        ...(rows.noRows.length === 0
          ? []
          : [t('accessCompare.rights.noRow', { commands: rows.noRows.join(', ') })]),
        ...(free.length === 0
          ? []
          : [t('accessCompare.rights.free', { privileges: free.join(', ') })]),
        ...(owner ? [t('dbAccess.rows.canSwitchOff')] : []),
      ]
      return parts.map((part, i) => (i === 0 ? part : inside(part))).join(', ')
    }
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
  const leads = relationLeads(relation)
  const sides = useSides()
  const off = (['left', 'right'] as const).filter((side) => !relation[side].rowSecurity)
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
      case 'parents':
        return s.parents.total === 0 ? (
          t('accessCompare.relations.noParents')
        ) : (
          <Cut total={s.parents.total}>
            {s.parents.items.map((r) => (
              <Relation key={relationKey(r)} side={side} relation={r} />
            ))}
          </Cut>
        )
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
      <p className="font-medium">{plainName(shownRelation(relation))}</p>
      {off.length > 0 &&
      (relation.differs.includes('policies') || relation.differs.includes('forced')) ? (
        <p>
          {off.length === 2 || off[0] === undefined
            ? t('accessCompare.relations.noEffect')
            : t('accessCompare.relations.noEffectThere', { environment: sides[off[0]].slug })}
        </p>
      ) : null}
      {relation.differs.map((what) =>
        what === 'policies' ? (
          <Fragment key={what}>
            {policies.onlyLeft.length + policies.onlyRight.length === 0 ? null : (
              <Both leads={leads} left={value('left', what)} right={value('right', what)} />
            )}
            <Listed as="blocks">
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
            </Listed>
          </Fragment>
        ) : (
          <Fragment key={what}>
            <Both
              label={t(`accessCompare.relations.${what}`)}
              leads={leads}
              left={value('left', what)}
              right={value('right', what)}
            />
            {(what === 'owner' && relation.left.owner === relation.right.owner) ||
            (what === 'schema_owner' &&
              relation.left.schemaOwner === relation.right.schemaOwner) ? (
              <SameWords cut={false} />
            ) : null}
          </Fragment>
        ),
      )}
    </>
  )
}

export function Schemas({ schemas }: { readonly schemas: D['schemas'] }): ReactNode {
  if (schemas.total === 0) return null
  return (
    <Section
      title={t('accessCompare.schemas.title')}
      description={t('accessCompare.schemas.description')}
    >
      <Differences name="schemas" {...schemas}>
        {(s) => (
          <>
            <p className="font-medium">{plainName(s.name)}</p>
            {!s.differs.includes('owner') ? null : (
              <Both
                label={t('accessCompare.schemas.owner')}
                left={<Role side="left" name={s.left.owner} />}
                right={<Role side="right" name={s.right.owner} />}
              />
            )}
            {s.differs.includes('owner') && s.left.owner === s.right.owner ? (
              <SameWords cut={false} />
            ) : null}
            {!s.differs.includes('usage') ? null : (
              <Both
                label={t('accessCompare.schemas.usage')}
                left={<OnlyHere side="left" list={s.usage.onlyLeft} />}
                right={<OnlyHere side="right" list={s.usage.onlyRight} />}
              />
            )}
          </>
        )}
      </Differences>
    </Section>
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
          ...(f.trigger ? [t('accessCompare.functions.trigger')] : []),
          withNodes(t('accessCompare.functions.callers'), {
            roles: f.everyRole ? (
              inside(t('dbAccess.relation.functions.everyRole'))
            ) : f.callers.total === 0 ? (
              inside(t('dbAccess.names.none'))
            ) : (
              <RoleNames side={name} list={f.callers} />
            ),
          }),
          ...(f.withoutUsage.total === 0
            ? []
            : [
                withNodes(t('accessCompare.functions.withoutUsage'), {
                  roles: <RoleNames side={name} list={f.withoutUsage} />,
                }),
              ]),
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
          <>
            <Both
              label={plainName(`${shownRelation(f)}(${f.arguments})`)}
              left={side('left', f.left)}
              right={side('right', f.right)}
            />
            {alike(f.left, f.right) ? (
              <SameWords
                cut={
                  f.left !== null &&
                  (f.left.callers.total > f.left.callers.names.length ||
                    f.left.withoutUsage.total > f.left.withoutUsage.names.length)
                }
              />
            ) : null}
          </>
        )}
      </Differences>
    </Section>
  )
}

/** What to know about a role that nothing was compared with. */
const marksOf = (r: D['rolesOnOneSide']['left']['items'][number]): string[] => [
  ...(r.standouts.length === 0 ? [] : [inside(t('dbAccess.standouts.title'))]),
  ...(r.readsPastPolicies + r.readsPastPoliciesElsewhere === 0
    ? []
    : [inside(t('accessCompare.oneSide.past'))]),
  ...(r.usedByExponetdb ? [t('dbAccess.standouts.own')] : []),
]

export function OneSide({ d }: { readonly d: D }): ReactNode {
  const { rolesOnOneSide: roles, schemasOnOneSide: schemas, relationsOnOneSide: relations } = d
  const sides = useSides()
  /** What only this side has is left out when the other was not read to the end. */
  const none = (side: SideName): string => {
    const other = side === 'left' ? 'right' : 'left'
    return d[other].complete
      ? t('accessCompare.oneSide.none')
      : t('accessCompare.oneSide.notKnown', { environment: sides[other].slug })
  }
  const roleList = (side: SideName) =>
    roles[side].total === 0 ? (
      none(side)
    ) : (
      <Cut total={roles[side].total}>
        {roles[side].items.map((r) => (
          <Fragment key={r.name}>
            <Role side={side} name={r.name} />
            {marksOf(r).length === 0 ? null : ` (${marksOf(r).join(', ')})`}
          </Fragment>
        ))}
      </Cut>
    )
  const relationList = (side: SideName) =>
    relations[side].total === 0 ? (
      none(side)
    ) : (
      <Cut total={relations[side].total}>
        {relations[side].items.map((r) => (
          <Relation key={relationKey(r)} side={side} relation={r} />
        ))}
      </Cut>
    )
  const some = (list: { left: { total: number }; right: { total: number } }) =>
    list.left.total + list.right.total > 0
  const schemaList = (side: SideName) =>
    schemas[side].total === 0 ? (
      none(side)
    ) : (
      <Cut total={schemas[side].total}>{schemas[side].names.map(plainName)}</Cut>
    )
  if (!some(roles) && !some(schemas) && !some(relations)) return null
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
        {some(schemas) ? (
          <Both
            label={t('accessCompare.oneSide.schemas')}
            left={schemaList('left')}
            right={schemaList('right')}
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
