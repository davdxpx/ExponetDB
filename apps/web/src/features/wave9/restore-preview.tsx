import { FailureReport, LoadingState, ObservedTime, UntrustedName } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { failureOf } from '../plans/failure.ts'
import { nounPhrase } from '../target/phrases.ts'
import { type PreviewSource, restorePreviewQuery } from './keys.ts'
import { formatSeconds, type RestorePreview } from './model.ts'
import { Fact, Facts, Missing } from './parts.tsx'

/**
 * What a recovery would leave out, as the server measured it (restore.md §2): the point the copy
 * reaches and how sure it is, the span missing since then, what ExponetDB recorded in it, and what
 * nobody can know. A point bounded by the last reading is never drawn as exact.
 */
const BOUND_KEYS: Readonly<Record<string, MessageKey>> = {
  exact: 'wave9.preview.bound.exact',
  last_known: 'wave9.preview.bound.lastKnown',
  at_least: 'wave9.preview.bound.atLeast',
}

const NOT_KNOWN_KEYS: Readonly<Record<string, MessageKey>> = {
  changed_rows: 'wave9.preview.notKnown.rows',
  changes_outside_exponetdb: 'wave9.preview.notKnown.outside',
  archive_backlog: 'wave9.preview.notKnown.backlog',
  archive_end_time: 'wave9.preview.notKnown.archiveEnd',
  archive_gaps: 'wave9.preview.notKnown.gaps',
  other_ledgers: 'wave9.preview.notKnown.otherLedgers',
  replay_past_gap: 'wave9.preview.notKnown.gap',
}

const CHANGE_KEYS: Readonly<Record<string, MessageKey>> = {
  'credential.rotate': 'wave9.preview.change.password',
  'postgres.roles.verifier.set': 'wave9.preview.change.password',
  'postgres.roles.apply': 'wave9.preview.change.roles',
  'postgres.extensions.apply': 'wave9.preview.change.extensions',
}

/** How sure the span is: the end of a backup bounds it, the last known copy to the archive does not. */
const SPAN_KEYS = {
  exact: 'wave9.preview.missing.at',
  last_known: 'wave9.preview.missing.lastKnown',
  at_least: 'wave9.preview.missing.atMost',
} as const
const spanKey = (bound: string) =>
  bound === 'exact' || bound === 'at_least' ? SPAN_KEYS[bound] : SPAN_KEYS.last_known

const keyOf = (keys: Readonly<Record<string, MessageKey>>, code: string) =>
  Object.hasOwn(keys, code) ? keys[code] : undefined

/** A code in its words, or the code itself when a newer server sends one the page does not know. */
function Words(props: {
  readonly keys: Readonly<Record<string, MessageKey>>
  readonly code: string
}): ReactNode {
  const key = keyOf(props.keys, props.code)
  return key === undefined ? <UntrustedName name={props.code} mono /> : t(key)
}

const STEP_KEYS = [
  'wave9.copy.step.1',
  'wave9.copy.step.2',
  'wave9.copy.step.3',
  'wave9.copy.step.4',
  'wave9.copy.step.5',
  'wave9.copy.step.6',
  'wave9.copy.step.7',
] as const satisfies readonly MessageKey[]

/** What a person does with the stopped copy; the words are those of the CLI and of `restore_plan`. */
export function RestoredCopySteps({ open = false }: { readonly open?: boolean }): ReactNode {
  return (
    <details className="min-w-0 text-sm" open={open} data-slot="copy-steps">
      <summary className="cursor-pointer font-medium">{t('wave9.copy.title')}</summary>
      <ol className="m-0 mt-2 flex list-decimal flex-col gap-1.5 pl-5">
        {STEP_KEYS.map((key) => (
          <li key={key} className="min-w-0 break-words">
            {t(key)}
          </li>
        ))}
      </ol>
    </details>
  )
}

