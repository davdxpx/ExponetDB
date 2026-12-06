import { Label, Textarea } from '@exponetdb/ui'
import { type ReactNode, useId, useState } from 'react'
import { t } from '../../lib/i18n/i18n.ts'
import { ROLLBACK_SAFETIES, type RollbackDraft, type RollbackSafety } from './sql-model.ts'

/** What the form holds about a `down.sql`; `enabled` false means the bundle carries none. */
export interface RollbackState {
  readonly enabled: boolean
  readonly downSql: string
  readonly safety: RollbackSafety | undefined
  readonly notes: string
}

/** The form's state, started from a stored bundle's rollback when there is one. */
export function useRollbackState(
  initial?: { readonly downSql: string; readonly rollback: RollbackDraft | undefined } | undefined,
): [RollbackState, (next: Partial<RollbackState>) => void] {
  const [state, setState] = useState<RollbackState>(() =>
    initial === undefined || initial.rollback === undefined
      ? { enabled: false, downSql: '', safety: undefined, notes: '' }
      : {
          enabled: true,
          downSql: initial.downSql,
          safety: initial.rollback.safety,
          notes: initial.rollback.notes,
        },
  )
  return [state, (next) => setState((previous) => ({ ...previous, ...next }))]
}

/**
 * What the bundle sends: `down.sql` and the manifest's rollback block, or nothing. `incomplete`
 * when the rollback is switched on but has no statements or no declared safety.
 */
export function rollbackOutcome(
  state: RollbackState,
):
  | { readonly kind: 'none' }
  | { readonly kind: 'incomplete' }
  | { readonly kind: 'ready'; readonly downSql: string; readonly rollback: RollbackDraft } {
  if (!state.enabled) return { kind: 'none' }
  if (state.downSql.trim().length === 0 || state.safety === undefined) return { kind: 'incomplete' }
  return {
    kind: 'ready',
    downSql: state.downSql,
    rollback: { safety: state.safety, notes: state.notes.trim() },
  }
}

const SAFETY_TEXT: Readonly<Record<RollbackSafety, () => string>> = {
  safe: () => t('rollbackDraft.safety.safe'),
  lossy: () => t('rollbackDraft.safety.lossy'),
  unsafe: () => t('rollbackDraft.safety.unsafe'),
}

/**
 * The optional `down.sql` of a draft or a revision (UXT-1 round 2 N-04): a switch, the script,
 * its declared safety (required by the manifest schema, worded as failure-and-recovery.md §3)
 * and notes for the approver. The texts say what the CLI and the documents say: it never runs by
 * itself, running it is its own plan, a follow-up migration is the preferred fix.
 */
export function RollbackFields(props: {
  readonly state: RollbackState
  readonly onChange: (next: Partial<RollbackState>) => void
}): ReactNode {
  const id = useId()
  const { state, onChange } = props
  return (
    <div className="flex flex-col gap-2" data-rollback-fields="">
      <label className="flex items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          checked={state.enabled}
          onChange={(event) => onChange({ enabled: event.target.checked })}
        />
        {t('rollbackDraft.include')}
      </label>
      <p className="m-0 text-xs text-foreground-lighter">{t('rollbackDraft.intro')}</p>
      {state.enabled ? (
        <div className="flex flex-col gap-3 border-l-2 border-default pl-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-down`}>{t('rollbackDraft.label')}</Label>
            <Textarea
              id={`${id}-down`}
              className="font-mono text-xs"
              rows={6}
              spellCheck={false}
              value={state.downSql}
              aria-describedby={`${id}-down-hint`}
              onChange={(event) => onChange({ downSql: event.target.value })}
            />
            <p id={`${id}-down-hint`} className="m-0 text-xs text-foreground-lighter">
              {t('rollbackDraft.empty')}
            </p>
          </div>
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 text-sm font-medium">{t('rollbackDraft.safety')}</legend>
            {ROLLBACK_SAFETIES.map((safety) => (
              <label key={safety} className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name={`${id}-safety`}
                  value={safety}
                  checked={state.safety === safety}
                  onChange={() => onChange({ safety })}
                  className="mt-1"
                />
                <span data-safety={safety}>{SAFETY_TEXT[safety]()}</span>
              </label>
            ))}
            <p className="m-0 text-xs text-foreground-lighter">{t('rollbackDraft.safetyNote')}</p>
          </fieldset>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-notes`}>{t('rollbackDraft.notes')}</Label>
            <Textarea
              id={`${id}-notes`}
              rows={2}
              value={state.notes}
              aria-describedby={`${id}-notes-hint`}
              onChange={(event) => onChange({ notes: event.target.value })}
            />
            <p id={`${id}-notes-hint`} className="m-0 text-xs text-foreground-lighter">
              {t('rollbackDraft.notesHint')}
            </p>
          </div>
        </div>
      ) : null}
    </div>
  )
}
