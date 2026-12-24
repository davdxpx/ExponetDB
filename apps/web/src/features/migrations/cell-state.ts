import type { MigrationStream } from '@exponetdb/sdk/operations'

type StreamBundle = MigrationStream['bundles'][number]
type StreamCell = StreamBundle['states'][number]

/**
 * The state of one migration on one environment as the pages show it: the stream's own, and two
 * the stream says beside it.
 *
 * - `discarded`: never to be applied, and not applied there. Whatever else an environment holds
 *   (applied, failed, reverted, not known) stays what is shown.
 * - `covered`: applied, and checked by the run of the baseline that covers it. Not `verified`:
 *   production takes no evidence from it.
 */
export function shownState(
  bundle: Pick<StreamBundle, 'discardedAt'>,
  cell: Pick<StreamCell, 'state' | 'checksumMatches' | 'verification'>,
): string {
  if (cell.state === 'not_applied' && bundle.discardedAt !== undefined) return 'discarded'
  const check = cell.verification
  const covered =
    cell.state === 'applied' &&
    cell.checksumMatches === true &&
    check?.via !== undefined &&
    check.status === 'passed'
  return covered ? 'covered' : cell.state
}
