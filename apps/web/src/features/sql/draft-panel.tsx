import type { MigrationLintResult, SqlClassification } from '@exponetdb/sdk/operations'
import { Button, copyToClipboard, Input, Label, Textarea, toast } from '@exponetdb/ui'
import type { SqlEditorProps } from '@exponetdb/ui-data'
import {
  type ActionFailure,
  FailedReadState,
  FailureReport,
  LoadingState,
  MarkedCode,
  type ReadFailure,
  UntrustedText,
  useNavigate,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import {
  type ComponentType,
  type ReactNode,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { withReauth } from '../../lib/api/reauth.ts'
import { t } from '../../lib/i18n/i18n.ts'
import { actionError, failureOf as actionFailureOf } from '../plans/failure.ts'
import { planPath } from '../plans/plan-model.ts'
import { executionRolesQuery } from '../projects/execution-roles-page.tsx'
import { nounPhrase } from '../target/phrases.ts'
import { RollbackFields, rollbackOutcome, useRollbackState } from './rollback-fields.tsx'
import {
  allClasses,
  type BundleDraftInput,
  bundleDirectory,
  type DeclaredCompatibility,
  defaultAlias,
  draftDefaults,
  EXECUTION_ALIAS,
  MIGRATION_NAME,
  MIGRATION_NAME_MAX,
  manifestText,
  needsNonTransactional,
  newUlid,
  parseDependencies,
  parseSearchPath,
  suggestedCompatibility,
  verifySkeleton,
} from './sql-model.ts'

/**
 * "Create migration" (information-architecture.md §4): the text of the editor
 * becomes the `up.sql` of a bundle draft with a `migration.yaml` built from
 * what the person enters and a `verify.sql` skeleton generated here as text
 * the person edits. The server lints the draft; "Create plan" sends it to the
 * migration plan endpoint and opens the plan for review. Nothing is applied
 * from this page.
 */
const COMPATIBILITIES: readonly DeclaredCompatibility[] = [
  'additive',
  'potentially_breaking',
  'data_rewrite',
  'destructive',
]

type LintState =
  | { readonly state: 'idle' }
  | { readonly state: 'loading' }
  | { readonly state: 'failed'; readonly error: ReadFailure }
  | { readonly state: 'ready'; readonly value: MigrationLintResult; readonly forText: string }

function failureOf(error: unknown): ReadFailure {
  const e = actionError(error)
  return { code: e.code, message: e.message }
}

export function DraftPanel(props: {
  readonly path: string
  readonly projectId: string
  readonly tier: 'prod' | 'nonprod'
  readonly postgresMajor: 16 | 17 | 18 | undefined
  readonly upSql: string
  readonly classification: SqlClassification | undefined
  readonly Editor: ComponentType<SqlEditorProps>
  readonly onClose: () => void
}): ReactNode {
  const id = useId()
  const { client, confirmIdentity } = useApi()
  const navigate = useNavigate()
  const classes = allClasses(props.classification)
  const [migrationId] = useState(() => newUlid())
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [depends, setDepends] = useState('')
  const [transactional, setTransactional] = useState(() => !needsNonTransactional(classes))
  const [compatibility, setCompatibility] = useState<DeclaredCompatibility>(() =>
    suggestedCompatibility(classes),
  )
  const [notes, setNotes] = useState('')
  const [verify, setVerify] = useState(() => verifySkeleton(props.classification))
  const [rollbackState, changeRollback] = useRollbackState()
  const rollback = rollbackOutcome(rollbackState)
  const [lint, setLint] = useState<LintState>({ state: 'idle' })
  const [planning, setPlanning] = useState(false)
  const [planFailure, setPlanFailure] = useState<ActionFailure | undefined>(undefined)
  // The execution role and search path the migration runs with: the project defaults the CLI
  // sends from exponetdb.project.yaml (they are part of the apply checksum). The aliases come
  // from the project's execution roles; the server resolves the alias through that map only.
  const roles = useQuery(executionRolesQuery(client, props.projectId))
  const aliases = Object.keys(roles.data?.defaults ?? {}).sort()
  const [chosenAlias, setAlias] = useState<string | undefined>(undefined)
  const alias = chosenAlias ?? defaultAlias(aliases) ?? ''
  const [searchPath, setSearchPath] = useState('public')
  const schemas = parseSearchPath(searchPath)
  const aliasOk = EXECUTION_ALIAS.test(alias)
  const nameRef = useRef<HTMLInputElement>(null)
  const sectionRef = useRef<HTMLElement>(null)
  // The form opens below the editor: bring it into view and put the cursor in its first field.
  useEffect(() => {
    sectionRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
    nameRef.current?.focus({ preventScroll: true })
  }, [])

  const nameOk = MIGRATION_NAME.test(name) && name.length <= MIGRATION_NAME_MAX
  const dependencies = parseDependencies(depends)
  const notesNeeded = compatibility !== 'additive' && notes.trim().length === 0
  const ready =
    nameOk &&
    description.trim().length > 0 &&
    dependencies.invalid.length === 0 &&
    !notesNeeded &&
    aliasOk &&
    schemas !== undefined &&
    rollback.kind !== 'incomplete' &&
    props.upSql.trim().length > 0
  const defaults = draftDefaults(alias, schemas)

  const input: BundleDraftInput = {
    id: migrationId,
    name,
    description: description.trim(),
    dependsOn: dependencies.valid,
    transactional,
    compatibility,
    notes: notes.trim(),
    ...(rollback.kind === 'ready' ? { rollback: rollback.rollback } : {}),
  }
  const manifest = manifestText(input)
  const directory = bundleDirectory(migrationId, name)
  const downSql = rollback.kind === 'ready' ? rollback.downSql : undefined
  const bundle = useMemo(
    () => ({
      directory,
      files: {
        'migration.yaml': manifest,
        'up.sql': props.upSql,
        'verify.sql': verify,
        ...(downSql === undefined ? {} : { 'down.sql': downSql }),
      },
    }),
    [directory, manifest, props.upSql, verify, downSql],
  )
  const signature = JSON.stringify(bundle)

  const check = async (): Promise<void> => {
    setLint({ state: 'loading' })
    try {
      const value = await client.operation('lintMigrations', {
        params: { projectId: props.projectId },
        body: {
          bundles: [bundle],
          defaults,
          ...(props.postgresMajor === undefined ? {} : { postgresMajor: props.postgresMajor }),
        },
      })
      setLint({ state: 'ready', value, forText: signature })
    } catch (error) {
      setLint({ state: 'failed', error: failureOf(error) })
    }
  }

  // Creating the plan changes nothing (approval-ux P5): no dialog; the review page confirms.
  const createPlan = async (): Promise<void> => {
    if (planning || !ready) return
    setPlanning(true)
    setPlanFailure(undefined)
    try {
      const plan = await withReauth(client, confirmIdentity, () =>
        client.operation('planMigrations', {
          params: { target: props.path },
          body: { bundles: [bundle], defaults },
        }),
      )
      const to = planPath(plan.id)
      if (to === undefined) throw new Error('no plan')
      navigate(to)
    } catch (error) {
      setPlanFailure(actionFailureOf(error))
    } finally {
      setPlanning(false)
    }
  }

  const copy = async (text: string): Promise<void> => {
    const done = await copyToClipboard(text)
    if (done) toast.success(t('sql.draft.copied'))
    else toast.error(t('sql.draft.copyFailed'))
  }

  const Editor = props.Editor
  return (
    <section
      ref={sectionRef}
      aria-labelledby={`${id}-title`}
      className="flex scroll-mt-4 flex-col gap-4 rounded-md border border-default p-4"
      data-block="sql-bundle-draft"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-1">
          <h2 id={`${id}-title`} className="text-base font-medium">
            {t('sql.draft.title')}
          </h2>
          <p className="text-sm text-foreground-light">{t('sql.draft.intro')}</p>
        </div>
        <Button variant="outline" size="tiny" onClick={props.onClose}>
          {t('sql.draft.close')}
        </Button>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-name`}>
            {t('sql.draft.name')} <Required />
          </Label>
          <Input
            ref={nameRef}
            id={`${id}-name`}
            required
            value={name}
            onChange={(event) => setName(event.target.value)}
            aria-describedby={`${id}-name-hint`}
            aria-invalid={(name.length > 0 && !nameOk) || undefined}
            autoComplete="off"
          />
          <p id={`${id}-name-hint`} className="text-xs text-foreground-lighter">
            {name.length > 0 && !nameOk ? t('sql.draft.nameInvalid') : t('sql.draft.nameHint')}
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-id`}>{t('sql.draft.id')}</Label>
          <MarkedCode id={`${id}-id`} text={migrationId} className="text-sm" />
          <p className="text-xs text-foreground-lighter">{t('sql.draft.idHint')}</p>
        </div>
        <div className="flex flex-col gap-1.5 md:col-span-2">
          <Label htmlFor={`${id}-description`}>
            {t('sql.draft.description')} <Required />
          </Label>
          <Textarea
            id={`${id}-description`}
            required
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            rows={3}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-depends`}>{t('sql.draft.dependsOn')}</Label>
          <Textarea
            id={`${id}-depends`}
            value={depends}
            onChange={(event) => setDepends(event.target.value)}
            rows={3}
            aria-describedby={`${id}-depends-hint`}
            aria-invalid={dependencies.invalid.length > 0 || undefined}
            className="font-mono"
          />
          <p id={`${id}-depends-hint`} className="text-xs text-foreground-lighter">
            {dependencies.invalid.length > 0
              ? t('sql.draft.dependsInvalid', { count: dependencies.invalid.length })
              : t('sql.draft.dependsHint')}
          </p>
        </div>
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-compat`}>{t('sql.draft.compatibility')}</Label>
            <select
              id={`${id}-compat`}
              value={compatibility}
              onChange={(event) =>
                setCompatibility(
                  COMPATIBILITIES.find((c) => c === event.target.value) ?? 'additive',
                )
              }
              className="h-[30px] rounded-md border border-control bg-control px-2 text-sm"
            >
              {COMPATIBILITIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={transactional}
              onChange={(event) => setTransactional(event.target.checked)}
            />
            {t('sql.draft.transactional')}
          </label>
          {needsNonTransactional(classes) && transactional ? (
            <p className="text-xs text-foreground-light">{t('sql.draft.nonTxHint')}</p>
          ) : null}
        </div>
        <div className="flex flex-col gap-1.5" data-field="execution-role">
          <Label htmlFor={`${id}-role`}>
            {t('sql.draft.role')} <Required />
          </Label>
          {aliases.length > 0 ? (
            <select
              id={`${id}-role`}
              value={alias}
              onChange={(event) => setAlias(event.target.value)}
              aria-describedby={`${id}-role-hint`}
              className="h-[30px] rounded-md border border-control bg-control px-2 font-mono text-sm"
            >
              {aliases.map((candidate) => (
                <option key={candidate} value={candidate}>
                  {candidate} → {roles.data?.defaults[candidate]}
                </option>
              ))}
            </select>
          ) : (
            <Input
              id={`${id}-role`}
              value={alias}
              onChange={(event) => setAlias(event.target.value)}
              aria-describedby={`${id}-role-hint`}
              aria-invalid={(alias.length > 0 && !aliasOk) || undefined}
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
              required
            />
          )}
          <p id={`${id}-role-hint`} className="text-xs text-foreground-lighter">
            {roles.isError
              ? t('sql.draft.role.unread')
              : roles.isPending
                ? t('sql.draft.role.reading')
                : aliases.length === 0
                  ? t('sql.draft.role.none')
                  : t('sql.draft.role.hint')}
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-search-path`}>
            {t('sql.draft.searchPath')} <Required />
          </Label>
          <Input
            id={`${id}-search-path`}
            value={searchPath}
            onChange={(event) => setSearchPath(event.target.value)}
            aria-describedby={`${id}-search-path-hint`}
            aria-invalid={schemas === undefined || undefined}
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
            required
          />
          <p id={`${id}-search-path-hint`} className="text-xs text-foreground-lighter">
            {schemas === undefined
              ? t('sql.draft.searchPath.invalid')
              : t('sql.draft.searchPath.hint')}
          </p>
        </div>
        <div className="flex flex-col gap-1.5 md:col-span-2">
          <Label htmlFor={`${id}-notes`}>{t('sql.draft.notes')}</Label>
          <Textarea
            id={`${id}-notes`}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            rows={2}
            aria-invalid={notesNeeded || undefined}
            aria-describedby={`${id}-notes-hint`}
          />
          <p id={`${id}-notes-hint`} className="text-xs text-foreground-lighter">
            {notesNeeded ? t('sql.draft.notesNeeded') : t('sql.draft.notesHint')}
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">{t('sql.draft.verifyTitle')}</h3>
          <Button
            variant="outline"
            size="tiny"
            onClick={() => setVerify(verifySkeleton(props.classification))}
          >
            {t('sql.draft.verifyReset')}
          </Button>
        </div>
        <p className="text-xs text-foreground-lighter">{t('sql.draft.verifyHint')}</p>
        <Suspense fallback={<LoadingState what={nounPhrase('sql.editor.what')} lines={4} />}>
          <Editor
            value={verify}
            onChange={setVerify}
            mode="draft"
            label={t('sql.draft.verifyLabel')}
            minLines={6}
            maxLines={20}
          />
        </Suspense>
      </div>

      <RollbackFields state={rollbackState} onChange={changeRollback} />

      <details className="text-sm">
        <summary className="cursor-pointer">{t('sql.draft.manifestTitle')}</summary>
        <div className="mt-2 flex flex-col gap-2">
          <UntrustedText
            text={manifest}
            mono
            maxLines={40}
            label="migration.yaml"
            className="text-xs"
          />
        </div>
      </details>

      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="tiny" onClick={() => void copy(manifest)}>
          {t('sql.draft.copyManifest')}
        </Button>
        <Button variant="outline" size="tiny" onClick={() => void copy(props.upSql)}>
          {t('sql.draft.copyUp')}
        </Button>
        <Button variant="outline" size="tiny" onClick={() => void copy(verify)}>
          {t('sql.draft.copyVerify')}
        </Button>
      </div>

      <LintView state={lint} current={signature} onRetry={() => void check()} />

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="default"
          size="tiny"
          onClick={() => void check()}
          disabled={!ready || lint.state === 'loading'}
        >
          {t('sql.draft.check')}
        </Button>
        <Button
          variant="primary"
          size="tiny"
          disabled={!ready}
          loading={planning}
          onClick={() => void createPlan()}
          aria-describedby={`${id}-plan-target`}
        >
          {t('sql.draft.plan')}
        </Button>
        <span
          id={`${id}-plan-target`}
          className="flex items-center gap-1 text-xs text-foreground-light"
        >
          {t('sql.draft.planOn')} <MarkedCode text={props.path} />
        </span>
        {!ready ? (
          <p className="text-xs text-foreground-lighter">{t('sql.draft.incomplete')}</p>
        ) : null}
      </div>
      {planFailure === undefined ? null : <FailureReport failure={planFailure} />}
    </section>
  )
}

/** The marker of a required field: a word for everyone, not a color or an asterisk alone. */
function Required(): ReactNode {
  return (
    <span className="text-xs font-normal text-foreground-lighter">{t('sql.draft.required')}</span>
  )
}

function LintView(props: {
  readonly state: LintState
  readonly current: string
  readonly onRetry: () => void
}): ReactNode {
  const { state } = props
  switch (state.state) {
    case 'idle':
      return null
    case 'loading':
      return <LoadingState what={nounPhrase('sql.lint.what')} lines={2} />
    case 'failed':
      return (
        <FailedReadState
          what={nounPhrase('sql.lint.what')}
          error={state.error}
          onRetry={props.onRetry}
          headingLevel={3}
        >
          <p className="text-sm">{t('sql.lint.failedNote')}</p>
        </FailedReadState>
      )
    case 'ready': {
      const findings = state.value.bundles.flatMap((bundle) => bundle.findings)
      const blocking = findings.filter((finding) => finding.blocking).length
      const outdated = state.forText !== props.current
      return (
        <section
          aria-labelledby="sql-lint-title"
          className="flex flex-col gap-2"
          data-block="sql-lint"
        >
          <h3 id="sql-lint-title" className="text-sm font-medium">
            {t('sql.lint.title')}
          </h3>
          {outdated ? (
            <p role="status" className="text-sm font-medium">
              {t('sql.lint.outdated')}
            </p>
          ) : null}
          <p className="text-sm">
            {findings.length === 0
              ? t('sql.lint.none')
              : t('sql.lint.count', { count: findings.length, blocking })}
          </p>
          {state.value.graph.valid ? null : (
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
              {state.value.graph.errors.map((error) => (
                <li key={`${error.code}-${error.migrationIds.join(',')}`}>
                  {t('sql.lint.graphError', { code: error.code })}
                </li>
              ))}
            </ul>
          )}
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {findings.map((finding, index) => (
              <li
                // Findings have no identity of their own; the order is the server's.
                // biome-ignore lint/suspicious/noArrayIndexKey: the server's order is the identity
                key={index}
                className="flex flex-col gap-1 rounded-md border border-default p-2 text-sm"
                data-finding={finding.rule}
              >
                <span className="font-medium">
                  {t('sql.lint.finding', {
                    level: finding.level,
                    rule: finding.rule,
                    file: finding.file ?? '-',
                    blocking: finding.blocking ? t('sql.lint.blocking') : t('sql.lint.notBlocking'),
                  })}
                </span>
                <UntrustedText text={finding.message} maxLines={4} label={t('sql.lint.message')} />
              </li>
            ))}
          </ul>
        </section>
      )
    }
  }
}
