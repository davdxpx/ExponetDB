import {
  AlertTriangle,
  Check as CheckMark,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  Database,
  DatabaseBackup,
  GitCompareArrows,
  Loader2,
  type LucideIcon,
  Server,
  ShieldAlert,
} from '@exponetdb/icons'
import { cn } from '@exponetdb/ui'
import { ObservedTime, useLinkComponent, useResolvedNow } from '@exponetdb/ui-patterns'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useApi } from '../../lib/api/context.tsx'
import { type MessageKey, t } from '../../lib/i18n/i18n.ts'
import { toReadable } from '../../lib/query/readable.ts'
import { useMe } from '../../lib/session/guard.tsx'
import { holdsAt } from '../../lib/session/holds-at.ts'
import { holds } from '../access/fields.tsx'
import { overviewCountsQuery } from '../wave9/keys.ts'
import { controlPlaneQuery, fleetQuery, looseEndsQuery } from './keys.ts'
import { type Area, type Check, checks, type Level, verdictOf } from './verdict.ts'

const LEVEL_ICON: Readonly<Record<Level, LucideIcon>> = {
  problem: CircleAlert,
  attention: AlertTriangle,
  unknown: CircleHelp,
  loading: Loader2,
  ok: CheckMark,
}

/** The word a screen reader hears for the icon: the state is never color or shape alone. */
const LEVEL_WORD: Readonly<Record<Level, MessageKey>> = {
  problem: 'verdict.level.problem',
  attention: 'verdict.level.attention',
  unknown: 'verdict.level.unknown',
  loading: 'verdict.level.loading',
  ok: 'verdict.level.ok',
}

const INK: Readonly<Record<Level, string>> = {
  problem: 'text-destructive',
  attention: 'text-warning-600',
  unknown: 'text-foreground-light',
  loading: 'text-foreground-lighter',
  ok: 'text-success-600',
}

const SEAL: Readonly<Record<Level, string>> = {
  problem: 'bg-state-unhealthy text-state-unhealthy-foreground',
  attention: 'bg-state-degraded text-state-degraded-foreground',
  unknown: 'bg-state-unknown text-state-unknown-foreground',
  loading: 'bg-surface-300 text-foreground-lighter',
  ok: 'bg-state-healthy text-state-healthy-foreground',
}

const WASH: Readonly<Record<Level, string>> = {
  problem: 'bg-destructive/6',
  attention: 'bg-warning/6',
  unknown: 'bg-surface-200/50',
  loading: 'bg-surface-200/50',
  ok: 'bg-success/6',
}

const AREA_ICON: Readonly<Record<Area, LucideIcon>> = {
  databases: Database,
  backups: DatabaseBackup,
  changes: GitCompareArrows,
  findings: ShieldAlert,
  exponetdb: Server,
}

const AREA_NAME: Readonly<Record<Area, MessageKey>> = {
  databases: 'verdict.area.databases',
  backups: 'verdict.area.backups',
  changes: 'verdict.area.changes',
  findings: 'verdict.area.findings',
  exponetdb: 'verdict.area.exponetdb',
}

/** The permissions that read the changes of every kind (`readPermissionOfKind` of the contracts). */
const CHANGE_READS = [
  'targets.read',
  'migrations.read',
  'nodes.read',
  'access.read',
  'backups.read',
  'diagnostics.read',
  'schema.read',
] as const

function useAreas(): readonly Check[] {
  const { client } = useApi()
  const me = useMe()
  const mayReadHealth = holds(me, 'nodes.read')
  const now = useResolvedNow()
  const fleet = useQuery(fleetQuery(client))
  const backups = useQuery(overviewCountsQuery(client))
  const looseEnds = useQuery(looseEndsQuery(client))
  const health = useQuery({ ...controlPlaneQuery(client), enabled: mayReadHealth })
  return checks(
    {
      fleet: toReadable(fleet),
      backups: toReadable(backups),
      looseEnds: toReadable(looseEnds),
      controlPlane: mayReadHealth ? toReadable(health) : 'not_permitted',
      seesEveryChange: CHANGE_READS.every((permission) => holdsAt(me, permission, {})),
    },
    now,
  )
}

/**
 * What needs a person while no database is connected, beside the first steps: only the areas with
 * a problem or something worth a look, without an answer, because there is nothing to answer for.
 */
