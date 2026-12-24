import { Checkbox, Input, Label, Textarea } from '@exponetdb/ui'
import { type ReactNode, useId, useState } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { t } from '../../lib/i18n/i18n.ts'
import { useGuardedPlan } from '../targets/plan-request.ts'
import { useReason } from './backup-actions.tsx'
import { FormDialog } from './form-dialog.tsx'
import type { Repository } from './model.ts'
import { ActionButton, type Refusals, SelectField } from './parts.tsx'

/**
 * The lifecycle of one backup repository record (ADR-0036): "Allow runs"
 * (`planBackupRepositoryOwnership`, adopted_observed to adopted_runs),
 * "Attest offline key" (`planBackupRepositoryOfflineKeyAttestation`, a
 * person's statement, never the key) and "Retire"
 * (`planBackupRepositoryRetirement`, the record leaves ExponetDB; nothing in
 * storage is deleted). Each is a form that creates a plan and opens its
 * review page. A retired repository has no action. `owned` is not offered:
 * the server refuses it until its capability exists.
 */
export function RepositoryLifecycle(props: {
  readonly repository: Repository
  readonly refusals: Refusals
}): ReactNode {
  if (props.repository.state === 'retired') {
    return (
      <p className="m-0 text-xs text-foreground-light" data-retired="">
        {t('wave9.repositoryLifecycle.retiredNote')}
      </p>
    )
  }
  return (
    <div className="flex flex-col items-start gap-2">
      {props.repository.ownership === 'adopted_observed' ? <AllowRuns {...props} /> : null}
      {props.repository.encryption.cipher === 'none' ? null : <AttestOfflineKey {...props} />}
      <RecordCheck {...props} />
      <RetireRepository {...props} />
    </div>
  )
}

function Acknowledge(props: {
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
  readonly children: ReactNode
}): ReactNode {
  const id = useId()
  return (
    <div className="flex items-start gap-2">
      <Checkbox
        id={id}
        checked={props.checked}
        onCheckedChange={(value) => props.onChange(value === true)}
      />
      <Label htmlFor={id} className="text-sm font-normal leading-snug">
        {props.children}
      </Label>
    </div>
  )
}

function AllowRuns(props: {
  readonly repository: Repository
  readonly refusals: Refusals
}): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const reason = useReason(props.refusals)
  const [open, setOpen] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  return (
    <>
      <ActionButton
        label={t('wave9.repositoryLifecycle.allowRuns')}
        disabledReason={reason('ownership', 'registry.manage')}
        onClick={() => {
          setAcknowledged(false)
          setOpen(true)
        }}
        data-action="repository-ownership"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('wave9.repositoryLifecycle.allowRuns.title')}
        description={t('wave9.repositoryLifecycle.allowRuns.body')}
        submitLabel={t('wave9.repositoryLifecycle.plan')}
        problem={acknowledged ? undefined : t('wave9.repositoryLifecycle.acknowledge.missing')}
        onFailure={(error) => props.refusals.record('ownership', error)}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planBackupRepositoryOwnership', {
              params: { repositoryId: props.repository.id },
              body: { to: 'adopted_runs', acknowledge: { hostConfigurationUnchanged: true } },
            }),
          )
        }
      >
        <Acknowledge checked={acknowledged} onChange={setAcknowledged}>
          {t('wave9.repositoryLifecycle.allowRuns.acknowledge')}
        </Acknowledge>
        <p className="m-0 text-xs text-foreground-light">
          {t('wave9.repositoryLifecycle.allowRuns.owned')}
        </p>
      </FormDialog>
    </>
  )
}

/** A run of 32 or more key characters with letters and digits: what the contract refuses as key-like. */
const KEY_LIKE_RUN = /[A-Za-z0-9+/=_-]{32,}/g

/** Whether a statement holds something that looks like a key or a passphrase (the server refuses it too). */
export function looksLikeKey(statement: string): boolean {
  return (statement.match(KEY_LIKE_RUN) ?? []).some(
    (run) => /[A-Za-z]/.test(run) && /[0-9]/.test(run),
  )
}

