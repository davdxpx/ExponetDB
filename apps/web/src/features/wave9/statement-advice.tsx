import { Badge, Button } from '@exponetdb/ui'
import { UntrustedName, UntrustedText, useLinkComponent } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import type { MessageKey } from '../../lib/i18n/i18n.ts'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { LiveReadView, Observation } from '../connections/live-read.tsx'
import { sqlHref } from '../schema/links.ts'
import { rowsHref } from '../schema/search.ts'
import { TableLink } from '../schema/table-link.tsx'
import { nounPhrase } from '../target/phrases.ts'
import { useTargetScope } from '../target/scope.tsx'
import { CopyButton } from '../targets/copy.tsx'
import { STATS_POLL_MS, statementAdviceQuery } from './keys.ts'
import { evidenceText } from './model.ts'
import { draftText, type Proposal, type StatementAdvice, tableOfAdvice } from './statement-model.ts'

const TITLES: Readonly<Record<Proposal['rule'], MessageKey>> = {
  missing_index: 'wave9.advice.rule.missing_index',
  expression_index: 'wave9.advice.rule.expression_index',
  stale_statistics: 'wave9.advice.rule.stale_statistics',
  dead_rows: 'wave9.advice.rule.dead_rows',
  function_on_column: 'wave9.advice.rule.function_on_column',
  pattern_search: 'wave9.advice.rule.pattern_search',
  large_offset: 'wave9.advice.rule.large_offset',
  many_rows: 'wave9.advice.rule.many_rows',
  many_calls: 'wave9.advice.rule.many_calls',
}

/**
 * What could make the statement faster (performance.md §2.2): each proposal
 * with its evidence, its price and the way back, or the reason why there is
 * none. A proposal opens as text in the SQL page's draft mode and becomes a
 * migration like any other; nothing here changes a database. Messages and SQL
 * quote catalog names, so all of it is shown as untrusted text.
 */
export function StatementAdviceSection(props: {
  readonly queryId: string
  readonly role: string | undefined
}): ReactNode {
  const { client } = useApi()
  const path = useTargetScope().target.path
  const query = useQuery(statementAdviceQuery(client, path, props.queryId, props.role))
  const readable = toReadable(query, { staleAfterMs: 10 * STATS_POLL_MS + 60_000 })
  return (
    <section aria-labelledby="advice-title" className="flex flex-col gap-3" data-slot="advice">
      <h3 id="advice-title" className="m-0 text-sm font-medium">
        {t('wave9.advice.title')}
      </h3>
      <LiveReadView
        readable={readable}
        what={nounPhrase('wave9.advice.what')}
        onRetry={() => void query.refetch()}
        busy={query.isFetching}
        ready={(value) => <AdviceView advice={value} />}
      />
    </section>
  )
}

function AdviceView({ advice }: { readonly advice: StatementAdvice }): ReactNode {
  const target = useTargetScope().target
  const hrefOf = (note: StatementAdvice['notes'][number]): string | undefined => {
    const table = tableOfAdvice(note)
    return table === undefined ? undefined : rowsHref(target, table)
  }
  return (
    <div className="flex flex-col gap-4">
      {advice.proposals.length === 0 ? (
        <p className="m-0 text-sm">{t('wave9.advice.none')}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {advice.proposals.map((proposal) => (
            <li key={`${proposal.rule}-${proposal.object ?? ''}-${proposal.sql ?? ''}`}>
              <ProposalCard proposal={proposal} />
            </li>
          ))}
        </ul>
      )}
      {advice.notes.length === 0 ? null : (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs text-foreground-light">
          {advice.notes.map((note) => (
            <li key={`${note.code}-${note.object ?? ''}`} data-note={note.code}>
              {note.object === null ? null : (
                <>
                  <TableLink name={note.object} href={hrefOf(note)} />{' '}
                </>
              )}
              <UntrustedText text={note.message} maxLines={4} maxCodePoints={1024} />
            </li>
          ))}
        </ul>
      )}
      <Observation source={advice.source} observedAt={advice.observedAt} />
    </div>
  )
}

function ProposalCard({ proposal }: { readonly proposal: Proposal }): ReactNode {
  const target = useTargetScope().target
  const Link = useLinkComponent()
  const table = tableOfAdvice(proposal)
  const draft = proposal.sql === null ? undefined : sqlHref(target, draftText(proposal), 'draft')
  return (
    <article
      className="flex min-w-0 flex-col gap-3 rounded-md border border-default bg-surface-100 p-4"
      data-rule={proposal.rule}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="m-0 text-sm font-medium">{t(TITLES[proposal.rule])}</h4>
        <Badge variant={proposal.confidence === 'likely' ? 'success' : 'default'}>
          {t(proposal.confidence === 'likely' ? 'wave9.advice.likely' : 'wave9.advice.possible')}
        </Badge>
        {proposal.object === null ? null : (
          <span className="text-xs text-foreground-light">
            <TableLink
              name={proposal.object}
              href={table === undefined ? undefined : rowsHref(target, table)}
            />
          </span>
        )}
      </div>
      <div className="flex flex-col gap-1 text-sm">
        <UntrustedText text={proposal.message} maxLines={6} maxCodePoints={1024} />
        <UntrustedText text={proposal.remediation} maxLines={6} maxCodePoints={1024} />
      </div>
      {proposal.sql === null ? null : (
        <div className="flex min-w-0 flex-col gap-1">
          <div className="rounded-md border border-default bg-surface-75 p-3">
            <UntrustedText
              text={proposal.sql}
              mono
              maxLines={8}
              maxCodePoints={2048}
              label={t('wave9.advice.sql')}
            />
          </div>
        </div>
      )}
      <div className="flex flex-col gap-1 text-xs text-foreground-light">
        <p className="m-0 font-medium">{t('wave9.advice.price')}</p>
        <ul className="m-0 flex list-disc flex-col gap-1 pl-4">
          {proposal.price.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </div>
      {proposal.rollbackSql === null ? null : (
        <div className="flex min-w-0 flex-col gap-1 text-xs text-foreground-light">
          <div className="flex flex-wrap items-center gap-2">
            <p className="m-0 font-medium">{t('wave9.advice.wayBack')}</p>
            <CopyButton
              what={t('wave9.advice.wayBack')}
              label={t('wave9.advice.wayBack.copy')}
              text={proposal.rollbackSql}
            />
          </div>
          <UntrustedText text={proposal.rollbackSql} mono maxLines={4} maxCodePoints={1024} />
        </div>
      )}
      <details className="text-xs text-foreground-light">
        <summary className="cursor-pointer focus-ring">{t('wave9.advice.evidence')}</summary>
        <dl className="m-0 mt-2 grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-1">
          {Object.entries(proposal.evidence)
            .filter(([, value]) => value !== null)
            .map(([key, value]) => (
              <div key={key} className="contents">
                <dt>
                  <UntrustedName name={key} mono />
                </dt>
                <dd className="m-0 min-w-0">
                  <UntrustedName name={evidenceText(value)} mono />
                </dd>
              </div>
            ))}
        </dl>
      </details>
      {draft === undefined ? null : (
        <div className="flex flex-wrap items-center gap-3">
          <Button asChild size="tiny" variant="primary">
            <Link href={draft}>{t('wave9.advice.draft')}</Link>
          </Button>
          <span className="text-xs text-foreground-light">{t('wave9.advice.draft.note')}</span>
        </div>
      )}
    </article>
  )
}
