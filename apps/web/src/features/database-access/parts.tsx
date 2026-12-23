import type {
  DbAccessBySwitch,
  DbAccessLimit,
  DbAccessReach,
  DbAccessStandout,
} from '@exponetdb/sdk/operations'
import {
  Button,
  Input,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import {
  ObservedTime,
  PageSectionTitle,
  UntrustedName,
  useLinkComponent,
} from '@exponetdb/ui-patterns'
import { Fragment, type ReactNode, useId, useState } from 'react'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { withNodes } from '../../lib/i18n/with-nodes.tsx'
import { quotedRelation } from '../schema/identifiers.ts'
import { useTargetHref } from '../target-ops/links.ts'
import { Section } from '../target-ops/section.tsx'
import { relationSuffix, roleSuffix } from './search.ts'

/**
 * The words and small parts the three views of the page share. Every name comes from the catalog
 * of the database, so it is shown as untrusted text and never put into a sentence as a string.
 */
export interface RelationName {
  readonly schema: string
  readonly name: string
}

export interface NameList {
  readonly total: number
  readonly names: readonly string[]
}

export function RoleLink({ name }: { readonly name: string }): ReactNode {
  const Link = useLinkComponent()
  const href = useTargetHref()
  return (
    <Link href={href(roleSuffix(name))} className="text-primary underline focus-ring">
      <UntrustedName name={name} mono expandable={false} />
    </Link>
  )
}

/** `schema.name`, quoted when a dot or a quote in one of them would make two tables look alike. */
export const shownRelation = (r: RelationName): string =>
  /[."]/.test(r.schema + r.name) ? quotedRelation(r.schema, r.name) : `${r.schema}.${r.name}`

/** Two names of 63 characters with every quote doubled fit: what tells two tables apart is never cut. */
export const WHOLE_NAME = 300

/** One table or view, whatever its names hold: for React keys. */
export const relationKey = (r: RelationName): string => quotedRelation(r.schema, r.name)

export function RelationLink({ relation }: { readonly relation: RelationName }): ReactNode {
  const Link = useLinkComponent()
  const href = useTargetHref()
  return (
    <Link href={href(relationSuffix(relation))} className="text-primary underline focus-ring">
      <UntrustedName
        name={shownRelation(relation)}
        mono
        expandable={false}
        maxCodePoints={WHOLE_NAME}
      />
    </Link>
  )
}

/** How many names a list inside a sentence or a cell draws at first, and with each further step. */
const LISTED = 10
const LISTED_STEP = 100

/**
 * Nodes with a comma between them, or each on a line of its own. One answer can hold thousands in
 * each of hundreds of cells, so a long list draws its first ones and a button that counts the rest.
 */
export function Listed({
  as = 'words',
  first = LISTED,
  children,
}: {
  /** `blocks`: parts that bring their own room, such as paragraphs. */
  readonly as?: 'words' | 'lines' | 'blocks'
  /** How many are drawn at first. */
  readonly first?: number
  readonly children: readonly ReactNode[]
}): ReactNode {
  const [limit, setLimit] = useState(first)
  // A button for one or two names would take more room than the names.
  const shown = children.length <= limit + 2 ? children.length : limit
  const left = children.length - shown
  return (
    <>
      {as === 'lines' ? (
        <Lines>{children.slice(0, shown)}</Lines>
      ) : (
        children.slice(0, shown).map((child, index) => (
          // The lists are fixed parts of one answer: they never change their order.
          // biome-ignore lint/suspicious/noArrayIndexKey: see above
          <Fragment key={index}>
            {index === 0 || as === 'blocks' ? null : ', '}
            {child}
          </Fragment>
        ))
      )}
      {left === 0 ? null : (
        <>
          {' '}
          <Button
            type="button"
            variant="link"
            size="tiny"
            className="h-auto px-0 py-0"
            onClick={() => setLimit((n) => n + LISTED_STEP)}
          >
            {t('dbAccess.names.show', { count: left })}
          </Button>
        </>
      )}
    </>
  )
}

/** A message of the catalog, which starts with a capital letter, inside a sentence. */
export const inside = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1)

const plain = (names: readonly string[]): ReactNode => (
  <Listed>
    {names.map((name) => (
      <UntrustedName key={name} name={name} mono expandable={false} />
    ))}
  </Listed>
)

/** Names an answer may have cut: what is left out is counted. */
export function Names({ list }: { readonly list: NameList }): ReactNode {
  if (list.total === 0) {
    return <span className="text-foreground-light">{t('dbAccess.names.none')}</span>
  }
  return (
    <>
      <Listed>
        {list.names.map((name) => (
          <RoleLink key={name} name={name} />
        ))}
      </Listed>
      {list.total > list.names.length
        ? ` ${inside(t('dbAccess.names.more', { count: list.total - list.names.length }))}`
        : null}
    </>
  )
}

export const STANDOUT_KEYS: Readonly<Record<DbAccessStandout['kind'], MessageKey>> = {
  superuser: 'dbAccess.standouts.superuser',
  runs_server_programs: 'dbAccess.standouts.runs_server_programs',
  writes_server_files: 'dbAccess.standouts.writes_server_files',
  reads_server_files: 'dbAccess.standouts.reads_server_files',
  replication: 'dbAccess.standouts.replication',
  bypass_rls: 'dbAccess.standouts.bypass_rls',
  owns_tables_with_policies: 'dbAccess.standouts.owns_tables_with_policies',
  writes_all_data: 'dbAccess.standouts.writes_all_data',
  reads_all_data: 'dbAccess.standouts.reads_all_data',
  reads_query_texts: 'dbAccess.standouts.reads_query_texts',
}

export function StandoutLine({
  standout: s,
  role = (name) => <RoleLink name={name} />,
}: {
  readonly standout: DbAccessStandout
  /** How a role is named: by default a link to it in this environment. */
  readonly role?: (name: string) => ReactNode
}): ReactNode {
  return (
    <>
      {t(STANDOUT_KEYS[s.kind])}
      {s.tables === null ? null : ` (${s.tables})`}
      {s.bySwitchingTo === null ? null : (
        <>
          {', '}
          {withNodes(inside(t('dbAccess.standouts.after')), {
            role: role(s.bySwitchingTo),
          })}
        </>
      )}
      {s.through.length === 0 ? null : (
        <>
          {', '}
          {withNodes(inside(t('dbAccess.standouts.through')), { roles: plain(s.through) })}
        </>
      )}
    </>
  )
}

/** What the role may do: the privileges, and those it holds on some columns only. */
export function Held({ reach }: { readonly reach: DbAccessReach }): ReactNode {
  const parts: ReactNode[] = [
    ...reach.privileges,
    ...reach.columnPrivileges.map((c) => (
      <Fragment key={c.privilege}>
        {c.privilege} ({plain(c.names)})
      </Fragment>
    )),
  ]
  return parts.length === 0 ? t('dbAccess.ownerOnly') : <Listed>{parts}</Listed>
}

function Way({ way }: { readonly way: DbAccessReach['ways'][number] }): ReactNode {
  const through =
    way.through.length === 0 ? null : (
      <> {withNodes(inside(t('dbAccess.standouts.through')), { roles: plain(way.through) })}</>
    )
  switch (way.kind) {
    case 'superuser':
      return t('dbAccess.way.superuser')
    case 'owner':
      return (
        <>
          {t('dbAccess.way.owner')}
          {through}
        </>
      )
    case 'grant':
      return through === null ? (
        t('dbAccess.way.grant')
      ) : (
        <>
          {t('dbAccess.way.grantThrough')}
          {through}
        </>
      )
    case 'public':
      return t('dbAccess.way.public')
    case 'predefined_role':
      return (
        <>
          {t('dbAccess.way.predefined_role')}
          {through}
        </>
      )
  }
}

/** Several facts of one cell, each on a line of its own. */
export const Lines = ({ children }: { readonly children: readonly ReactNode[] }): ReactNode =>
  children.map((part, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: fixed parts of one answer
    <span key={index} className="block">
      {part}
    </span>
  ))

export function Because({ reach }: { readonly reach: DbAccessReach }): ReactNode {
  if (reach.ways.length === 0) return t('dbAccess.way.ownerRights')
  return (
    <Listed as="lines">
      {reach.ways.map((way) => (
        <Way key={JSON.stringify([way.kind, way.through])} way={way} />
      ))}
    </Listed>
  )
}

/** Which rows, in words: "every row" only where nothing holds the role back. */
export function Rows({
  reach,
  usable,
}: {
  readonly reach: DbAccessReach
  /** Whether it, or another role it can take on, may use the schema. */
  readonly usable: boolean
}): ReactNode {
  if (!usable) return t('dbAccess.rows.notByName')
  return (
    <>
      <WhichRows reach={reach} />
      {reach.schemaUsage ? null : `, ${inside(t('dbAccess.rows.together'))}`}
    </>
  )
}

/** The privileges that reach rows; the others work on the table. */
const ON_ROWS: readonly string[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']

function WhichRows({ reach }: { readonly reach: DbAccessReach }): ReactNode {
  const { rows } = reach
  const held = [...reach.privileges, ...reach.columnPrivileges.map((c) => c.privilege)]
  if (held.length === 0) return t('dbAccess.rows.untilOwner')
  if (
    (rows.state === 'off' || rows.state === 'bypassed') &&
    !held.some((p) => ON_ROWS.includes(p))
  ) {
    return t('dbAccess.rows.noRight')
  }
  switch (rows.state) {
    case 'not_applicable':
      return t('dbAccess.rows.not_applicable')
    case 'off':
      return t('dbAccess.rows.off')
    case 'bypassed':
      return rows.because === 'owner'
        ? t('dbAccess.rows.bypassedOwner')
        : t('dbAccess.rows.bypassed')
    case 'policies': {
      const parts: ReactNode[] = [
        ...rows.commands.map((c) =>
          c.noRows
            ? t('dbAccess.rows.noRow', { command: c.command })
            : withNodes(t('dbAccess.rows.command'), {
                command: c.command,
                policies: plain(c.policies),
              }),
        ),
        ...(rows.notHeldBack.length === 0
          ? []
          : [t('dbAccess.rows.notHeldBack', { privileges: rows.notHeldBack.join(', ') })]),
        ...(reach.owner ? [t('dbAccess.rows.canSwitchOff')] : []),
      ]
      return parts.length === 0 ? t('dbAccess.rows.nothing') : <Lines>{parts}</Lines>
    }
  }
}

export const LIMIT_KEYS: Readonly<Record<DbAccessLimit, MessageKey>> = {
  policy_text_not_judged: 'dbAccess.limits.policy_text_not_judged',
  code_not_read: 'dbAccess.limits.code_not_read',
  connection_rules_not_read: 'dbAccess.limits.connection_rules_not_read',
  indirect_changes_not_followed: 'dbAccess.limits.indirect_changes_not_followed',
  indirect_reads_not_named: 'dbAccess.limits.indirect_reads_not_named',
  system_catalogs_not_covered: 'dbAccess.limits.system_catalogs_not_covered',
  creating_not_covered: 'dbAccess.limits.creating_not_covered',
  other_rights_not_covered: 'dbAccess.limits.other_rights_not_covered',
  content_of_copies_not_known: 'dbAccess.limits.content_of_copies_not_known',
  schemas_not_covered: 'dbAccess.limits.schemas_not_covered',
  list_incomplete: 'dbAccess.limits.list_incomplete',
}

interface Answer {
  readonly limits: readonly DbAccessLimit[]
  readonly schemasNotCovered: readonly string[]
  readonly observedAt: string
}

/** What the answer does not cover: below every view, so a short list never reads as "nobody else". */
export function Limits({ answer }: { readonly answer: Answer }): ReactNode {
  return (
    <Section title={t('dbAccess.limits.title')} description={t('dbAccess.limits.description')}>
      <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-foreground-light">
        {answer.limits.map((limit) => (
          <li key={limit}>
            {t(LIMIT_KEYS[limit])}
            {limit === 'schemas_not_covered' ? <>: {plain(answer.schemasNotCovered)}</> : null}
          </li>
        ))}
      </ul>
    </Section>
  )
}

/** A read that is not the whole catalog is shown as incomplete. */
export const missingOf = (answer: Answer): readonly string[] | undefined =>
  answer.limits.includes('list_incomplete') ? [inside(t('dbAccess.incomplete'))] : undefined

/** Rights change seldom, and the page says when it read them: an answer is old after ten minutes. */
export const OLD_AFTER_MS = 10 * 60_000

/** When the answer was read, and the way to read it again. */
export function ReadLine({
  answer,
  busy,
  onRead,
}: {
  readonly answer: Answer
  readonly busy: boolean
  readonly onRead: () => void
}): ReactNode {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-foreground-light">
      <span>
        {t('dbAccess.observed')} <ObservedTime observedAt={answer.observedAt} />
      </span>
      <Button type="button" variant="default" size="tiny" loading={busy} onClick={onRead}>
        {t('dbAccess.readAgain')}
      </Button>
    </div>
  )
}

export function BackToAll(): ReactNode {
  const Link = useLinkComponent()
  const href = useTargetHref()
  return (
    <Link href={href('/access')} className="text-sm text-primary underline focus-ring">
      {t('dbAccess.back')}
    </Link>
  )
}

/** Pairs of a fact and its value: beside each other, on a phone below each other. */
export function Facts({
  label,
  rows,
}: {
  readonly label: string
  readonly rows: readonly (readonly [string, ReactNode])[]
}): ReactNode {
  return (
    <dl
      aria-label={label}
      className="grid grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-1 text-sm sm:grid-cols-[max-content_minmax(0,1fr)] sm:gap-y-2"
    >
      {rows.map(([name, value]) => (
        <Fragment key={name}>
          <dt className="text-foreground-light">{name}</dt>
          <dd className="mb-2 min-w-0 sm:mb-0">{value}</dd>
        </Fragment>
      ))}
    </dl>
  )
}

export function FilterField({
  label,
  value,
  onChange,
}: {
  readonly label: string
  readonly value: string
  readonly onChange: (value: string) => void
}): ReactNode {
  const id = useId()
  return (
    <div className="flex max-w-sm flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <Input
        id={id}
        type="search"
        size="small"
        value={value}
        maxLength={200}
        autoComplete="off"
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  )
}

/** Whether a name holds the text a person typed, whatever the case. */
export const matches = (name: string, typed: string): boolean =>
  name.toLowerCase().includes(typed.trim().toLowerCase())

/** A plain table: a caption for screen readers, a head, and one row for each item. */
export function Grid({
  caption,
  head,
  children,
}: {
  readonly caption: string
  readonly head: readonly string[]
  readonly children: ReactNode
}): ReactNode {
  return (
    <Table>
      <TableCaption className="sr-only">{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          {head.map((title) => (
            <TableHead key={title} scope="col">
              {title}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>{children}</TableBody>
    </Table>
  )
}

export function Line({ cells }: { readonly cells: readonly ReactNode[] }): ReactNode {
  return (
    <TableRow>
      {cells.map((cell, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the columns of a table never change their order
        <TableCell key={index} className="align-top">
          {cell}
        </TableCell>
      ))}
    </TableRow>
  )
}

/** The role as itself (`null`), then each role it can take on that reaches further. */
export const acting = (r: {
  readonly asItself: DbAccessReach | null
  readonly bySwitching: { readonly items: readonly DbAccessBySwitch[] }
}): { readonly role: string | null; readonly reach: DbAccessReach }[] => [
  ...(r.asItself === null ? [] : [{ role: null, reach: r.asItself }]),
  ...r.bySwitching.items,
]

/** How many of them one table or one role draws at first: each can hold twenty. */
export const ACTING = 3

/** The first ones of `acting`, and the button that draws the rest of them. */
export function useActing(r: {
  readonly asItself: DbAccessReach | null
  readonly bySwitching: { readonly total: number; readonly items: readonly DbAccessBySwitch[] }
}): {
  readonly drawn: ReturnType<typeof acting>
  readonly rest: ReactNode
} {
  const [all, setAll] = useState(false)
  const every = acting(r)
  const drawn = all ? every : every.slice(0, ACTING)
  const left = every.length - drawn.length
  const cut = r.bySwitching.total - r.bySwitching.items.length
  if (left <= 0 && cut === 0) return { drawn, rest: null }
  return {
    drawn,
    rest: (
      <div className="flex flex-col items-start gap-1 text-foreground-light">
        {left <= 0 ? null : (
          <Button
            type="button"
            variant="link"
            size="tiny"
            className="h-auto whitespace-normal px-0 py-0 text-left"
            onClick={() => setAll(true)}
          >
            {t('dbAccess.as.show', { count: left })}
          </Button>
        )}
        {cut === 0 ? null : <span>{t('dbAccess.as.more', { count: cut })}</span>}
      </div>
    ),
  }
}

/** The heading of a view about one name; the name is untrusted text, also inside a heading. */
export function NameHeading({
  text,
  placeholder,
  name,
}: {
  readonly text: string
  readonly placeholder: string
  readonly name: string
}): ReactNode {
  return (
    <PageSectionTitle className="min-w-0 break-words">
      {withNodes(text, {
        [placeholder]: (
          <UntrustedName name={name} mono expandable={false} maxCodePoints={WHOLE_NAME} />
        ),
      })}
    </PageSectionTitle>
  )
}

/** A long list drawn step by step: how many are shown of how many, and the button for more. */
export function More({
  shown,
  count,
  onMore,
}: {
  readonly shown: number
  readonly count: number
  /** Absent when the answer itself holds no more. */
  readonly onMore?: (() => void) | undefined
}): ReactNode {
  if (count <= shown) return null
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm text-foreground-light">
      <span>{t('dbAccess.relation.shown', { shown, count })}</span>
      {onMore === undefined ? null : (
        <Button type="button" variant="default" size="tiny" onClick={onMore}>
          {t('dbAccess.showMore')}
        </Button>
      )}
    </div>
  )
}
