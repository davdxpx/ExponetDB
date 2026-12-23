import { ChevronDown } from '@exponetdb/icons'
import type { LedgerEntry, MigrationBundle } from '@exponetdb/sdk/operations'
import {
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Label,
  Textarea,
} from '@exponetdb/ui'
import {
  type ActionFailure,
  readableValue,
  UntrustedName,
  useNavigate,
} from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import { type ChangeEvent, type ReactNode, type RefObject, useId, useRef, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsAt } from '../../lib/session/holds-at.ts'
import { failureOf } from '../plans/failure.ts'
import { environmentsQuery } from '../target/keys.ts'
import { useTargetScope } from '../target/scope.tsx'
import { operationPath } from '../target-ops/ids.ts'
import { useGuardedPlan } from '../targets/plan-request.ts'
import { FormDialog } from '../wave9/form-dialog.tsx'
import { ActionButton, SelectField, useHolds, useInlineOperation } from '../wave9/parts.tsx'
import { bundleQuery } from './bundle-keys.ts'
import { isMigrationId, pickRevision } from './bundle-model.ts'
import {
  type LegacyFile,
  type LegacyFilesProblem,
  legacyFilesProblem,
  sortLegacyFiles,
} from './recovery-model.ts'

/**
 * Recovery of a target's migrations from the migration centre (migration
 * recovery, Wave 6; ADR-0022): "Verify again" runs verify.sql of an applied
 * migration as an operation (never up.sql); "Plan rollback" plans its
 * down.sql; "Plan resume" plans the continuation of a non-transactional
 * bundle that stopped part-way and "Give up" its end without completing it;
 * "Plan ledger reconciliation" plans an
 * explicit decision when the mirror differs from the ledger; "Plan an import
 * analysis" plans the replay of legacy files on a scratch target; "Purge
 * unused revisions" plans removing bundle revisions no plan references.
 * A plan opens its review page; nothing is applied here.
 */

type Permission = Parameters<ReturnType<typeof useHolds>>[0]

/**
 * Whether the session holds a permission at a scope that covers this target (its product,
 * project, environment or itself; REV-WEB1 P2-3). Before the target is read, any scope counts;
 * the server decides every request.
 */
function useTargetHolds(): (permission: Permission) => boolean {
  const me = useMe()
  const holds = useHolds()
  const target = readableValue(useTargetScope().read)
  return (permission) =>
    target === undefined
      ? holds(permission)
      : holdsAt(me, permission, {
          productId: target.productId,
          projectId: target.projectId,
          environmentId: target.environmentId,
          targetId: target.id,
        })
}

export function useNotPermitted(): (permission: Permission) => string | undefined {
  const holds = useTargetHolds()
  return (permission) =>
    holds(permission) ? undefined : t('migrationRecovery.notPermitted', { permission })
}

// ----- a ledger row -----

/** Whether "Verify again" applies: an ExponetDB migration or a baseline that is not reverted. */
export function canVerify(entry: LedgerEntry): boolean {
  if (entry.reverted) return false
  return (
    entry.origin === 'baseline' ||
    (entry.origin === 'exponetdb' && isMigrationId(entry.migrationId))
  )
}

/** Whether "Plan rollback" applies: an ExponetDB migration that is not reverted (down.sql is the server's to check). */
export function canRollBack(entry: LedgerEntry): boolean {
  return !entry.reverted && entry.origin === 'exponetdb' && isMigrationId(entry.migrationId)
}

/**
 * Whether the applied revision has a `down.sql`: the revision whose apply checksum is the
 * ledger's, else the newest. `undefined` while the bundle is not read (or cannot be).
 */
export function rollbackAvailable(
  entry: Pick<LedgerEntry, 'checksum'>,
  bundle: MigrationBundle | undefined,
): boolean | undefined {
  if (bundle === undefined) return undefined
  const applied =
    bundle.revisions.find((revision) => revision.bundleDigest === entry.checksum) ??
    pickRevision(bundle, undefined)
  if (applied === undefined) return undefined
  return Object.hasOwn(applied.files, 'down.sql')
}

/** A refused row action, shown by the table above its rows (never inside a cell). */
export interface RowFailure {
  readonly migrationId: string
  readonly name: string
  readonly failure: ActionFailure
}

/**
 * The actions of one applied migration, as a row menu. "Plan rollback"
 * creates the plan at once (a plan changes nothing; its review page is the
 * confirmation) and is offered only when the applied revision has a
 * `down.sql` (read when the menu opens); "Verify again" starts an operation,
 * so it asks first. A disabled item says why. A refusal goes to the table
 * (`onFailure`), which shows it above the rows. The menu is shown only to a
 * person who holds one of the two permissions (the table says so once).
 */