export function OpenPoints(): ReactNode {
  const open = useAreas().filter((area) => area.level === 'problem' || area.level === 'attention')
  if (open.length === 0) return null
  return (
    <section aria-labelledby="open-points" className="flex min-w-0 flex-col gap-3">
      <h2 id="open-points" className="m-0 text-base font-medium">
        {t('verdict.open')}
      </h2>
      <ul
        aria-labelledby="open-points"
        className="m-0 flex list-none flex-col overflow-hidden rounded-xl border bg-surface-100 p-0 shadow-xs"
      >
        {open.map((area) => (
          <AreaRow key={area.area} check={area} />
        ))}
      </ul>
    </section>
  )
}

/**
 * The top of the overview: "is everything all right?" in one sentence, and beside it the five
 * areas the sentence rests on, each with what was measured and a link to its page. The sentence
 * is good only when all five were read now and are good (`verdict.ts`); what could not be read
 * says so on its own line and never turns green.
 */
export function VerdictCard(): ReactNode {
  const areas = useAreas()
  const verdict = verdictOf(areas)
  const Icon = LEVEL_ICON[verdict.level]
  return (
    <section
      aria-labelledby="verdict"
      data-verdict={verdict.level}
      className="grid grid-cols-[minmax(0,1fr)] overflow-hidden rounded-xl border bg-surface-100 shadow-xs lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]"
    >
      <div
        className={cn(
          'flex flex-row items-start gap-4 border-b p-5 sm:p-7 lg:flex-col lg:justify-center lg:gap-6 lg:border-r lg:border-b-0 lg:p-9',
          WASH[verdict.level],
        )}
      >
        <span
          className={cn(
            'flex size-11 shrink-0 items-center justify-center rounded-full lg:size-14',
            SEAL[verdict.level],
          )}
        >
          <Icon
            aria-hidden="true"
            strokeWidth={2.25}
            className={cn(
              'size-6 lg:size-7',
              verdict.level === 'loading' && 'animate-spin motion-reduce:animate-none',
            )}
          />
        </span>
        <div className="flex min-w-0 flex-col gap-2">
          <h2
            id="verdict"
            aria-live="polite"
            className="m-0 text-xl leading-snug font-semibold tracking-tight text-balance text-foreground lg:text-3xl lg:leading-tight"
          >
            {verdict.title}
          </h2>
          <p className="m-0 text-sm text-foreground-light" data-verdict-basis>
            {verdict.observedAt === undefined ? (
              t(verdict.level === 'loading' ? 'verdict.basis.loading' : 'verdict.basis.partly')
            ) : (
              <>
                {t('verdict.basis')} <ObservedTime observedAt={verdict.observedAt} />
              </>
            )}
          </p>
        </div>
      </div>
      <ul aria-label={t('verdict.areas')} className="m-0 flex list-none flex-col p-0">
        {areas.map((area) => (
          <AreaRow key={area.area} check={area} />
        ))}
      </ul>
    </section>
  )
}

function AreaRow({ check }: { readonly check: Check }): ReactNode {
  const Link = useLinkComponent()
  const AreaIcon = AREA_ICON[check.area]
  return (
    <li
      data-area={check.area}
      data-level={check.level}
      className="flex flex-1 items-start gap-3 border-b px-4 py-2 last:border-b-0 sm:px-5"
    >
      <span className="flex h-8 w-28 shrink-0 items-center gap-2.5 text-sm font-medium text-foreground sm:w-32">
        <AreaIcon
          aria-hidden="true"
          strokeWidth={1.5}
          className="size-4 shrink-0 text-foreground-lighter"
        />
        {t(AREA_NAME[check.area])}
      </span>
      <ul className="m-0 flex min-w-0 flex-1 list-none flex-col p-0">
        {check.lines.map((line) => {
          const Icon = LEVEL_ICON[line.level]
          return (
            <li key={`${line.level}:${line.text}`} data-line={line.level}>
              <Link
                href={line.href}
                className="group/line -mx-2 flex items-start gap-2.5 rounded-md px-2 py-1.5 text-sm text-foreground transition-colors hover:bg-surface-200 focus-ring motion-reduce:transition-none"
              >
                <Icon
                  aria-hidden="true"
                  strokeWidth={2}
                  className={cn(
                    'mt-0.5 size-4 shrink-0',
                    INK[line.level],
                    line.level === 'loading' && 'animate-spin motion-reduce:animate-none',
                  )}
                />
                <span className="sr-only">{t(LEVEL_WORD[line.level])}</span>
                <span className="min-w-0 flex-1 break-words">{line.text}</span>
                <ChevronRight
                  aria-hidden="true"
                  strokeWidth={1.5}
                  className="mt-0.5 size-4 shrink-0 text-foreground-muted transition-transform group-hover/line:translate-x-0.5 group-hover/line:text-foreground motion-reduce:transition-none"
                />
              </Link>
            </li>
          )
        })}
      </ul>
    </li>
  )
}
