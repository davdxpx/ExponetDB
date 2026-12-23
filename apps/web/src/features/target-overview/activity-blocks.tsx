import type { Finding, OperationRead } from '@exponetdb/sdk/operations'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@exponetdb/ui'
import {
  formatAge,
  ObservedTime,
  ReadableView,
  UntrustedName,
  UntrustedText,
  useLinkComponent,
  useResolvedNow,
} from '@exponetdb/ui-patterns'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { targetHref } from '../../shell/navigation.ts'
import { Change } from '../activity/change-row.tsx'
import type { TargetRoute } from '../target/params.ts'
import { nounPhrase } from '../target/phrases.ts'
import { Block } from './block.tsx'
import { type BlockRead, type Findings, type Operations, useTargetOperations } from './queries.ts'

const HEADING = 3

/** The overview shows the newest few; the whole list is one click away, in the history. */
const SHOWN_OPERATIONS = 5

/** The newest operations that name this target. Applied and verified stay two statements (C-28). */
export function OperationsBlock(props: { readonly target: TargetRoute }): ReactNode {
  const Link = useLinkComponent()
  const read = useTargetOperations(props.target.path, (value) =>
    // Said only when the page came back short: with the newest few in hand nothing shown is missing.
    value.nextCursor === null || value.items.length >= SHOWN_OPERATIONS
      ? undefined
      : [t(value.items.length === 0 ? 'overview.operations.none' : 'overview.operations.more')],
  )
  return (
    <Block
      id="operations"
      title={t('overview.operations.title')}
      description={t('overview.operations.description')}
    >
      <OperationsView read={read} />
      <Link
        href={targetHref(props.target, '/activity')}
        className="text-sm text-foreground underline"
      >
        {t('overview.operations.link')}
      </Link>
    </Block>
  )
}

export function OperationsView(props: { readonly read: BlockRead<Operations> }): ReactNode {
  const { read } = props
  return (
    <ReadableView
      readable={read.readable}
      what={nounPhrase('overview.operations.what')}
      onRetry={read.refetch}
      onRefresh={read.refetch}
      busy={read.fetching}
      headingLevel={HEADING}
      empty={{
        // With more behind an empty page, nothing is known to be none.
        isEmpty: (value) => value.items.length === 0 && value.nextCursor === null,
        content: (meta) => (
          <CheckedNone text={t('overview.operations.empty')} checkedAt={meta.observedAt} />
        ),
      }}
      ready={(value, meta) =>
        value.items.length > 0 ? (
          <OperationList items={value.items.slice(0, SHOWN_OPERATIONS)} />
        ) : meta.state === 'partial' ? null : (
          <p className="m-0 text-sm">{t('overview.operations.none')}</p>
        )
      }
    />
  )
}

/** One line for a block that was read and holds nothing: what there is none of, and since when. */
function CheckedNone(props: { readonly text: string; readonly checkedAt: string }): ReactNode {
  return (
    <p className="m-0 flex flex-wrap gap-x-2 text-sm" data-slot="checked-none">
      <span>{props.text}</span>
      <span className="text-foreground-light">
        {t('emptyList.read')} <ObservedTime observedAt={props.checkedAt} />
      </span>
    </p>
  )
}

function OperationList({ items }: { readonly items: readonly OperationRead[] }): ReactNode {
  const now = useResolvedNow()
  return (
    <ol
      aria-label={t('overview.operations.caption')}
      className="m-0 flex list-none flex-col overflow-hidden rounded-lg border bg-surface-100 p-0 shadow-xs"
    >
      {items.map((operation) => {
        const age = formatAge(operation.createdAt, now)
        return (
          <Change
            key={operation.id}
            atMs={Date.parse(operation.createdAt)}
            operation={operation}
            {...(age === undefined ? {} : { time: age })}
          />
        )
      })}
    </ol>
  )
}

/** The open findings of the target, newest first as the server sorts them. */
export function FindingsBlock(props: {
  readonly target: TargetRoute
  readonly openCount: number
  readonly read: BlockRead<Findings>
}): ReactNode {
  const Link = useLinkComponent()
  return (
    <Block
      id="findings"
      title={t('overview.findings.title')}
      description={t('overview.findings.description')}
    >
      {/* The record's own count: said when it holds some, so it can be held against the list. */}
      {props.openCount === 0 ? null : (
        <p className="text-sm text-foreground-light" data-slot="finding-count">
          {t('overview.findings.countHeader', { count: props.openCount })}
        </p>
      )}
      <FindingsView read={props.read} />
      <Link
        href={targetHref(props.target, '/findings')}
        className="text-sm text-foreground underline"
      >
        {t('overview.findings.link')}
      </Link>
    </Block>
  )
}

export function FindingsView(props: { readonly read: BlockRead<Findings> }): ReactNode {
  const { read } = props
  return (
    <ReadableView
      readable={read.readable}
      what={nounPhrase('overview.findings.what')}
      onRetry={read.refetch}
      onRefresh={read.refetch}
      busy={read.fetching}
      headingLevel={HEADING}
      empty={{
        isEmpty: (value) => value.items.length === 0,
        content: (meta) => (
          <CheckedNone text={t('overview.findings.empty')} checkedAt={meta.observedAt} />
        ),
      }}
      ready={(value) => <FindingTable items={value.items} />}
    />
  )
}

function FindingTable({ items }: { readonly items: readonly Finding[] }): ReactNode {
  return (
    <Table>
      <TableCaption className="sr-only">{t('overview.findings.caption')}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('overview.findings.column.severity')}</TableHead>
          <TableHead scope="col">{t('overview.findings.column.code')}</TableHead>
          <TableHead scope="col">{t('overview.findings.column.summary')}</TableHead>
          <TableHead scope="col">{t('overview.findings.column.seen')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((finding) => (
          <TableRow key={finding.id} data-finding={finding.id} data-severity={finding.severity}>
            <TableCell>
              {t(`overview.health.severity.${finding.severity}`)}
              {finding.securityRelevant ? (
                <span className="text-xs text-foreground-light">
                  {' '}
                  ({t('overview.findings.security')})
                </span>
              ) : null}
            </TableCell>
            <TableCell>
              <UntrustedName name={finding.code} mono label={t('overview.findings.column.code')} />
            </TableCell>
            <TableCell>
              {/* The summary is text from a check or a catalog: data, never markup. */}
              <UntrustedText
                text={finding.summary}
                maxLines={3}
                label={t('overview.findings.column.summary')}
              />
              <span className="text-xs text-foreground-light">
                {t('overview.findings.occurrences', { count: finding.occurrences })}
              </span>
            </TableCell>
            <TableCell>
              <ObservedTime observedAt={finding.lastSeenAt} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
