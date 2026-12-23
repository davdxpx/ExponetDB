/**
 * The `t()` calls whose argument the analysis cannot classify (`classifiable` in
 * `route-keys.ts`), per module with their number and why their keys are still visible to it.
 * A new unclassifiable call fails `catalog-chunks.test.ts` until it is listed here with a reason
 * (REV-WEB-CATALOG-SPLIT F-4).
 */
export const DYNAMIC_KEY_CALLS: Readonly<
  Record<string, { readonly calls: number; readonly reason: string }>
> = {
  'src/features/database-access/differences.tsx': {
    calls: 2,
    reason: 'two arrays of key literals in this module mapped to the lines of the answer',
  },
  'src/features/credentials/credentials-page.tsx': {
    calls: 2,
    reason:
      'an array of key literals in this module mapped to list items (the offline hand-over steps)',
  },
  'src/features/break-glass/model.ts': {
    calls: 1,
    reason:
      'a key looked up in a literal key map of this module (RULE_KEYS), with a key-literal fallback',
  },
  'src/app/title.ts': {
    calls: 1,
    reason: 'the route titles: staticData.title key literals of the route files',
  },
  'src/features/account/account-model.ts': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (USE_CLASS)',
  },
  'src/features/activity/change-row.tsx': {
    calls: 3,
    reason:
      'keys from the key maps of changes/model.ts (APPLY_TEXT, VERIFICATION_TEXT, stateTextKey)',
  },
  'src/features/activity/timeline-section.tsx': {
    calls: 5,
    reason:
      'keys looked up in the literal key maps of this module (FILTERS, EMPTY, SEVERITY, ENDED, UNWELL), the names of the reads (key literals of use-timeline.ts) and a helper whose literal keys the analysis reaches (gapCauseKey)',
  },
  'src/features/activity/use-timeline.ts': {
    calls: 1,
    reason: 'the name of a source: key literals of the list of sources in this module',
  },
  'src/features/approvals/approvals-page.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (CLIENTS)',
  },
  'src/features/audit/chain-panel.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (BROKEN)',
  },
  'src/features/audit/filter-form.tsx': {
    calls: 4,
    reason:
      'fields of the TEXT_FILTERS table of key literals in this module, and a MessageKey prop',
  },
  'src/features/changes/changes-page.tsx': {
    calls: 3,
    reason: 'fields of the entry and link tables of key literals in this module',
  },
  'src/features/changes/operation-actions.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module',
  },
  'src/features/changes/operation-page.tsx': {
    calls: 8,
    reason:
      'a key looked up in a literal key map of this module (NEXT_ACTIONS, VIA), errorReasonTextKey (OPERATION_ERROR_REASON_TEXT in changes/model.ts) and sqlstateMeaning from plans/sqlstate.ts, which hold their key literals',
  },
  'src/features/changes/operations-page.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (STATE_TEXT)',
  },
  'src/features/configuration/lifecycle-section.tsx': {
    calls: 4,
    reason: 'a key looked up in a literal key map of this module (STATE_WORDS, TEXT)',
  },
  'src/features/connect/connect-page.tsx': {
    calls: 5,
    reason: 'fields of the guide step and block tables of key literals in this module',
  },
  'src/features/connect/target-connect-sheet.tsx': {
    calls: 2,
    reason: 'fields of the step tables of key literals in this module',
  },
  'src/features/connections/attention-strip.tsx': {
    calls: 2,
    reason: 'a key looked up in a literal key map of this module (CONDITION_LABELS)',
  },
  'src/features/drift/last-check.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (STATUS_NOTE)',
  },
  'src/features/enrollment/enrollment-page.tsx': {
    calls: 1,
    reason:
      'a MessageKey parameter or field; the key literals are at its callers, which the analysis reaches',
  },
  'src/features/fleet/control-plane-parts.tsx': {
    calls: 1,
    reason: 'a key looked up in the literal key map of this module (SOURCES)',
  },
  'src/features/fleet/operation-words.ts': {
    calls: 2,
    reason: 'a key looked up in the literal key maps of this module (KINDS, FAMILIES)',
  },
  'src/features/fleet/recent-changes.tsx': {
    calls: 1,
    reason: 'a key returned by a helper whose literal keys the analysis reaches (stateTextKey)',
  },
  'src/features/fleet/verdict.ts': {
    calls: 4,
    reason:
      'key literals of this module: the maps COMPONENTS and REASONS, and MessageKey parameters whose callers are here',
  },
  'src/features/fleet/work-queue.tsx': {
    calls: 1,
    reason: 'a key returned by a helper whose literal keys the analysis reaches (stateTextKey)',
  },
  'src/features/infrastructure/endpoint-fields.tsx': {
    calls: 1,
    reason:
      'a MessageKey parameter or field; the key literals are at its callers, which the analysis reaches',
  },
  'src/features/infrastructure/enrollment.tsx': {
    calls: 1,
    reason:
      'a key returned by a helper whose literal keys the analysis reaches (errorTextKey, the error-code messages)',
  },
  'src/features/infrastructure/retirement.tsx': {
    calls: 1,
    reason:
      'a MessageKey parameter or field; the key literals are at its callers, which the analysis reaches',
  },
  'src/features/infrastructure/server-answer.tsx': {
    calls: 2,
    reason:
      'the sentence and the causes of an answer; their literal keys are in server-answer-model.ts, which the analysis reaches',
  },
  'src/features/migrations/bundle-sheet.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (the tables passed to its lookup)',
  },
  'src/features/migrations/legacy-import.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (STATE_LABELS, cast)',
  },
  'src/features/migrations/migrations-page.tsx': {
    calls: 1,
    reason: 'fields of the view table of key literals in this module',
  },
  'src/features/plans/failure.ts': {
    calls: 2,
    reason:
      'template keys with literal prefixes (refusal.reason., refusal.field.), checked with isMessageKey',
  },
  'src/features/plans/plan-heading.tsx': {
    calls: 6,
    reason:
      'a key looked up in a literal key map of this module (PLAN_STATES, the title table of titleOf) and MessageKey fields',
  },
  'src/features/plans/plan-list.tsx': {
    calls: 2,
    reason: 'a key looked up in a literal key map of this module (STATE_TEXT)',
  },
  'src/features/projects/project-environments.tsx': {
    calls: 1,
    reason:
      'a key returned by a helper whose literal keys the analysis reaches (lifecycleLabelKey)',
  },
  'src/features/schema/object-actions.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (QUERY_LABEL)',
  },
  'src/features/schema/object-detail.tsx': {
    calls: 1,
    reason: 'a conditional between key literals',
  },
  'src/features/schema/schema-page.tsx': {
    calls: 5,
    reason:
      'a key looked up in a literal key map of this module (kindPlan, kindTitle, CLASS_LABEL)',
  },
  'src/features/search/search-menu.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (OBJECT_KINDS)',
  },
  'src/features/sql/side-panel.tsx': {
    calls: 2,
    reason: 'fields of the SQL templates, whose key literals are in sql/templates.ts',
  },
  'src/features/step-up/step-up-page.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (ACTIONS)',
  },
  'src/features/target-overview/answer.tsx': {
    calls: 3,
    reason:
      'the key of the answer and of the backup line, literals of this module (BY_STATE, answerOf, PROTECTION_TEXT), and the key of a condition from conditionKey',
  },
  'src/features/target-overview/health-block.tsx': {
    calls: 1,
    reason: 'a key returned by a helper whose literal keys the analysis reaches (conditionKey)',
  },
  'src/features/target-overview/hero.tsx': {
    calls: 1,
    reason:
      'a key returned by a helper whose literal keys the analysis reaches (lifecycleLabelKey)',
  },
  'src/features/target/context-bar.tsx': {
    calls: 1,
    reason:
      'a key returned by a helper whose literal keys the analysis reaches (lifecycleLabelKey)',
  },
  'src/features/target/database-choices.tsx': {
    calls: 1,
    reason:
      'a key returned by a helper whose literal keys the analysis reaches (lifecycleLabelKey)',
  },
  'src/features/target/named-states.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (UNKNOWN_REASONS)',
  },
  'src/features/target/phrases.ts': {
    calls: 1,
    reason:
      'a MessageKey parameter or field; the key literals are at its callers, which the analysis reaches (nounPhrase)',
  },
  'src/features/targets/phrase.ts': {
    calls: 1,
    reason:
      'a MessageKey parameter or field; the key literals are at its callers, which the analysis reaches (phrase)',
  },
  'src/features/targets/targets-page.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (STATE_TEXT)',
  },
  'src/features/wave9/activity-page.tsx': {
    calls: 1,
    reason: 'one of three literal keys, chosen by the state of a point (why a value is missing)',
  },
  'src/features/wave9/global-backups-page.tsx': {
    calls: 1,
    reason: 'a key returned by a helper whose literal keys the analysis reaches (reasonKey)',
  },
  'src/features/wave9/history-parts.tsx': {
    calls: 4,
    reason:
      'a key looked up in a literal key map of this module (RANGE_KEYS, HISTORY_SAMPLING_KEYS)',
  },
  'src/features/wave9/parts.tsx': {
    calls: 1,
    reason: 'a key looked up in a literal key map of this module (LOCK_KEYS)',
  },
  'src/features/wave9/protection.tsx': {
    calls: 1,
    reason: 'a key returned by a helper whose literal keys the analysis reaches (reasonKey)',
  },
  'src/features/wave9/restore-preview.tsx': {
    calls: 2,
    reason: 'keys of literal maps and lists of this module (keyOf, STEP_KEYS)',
  },
}