export function LedgerRowActions({
  entry,
  targetPath,
  projectId,
  onFailure,
}: {
  readonly entry: LedgerEntry
  readonly targetPath: string
  readonly projectId: string
  readonly onFailure: (failure: RowFailure | undefined) => void
}): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const notPermitted = useNotPermitted()
  const [menuOpen, setMenuOpen] = useState(false)
  const [verifying, setVerifying] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const [busy, setBusy] = useState(false)
  const verifyReason = notPermitted('migrations.apply')
  const rollbackPermission = notPermitted('migrations.plan')
  const offersRollback = canRollBack(entry)
  const bundle = useQuery({
    ...bundleQuery(client, projectId, entry.migrationId),
    enabled: menuOpen && offersRollback && rollbackPermission === undefined,
  })
  if (!canVerify(entry) && !offersRollback) return null
  if (verifyReason !== undefined && rollbackPermission !== undefined) return null
  const down = rollbackAvailable(entry, bundle.data)
  const rollbackReason =
    rollbackPermission ??
    (bundle.isError
      ? t('migrationRecovery.rollback.unknown')
      : down === undefined
        ? t('migrationRecovery.rollback.checking')
        : down
          ? undefined
          : t('migrationRecovery.rollback.noDown'))
  const rollBack = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    onFailure(undefined)
    try {
      await createPlan(() =>
        client.operation('planMigrationRollback', {
          params: { target: targetPath, migrationId: entry.migrationId },
          body: {},
        }),
      )
    } catch (error) {
      onFailure({ migrationId: entry.migrationId, name: entry.name, failure: failureOf(error) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            ref={trigger}
            type="button"
            variant="outline"
            size="tiny"
            loading={busy}
            iconRight={<ChevronDown aria-hidden="true" className="size-3" />}
            aria-label={t('migrationRecovery.actions.label', { migration: entry.name })}
            data-row-actions={entry.migrationId}
          >
            {t('migrationRecovery.actions')}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-w-72">
          {canVerify(entry) ? (
            <DisabledAwareItem
              label={t('migrationRecovery.verify')}
              reason={verifyReason}
              onSelect={() => setVerifying(true)}
            />
          ) : null}
          {offersRollback ? (
            <DisabledAwareItem
              label={t('migrationRecovery.rollback')}
              reason={rollbackReason}
              onSelect={() => void rollBack()}
            />
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <VerifyDialog
        open={verifying}
        onOpenChange={setVerifying}
        entry={entry}
        targetPath={targetPath}
        returnFocusTo={trigger}
      />
    </>
  )
}

/** A menu item that, when disabled, says why under its label (a disabled item has no tooltip). */
function DisabledAwareItem(props: {
  readonly label: string
  readonly reason: string | undefined
  readonly onSelect: () => void
}): ReactNode {
  return (
    <DropdownMenuItem disabled={props.reason !== undefined} onSelect={props.onSelect}>
      <span className="flex flex-col">
        <span>{props.label}</span>
        {props.reason === undefined ? null : (
          <span className="text-xs text-foreground-lighter" data-reason="">
            {props.reason}
          </span>
        )}
      </span>
    </DropdownMenuItem>
  )
}

/**
 * The note the ledger shows once above its rows: which permission the recovery actions need,
 * when the person holds neither, instead of a disabled menu in every row (REV-WEB1 P2-1).
 */
export function useRecoveryNote(): string | undefined {
  const holds = useTargetHolds()
  return holds('migrations.plan') || holds('migrations.apply')
    ? undefined
    : t('migrationRecovery.actions.notPermitted')
}

function VerifyDialog(props: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly entry: LedgerEntry
  readonly targetPath: string
  /** The row's "Actions" trigger: the menu item that opened the dialog is gone when it closes. */
  readonly returnFocusTo: RefObject<HTMLElement | null>
}): ReactNode {
  const { client } = useApi()
  const start = useInlineOperation()
  const navigate = useNavigate()
  return (
    <FormDialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      returnFocusTo={props.returnFocusTo}
      title={t('migrationRecovery.verify.title')}
      description={t('migrationRecovery.verify.body')}
      submitLabel={t('migrationRecovery.verify.submit')}
      onSubmit={async () => {
        const operation = await start(() =>
          client.operation('verifyMigration', {
            params: { target: props.targetPath, migrationId: props.entry.migrationId },
            body: {},
          }),
        )
        const href = operationPath(operation.id)
        if (href !== undefined) navigate(href)
      }}
    >
      <p className="m-0 text-sm">
        <UntrustedName name={props.entry.name} label={t('migrations.ledger.column.migration')} />{' '}
        <span className="text-foreground-light">
          <UntrustedName
            name={props.entry.migrationId}
            mono
            label={t('migrations.ledger.column.migration')}
          />
        </span>
      </p>
    </FormDialog>
  )
}

// ----- resume a non-transactional bundle -----

/** "Plan resume" for one non-transactional migration that stopped part-way. */
export function ResumeAction({
  migrationId,
  targetPath,
}: {
  readonly migrationId: string
  readonly targetPath: string
}): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const notPermitted = useNotPermitted()
  const checkId = useId()
  const [open, setOpen] = useState(false)
  const [cleanup, setCleanup] = useState(false)
  return (
    <>
      <ActionButton
        label={t('migrationRecovery.resume', { migration: migrationId })}
        disabledReason={notPermitted('migrations.plan')}
        onClick={() => {
          setCleanup(false)
          setOpen(true)
        }}
        data-action="resume"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('migrationRecovery.resume.title')}
        description={t('migrationRecovery.resume.body')}
        submitLabel={t('migrationRecovery.plan')}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planMigrationResume', {
              params: { target: targetPath, migrationId },
              body: cleanup ? { cleanup: true } : {},
            }),
          )
        }
      >
        <p className="m-0 font-mono text-sm">{migrationId}</p>
        <div className="flex items-start gap-2">
          <Checkbox
            id={checkId}
            checked={cleanup}
            onCheckedChange={(value) => setCleanup(value === true)}
          />
          <Label htmlFor={checkId} className="text-sm font-normal leading-snug">
            {t('migrationRecovery.resume.cleanup')}
          </Label>
        </div>
      </FormDialog>
    </>
  )
}