export function RestorePreviewView({
  preview,
  narrow = false,
}: {
  readonly preview: RestorePreview
  /** In a dialog: two columns at most. */
  readonly narrow?: boolean
}): ReactNode {
  const { reaches, missing, recorded, archive } = preview
  const { migrations, changes, otherMigrations } = recorded
  const hidden = migrations.total - migrations.items.length + (changes.total - changes.items.length)
  return (
    <div className="flex min-w-0 flex-col gap-4" data-restore-preview={reaches.bound}>
      <Facts narrow={narrow}>
        <Fact label={t('wave9.preview.reaches')} data-fact="reaches">
          <ObservedTime observedAt={reaches.at} withDate />
          <span className="block text-xs text-foreground-light">
            <Words keys={BOUND_KEYS} code={reaches.bound} /> {t('wave9.preview.fromBackup')}{' '}
            <ObservedTime observedAt={preview.backup.finishedAt} withDate />
          </span>
        </Fact>
        <Fact label={t('wave9.preview.missing')} data-fact="missing">
          {t(spanKey(reaches.bound), { value: formatSeconds(missing.seconds) })}
          <span className="block text-xs text-foreground-light">
            {t('wave9.preview.missing.note')}
          </span>
          <span className="block text-xs text-foreground-light">
            {t('wave9.preview.calculated')}{' '}
            <ObservedTime observedAt={preview.calculatedAt} withDate />.{' '}
            {missing.uncertaintySeconds === null
              ? t('wave9.preview.clock.unknown')
              : t('wave9.preview.clock', { value: formatSeconds(missing.uncertaintySeconds) })}
          </span>
        </Fact>
        <Fact label={t('wave9.preview.lastCopy')} data-fact="last-copy">
          {archive.lastCopyAt === null ? (
            <Missing>{t('wave9.preview.lastCopy.unknown')}</Missing>
          ) : (
            <>
              <ObservedTime observedAt={archive.lastCopyAt} withDate />
              <span className="block text-xs text-foreground-light">
                {t('wave9.preview.lastCopy.note')}{' '}
                {archive.listedAt === null ? null : (
                  <>
                    {t('wave9.preview.archiveRead')}{' '}
                    <ObservedTime observedAt={archive.listedAt} withDate />
                  </>
                )}
              </span>
            </>
          )}
        </Fact>
        <Fact label={t('wave9.preview.window')} data-fact="window">
          {preview.window === null ? (
            <Missing>{t('wave9.preview.window.none')}</Missing>
          ) : (
            <>
              <ObservedTime observedAt={preview.window.from} withDate /> –{' '}
              <ObservedTime observedAt={preview.window.to} withDate />
            </>
          )}
        </Fact>
        <Fact label={t('wave9.preview.others')} data-fact="others">
          {t('wave9.preview.others.count', { count: preview.otherDatabases })}
          <span className="block text-xs text-foreground-light">
            {t('wave9.preview.others.note', { count: otherMigrations.total })}
            {otherMigrations.unread === 0
              ? null
              : ` ${t('wave9.preview.others.unread', { count: otherMigrations.unread })}`}
          </span>
        </Fact>
        <Fact label={t('wave9.preview.duration')} data-fact="duration">
          {preview.duration === null ? (
            <Missing>{t('wave9.protection.rto.unknown')}</Missing>
          ) : (
            <>
              {formatSeconds(preview.duration.seconds)}
              <span className="block text-xs text-foreground-light">
                {t('wave9.protection.rto.fromDrill')}{' '}
                {preview.duration.drillAt === null ? null : (
                  <ObservedTime observedAt={preview.duration.drillAt} withDate />
                )}
              </span>
            </>
          )}
        </Fact>
      </Facts>
      {archive.failing === true ? (
        <p className="m-0 text-sm text-warning-600" data-slot="archive-failing">
          {t('wave9.preview.archiveFailing')}{' '}
          {archive.checkedAt === null ? null : (
            <ObservedTime observedAt={archive.checkedAt} withDate />
          )}
        </p>
      ) : archive.failing === null ? (
        <p className="m-0 text-sm text-foreground-light">{t('wave9.preview.archiveUnknown')}</p>
      ) : null}
      {preview.backup.verification === 'passed' ? null : (
        <p className="m-0 text-sm text-warning-600" data-slot="unverified">
          {t('wave9.preview.unverified')}
        </p>
      )}
      <div className="flex flex-col gap-1 text-sm" data-slot="recorded">
        <p className="m-0 font-medium">
          {t(
            // Only a requested time is a certain end; otherwise the list starts at the backup.
            reaches.bound === 'exact' ? 'wave9.preview.recorded' : 'wave9.preview.recorded.maybe',
          )}
        </p>
        {migrations.total + changes.total === 0 ? (
          <p className="m-0 text-foreground-light">{t('wave9.preview.recorded.none')}</p>
        ) : (
          <ul className="m-0 flex list-disc flex-col gap-1 pl-5">
            {migrations.items.map((m) => (
              <li key={`${m.migrationId}-${m.change}`} className="min-w-0 break-words">
                {t(
                  m.change === 'applied'
                    ? 'wave9.preview.migration.applied'
                    : 'wave9.preview.migration.reverted',
                )}{' '}
                <UntrustedName name={m.name} />, <ObservedTime observedAt={m.at} withDate />
              </li>
            ))}
            {changes.items.map((c) => (
              <li key={c.operationId} data-change-kind={c.kind}>
                <Words keys={CHANGE_KEYS} code={c.kind} />,{' '}
                {c.outcome === 'applied' ? null : `${t('wave9.preview.change.unsure')} `}
                <ObservedTime observedAt={c.at} withDate />
              </li>
            ))}
          </ul>
        )}
        {hidden > 0 ? (
          <p className="m-0 text-foreground-light">
            {t('wave9.preview.recorded.more', { count: hidden })}
          </p>
        ) : null}
        <p className="m-0 text-xs text-foreground-light">
          {migrations.observedAt === null ? (
            t('wave9.preview.ledger.never')
          ) : (
            <>
              {t('wave9.preview.ledger.read')}{' '}
              <ObservedTime observedAt={migrations.observedAt} withDate />
            </>
          )}
        </p>
      </div>
      <div className="flex flex-col gap-1 text-sm" data-slot="not-known">
        <p className="m-0 font-medium">{t('wave9.preview.notKnown')}</p>
        <ul className="m-0 flex list-disc flex-col gap-1 pl-5">
          {preview.notKnown.map((code) => (
            <li key={code} data-not-known={code}>
              <Words keys={NOT_KNOWN_KEYS} code={code} />
            </li>
          ))}
        </ul>
      </div>
      <p className="m-0 text-sm text-foreground-light">{t('wave9.preview.untouched')}</p>
      <RestoredCopySteps />
    </div>
  )
}

