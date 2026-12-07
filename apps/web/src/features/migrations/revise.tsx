import type { MigrationBundleRevision } from '@exponetdb/sdk/operations'
import {
  Button,
  Input,
  Label,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  Textarea,
} from '@exponetdb/ui'
import {
  type ActionFailure,
  FailureReport,
  LoadingState,
  MarkedCode,
  ReadableView,
  UntrustedName,
  useNavigate,
} from '@exponetdb/ui-patterns'
import { useQueries, useQuery } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { withReauth } from '../../lib/api/reauth.ts'
import { t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { failureOf } from '../plans/failure.ts'
import { operationQuery, planQuery } from '../plans/keys.ts'
import { planPath } from '../plans/plan-model.ts'
import { targetAliasesQuery } from '../sql/keys.ts'
import { RollbackFields, rollbackOutcome, useRollbackState } from '../sql/rollback-fields.tsx'
import {
  defaultAlias,
  draftDefaults,
  EXECUTION_ALIAS,
  manifestWithRollback,
  parseSearchPath,
  rollbackOf,
} from '../sql/sql-model.ts'
import { nounPhrase } from '../target/phrases.ts'
import { isProjectId } from '../target-ops/ids.ts'
import { type AppliedExecutionRead, appliedExecutionOf } from './applied-execution.ts'
import { bundleQuery } from './bundle-keys.ts'
import { isMigrationId, pickRevision } from './bundle-model.ts'

/**
 * "Revise" (UXT-1 F-10, F-13): the way to fix a migration that failed or that
 * a gate refused is a new revision of the same migration (same id, same name,
 * same manifest), not a new migration. The sheet loads the newest stored
 * revision, lets the person edit `up.sql` and `verify.sql`, and plans the
 * bundle again on this target; the server stores the next revision and the
 * plan's review page shows it. Nothing runs here. A revision of a migration
 * already applied somewhere is the server's to refuse (checksum rules).
 */
export function ReviseButton(props: {
  readonly projectId: string
  readonly migrationId: string
  readonly name: string
  readonly targetPath: string
  readonly environment: string
  /**
   * `verify`: a migration already applied whose verification failed (UXT-1 round 2 N-01): only
   * verify.sql and the rollback change, the revision is stored without a plan (the server calls
   * it a verify revision), and "Verify again" then checks with it.
   */
  readonly mode?: ReviseMode
  /** In verify mode: the operation that applied the migration; its plan names the execution. */
  readonly appliedOperationId?: string | null
}): ReactNode {
  const [open, setOpen] = useState(false)
  const verify = props.mode === 'verify'
  if (!isProjectId(props.projectId) || !isMigrationId(props.migrationId)) return null
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button
          type="button"
          size="tiny"
          variant="outline"
          data-revise={props.migrationId}
          data-revise-mode={verify ? 'verify' : 'revise'}
          aria-label={
            verify
              ? t('migrationRevise.verify.button.label', { migration: props.migrationId })
              : t('migrationRevise.button.label', { migration: props.migrationId })
          }
        >
          {verify ? t('migrationRevise.verify.button') : t('migrationRevise.button')}
        </Button>
      </SheetTrigger>
      <SheetContent side="right" size="w800" className="flex flex-col gap-0">
        {open ? <ReviseBody {...props} /> : null}
      </SheetContent>
    </Sheet>
  )
}

export type ReviseMode = 'revise' | 'verify'

const FILES = ['migration.yaml', 'up.sql', 'verify.sql', 'down.sql'] as const
type StoredFile = (typeof FILES)[number]

