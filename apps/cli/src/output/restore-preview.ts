import {
  RECOVERY_NOT_ACTIVATED,
  RESTORED_COPY_STEPS,
  RestorePreviewSchema,
  recoveryNotActivated,
} from '@exponetdb/contracts'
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
  last_known:
    'the end of the archive. Its time is that of the last WAL copy the node reported: the data can be older, and the repository can hold later WAL',
  at_least: 'the end of the backup; how far the archive leads beyond it is not measured',
}
const SPAN: Readonly<Record<string, string>> = {
  last_known: 'since the last known copy ',
  at_least: 'at most ',
}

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

/** A time without fractions: a field is cut at the width of the terminal. */
const at = (iso: string | null) => (iso === null ? 'never' : iso.replace(/\.\d+Z$/, 'Z'))

export function restorePreviewBlocks(p: RestorePreview): Block[] {
  const { migrations, changes, otherMigrations, since } = p.recorded
  const { reaches, missing, archive, backup } = p
  const more = (shown: number, total: number) => (total > shown ? ` (newest ${shown} shown)` : '')
  return [
    {
      kind: 'fields',
      rows: [
        ['Copy reaches', at(reaches.at)],
        [
          'Written since then',
          `${SPAN[reaches.bound] ?? ''}${seconds(missing.seconds)}, growing (at ${at(p.calculatedAt)})`,
        ],
        [
          'Clock difference',
          missing.uncertaintySeconds === null
            ? 'not measured'
            : `up to ${seconds(missing.uncertaintySeconds)}`,
        ],
        [
          'Last known WAL copy',
          archive.lastCopyAt === null ? 'not measured' : at(archive.lastCopyAt),
        ],
        ['Archive listed', at(archive.listedAt)],
        [
          'Archiving',
          archive.failing === null
            ? 'not known'
            : `${archive.failing ? 'FAILING' : 'working'} when checked ${at(archive.checkedAt)}`,
        ],
        [
          'Selectable times',
          p.window === null ? 'none proven' : `${at(p.window.from)} to ${at(p.window.to)}`,
        ],
        ['From backup', `${backup.id}, ${at(backup.finishedAt)}`],
        ['Changes listed since', at(since)],
        ['Migrations', `${migrations.total}${more(migrations.items.length, migrations.total)}`],
        ['Ledger read', at(migrations.observedAt)],
        ['Other changes', `${changes.total}${more(changes.items.length, changes.total)}`],
        ['Other databases', `${p.otherDatabases} registered in the same cluster`],
        [
          'Their migrations',
          `${otherMigrations.total}${otherMigrations.unread > 0 ? `, ${otherMigrations.unread} never read` : ''}`,
        ],
        [
          'Duration',
          p.duration === null
            ? 'not measured (no counted drill passed)'
            : `${seconds(p.duration.seconds)} in the drill of ${at(p.duration.drillAt)}`,
        ],
      ],
    },
    {
      kind: 'text',
      lines: [
        `The copy reaches ${REACHES[reaches.bound] ?? clean(reaches.bound)}.`,
        ...(reaches.bound === 'exact' ? [] : ['It may hold some of the changes listed here.']),
        ...(backup.verification === 'passed'
          ? []
          : ['The files of the backup are not checked: a recovery is denied until they are.']),
        'The whole cluster goes back, also databases ExponetDB does not know.',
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
        'What was written since then is not in the copy. It is not the size of the damage: the running',
        'database still has it, except what was changed or deleted there. That database is not touched;',
        'the span is lost only if the copy is used in its place.',
      ],
    },
    {
      kind: 'text',
      lines: [
        'After the recovery, to bring lost rows back:',
        ...RESTORED_COPY_STEPS.map((step, i) => `  ${i + 1}. ${step}`),
      ],
    },
  ]
}

/** The preview a recovery plan stores (older plans have none). */
export function storedPreviewBlocks(p: PlanView): Block[] {
  const analysis = p.kind === 'restore.execute' ? p.change?.analysis : undefined
  if (typeof analysis !== 'object' || analysis === null || !('preview' in analysis)) return []
  const stored = RestorePreviewSchema.safeParse(analysis['preview'])
  return stored.success
    ? [
        ...restorePreviewBlocks(stored.data),
        ...(recoveryNotActivated(p.kind, analysis)
          ? [{ kind: 'text', lines: [RECOVERY_NOT_ACTIVATED], tone: 'warn' } as const]
          : []),
      ]
    : [
        {
          kind: 'text',
          lines: ['The stored preview of what would be missing cannot be read.'],
          tone: 'warn',
        },
      ]
}
