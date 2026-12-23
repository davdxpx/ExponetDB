import { RESTORED_COPY_STEPS } from '@exponetdb/contracts'

/**
 * The lines about backups and restores on top of an MCP answer (tool-catalog.md §10a). Only server
 * facts, like every line of `server-lines.ts`: a value of another shape is left out.
 */

type Json = Record<string, unknown>
const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const TIME = /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/
const time = (v: unknown): string | undefined =>
  typeof v === 'string' && TIME.test(v) ? v : undefined

function windowOf(v: unknown): string | undefined {
  if (!isRecord(v)) return undefined
  const from = time(v['from'])
  const to = time(v['to'])
  return from === undefined || to === undefined ? undefined : `${from} to ${to}`
}

/** What a recovery can reach per repository, and that protection is a stricter question. */
export function windowLines(value: Json): string[] {
  const repositories = (Array.isArray(value['repositories']) ? value['repositories'] : []).filter(
    isRecord,
  )
  const windows = repositories.flatMap((r) => {
    const window = windowOf(r['recoverable'])
    const id = r['id']
    return window === undefined || typeof id !== 'string' || !/^bkr_[0-9A-Z]{26}$/.test(id)
      ? []
      : [`${id}: ${window}${r['provider'] === 'posix' ? ' (on a server)' : ''}`]
  })
  const protection = isRecord(value['protection']) ? value['protection'] : {}
  const counted = windowOf(protection['pitrWindow'])
  const known = repositories.some((r) => r['recoverable'] !== undefined)
  if (windows.length === 0) {
    return known
      ? [
          'No point in time is proven restorable: that needs a checked backup with unbroken WAL after it and a known time of the newest WAL (a refresh of the list records it). A single backup may still be restorable (restore_plan with its id).',
        ]
      : []
  }
  return [
    `A recovery can reach these times, by repository: ${windows.join('; ')}. The end is the last WAL copy the node reported. As last listed: reconciledAt says when.`,
    ...(counted === undefined
      ? [
          'pitrWindow, walWindow and no_verified_backup are about protection only: they count only copies away from the database server in a complete, recent list. null there does not mean that nothing can be restored.',
        ]
      : []),
  ]
}

/** What the drill state and the measured time do not say by themselves. */
export function drillLines(value: Json): string[] {
  const protection = isRecord(value['protection']) ? value['protection'] : {}
  const drill = isRecord(protection['drill']) ? protection['drill'] : {}
  const rto = isRecord(protection['rto']) ? protection['rto'] : {}
  const passed = time(drill['lastPassedAt'])
  return [
    ...(Array.isArray(protection['reasons']) &&
    protection['reasons'].includes('drill_cadence_missing') &&
    drill['state'] === 'overdue' &&
    drill['cadenceDays'] === null &&
    passed !== undefined
      ? [
          `The last restore drill passed at ${passed}. It reads overdue only because no policy says how often one is due.`,
        ]
      : []),
    ...(typeof rto['measuredSeconds'] === 'number'
      ? [
          `The RTO of ${rto['measuredSeconds']} s is how long the restore of that drill took, not how long an outage lasts: finding the cause, the approval and bringing the data back come on top.`,
        ]
      : []),
  ]
}

/** How much is not in the copy, and what that is not. */
export function missingLine(bound: string | undefined, seconds: number): string {
  const span =
    bound === 'exact'
      ? `what was written in the ${seconds} seconds since then is not in it`
      : bound === 'at_least'
        ? `what was written since then, at most ${seconds} seconds, is not in it`
        : `${seconds} seconds have passed since then; that is no upper bound of what is not in it`
  return `${span}. This is not the size of the damage: the running database still has what was written since, except what was changed or deleted there.`
}

/** What follows a recovery, for the person who does it. */
export const restoredCopyLine = (): string =>
  `After the recovery, for your human: ${RESTORED_COPY_STEPS.map((s, i) => `(${i + 1}) ${s}`).join(' ')}`

/** For a time outside the window: what can be reached instead. */
export function refusedWindow(details: unknown): string | undefined {
  if (!isRecord(details) || details['reason'] !== 'point_in_time_outside_window') return undefined
  if (details['window'] === null) return 'No point in time is proven restorable in this repository.'
  const window = windowOf(details['window'])
  return window === undefined ? undefined : `A recovery can reach ${window}.`
}