function ReviseBody(props: {
  readonly projectId: string
  readonly migrationId: string
  readonly name: string
  readonly targetPath: string
  readonly environment: string
  readonly mode?: ReviseMode
  /** In verify mode: the operation that applied the migration; its plan names the execution. */
  readonly appliedOperationId?: string | null
}): ReactNode {
  const { client } = useApi()
  const read = useQuery(bundleQuery(client, props.projectId, props.migrationId))
  return (
    <>
      <SheetHeader>
        <SheetTitle>
          {props.mode === 'verify' ? t('migrationRevise.verify.title') : t('migrationRevise.title')}
        </SheetTitle>
        <SheetDescription className="flex flex-wrap items-baseline gap-x-2">
          <UntrustedName name={props.name} label={t('migrationRevise.name')} />
          <span className="font-mono text-xs">{props.migrationId}</span>
        </SheetDescription>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-auto px-5 py-4">
        <p className="m-0 text-sm text-foreground-light">
          {props.mode === 'verify' ? t('migrationRevise.verify.intro') : t('migrationRevise.intro')}
        </p>
        <ReadableView
          readable={toReadable(read)}
          what={nounPhrase('bundle.stored.what')}
          onRetry={() => void read.refetch()}
          onRefresh={() => void read.refetch()}
          busy={read.isFetching}
          headingLevel={3}
          ready={(stored) => {
            const revision = pickRevision(stored, undefined)
            return revision === undefined ? (
              <p className="m-0 text-sm text-foreground-light">{t('migrationRevise.noRevision')}</p>
            ) : (
              <ReviseFiles {...props} revision={revision} name={stored.name} />
            )
          }}
        />
      </div>
    </>
  )
}

/** Reads the files of the newest revision, then shows the form once every one is in. */
function ReviseFiles(props: {
  readonly projectId: string
  readonly migrationId: string
  readonly name: string
  readonly targetPath: string
  readonly environment: string
  readonly mode?: ReviseMode
  /** In verify mode: the operation that applied the migration; its plan names the execution. */
  readonly appliedOperationId?: string | null
  readonly revision: MigrationBundleRevision
}): ReactNode {
  const { client } = useApi()
  const present = FILES.filter((file) => Object.hasOwn(props.revision.files, file))
  const reads = useQueries({
    queries: present.map((file) => ({
      queryKey: [
        'migrations',
        'revise',
        props.projectId,
        props.migrationId,
        props.revision.revision,
        file,
      ],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        client.operation('getBundleFile', {
          params: {
            projectId: props.projectId,
            migrationId: props.migrationId,
            revision: props.revision.revision,
            file,
          },
          signal,
        }),
      staleTime: Number.POSITIVE_INFINITY,
    })),
  })
  const failed = reads.find((r) => r.isError)
  if (failed !== undefined) {
    return (
      <ReadableView
        readable={toReadable(failed)}
        what={t('migrationRevise.files')}
        onRetry={() => void failed.refetch()}
        headingLevel={3}
        ready={() => null}
      />
    )
  }
  if (reads.some((r) => r.data === undefined)) {
    return <LoadingState what={t('migrationRevise.files')} lines={6} />
  }
  const texts = Object.fromEntries(
    present.map((file, index) => [file, reads[index]?.data?.text ?? '']),
  ) as Partial<Record<StoredFile, string>>
  return <ReviseForm {...props} stored={texts} />
}