/** The preview of the source chosen in the recovery form, read again when it changes. */
export function RecoveryPreview(props: {
  readonly targetPath: string
  readonly clusterId: string
  readonly repositoryId: string
  readonly source: PreviewSource
}): ReactNode {
  const { client } = useApi()
  const query = useQuery(restorePreviewQuery(client, props))
  return (
    <section
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-default bg-surface-100 p-4"
      aria-label={t('wave9.preview.title')}
    >
      <h3 className="m-0 text-sm font-medium">{t('wave9.preview.title')}</h3>
      {query.isError ? (
        <FailureReport failure={failureOf(query.error)} />
      ) : query.data === undefined ? (
        <LoadingState what={nounPhrase('wave9.preview.title')} />
      ) : (
        <RestorePreviewView preview={query.data} narrow />
      )}
    </section>
  )
}

/** Whether the stored analysis says that the apply of this recovery is refused here. */
export function recoveryNotActivated(analysis: unknown): boolean {
  const activation = fieldsOf(analysis)['activation']
  return typeof activation === 'string' && activation !== 'activated'
}

/** The preview a recovery plan stores; `undefined` for other plans and plans made before it existed. */
export function storedPreviewOf(
  kind: string,
  analysis: unknown,
): RestorePreview | 'unreadable' | undefined {
  if (kind !== 'restore.execute' || typeof analysis !== 'object' || analysis === null) {
    return undefined
  }
  const stored = (analysis as Readonly<Record<string, unknown>>)['preview']
  if (stored === undefined) return undefined
  return readable(fieldsOf(stored)) ? (stored as RestorePreview) : 'unreadable'
}

type Fields = Readonly<Record<string, unknown>>
const fieldsOf = (value: unknown): Fields =>
  typeof value === 'object' && value !== null ? (value as Fields) : {}
const texts = (value: unknown, ...names: string[]) =>
  names.every((name) => typeof fieldsOf(value)[name] === 'string')
const numbers = (value: unknown, ...names: string[]) =>
  names.every((name) => typeof fieldsOf(value)[name] === 'number')
const listOf = (value: unknown, ...names: string[]) => {
  const items = fieldsOf(value)['items']
  return Array.isArray(items) && items.every((item) => texts(item, ...names))
}

/** Every field the view reads, so an odd stored preview is named instead of breaking the page. */
function readable(p: Fields): boolean {
  const recorded = fieldsOf(p['recorded'])
  const archive = fieldsOf(p['archive'])
  const orNull = (value: unknown, valid: (value: unknown) => boolean) =>
    value === null || valid(value)
  const text = (value: unknown) => typeof value === 'string'
  return (
    texts(p, 'calculatedAt') &&
    numbers(p, 'otherDatabases') &&
    texts(p['backup'], 'finishedAt', 'verification') &&
    texts(p['reaches'], 'at', 'bound') &&
    numbers(p['missing'], 'seconds') &&
    orNull(fieldsOf(p['missing'])['uncertaintySeconds'], (v) => typeof v === 'number') &&
    orNull(archive['lastCopyAt'], text) &&
    orNull(archive['listedAt'], text) &&
    orNull(archive['failing'], (v) => typeof v === 'boolean') &&
    orNull(fieldsOf(recorded['migrations'])['observedAt'], text) &&
    orNull(p['window'], (v) => texts(v, 'from', 'to')) &&
    orNull(p['duration'], (v) => numbers(v, 'seconds')) &&
    numbers(recorded['otherMigrations'], 'total', 'unread') &&
    numbers(recorded['migrations'], 'total') &&
    listOf(recorded['migrations'], 'migrationId', 'name', 'change', 'at') &&
    numbers(recorded['changes'], 'total') &&
    listOf(recorded['changes'], 'kind', 'operationId', 'outcome', 'at') &&
    Array.isArray(p['notKnown']) &&
    p['notKnown'].every((code) => typeof code === 'string')
  )
}
