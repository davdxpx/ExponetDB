import { RestorePreviewSchema } from '@exponetdb/contracts'
import type { PlanView, RestorePreview } from '@exponetdb/sdk'
import { seconds } from './format.ts'
import type { Block } from './model.ts'
import { clean } from './text.ts'

/**
 * What a recovery would leave out, as the server measured it (restore.md §2). The words follow the
 * facts: a point only bounded by the last reading is never shown as exact, and what nobody knows is
 * named. The approver reads the same from the stored plan.
 */
const REACHES: Readonly<Record<string, string>> = {
  exact: 'the time asked for; a recovery that cannot reach it fails',
  at_most:
    'when the newest listed WAL file was copied; its data can be older, and WAL archived since leads further',
  at_least: 'the end of the backup; how far the archive leads beyond it is not measured',
}
const SPAN: Readonly<Record<string, string>> = { at_most: 'at least ', at_least: 'at most ' }

const NOT_KNOWN: Readonly<Record<string, string>> = {
  changed_rows: 'which rows were added, changed or deleted since then (ExponetDB reads no data)',
  changes_outside_exponetdb:
    'anything done without ExponetDB: tables, extensions, roles or databases created or removed',
  archive_backlog:
    'whether archiving was behind: then the archive ends earlier than the time its newest file was copied',
  archive_end_time: 'when the newest archived WAL was copied (refresh the backup list)',
  replay_past_gap:
    'how far the copy gets: WAL is missing after the backup began; if the backup itself needs it, no copy can be made',
  archive_gaps: 'whether WAL is missing after the backup: the node could not list it',
  other_ledgers: 'the migrations of other databases of the cluster whose ledger was never read',
}

export function restorePreviewBlocks(p: RestorePreview): Block[] {
  const { migrations, changes, otherMigrations } = p.recorded
  const uncertain =
    p.missing.uncertaintySeconds === null
      ? 'clock difference not measured'
      : `clocks differ by up to ${seconds(p.missing.uncertaintySeconds)}`
  const more = (shown: number, total: number) => (total > shown ? ` (newest ${shown} shown)` : '')
  return [
    {
      kind: 'fields',
      rows: [
        ['Copy reaches', `${p.reaches.at} (${REACHES[p.reaches.bound] ?? p.reaches.bound})`],
        [
          'Missing since then',
          `${SPAN[p.reaches.bound] ?? ''}${seconds(p.missing.seconds)} at ${p.calculatedAt}, growing (${uncertain})`,
        ],
        [
          'Not in this repository',
          p.notArchived === null
            ? 'unknown (the time of the newest archived WAL was never measured)'
            : `anything known to be written after ${p.notArchived.since} (${seconds(p.notArchived.seconds)}); listed ${p.archive.listedAt ?? 'never'}`,
        ],
        [
          'Archiving',
          p.archive.failing === null
            ? 'not known'
            : `${p.archive.failing ? 'FAILING' : 'working'} when checked ${p.archive.checkedAt ?? 'at an unknown time'}`,
        ],
        [
          'Selectable times',
          p.window === null ? 'none proven' : `${p.window.from} to ${p.window.to}`,
        ],
        [
          'From backup',
          `${p.backup.id}, finished ${p.backup.finishedAt}, ${p.backup.verification === 'passed' ? 'files checked' : 'files NOT checked: a recovery from it is denied until they are'}`,
        ],
        [
          p.reaches.bound === 'exact' ? 'Recorded after it' : 'Recorded since the backup',
          p.reaches.bound === 'exact'
            ? `since ${p.recorded.since}`
            : `since ${p.recorded.since}; the copy may hold some of it`,
        ],
        [
          'Migrations',
          `${migrations.total}${more(migrations.items.length, migrations.total)}; ledger read ${migrations.observedAt ?? 'never'}`,
        ],
        ['Other changes', `${changes.total}${more(changes.items.length, changes.total)}`],
        [
          'Other databases',
          `${p.otherDatabases} registered in the same cluster go back too; migrations in them: ${otherMigrations.total}${otherMigrations.unread > 0 ? `, ${otherMigrations.unread} never read` : ''}`,
        ],
        [
          'Duration',
          p.duration === null
            ? 'not measured (no counted drill passed)'
            : `${seconds(p.duration.seconds)} in the drill of ${p.duration.drillAt ?? 'an unknown time'}`,
        ],
      ],
    },
    ...(migrations.items.length === 0 && changes.items.length === 0
      ? []
      : [
          {
            kind: 'table' as const,
            columns: [{ title: 'RECORDED' }, { title: 'WHAT' }, { title: 'AT' }],
            rows: [
              ...migrations.items.map((m) => [`migration ${m.change}`, clean(m.name), m.at]),
              ...changes.items.map((c) => [c.kind, `${c.outcome} (${c.operationId})`, c.at]),
            ],
          },
        ]),
    {
      kind: 'text',
      lines: ['Not known:', ...p.notKnown.map((code) => `  - ${NOT_KNOWN[code] ?? clean(code)}`)],
      tone: 'warn',
    },
    {
      kind: 'text',
      lines: [
        'The running database is not touched. The span is lost only if the copy is used in its place.',
      ],
    },
  ]
}

/** The preview a recovery plan stores (older plans have none). */
export function storedPreviewBlocks(p: PlanView): Block[] {
  const analysis = p.kind === 'restore.execute' ? p.change?.analysis : undefined
  if (typeof analysis !== 'object' || analysis === null || !('preview' in analysis)) return []
  const stored = RestorePreviewSchema.safeParse(analysis['preview'])
  return stored.success ? restorePreviewBlocks(stored.data) : []
}