function AttestOfflineKey(props: {
  readonly repository: Repository
  readonly refusals: Refusals
}): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const reason = useReason(props.refusals)
  const id = useId()
  const [open, setOpen] = useState(false)
  const [statement, setStatement] = useState('')
  const problem =
    statement.trim().length === 0
      ? t('wave9.repositoryLifecycle.attest.empty')
      : statement.length > 500
        ? t('wave9.repositoryLifecycle.attest.long')
        : looksLikeKey(statement)
          ? t('wave9.repositoryLifecycle.attest.keyLike')
          : undefined
  const attested = props.repository.encryption.offlineCopyConfirmedAt !== null
  return (
    <>
      <ActionButton
        label={
          attested
            ? t('wave9.repositoryLifecycle.attest.again')
            : t('wave9.repositoryLifecycle.attest')
        }
        disabledReason={reason('attest', 'registry.manage')}
        onClick={() => {
          setStatement('')
          setOpen(true)
        }}
        data-action="repository-attest"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('wave9.repositoryLifecycle.attest.title')}
        description={t('wave9.repositoryLifecycle.attest.body')}
        submitLabel={t('wave9.repositoryLifecycle.plan')}
        problem={problem}
        onFailure={(error) => props.refusals.record('attest', error)}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planBackupRepositoryOfflineKeyAttestation', {
              params: { repositoryId: props.repository.id },
              body: { statement },
            }),
          )
        }
      >
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-statement`}>
            {t('wave9.repositoryLifecycle.attest.statement')}
          </Label>
          <Textarea
            id={`${id}-statement`}
            rows={3}
            maxLength={500}
            autoComplete="off"
            spellCheck={false}
            value={statement}
            onChange={(event) => setStatement(event.target.value)}
          />
          <p className="m-0 text-xs text-foreground-lighter">
            {t('wave9.repositoryLifecycle.attest.hint')}
          </p>
        </div>
      </FormDialog>
    </>
  )
}

/** Records a check a person made by hand: the deletion lock, or the encryption sub-keys. */
function RecordCheck(props: {
  readonly repository: Repository
  readonly refusals: Refusals
}): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const reason = useReason(props.refusals)
  const id = useId()
  const { repository } = props
  const subjects = [
    ...(repository.provider === 'posix' ? [] : (['deletion_lock'] as const)),
    // The engine's word wins over the declared cipher: it asks for the check only when encrypted.
    ...(repository.engine !== 'pgbackrest' ||
    (repository.encryption.cipher === 'none' &&
      repository.engineVersion.advisory !== 'subkey_check_missing' &&
      !(repository.checks ?? []).some((check) => check.subject === 'encryption_subkeys'))
      ? []
      : (['encryption_subkeys'] as const)),
  ]
  const [open, setOpen] = useState(false)
  const [chosen, setChosen] = useState<(typeof subjects)[number]>()
  const [outcome, setOutcome] = useState<'passed' | 'failed' | ''>('')
  const [at, setAt] = useState('')
  const [observed, setObserved] = useState('')
  const subject = chosen ?? subjects[0]
  if (subject === undefined) return null
  const checkedAt = new Date(at)
  const problem =
    outcome === ''
      ? t('wave9.handCheck.outcome.missing')
      : Number.isNaN(checkedAt.getTime()) || checkedAt.getTime() > Date.now()
        ? t('wave9.handCheck.at.missing')
        : observed.trim().length === 0
          ? t('wave9.handCheck.observed.missing')
          : looksLikeKey(observed)
            ? t('wave9.repositoryLifecycle.attest.keyLike')
            : undefined
  return (
    <>
      <ActionButton
        label={t('wave9.handCheck')}
        disabledReason={reason('check', 'registry.manage')}
        onClick={() => {
          setChosen(undefined)
          setOutcome('')
          setAt('')
          setObserved('')
          setOpen(true)
        }}
        data-action="repository-check"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('wave9.handCheck.title')}
        description={t('wave9.handCheck.body')}
        submitLabel={t('wave9.repositoryLifecycle.plan')}
        problem={problem}
        onFailure={(error) => props.refusals.record('check', error)}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planBackupRepositoryCheck', {
              params: { repositoryId: repository.id },
              body: {
                subject,
                outcome: outcome === 'failed' ? 'failed' : 'passed',
                checkedAt: checkedAt.toISOString(),
                observed,
              },
            }),
          )
        }
      >
        <SelectField
          label={t('wave9.handCheck.subject')}
          value={subject}
          options={subjects.map((value) => ({
            value,
            label: t(
              value === 'deletion_lock' ? 'wave9.handCheck.lock' : 'wave9.handCheck.subkeys',
            ),
          }))}
          onChange={(next) => {
            setChosen(next)
            // The result and the words belong to the other check.
            setOutcome('')
            setObserved('')
          }}
        />
        <p className="m-0 text-xs text-foreground-light" data-check-how={subject}>
          {t(
            subject === 'deletion_lock'
              ? 'wave9.handCheck.lock.how'
              : 'wave9.handCheck.subkeys.how',
          )}
        </p>
        <SelectField
          label={t('wave9.handCheck.outcome')}
          value={outcome}
          options={[
            { value: '', label: t('wave9.handCheck.outcome.choose') },
            {
              value: 'passed',
              label: t(
                subject === 'deletion_lock'
                  ? 'wave9.handCheck.lock.passed'
                  : 'wave9.handCheck.subkeys.passed',
              ),
            },
            {
              value: 'failed',
              label: t(
                subject === 'deletion_lock'
                  ? 'wave9.handCheck.lock.failed'
                  : 'wave9.handCheck.subkeys.failed',
              ),
            },
          ]}
          onChange={setOutcome}
        />
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-at`}>{t('wave9.handCheck.at')}</Label>
          <Input
            id={`${id}-at`}
            type="datetime-local"
            value={at}
            onChange={(event) => setAt(event.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-observed`}>{t('wave9.handCheck.observed')}</Label>
          <Textarea
            id={`${id}-observed`}
            rows={3}
            maxLength={500}
            autoComplete="off"
            spellCheck={false}
            value={observed}
            onChange={(event) => setObserved(event.target.value)}
          />
          <p className="m-0 text-xs text-foreground-lighter">
            {t('wave9.handCheck.observed.hint')}
          </p>
        </div>
      </FormDialog>
    </>
  )
}

function RetireRepository(props: {
  readonly repository: Repository
  readonly refusals: Refusals
}): ReactNode {
  const { client } = useApi()
  const createPlan = useGuardedPlan()
  const reason = useReason(props.refusals)
  const id = useId()
  const [open, setOpen] = useState(false)
  const [storageKept, setStorageKept] = useState(false)
  const [unprotected, setUnprotected] = useState(false)
  const [why, setWhy] = useState('')
  const problem =
    !storageKept || !unprotected
      ? t('wave9.repositoryLifecycle.acknowledge.missing')
      : why.length > 500
        ? t('wave9.repositoryLifecycle.retire.long')
        : undefined
  return (
    <>
      <ActionButton
        label={t('wave9.repositoryLifecycle.retire')}
        destructive
        disabledReason={reason('retire', 'registry.manage')}
        onClick={() => {
          setStorageKept(false)
          setUnprotected(false)
          setWhy('')
          setOpen(true)
        }}
        data-action="repository-retire"
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title={t('wave9.repositoryLifecycle.retire.title')}
        description={t('wave9.repositoryLifecycle.retire.body')}
        submitLabel={t('wave9.repositoryLifecycle.plan')}
        destructive
        problem={problem}
        onFailure={(error) => props.refusals.record('retire', error)}
        onSubmit={() =>
          createPlan(() =>
            client.operation('planBackupRepositoryRetirement', {
              params: { repositoryId: props.repository.id },
              body: {
                acknowledge: { storageKept: true, noLongerProtectedByExponetdb: true },
                ...(why.trim() === '' ? {} : { reason: why.trim() }),
              },
            }),
          )
        }
      >
        <Acknowledge checked={storageKept} onChange={setStorageKept}>
          {t('wave9.repositoryLifecycle.retire.storageKept')}
        </Acknowledge>
        <Acknowledge checked={unprotected} onChange={setUnprotected}>
          {t('wave9.repositoryLifecycle.retire.unprotected')}
        </Acknowledge>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-reason`}>{t('wave9.repositoryLifecycle.retire.reason')}</Label>
          <Textarea
            id={`${id}-reason`}
            rows={2}
            maxLength={500}
            value={why}
            onChange={(event) => setWhy(event.target.value)}
          />
          <p className="m-0 text-xs text-foreground-lighter">{t('audit.reason.warning')}</p>
        </div>
      </FormDialog>
    </>
  )
}
