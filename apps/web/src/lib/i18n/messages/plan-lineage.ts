/**
 * Messages of the lineage difference of a migration plan (`src/features/plans/plan-lineage.tsx`,
 * MIG F-12): the migrations the evidence target and this target do not share.
 */
export const planLineageMessages = {
  'planLineage.title': 'Lineage difference',
  'planLineage.description':
    'This target and its evidence target have diverged before these migrations: their ledgers differ.',
  'planLineage.missingHere': 'Applied on the evidence target but not on this target:',
  'planLineage.onlyHere': 'Applied on this target only:',
  'planLineage.compare': 'Compare the environments in the promotion view',
  'planLineage.migration': 'Migration',
} as const satisfies Readonly<Record<string, string>>