/** "Give up" for one non-transactional migration that stopped part-way and shall not be completed. */
export function GiveUpAction({
  migrationId,
  targetPath,
}: {
  readonly migrationId: string
  readonly targetPath: string
}): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const notPermitted = useNotPermitted()
  const checkId = useId()
  const [open, setOpen] = useState(false)
  const [keep, setKeep] = useState(false)
  return (
    <>
      <ActionButton
        label={t('migrationRecovery.giveUp', { migration: migrationId })}
        disabledReason={notPermitted('migrations.plan')}
        onClick={() => {
          setKeep(false)
          setOpen(true)
        }}
        data-action="give-up"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('migrationRecovery.giveUp.title')}
        description={t('migrationRecovery.giveUp.body')}
        submitLabel={t('migrationRecovery.plan')}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planMigrationResume', {
              params: { target: targetPath, migrationId },
              body: keep ? { giveUp: true, cleanup: false } : { giveUp: true },
            }),
          )
        }
      >
        <p className="m-0 font-mono text-sm">{migrationId}</p>
        <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-sm">
          <li>{t('migrationRecovery.giveUp.stays')}</li>
          <li>{t('migrationRecovery.giveUp.dropped')}</li>
          <li>{t('migrationRecovery.giveUp.next')}</li>
        </ul>
        <div className="flex items-start gap-2">
          <Checkbox
            id={checkId}
            checked={keep}
            onCheckedChange={(value) => setKeep(value === true)}
          />
          <Label htmlFor={checkId} className="text-sm font-normal leading-snug">
            {t('migrationRecovery.giveUp.keep')}
          </Label>
        </div>
      </FormDialog>
    </>
  )
}

// ----- ledger reconciliation -----

