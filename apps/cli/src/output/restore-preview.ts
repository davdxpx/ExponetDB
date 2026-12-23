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
  exact: '(the time asked for)',
  at_most: '(where the archive ended when it was last read)',
  at_least: '(the end of the backup; how far the archive leads beyond it is not measured)',
}

const NOT_KNOWN: Readonly<Record<string, string>> = {
  changed_rows: 'which rows were added, changed or deleted since then (ExponetDB reads no data)',
  changes_outside_exponetdb:
    'anything done without ExponetDB: tables, extensions, roles or databases created or removed',
  archive_end_time: 'when the newest archived WAL was written (refresh the backup list)',
  replay_past_gap: 'how far the replay gets: WAL is missing after the backup',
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
        ['Copy reaches', `${p.reaches.at} ${REACHES[p.reaches.bound] ?? `(${p.reaches.bound})`}`],
        [
          'Missing since then',
          `${p.reaches.bound === 'at_least' ? 'up to ' : ''}${seconds(p.missing.seconds)} at ${p.calculatedAt}, growing (${uncertain})`,
        ],
        [
          'In no backup yet',
          p.notArchived === null
            ? 'unknown (the time of the newest archived WAL was never measured)'
            : `what was written since ${p.notArchived.since} (${seconds(p.notArchived.seconds)}); archive read ${p.archive.observedAt ?? 'never'}`,
        ],
        [
          'Selectable times',
          p.window === null ? 'none proven' : `${p.window.from} to ${p.window.to}`,
        ],
        [
          'From backup',
          `${p.backup.id}, finished ${p.backup.finishedAt}, ${p.backup.verification}`,
        ],
        [
          'Migrations in the span',
          `${migrations.total}${more(migrations.items.length, migrations.total)}; ledger read ${migrations.observedAt ?? 'never'}`,
        ],
        ['Other databases', `${p.otherDatabases} in the same cluster go back too`],
        ['Their migrations', String(otherMigrations)],
        ['Other changes', `${changes.total}${more(changes.items.length, changes.total)}`],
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
              ...changes.items.map((c) => [c.kind, `${c.applyOutcome} (${c.operationId})`, c.at]),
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
  return restorePreviewBlocks(analysis['preview'] as unknown as RestorePreview)
}