function ReviseForm(props: {
  readonly projectId: string
  readonly migrationId: string
  readonly name: string
  readonly targetPath: string
  readonly environment: string
  readonly mode?: ReviseMode
  /** In verify mode: the operation that applied the migration; its plan names the execution. */
  readonly appliedOperationId?: string | null
  readonly revision: MigrationBundleRevision
  readonly stored: Partial<Record<StoredFile, string>>
}): ReactNode {
  const verifyOnly = props.mode === 'verify'
  // What the bundle store answered: a verify revision, or nothing new (REV-WEB1 round 3).
  const [storedAs, setStoredAs] = useState<
    { readonly revision: number; readonly status: string } | undefined
  >(undefined)
  const { client, confirmIdentity } = useApi()
  const navigate = useNavigate()
  const id = useId()
  const [up, setUp] = useState(props.stored['up.sql'] ?? '')
  const [verify, setVerify] = useState(props.stored['verify.sql'] ?? '')
  // The stored down.sql and its declared rollback start the form; changing either is a change
  // of the bundle like up.sql (UXT-1 round 2 N-04).
  const storedManifest = props.stored['migration.yaml']
  const storedRollback = storedManifest === undefined ? undefined : rollbackOf(storedManifest)
  const storedDown = props.stored['down.sql']
  const [rollbackState, changeRollback] = useRollbackState(
    storedDown === undefined ? undefined : { downSql: storedDown, rollback: storedRollback },
  )
  const rollback = rollbackOutcome(rollbackState)
  // A verify revision reproduces the applied execution exactly: the alias, search path and
  // timeouts come from the plan that applied the migration, read-only (REV-WEB1 round 4).
  const appliedOperation = useQuery({
    ...operationQuery(client, props.appliedOperationId ?? ''),
    enabled: verifyOnly && typeof props.appliedOperationId === 'string',
  })
  const appliedPlanId = appliedOperation.data?.planId ?? ''
  const appliedPlan = useQuery({
    ...planQuery(client, appliedPlanId),
    enabled: verifyOnly && appliedPlanId !== '',
  })
  const applied: AppliedExecutionRead | 'reading' | undefined = !verifyOnly
    ? undefined
    : appliedPlan.data !== undefined
      ? appliedExecutionOf(appliedPlan.data, props.migrationId)
      : appliedOperation.isError || appliedPlan.isError || !props.appliedOperationId
        ? { kind: 'unknown' }
        : 'reading'
  const roles = useQuery(targetAliasesQuery(client, props.targetPath))
  const aliases = roles.data ?? []
  const [chosenAlias, setAlias] = useState<string | undefined>(undefined)
  const alias = chosenAlias ?? defaultAlias(aliases) ?? ''
  const [searchPath, setSearchPath] = useState('public')
  const schemas = parseSearchPath(searchPath)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<ActionFailure | undefined>(undefined)
  const rollbackChanged =
    rollback.kind === 'ready'
      ? rollback.downSql !== storedDown ||
        rollback.rollback.safety !== storedRollback?.safety ||
        rollback.rollback.notes !== (storedRollback?.notes ?? '')
      : rollback.kind === 'incomplete' || storedDown !== undefined
  const manifest =
    storedManifest === undefined || !rollbackChanged
      ? storedManifest
      : manifestWithRollback(
          storedManifest,
          rollback.kind === 'ready' ? rollback.rollback : undefined,
        )
  const changed =
    (!verifyOnly && up !== (props.stored['up.sql'] ?? '')) ||
    verify !== (props.stored['verify.sql'] ?? '') ||
    rollbackChanged
  const problem =
    manifest === undefined
      ? t('migrationRevise.noManifest')
      : !changed
        ? verifyOnly
          ? t('migrationRevise.verify.unchanged')
          : t('migrationRevise.unchanged')
        : up.trim().length === 0
          ? t('migrationRevise.upEmpty')
          : rollback.kind === 'incomplete'
            ? t('migrationRevise.rollbackIncomplete')
            : applied === 'reading'
              ? t('migrationRevise.verify.executionReading')
              : applied?.kind === 'unknown'
                ? t('migrationRevise.verify.executionUnknown')
                : applied === undefined && !EXECUTION_ALIAS.test(alias)
                  ? t('migrationRevise.roleMissing')
                  : applied === undefined && schemas === undefined
                    ? t('sql.draft.searchPath.invalid')
                    : undefined

  const submit = async (): Promise<void> => {
    if (pending || problem !== undefined || manifest === undefined) return
    setPending(true)
    setFailure(undefined)
    try {
      const down = rollback.kind === 'ready' ? rollback.downSql : undefined
      const files = {
        'migration.yaml': manifest,
        'up.sql': up,
        'verify.sql': verify,
        ...(down === undefined ? {} : { 'down.sql': down }),
      }
      const bundles = [{ directory: `${props.migrationId}_${props.name}`, files }]
      const defaults =
        applied !== undefined && applied !== 'reading' && applied.kind === 'known'
          ? {
              ...applied.value.defaults,
              searchPath: [...applied.value.defaults.searchPath],
            }
          : draftDefaults(alias, schemas)
      if (verifyOnly) {
        // Stored without a plan: the same id and up.sql with a new verify.sql or rollback.
        const result = await withReauth(client, confirmIdentity, () =>
          client.operation('ingestBundles', {
            params: { projectId: props.projectId },
            body: { bundles, defaults },
          }),
        )
        const item = result.items[0]
        setStoredAs(
          item === undefined ? undefined : { revision: item.revision, status: item.status },
        )
        return
      }
      const plan = await withReauth(client, confirmIdentity, () =>
        client.operation('planMigrations', {
          params: { target: props.targetPath },
          body: { bundles, defaults },
        }),
      )
      const to = planPath(plan.id)
      if (to !== undefined) navigate(to)
    } catch (error) {
      setFailure(failureOf(error))
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="flex flex-col gap-4" data-revise-form="">
      <p className="m-0 text-sm" data-next-revision={props.revision.revision + 1}>
        {t('migrationRevise.revision', {
          current: props.revision.revision,
          next: props.revision.revision + 1,
        })}
      </p>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-up`}>up.sql</Label>
        <Textarea
          id={`${id}-up`}
          className="font-mono text-xs"
          rows={10}
          spellCheck={false}
          value={up}
          readOnly={verifyOnly}
          aria-describedby={verifyOnly ? `${id}-up-fixed` : undefined}
          onChange={(event) => setUp(event.target.value)}
        />
        {verifyOnly ? (
          <p id={`${id}-up-fixed`} className="m-0 text-xs text-foreground-lighter">
            {t('migrationRevise.verify.upFixed')}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-verify`}>verify.sql</Label>
        <Textarea
          id={`${id}-verify`}
          className="font-mono text-xs"
          rows={6}
          spellCheck={false}
          value={verify}
          onChange={(event) => setVerify(event.target.value)}
        />
      </div>
      <RollbackFields state={rollbackState} onChange={changeRollback} />
      {applied !== undefined ? (
        <AppliedExecutionFacts applied={applied} />
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-role`}>{t('sql.draft.role')}</Label>
            {aliases.length > 0 ? (
              <select
                id={`${id}-role`}
                value={alias}
                onChange={(event) => setAlias(event.target.value)}
                className="h-[30px] rounded-md border border-control bg-control px-2 font-mono text-sm"
              >
                {aliases.map((candidate) => (
                  <option key={candidate} value={candidate}>
                    {candidate}
                  </option>
                ))}
              </select>
            ) : (
              <Input
                id={`${id}-role`}
                className="font-mono"
                autoComplete="off"
                spellCheck={false}
                value={alias}
                onChange={(event) => setAlias(event.target.value)}
              />
            )}
            <p className="m-0 text-xs text-foreground-lighter">{t('migrationRevise.roleHint')}</p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-search-path`}>{t('sql.draft.searchPath')}</Label>
            <Input
              id={`${id}-search-path`}
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
              value={searchPath}
              onChange={(event) => setSearchPath(event.target.value)}
            />
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="tiny"
          loading={pending}
          disabled={problem !== undefined}
          aria-describedby={`${id}-problem`}
          onClick={() => void submit()}
        >
          {verifyOnly
            ? t('migrationRevise.verify.store')
            : t('migrationRevise.plan', { environment: props.environment })}
        </Button>
        <span className="flex items-center gap-1 text-xs text-foreground-light">
          {t('sql.draft.planOn')} <MarkedCode text={props.targetPath} />
        </span>
      </div>
      <p id={`${id}-problem`} className="m-0 text-xs text-foreground-lighter">
        {problem ?? (verifyOnly ? t('migrationRevise.verify.ready') : t('migrationRevise.ready'))}
      </p>
      {storedAs === undefined ? null : (
        <p
          className="m-0 text-sm"
          role="status"
          data-verify-revision-stored={storedAs.revision}
          data-ingest-status={storedAs.status}
        >
          {storedAs.status === 'verify_revision'
            ? t('migrationRevise.verify.stored', { revision: storedAs.revision })
            : storedAs.status === 'unchanged'
              ? t('migrationRevise.verify.sameContent', { revision: storedAs.revision })
              : t('migrationRevise.verify.otherStatus', {
                  revision: storedAs.revision,
                  status: storedAs.status,
                })}
        </p>
      )}
      {failure === undefined ? null : <FailureReport failure={failure} />}
    </div>
  )
}

/** The execution a verify revision keeps, read-only, as the applying plan names it. */
function AppliedExecutionFacts({
  applied,
}: {
  readonly applied: AppliedExecutionRead | 'reading'
}): ReactNode {
  if (applied === 'reading' || applied.kind === 'unknown') return null
  const { defaults } = applied.value
  return (
    <dl
      className="m-0 grid gap-x-4 gap-y-1 text-sm md:grid-cols-[auto_1fr]"
      data-applied-execution=""
    >
      <dt className="text-foreground-light">{t('sql.draft.role')}</dt>
      <dd className="m-0">
        <MarkedCode text={defaults.role} />
      </dd>
      <dt className="text-foreground-light">{t('sql.draft.searchPath')}</dt>
      <dd className="m-0">
        <MarkedCode text={defaults.searchPath.join(', ')} />
      </dd>
      <dd className="m-0 text-xs text-foreground-lighter md:col-span-2">
        {t('migrationRevise.verify.executionNote')}
      </dd>
    </dl>
  )
}