/** "Plan ledger reconciliation": an explicit decision with a note; no row is deleted anywhere. */
export function ReconcileAction({ targetPath }: { readonly targetPath: string }): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const notPermitted = useNotPermitted()
  const id = useId()
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  const problem =
    note.trim().length === 0
      ? t('migrationRecovery.reconcile.note.empty')
      : note.length > 1000
        ? t('migrationRecovery.reconcile.note.long')
        : undefined
  return (
    <>
      <ActionButton
        label={t('migrationRecovery.reconcile')}
        disabledReason={notPermitted('migrations.import')}
        onClick={() => {
          setNote('')
          setOpen(true)
        }}
        data-action="reconcile"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('migrationRecovery.reconcile.title')}
        description={t('migrationRecovery.reconcile.body')}
        submitLabel={t('migrationRecovery.plan')}
        problem={problem}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planLedgerReconcile', {
              params: { target: targetPath },
              // OD-59 (open): `flag_untrusted` is refused as not built, so it is not offered.
              body: { decision: 'adopt_target', note: note.trim() },
            }),
          )
        }
      >
        <p className="m-0 text-sm" data-decision="adopt_target">
          {t('migrationRecovery.reconcile.adopt.hint')}
        </p>
        <p className="m-0 text-xs text-foreground-light">
          {t('migrationRecovery.reconcile.flag.unavailable')}
        </p>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-note`}>{t('migrationRecovery.reconcile.note')}</Label>
          <Textarea
            id={`${id}-note`}
            rows={3}
            maxLength={1000}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          <p className="m-0 text-xs text-foreground-lighter">{t('audit.reason.warning')}</p>
        </div>
      </FormDialog>
    </>
  )
}

// ----- legacy import analysis -----

const LEDGERS = ['supabase', 'drizzle', 'applied_migrations'] as const
type Ledger = (typeof LEDGERS)[number]
const BASELINE = /^[a-z0-9]+(-[a-z0-9]+)*$/
const FILES_PROBLEM_KEYS: Readonly<Record<LegacyFilesProblem, MessageKey>> = {
  none: 'migrationRecovery.import.files.none',
  name: 'migrationRecovery.import.files.name',
  tooMany: 'migrationRecovery.import.files.tooMany',
  tooLarge: 'migrationRecovery.import.files.tooLarge',
}

/**
 * "Plan an import analysis" (`planImportAnalysis`, legacy-import.md §2): the
 * legacy `.sql` files of the target are read in the browser, sent in the
 * order of their names, and replayed on an empty nonprod target of the same
 * project; this target is only read. The plan's review page shows what runs.
 */
export function ImportAnalysisAction(): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const notPermitted = useNotPermitted()
  const route = useTargetScope().target
  const id = useId()
  const reason = notPermitted('migrations.import')
  const targets = useQuery({
    ...environmentsQuery(client, route.product, route.project),
    enabled: reason === undefined,
  })
  const scratches = (targets.data?.items ?? []).filter(
    (target) => target.tier === 'nonprod' && target.path !== route.path,
  )
  const [open, setOpen] = useState(false)
  const [scratch, setScratch] = useState('')
  const [baseline, setBaseline] = useState('')
  const [files, setFiles] = useState<readonly LegacyFile[]>([])
  const [reading, setReading] = useState(false)
  const [fileProblem, setFileProblem] = useState<string | undefined>(undefined)
  const [ledgers, setLedgers] = useState<ReadonlySet<Ledger>>(new Set())
  const chosenScratch = scratches.find((target) => target.path === scratch)?.path
  const filesIssue = legacyFilesProblem(files)
  const problem =
    chosenScratch === undefined
      ? t('migrationRecovery.import.scratch.none')
      : !BASELINE.test(baseline.trim()) || baseline.trim().length > 64
        ? t('migrationRecovery.import.baseline.invalid')
        : reading
          ? t('migrationRecovery.import.files.reading')
          : fileProblem !== undefined
            ? fileProblem
            : filesIssue !== undefined
              ? t(FILES_PROBLEM_KEYS[filesIssue])
              : undefined
  const choose = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const list = [...(event.target.files ?? [])]
    setReading(true)
    setFileProblem(undefined)
    try {
      // Decoded strictly: a file that is not UTF-8 is refused, never replayed with replaced bytes.
      const decoder = new TextDecoder('utf-8', { fatal: true })
      const read = await Promise.all(
        list.map(async (file) => ({
          name: file.name,
          text: decoder.decode(await file.arrayBuffer()),
        })),
      )
      setFiles(sortLegacyFiles(read))
    } catch {
      setFiles([])
      setFileProblem(t('migrationRecovery.import.files.unreadable'))
    } finally {
      setReading(false)
    }
  }
  const toggle = (ledger: Ledger, on: boolean) => {
    const next = new Set(ledgers)
    if (on) next.add(ledger)
    else next.delete(ledger)
    setLedgers(next)
  }
  return (
    <>
      <ActionButton
        label={t('migrationRecovery.import')}
        disabledReason={
          reason ??
          (targets.data !== undefined && scratches.length === 0
            ? t('migrationRecovery.import.scratch.noneExists')
            : undefined)
        }
        onClick={() => {
          setScratch(scratches[0]?.path ?? '')
          setBaseline('')
          setFiles([])
          setLedgers(new Set())
          setOpen(true)
        }}
        data-action="import-analysis"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('migrationRecovery.import.title')}
        description={t('migrationRecovery.import.body')}
        submitLabel={t('migrationRecovery.plan')}
        problem={problem}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planImportAnalysis', {
              params: { target: route.path },
              body: {
                scratchTarget: scratch,
                baseline: baseline.trim(),
                files: [...files],
                ...(ledgers.size === 0 ? {} : { ledgers: LEDGERS.filter((l) => ledgers.has(l)) }),
              },
            }),
          )
        }
      >
        <SelectField
          label={t('migrationRecovery.import.scratch')}
          value={chosenScratch ?? ''}
          options={
            scratches.length === 0
              ? [{ value: '', label: t('migrationRecovery.import.scratch.empty') }]
              : scratches.map((target) => ({ value: target.path, label: target.path }))
          }
          onChange={setScratch}
        />
        <p className="m-0 text-xs text-foreground-light">
          {targets.isError
            ? t('migrationRecovery.import.scratch.unread')
            : t('migrationRecovery.import.scratch.hint')}
        </p>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-baseline`}>{t('migrationRecovery.import.baseline')}</Label>
          <Input
            id={`${id}-baseline`}
            size="small"
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
            placeholder="legacy-2026"
            value={baseline}
            onChange={(event) => setBaseline(event.target.value)}
          />
          <p className="m-0 text-xs text-foreground-lighter">
            {t('migrationRecovery.import.baseline.hint')}
          </p>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-files`}>{t('migrationRecovery.import.files')}</Label>
          <input
            id={`${id}-files`}
            type="file"
            multiple
            accept=".sql"
            className="text-sm"
            onChange={(event) => void choose(event)}
          />
          <p className="m-0 text-xs text-foreground-lighter" role="status">
            {files.length === 0
              ? t('migrationRecovery.import.files.hint')
              : t('migrationRecovery.import.files.chosen', {
                  count: files.length,
                  first: files[0]?.name ?? '',
                  last: files.at(-1)?.name ?? '',
                })}
          </p>
        </div>
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-1 text-sm font-medium">
            {t('migrationRecovery.import.ledgers')}
          </legend>
          {LEDGERS.map((ledger) => (
            <LedgerChoice
              key={ledger}
              ledger={ledger}
              checked={ledgers.has(ledger)}
              onChange={(on) => toggle(ledger, on)}
            />
          ))}
        </fieldset>
      </FormDialog>
    </>
  )
}

function LedgerChoice(props: {
  readonly ledger: Ledger
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
}): ReactNode {
  const id = useId()
  return (
    <div className="flex items-center gap-2">
      <Checkbox
        id={id}
        checked={props.checked}
        onCheckedChange={(value) => props.onChange(value === true)}
      />
      <Label htmlFor={id} className="font-mono text-sm font-normal">
        {props.ledger}
      </Label>
    </div>
  )
}

// ----- purge unused bundle revisions -----

/**
 * "Purge unused revisions" (`planRevisionPurge`, OD-70): the plan lists the
 * project's bundle revisions that no plan references and that are older than
 * 90 days; applying it (with re-authentication) deletes exactly those.
 */
export function RevisionPurgeAction({ projectId }: { readonly projectId: string }): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const notPermitted = useNotPermitted()
  const id = useId()
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const problem =
    reason.trim().length === 0
      ? t('migrationRecovery.purge.reason.empty')
      : reason.length > 1000
        ? t('migrationRecovery.reconcile.note.long')
        : undefined
  return (
    <div className="flex flex-col gap-2" data-slot="revision-purge">
      <h3 className="m-0 text-sm font-medium">{t('migrationRecovery.purge.heading')}</h3>
      <p className="m-0 text-xs text-foreground-light">
        {t('migrationRecovery.purge.description')}
      </p>
      <ActionButton
        label={t('migrationRecovery.purge')}
        disabledReason={notPermitted('operations.recover')}
        onClick={() => {
          setReason('')
          setOpen(true)
        }}
        data-action="revision-purge"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('migrationRecovery.purge.title')}
        description={t('migrationRecovery.purge.body')}
        submitLabel={t('migrationRecovery.plan')}
        problem={problem}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planRevisionPurge', {
              params: { projectId },
              body: { reason: reason.trim() },
            }),
          )
        }
      >
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-reason`}>{t('migrationRecovery.purge.reason')}</Label>
          <Textarea
            id={`${id}-reason`}
            rows={3}
            maxLength={1000}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
          <p className="m-0 text-xs text-foreground-lighter">{t('audit.reason.warning')}</p>
        </div>
      </FormDialog>
    </div>
  )
}
